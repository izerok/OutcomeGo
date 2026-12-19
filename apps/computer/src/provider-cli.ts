#!/usr/bin/env bun

import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import {
  type AuthEvent,
  type AuthPrompt,
  type AuthType,
  getSupportedThinkingLevels,
  type OAuthCredential,
} from "@earendil-works/pi-ai";
import {
  ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR,
  formatPiModelRef,
  defaultServerInferenceSettings,
  normalizeInferenceProviderId,
  piModelRef,
  serverInferenceSettings,
} from "@outcomego/contracts";
import { isEnterpriseComputerMode } from "./model-execution-gateway";
import {
  CHAT_PROVIDERS,
  ChatProviderRegistry,
} from "./chat-provider-registry";
import { customProviderEntry, customProviderInput } from "./custom-provider";
import { updateModelsConfig } from "./models-config";
import { createModelRuntime } from "./model-runtime";
import {
  authOptionLabel,
  createAuthQuestion,
  defaultAuthOption,
  selectedAuthOption,
} from "./provider-auth-prompt";

const agentDir = resolve(process.env.OUTCOMEGO_PI_AGENT_DIR ?? "/home/box/.pi/agent");
const authPath = join(agentDir, "auth.json");
const modelsPath = join(agentDir, "models.json");
const modelsStorePath = join(agentDir, "models-store.json");

const createRuntime = () =>
  createModelRuntime({
    authPath,
    modelsPath,
    modelsStorePath,
    allowModelNetwork: false,
  });

// Await the write so large JSON responses are fully flushed through Docker's stdout pipe.
const writeJson = async (value: unknown): Promise<void> => {
  await new Promise<void>((resolve, reject) => {
    process.stdout.write(`${JSON.stringify(value)}\n`, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
};

const usage = () => {
  console.error(`Usage:
  outcomego-pi-auth providers
  outcomego-pi-auth selection
  outcomego-pi-auth models [provider]
  outcomego-pi-auth catalog [provider]
  outcomego-pi-auth login <provider> <oauth|api_key>
  outcomego-pi-auth import <provider>   # reads OAuth tokens JSON from stdin
  outcomego-pi-auth logout <provider>
  outcomego-pi-auth verify <provider> <model> [reasoning]
  outcomego-pi-auth add-custom       # reads JSON from stdin
  outcomego-pi-auth remove-custom <provider>`);
};

const stdinText = async (): Promise<string> => {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
};

const promptLabel = (prompt: AuthPrompt): string =>
  prompt.type === "manual_code" ? prompt.message || "Paste authorization code" : prompt.message;

const renderAuthEvent = (event: AuthEvent): void => {
  if (event.type === "auth_url") {
    console.log(event.instructions ?? "Open this URL to continue:");
    console.log(event.url);
    return;
  }
  if (event.type === "device_code") {
    console.log(`Open ${event.verificationUri} and enter code ${event.userCode}`);
    return;
  }
  console.log(event.message);
  for (const link of event.type === "info" ? (event.links ?? []) : []) {
    console.log(`${link.label ? `${link.label}: ` : ""}${link.url}`);
  }
};

const login = async (providerId: string, authType: AuthType): Promise<void> => {
  const runtime = await createRuntime();
  const provider = runtime.getProvider(providerId);
  if (!provider) throw new Error(`Unknown Pi inference provider: ${providerId}`);
  if (!provider.auth[authType === "api_key" ? "apiKey" : "oauth"]) {
    throw new Error(
      `${provider.name} does not support ${authType.replace("_", " ")} authentication`
    );
  }

  const pipedSecret =
    authType === "api_key" && !process.stdin.isTTY ? (await stdinText()).trim() : "";
  let secretUsed = false;
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  const question = createAuthQuestion(terminal);
  try {
    await runtime.login(providerId, authType, {
      prompt: async (prompt) => {
        if (prompt.type === "secret" && pipedSecret && !secretUsed) {
          secretUsed = true;
          return pipedSecret;
        }
        if (prompt.type === "select") {
          const defaultOption = defaultAuthOption(prompt.options);
          prompt.options.forEach((option, index) => {
            console.log(`${index + 1}. ${authOptionLabel(option, option === defaultOption)}`);
          });
          const defaultIndex = defaultOption ? prompt.options.indexOf(defaultOption) : 0;
          const answer = (await question(`${prompt.message} [${defaultIndex + 1}]: `)).trim();
          const selected = selectedAuthOption(prompt.options, answer);
          if (!selected) throw new Error("Invalid authentication selection");
          return selected.id;
        }
        return question(`${promptLabel(prompt)}: `);
      },
      notify: renderAuthEvent,
    });
  } finally {
    terminal.close();
  }
  const status = await runtime.checkAuth(providerId);
  if (!status) throw new Error(`${provider.name} authentication was not stored`);
  console.log(`${provider.name} ${status.type.replace("_", " ")} authentication is ready.`);
};

type DpopKey = {
  kty: string;
  crv: string;
  x: string;
  y: string;
  d: string;
};

type OAuthImportInput = {
  access: string;
  refresh: string;
  expires: number;
  accountId?: string;
  dpopKey?: DpopKey;
  dpopNonce?: string;
};

const parseDpopKey = (value: unknown): DpopKey | undefined => {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("OAuth DPoP key is invalid");
  }
  const key = value as Record<string, unknown>;
  const kty = typeof key.kty === "string" ? key.kty.trim() : "";
  const crv = typeof key.crv === "string" ? key.crv.trim() : "";
  const x = typeof key.x === "string" ? key.x.trim() : "";
  const y = typeof key.y === "string" ? key.y.trim() : "";
  const d = typeof key.d === "string" ? key.d.trim() : "";
  if (!kty || !crv || !x || !y || !d) throw new Error("OAuth DPoP key is incomplete");
  return { kty, crv, x, y, d };
};

const oauthImportInput = (providerId: string, value: unknown): OAuthImportInput => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("OAuth import input must be an object");
  }
  const input = value as Record<string, unknown>;
  const access = typeof input.access === "string" ? input.access.trim() : "";
  const refresh = typeof input.refresh === "string" ? input.refresh.trim() : "";
  if (!access || !refresh) throw new Error("OAuth import needs access and refresh tokens");
  const expires = Number(input.expires ?? 0);
  if (!Number.isFinite(expires) || expires < 0) throw new Error("OAuth expiry is invalid");
  const accountId = typeof input.accountId === "string" ? input.accountId.trim() : "";
  const dpopKey = parseDpopKey(input.dpopKey);
  if (providerId === "google-ai-ultra" && !dpopKey) {
    throw new Error("Google AI Ultra import requires a DPoP key");
  }
  const dpopNonce = typeof input.dpopNonce === "string" ? input.dpopNonce.trim() : "";
  return {
    access,
    refresh,
    expires,
    ...(accountId ? { accountId } : {}),
    ...(dpopKey ? { dpopKey } : {}),
    ...(dpopNonce ? { dpopNonce } : {}),
  };
};

const writeAuthCredential = async (
  providerId: string,
  credential: OAuthCredential
): Promise<void> => {
  let document: Record<string, unknown> = {};
  if (existsSync(authPath)) {
    const parsed: unknown = JSON.parse(await readFile(authPath, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      document = parsed as Record<string, unknown>;
    }
  }
  document[providerId] = credential;
  await mkdir(dirname(authPath), { recursive: true });
  const temporary = `${authPath}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, authPath);
};

/**
 * Store an OAuth sign-in copied from a vendor CLI (Codex CLI, Claude Code). Pi uses the
 * same OAuth clients, so the refresh token keeps working. An expired access token is
 * refreshed here so a dead refresh token fails during setup rather than on first use.
 */
const importOAuthCredential = async (providerId: string): Promise<void> => {
  const runtime = await createRuntime();
  const provider = runtime.getProvider(providerId);
  if (!provider) throw new Error(`Unknown Pi inference provider: ${providerId}`);
  const oauth = provider.auth.oauth;
  if (!oauth) throw new Error(`${provider.name} does not support OAuth authentication`);
  const input = oauthImportInput(providerId, JSON.parse(await stdinText()));
  let credential: OAuthCredential = { type: "oauth", ...input };
  if (credential.expires <= Date.now()) {
    credential = {
      ...(await oauth.refresh(credential, AbortSignal.timeout(30_000))),
      type: "oauth",
    };
  }
  await writeAuthCredential(providerId, credential);
  const status = await runtime.checkAuth(providerId);
  if (!status) throw new Error(`${provider.name} authentication was not stored`);
  console.log(`${provider.name} sign-in was imported and is ready.`);
};

const addCustomProvider = async (): Promise<void> => {
  const input = customProviderInput(JSON.parse(await stdinText()));
  const runtime = await createRuntime();
  await updateModelsConfig(modelsPath, (document) => {
    const configuredProviders = document.providers ?? {};
    if (
      CHAT_PROVIDERS.has(input.id) ||
      (runtime.getProvider(input.id) && !(input.id in configuredProviders))
    ) {
      throw new Error(`Custom providers cannot replace built-in provider ${input.id}`);
    }
    if (input.createOnly && input.id in configuredProviders) {
      throw new Error(`Custom provider ${input.id} already exists`);
    }
    document.providers = {
      ...configuredProviders,
      [input.id]: customProviderEntry(input),
    };
    return true;
  });
  console.log(`Added custom provider ${input.name} (${input.id}).`);
};

const removeCustomProvider = async (providerId: string): Promise<void> => {
  await updateModelsConfig(modelsPath, (document) => {
    const providers = document.providers ?? {};
    if (!(providerId in providers))
      throw new Error(`Custom provider ${providerId} is not configured`);
    const { [providerId]: _removed, ...rest } = providers;
    document.providers = rest;
    return true;
  });
  const runtime = await createRuntime();
  await runtime.logout(providerId).catch(() => undefined);
  console.log(`Removed custom provider ${providerId}.`);
};

const ENTERPRISE_BLOCKED_CLI_COMMANDS = new Set([
  "login",
  "import",
  "logout",
  "add-custom",
  "remove-custom",
  "verify",
]);

const main = async (): Promise<void> => {
  const [command, rawProvider, rawArgument, rawReasoning] = process.argv.slice(2);
  if (!command) {
    usage();
    process.exitCode = 2;
    return;
  }
  if (isEnterpriseComputerMode() && ENTERPRISE_BLOCKED_CLI_COMMANDS.has(command)) {
    throw new Error(
      `${ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR}: Enterprise space models and credentials are managed by OutcomeGo Hub; personal credential ${command} is disabled.`
    );
  }
  if (isEnterpriseComputerMode() && ["providers", "models", "catalog", "selection"].includes(command)) {
    throw new Error(
      `${ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR}: Enterprise space models are managed by OutcomeGo Hub; local personal provider registry access is disabled.`
    );
  }
  if (command === "add-custom") return addCustomProvider();
  if (command === "selection") {
    const settingsPath = join(
      resolve(process.env.OUTCOMEGO_AGENT_DATA_ROOT ?? "/home/box/agent-data"),
      "settings.json"
    );
    const document = JSON.parse(await readFile(settingsPath, "utf8")) as {
      inference?: Record<string, unknown>;
    };
    const inference = document.inference;
    if (!inference) throw new Error("Inference settings are missing");
    await writeJson(
      inference.modelId === ""
        ? defaultServerInferenceSettings(String(inference.providerId ?? ""), inference.reasoning)
        : serverInferenceSettings(
            String(inference.providerId ?? ""),
            String(inference.modelId ?? ""),
            inference.reasoning
          )
    );
    return;
  }
  const runtime = await createRuntime();
  const registry = new ChatProviderRegistry(() => runtime, modelsPath);
  if (command === "providers" || command === "models" || command === "catalog") {
    const providerId = rawProvider ? normalizeInferenceProviderId(rawProvider) : undefined;
    const catalog = await registry.catalog(providerId);
    if (providerId && !catalog.providers.some((p) => p.id === providerId))
      throw new Error(
        `Provider ${providerId} is not in your registry. Connect a built-in provider, or add a custom endpoint with outcomego provider add.`
      );
    const providers = catalog.providers.map(({ connected, modelCount, ...provider }) => ({
      ...provider,
      configured: connected,
      models: modelCount,
    }));
    const models = catalog.models.map((model) => ({
      providerId: model.provider,
      modelId: model.id,
      name: model.name,
      reasoning: model.reasoning,
      reasoningLevels: getSupportedThinkingLevels(model),
      defaultReasoningLevel:
        model.defaultReasoningLevel ?? getSupportedThinkingLevels(model)[0] ?? "off",
      input: model.input,
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
      ...(model.recommended ? { recommended: true } : {}),
    }));
    if (command === "providers") await writeJson(providers);
    else if (command === "models") await writeJson(models);
    else await writeJson({ providers, models });
    return;
  }
  if (!rawProvider) throw new Error(`${command} requires a provider`);
  const providerId = normalizeInferenceProviderId(rawProvider);
  if (command === "login") {
    if (rawArgument !== "oauth" && rawArgument !== "api_key") {
      throw new Error("login requires oauth or api_key");
    }
    return login(providerId, rawArgument);
  }
  if (command === "import") return importOAuthCredential(providerId);
  if (command === "logout") {
    await runtime.logout(providerId);
    console.log(`Logged out of ${providerId}.`);
    return;
  }
  if (command === "verify") {
    if (!rawArgument) throw new Error("verify requires a model");
    const ref = piModelRef(providerId, rawArgument);
    if (rawReasoning) {
      await registry.verify(serverInferenceSettings(providerId, rawArgument, rawReasoning));
    } else {
      const catalog = await registry.catalog(providerId);
      const model = catalog.models.find((candidate) => candidate.id === rawArgument);
      await registry.verify({
        ...ref,
        reasoning: model?.defaultReasoningLevel ?? "off",
      });
    }
    console.log(`${formatPiModelRef(ref)} is ready.`);
    return;
  }
  if (command === "remove-custom") return removeCustomProvider(providerId);
  usage();
  process.exitCode = 2;
};

await main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
