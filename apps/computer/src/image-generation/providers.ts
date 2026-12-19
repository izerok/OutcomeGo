import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { ImageModelView } from "@outcomego/contracts/image-generation";
import { CHAT_PROVIDERS, KEYLESS_API_KEY, configFile, modelsEndpoint } from "../chat-provider-registry";
import { providerJson, record, safeProviderMessage, type ImageFetch } from "./response";

type CustomProviders = NonNullable<Awaited<ReturnType<typeof configFile>>["providers"]>;
type Provider = ReturnType<ModelRuntime["getProviders"]>[number];
type Adapter = "openai" | "openrouter" | "codex";
const IMAGE_MODEL = /gpt-image|dall-e|seedream|flux|imagen|image|stable-diffusion|cogview|wanx|kolors/i;
const CODEX_IMAGE_BASE = "https://chatgpt.com/backend-api/codex";

export interface PreparedImageProvider {
  kind: Adapter;
  baseUrl: string;
  headers: Headers;
  secrets: string[];
  separateImageCatalog?: boolean;
}

export function adapterFor(providerId: string, custom: CustomProviders): Adapter | undefined {
  if (providerId === "openai" || providerId === "openrouter") return providerId;
  if (providerId === "openai-codex") return "codex";
  if (!CHAT_PROVIDERS.has(providerId) && custom[providerId]?.api?.startsWith("openai-")) return "openai";
}

export interface ImageProviderCredentialOverride {
  apiKey?: string;
  headers?: Record<string, string>;
  baseUrl?: string;
  authType?: "api_key" | "oauth";
}

export async function prepareProvider(
  runtime: ModelRuntime,
  provider: Provider,
  custom: CustomProviders,
  signal: AbortSignal,
  credentialOverride?: ImageProviderCredentialOverride | null
): Promise<PreparedImageProvider> {
  const kind = adapterFor(provider.id, custom);
  if (!kind) throw new Error("This provider does not support image generation.");
  const config = custom[provider.id];
  const compatibleGateway = kind === "openai" && provider.id !== "openai";
  const keyless = compatibleGateway && config?.apiKey === KEYLESS_API_KEY;
  try {
    let auth: {
      apiKey?: string;
      headers?: Record<string, string | null | undefined>;
      baseUrl?: string;
    };
    if (credentialOverride && (credentialOverride.apiKey || credentialOverride.headers)) {
      auth = {
        apiKey: credentialOverride.apiKey,
        headers: credentialOverride.headers,
        baseUrl: credentialOverride.baseUrl,
      };
    } else {
      const connection = await runtime.checkAuth(provider.id, { signal });
      if (
        !connection ||
        (kind === "codex"
          ? connection.type !== "oauth"
          : connection.type !== "api_key" && kind !== "openrouter")
      ) {
        throw new Error();
      }
      const resolved = await runtime.getAuth(provider.id, { signal });
      if (!resolved || (!keyless && !resolved.auth.apiKey)) throw new Error();
      auth = resolved.auth;
    }
    if (kind === "codex") {
      const token = auth.apiKey!;
      const payload = record(JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString()));
      const accountId = record(payload?.["https://api.openai.com/auth"])?.chatgpt_account_id;
      if (typeof accountId !== "string" || !accountId) throw new Error();
      signal.throwIfAborted();
      return {
        kind,
        baseUrl: CODEX_IMAGE_BASE,
        headers: new Headers({
          accept: "application/json",
          authorization: `Bearer ${token}`,
          "chatgpt-account-id": accountId,
          originator: "pi",
        }),
        secrets: [token, accountId],
      };
    }
    const base = credentialOverride?.baseUrl ?? config?.baseUrl ?? auth.baseUrl ?? provider.baseUrl;
    if (!base) throw new Error();
    const baseUrl = modelsEndpoint(base).href.slice(0, -"/models".length);
    const headers = new Headers({ accept: "application/json" });
    const secrets: string[] = [];
    if (!keyless) {
      for (const [name, value] of Object.entries(auth.headers ?? {})) {
        if (typeof value !== "string") continue;
        headers.set(name, value);
        secrets.push(value);
      }
      if (auth.apiKey) {
        headers.set("authorization", `Bearer ${auth.apiKey}`);
        secrets.push(auth.apiKey);
      }
    }
    signal.throwIfAborted();
    return { kind, baseUrl, headers, secrets, separateImageCatalog: compatibleGateway };
  } catch {
    signal.throwIfAborted();
    if (kind === "codex") throw new Error("Sign in to ChatGPT to use its image model.");
    throw new Error("Connect this image provider with an API key and a valid API base URL.");
  }
}

export async function listImageModels(
  provider: PreparedImageProvider, fetchImpl: ImageFetch, signal: AbortSignal
): Promise<ImageModelView[]> {
  if (provider.kind === "codex") return [{
    modelId: "gpt-image-2", name: "GPT Image", textToImage: true, editing: true, maxInputImages: null,
  }];
  if (provider.separateImageCatalog) {
    const models = await fetchImageModels(provider, "/models?kind=image", fetchImpl, signal).catch(() => {
      signal.throwIfAborted();
      return [];
    });
    if (models.length) return models;
  }
  return fetchImageModels(provider, provider.kind === "openrouter" ? "/images/models" : "/models", fetchImpl, signal);
}

async function fetchImageModels(
  provider: PreparedImageProvider, path: string, fetchImpl: ImageFetch, signal: AbortSignal
): Promise<ImageModelView[]> {
  const response = await fetchImpl(
    `${provider.baseUrl}${path}`,
    { headers: provider.headers, signal, redirect: "error" }
  ).catch(() => {
    signal.throwIfAborted();
    throw new Error("Could not load the provider's image models.");
  });
  const body = record(await providerJson(response, signal, provider.secrets, { maxBytes: 2 * 1024 * 1024 }));
  if (!Array.isArray(body?.data)) throw new Error("The provider returned an invalid image model list.");
  const seen = new Set<string>();
  return body.data.flatMap((value: unknown): ImageModelView[] => {
    const entry = record(value);
    if (typeof entry?.id !== "string" || !entry.id.trim()) return [];
    const modelId = safeProviderMessage(entry.id, provider.secrets);
    if (modelId !== entry.id || seen.has(modelId)) return [];
    seen.add(modelId);
    const displayName = entry.magpie_label ?? entry.display_name ?? entry.name;
    const name = typeof displayName === "string" ? safeProviderMessage(displayName, provider.secrets) : modelId;
    if (provider.kind === "openai") {
      const modalities = record(entry.modalities);
      const output = entry.output_modalities ?? modalities?.output;
      const endpoints = entry.supported_endpoint_types;
      const generates = Array.isArray(endpoints) && endpoints.includes("image-generation");
      const edits = Array.isArray(endpoints) && endpoints.includes("image-edit");
      const imageOutput = Array.isArray(output) && output.includes("image");
      if (!(entry.kind === "image" || imageOutput || generates || edits || IMAGE_MODEL.test(modelId))) return [];
      return [{
        modelId, name,
        textToImage: generates ? true : edits && !imageOutput ? false : entry.kind === "image" ? true : null,
        editing: edits || (Array.isArray(modalities?.input) && modalities.input.includes("image")) ? true : null,
        maxInputImages: null,
      }];
    }
    const parameters = record(entry.supported_parameters);
    const formats = record(parameters?.output_format)?.values;
    if (Array.isArray(formats) && formats.length && formats.every((format) => format === "svg")) return [];
    const references = record(parameters?.input_references);
    const max = references?.max;
    const maxInputImages = typeof max === "number" && Number.isInteger(max) && max >= 0
      ? max
      : parameters && !references ? 0 : null;
    const min = references?.min;
    return [{
      modelId, name, maxInputImages,
      textToImage: parameters ? !(typeof min === "number" && min >= 1) : null,
      editing: maxInputImages === null ? null : maxInputImages > 0,
    }];
  });
}
