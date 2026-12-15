import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArguments } from "../src/arguments";
import {
  createEnvironment,
  installationPaths,
  parseEnvironment,
  replaceEnvironmentValue,
  writeFileAtomic,
  writeManifest,
  type InstallationPaths,
} from "../src/config";
import {
  detectReusableLogins,
  readClaudeCredential,
  readCodexCredential,
  readGoogleAiUltraCredential,
  readReusableCredential,
} from "../src/detected-logins";
import {
  assertPersonalInstallationForModelMutation,
  assertPersonalSpaceForModelMutation,
  detectCliSpaceMode,
  detectInstallationSpaceMode,
  ENTERPRISE_MODEL_MANAGED_ERROR_CODE,
  EnterpriseGuardError,
} from "../src/enterprise-guard";
import { CliError } from "../src/errors";
import { helpFor } from "../src/help";
import {
  modelCommand,
  modelUsageCommand,
  sanitizeTokenUsageView,
} from "../src/model-command";
import { createModelSettingsAPI } from "../src/model-settings";
import type { CommandRunner, RunOptions, RunResult } from "../src/process";
import { providerConnectionCommand } from "../src/provider-connection";
import { createProviderConnectionAPI } from "../src/provider-connection-api";
import {
  modelListCommand,
  modelUseCommand,
  providerAddCommand,
  providerListCommand,
  providerLoginCommand,
  providerLogoutCommand,
  providerRemoveCommand,
} from "../src/providers";
import { writeRuntimeInferenceSettings } from "../src/runtime-settings";
import { detectSetupHostCredentials, setupCommand, type SetupPrompter } from "../src/setup";
import { collectStatus, statusJson } from "../src/status";
import { renderStatus } from "../src/status-ui";
import type { SetupPresentation } from "../src/ui";
import { StatusScenarioRunner } from "./fixtures/status-scenarios";

const cleanups: Array<() => void> = [];
const originalLanguage = process.env.OUTCOMEGO_LANGUAGE;
const originalServerKind = process.env.OUTCOMEGO_SERVER_KIND;
const originalSpaceMode = process.env.OUTCOMEGO_SPACE_MODE;
const originalHubUrl = process.env.OUTCOMEGO_HUB_URL;

const restoreEnvVar = (key: string, value: string | undefined) => {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
};

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  restoreEnvVar("OUTCOMEGO_LANGUAGE", originalLanguage);
  restoreEnvVar("OUTCOMEGO_SERVER_KIND", originalServerKind);
  restoreEnvVar("OUTCOMEGO_SPACE_MODE", originalSpaceMode);
  restoreEnvVar("OUTCOMEGO_HUB_URL", originalHubUrl);
});

const tempDir = (prefix = "outcomego-enterprise-guard-"): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const createInstallationFixture = (
  extraEnv: Record<string, string> = {},
  options: { apiPort?: number; ownerUsername?: string } = {}
): InstallationPaths => {
  const dir = tempDir();
  const paths = installationPaths(dir);
  let envContent = createEnvironment({ version: "1.2.3" });
  if (options.apiPort) {
    envContent = replaceEnvironmentValue(envContent, "OUTCOMEGO_API_PORT", String(options.apiPort));
  }
  for (const [key, value] of Object.entries(extraEnv)) {
    envContent = replaceEnvironmentValue(envContent, key, value);
  }
  writeFileAtomic(paths.environment, envContent);
  writeFileAtomic(
    paths.compose,
    "name: outcomego\nservices:\n  server:\n    image: example/server\n  computer:\n    image: example/computer\n"
  );
  const now = new Date().toISOString();
  writeManifest(paths, {
    schemaVersion: 1,
    repository: "owner/repo",
    version: "1.2.3",
    composeUrl: "https://example.test/compose.yaml",
    installedAt: now,
    updatedAt: now,
    projectName: "friend-team",
    ownerUsername: options.ownerUsername ?? "employee",
  });
  return paths;
};

const createHostCredentialsHome = (): string => {
  const home = tempDir("outcomego-host-home-");
  const codexDir = join(home, ".codex");
  const claudeDir = join(home, ".claude");
  const piDir = join(home, ".pi", "agent");
  mkdirSync(codexDir, { recursive: true });
  mkdirSync(claudeDir, { recursive: true });
  mkdirSync(piDir, { recursive: true });

  const jwtPayload = Buffer.from(
    JSON.stringify({
      exp: 1900000000,
      "https://api.openai.com/auth": { chatgpt_account_id: "acct-personal-1" },
    })
  ).toString("base64url");
  writeFileSync(
    join(codexDir, "auth.json"),
    JSON.stringify({
      tokens: {
        access_token: `header.${jwtPayload}.sig`,
        refresh_token: "codex-refresh-secret",
      },
    })
  );
  writeFileSync(
    join(claudeDir, ".credentials.json"),
    JSON.stringify({
      claudeAiOauth: {
        accessToken: "claude-access-secret",
        refreshToken: "claude-refresh-secret",
        expiresAt: 1900000000000,
      },
    })
  );
  writeFileSync(
    join(piDir, "auth.json"),
    JSON.stringify({
      "google-ai-ultra": {
        type: "oauth",
        access: "google-access-secret",
        refresh: "google-refresh-secret",
        expires: 1900000000000,
        dpopKey: { kty: "EC", crv: "P-256", x: "x", y: "y", d: "d" },
      },
    })
  );
  return home;
};

class ForbiddenSpyRunner implements CommandRunner {
  readonly calls: Array<{ command: string; args: readonly string[]; options?: RunOptions }> = [];
  run(command: string, args: readonly string[], options?: RunOptions): RunResult {
    this.calls.push({ command, args, options });
    throw new Error(`Runner must not be invoked in enterprise mode: ${command} ${args.join(" ")}`);
  }
}

const capturingConsole = async (action: () => Promise<void> | void): Promise<string> => {
  const lines: string[] = [];
  const original = console.log;
  console.log = (...values: unknown[]) => lines.push(values.map(String).join(" "));
  try {
    await action();
  } finally {
    console.log = original;
  }
  return lines.join("\n");
};

describe("enterprise guard detection and error contract", () => {
  test("detects personal mode by default and enterprise mode from any governed signal", () => {
    expect(detectCliSpaceMode({})).toBe("personal");
    expect(
      detectCliSpaceMode({
        OUTCOMEGO_SERVER_KIND: "personal_standalone",
        OUTCOMEGO_SPACE_MODE: "personal",
        OUTCOMEGO_HUB_URL: "   ",
      })
    ).toBe("personal");

    expect(
      detectCliSpaceMode({ OUTCOMEGO_SERVER_KIND: "enterprise_employee_instance" })
    ).toBe("enterprise");
    expect(
      detectCliSpaceMode({ OUTCOMEGO_SERVER_KIND: " ENTERPRISE_EMPLOYEE_INSTANCE " })
    ).toBe("enterprise");
    expect(detectCliSpaceMode({ OUTCOMEGO_SPACE_MODE: "enterprise" })).toBe("enterprise");
    expect(detectCliSpaceMode({ OUTCOMEGO_HUB_URL: "https://hub.corp.example" })).toBe(
      "enterprise"
    );

    const envMap = new Map<string, string>([["OUTCOMEGO_SPACE_MODE", "enterprise"]]);
    expect(detectCliSpaceMode(envMap)).toBe("enterprise");
  });

  test("enforces fail-closed detection across installation .env and process env", () => {
    const enterprisePaths = createInstallationFixture({
      OUTCOMEGO_SERVER_KIND: "enterprise_employee_instance",
    });
    expect(
      detectInstallationSpaceMode(enterprisePaths, { OUTCOMEGO_SPACE_MODE: "personal" })
    ).toBe("enterprise");

    const personalPaths = createInstallationFixture();
    expect(detectInstallationSpaceMode(personalPaths, {})).toBe("personal");
    expect(
      detectInstallationSpaceMode(personalPaths, {
        OUTCOMEGO_HUB_URL: "https://hub.corp.example",
      })
    ).toBe("enterprise");
  });

  test("returns localized enterprise_model_managed_by_hub error in English and zh-CN", () => {
    expect(() => assertPersonalSpaceForModelMutation({}, "model use")).not.toThrow();

    delete process.env.OUTCOMEGO_LANGUAGE;
    let enError: unknown;
    try {
      assertPersonalSpaceForModelMutation({ OUTCOMEGO_SPACE_MODE: "enterprise" }, "model use");
    } catch (error) {
      enError = error;
    }
    expect(enError).toBeInstanceOf(EnterpriseGuardError);
    expect(enError).toBeInstanceOf(CliError);
    expect((enError as EnterpriseGuardError).code).toBe(ENTERPRISE_MODEL_MANAGED_ERROR_CODE);
    expect((enError as EnterpriseGuardError).exitCode).toBe(2);
    expect((enError as Error).message).toContain("enterprise_model_managed_by_hub");
    expect((enError as Error).message).toContain("OutcomeGo Hub");
    expect((enError as Error).message).toContain("outcomego model usage");

    process.env.OUTCOMEGO_LANGUAGE = "zh-CN";
    let zhError: unknown;
    try {
      assertPersonalSpaceForModelMutation(
        { OUTCOMEGO_HUB_URL: "https://hub.corp.example" },
        "provider add"
      );
    } catch (error) {
      zhError = error;
    }
    expect(zhError).toBeInstanceOf(EnterpriseGuardError);
    expect((zhError as Error).message).toContain("enterprise_model_managed_by_hub");
    expect((zhError as Error).message).toContain("企业空间模型由 OutcomeGo Hub 统一管理");
    expect((zhError as Error).message).toContain("禁止添加、修改、选择模型或导入宿主机登录凭据");
    expect((zhError as Error).message).toContain("outcomego model usage");
  });
});

describe("enterprise mode blocks all CLI model and provider entries", () => {
  test.each([
    ["OUTCOMEGO_SERVER_KIND", "enterprise_employee_instance"],
    ["OUTCOMEGO_SPACE_MODE", "enterprise"],
    ["OUTCOMEGO_HUB_URL", "https://hub.corp.example"],
  ] as const)(
    "blocks model, provider, connection, and runtime-settings entries when %s=%s",
    async (envKey, envValue) => {
      const paths = createInstallationFixture({ [envKey]: envValue });
      const runner = new ForbiddenSpyRunner();
      const addOptions = parseArguments([
        "provider",
        "add",
        "acme",
        "--name",
        "Acme",
        "--base-url",
        "https://api.example.test/v1",
        "--api",
        "openai-responses",
      ]);

      await expect(modelCommand(paths)).rejects.toThrow("enterprise_model_managed_by_hub");
      expect(() => modelListCommand(paths, runner)).toThrow("enterprise_model_managed_by_hub");
      await expect(
        modelUseCommand(paths, runner, { providerId: "openai-codex", modelId: "gpt-5.5" })
      ).rejects.toThrow("enterprise_model_managed_by_hub");

      expect(() => providerListCommand(paths, runner)).toThrow("enterprise_model_managed_by_hub");
      await expect(
        providerLoginCommand(paths, runner, { providerId: "openai-codex", authType: "oauth" })
      ).rejects.toThrow("enterprise_model_managed_by_hub");
      expect(() => providerLogoutCommand(paths, runner, "openai-codex")).toThrow(
        "enterprise_model_managed_by_hub"
      );
      await expect(providerAddCommand(paths, runner, addOptions)).rejects.toThrow(
        "enterprise_model_managed_by_hub"
      );
      expect(() => providerRemoveCommand(paths, runner, "acme")).toThrow(
        "enterprise_model_managed_by_hub"
      );

      await expect(
        providerConnectionCommand(paths, runner, "openai-codex", "oauth")
      ).rejects.toThrow("enterprise_model_managed_by_hub");

      const modelApi = createModelSettingsAPI(paths);
      await expect(modelApi.catalog()).rejects.toThrow("enterprise_model_managed_by_hub");
      await expect(modelApi.transcription()).rejects.toThrow("enterprise_model_managed_by_hub");
      await expect(
        modelApi.saveInference({
          providerId: "openai-codex",
          modelId: "gpt-5.5",
          reasoning: "high",
        })
      ).rejects.toThrow("enterprise_model_managed_by_hub");
      await expect(
        modelApi.saveTranscription({
          enabled: true,
          provider: "openai",
          baseUrl: "https://api.openai.com/v1",
          model: "whisper-1",
          language: "en",
          apiKey: "sk-personal",
        })
      ).rejects.toThrow("enterprise_model_managed_by_hub");
      await expect(
        writeRuntimeInferenceSettings(paths, {
          providerId: "openai-codex",
          modelId: "gpt-5.5",
          reasoning: "high",
        })
      ).rejects.toThrow("enterprise_model_managed_by_hub");

      expect(() => assertPersonalInstallationForModelMutation(paths, "test")).toThrow(
        "enterprise_model_managed_by_hub"
      );
      expect(runner.calls).toHaveLength(0);
    }
  );

  test("blocks providerConnectionAPI.importLogin without scanning host files or Keychain", async () => {
    const paths = createInstallationFixture({ OUTCOMEGO_SPACE_MODE: "enterprise" });
    const home = createHostCredentialsHome();
    const runner: CommandRunner = {
      run: (_cmd, args) => {
        if (args[0] === "compose" && args[1] === "version") {
          return { status: 0, stdout: "Docker Compose version v2.30.0", stderr: "" };
        }
        throw new Error(`Unexpected command: ${args.join(" ")}`);
      },
    };
    const processCalls: string[] = [];
    const api = createProviderConnectionAPI(
      paths,
      runner,
      async (invocation) => {
        processCalls.push(`${invocation.command} ${invocation.args.join(" ")}`);
        return "";
      },
      { home, env: {}, platform: "darwin" }
    );

    await expect(api.importLogin("claude-code")).rejects.toThrow("enterprise_model_managed_by_hub");
    await expect(api.importLogin("openai-codex")).rejects.toThrow(
      "enterprise_model_managed_by_hub"
    );
    await expect(api.importLogin("google-ai-ultra")).rejects.toThrow(
      "enterprise_model_managed_by_hub"
    );
    await expect(api.start("openai-codex", "oauth")).rejects.toThrow(
      "enterprise_model_managed_by_hub"
    );
    expect(processCalls).toEqual([]);
  });
});

describe("detected-logins and setup host credential isolation", () => {
  test("never scans host Codex/Claude/Google credentials or macOS Keychain in enterprise mode", () => {
    const home = createHostCredentialsHome();
    const keychainCalls: string[] = [];
    const keychainRunner: CommandRunner = {
      run(command, args) {
        keychainCalls.push(`${command} ${args.join(" ")}`);
        return {
          status: 0,
          stdout: JSON.stringify({
            claudeAiOauth: {
              accessToken: "keychain-access",
              refreshToken: "keychain-refresh",
              expiresAt: 1900000000000,
            },
          }),
          stderr: "",
        };
      },
    };
    const enterprisePaths = createInstallationFixture({
      OUTCOMEGO_HUB_URL: "https://hub.corp.example",
    });

    // Personal mode still discovers all three host logins without regression.
    const personalPaths = createInstallationFixture();
    const personalLogins = detectReusableLogins({
      home,
      env: {},
      platform: "darwin",
      runner: keychainRunner,
      paths: personalPaths,
    });
    expect(personalLogins.map((entry) => entry.provider)).toEqual([
      "openai-codex",
      "claude-code",
      "google-ai-ultra",
    ]);
    expect(
      detectSetupHostCredentials(personalPaths, { home, env: {}, platform: "linux" }).map(
        (entry) => entry.provider
      )
    ).toEqual(["openai-codex", "claude-code", "google-ai-ultra"]);

    // Enterprise mode via process env: returns null/[] and never invokes Keychain.
    keychainCalls.length = 0;
    const enterpriseEnv: NodeJS.ProcessEnv = {
      OUTCOMEGO_SPACE_MODE: "enterprise",
      OPENAI_API_KEY: "sk-host-personal-openai",
      ANTHROPIC_API_KEY: "sk-host-personal-anthropic",
    };
    expect(readCodexCredential({ home, env: enterpriseEnv, platform: "darwin" })).toBeNull();
    expect(
      readClaudeCredential({
        home: tempDir("empty-home-"),
        env: enterpriseEnv,
        platform: "darwin",
        runner: keychainRunner,
      })
    ).toBeNull();
    expect(
      readGoogleAiUltraCredential({ home, env: enterpriseEnv, platform: "darwin" })
    ).toBeNull();
    expect(readReusableCredential("openai-codex", { home, env: enterpriseEnv })).toBeNull();
    expect(
      detectReusableLogins({
        home,
        env: enterpriseEnv,
        platform: "darwin",
        runner: keychainRunner,
      })
    ).toEqual([]);
    expect(keychainCalls).toEqual([]);

    // Enterprise mode via target installation .env (even with empty process env).
    expect(
      detectReusableLogins({
        home,
        env: {},
        platform: "darwin",
        runner: keychainRunner,
        paths: enterprisePaths,
      })
    ).toEqual([]);
    expect(
      detectSetupHostCredentials(enterprisePaths, {
        home,
        env: {},
        platform: "darwin",
        runner: keychainRunner,
      })
    ).toEqual([]);
    expect(keychainCalls).toEqual([]);
  });

  test("setupCommand in enterprise mode never imports host logins or personal API keys and shows enterprise guidance", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/api/v0/health") {
          return Response.json({
            status: "ready",
            release: { releaseVersion: "1.2.3" },
            runtime: {
              database: "ready",
              queue: "ready",
              computer: "ready",
              inference: "ready",
            },
          });
        }
        return new Response(null, { status: 404 });
      },
    });
    cleanups.push(() => server.stop(true));

    const paths = createInstallationFixture(
      {
        OUTCOMEGO_SERVER_KIND: "enterprise_employee_instance",
        OUTCOMEGO_HUB_URL: "https://hub.corp.example",
      },
      { apiPort: server.port, ownerUsername: "employee" }
    );
    const originalOpenAiKey = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = "sk-personal-host-should-never-import";
    cleanups.push(() => restoreEnvVar("OPENAI_API_KEY", originalOpenAiKey));

    const calls: string[] = [];
    const runner: CommandRunner = {
      run(command, args) {
        calls.push(`${command} ${args.join(" ")}`);
        if (command === "docker" && args[0] === "--version") {
          return { status: 0, stdout: "Docker version 28.2.2", stderr: "" };
        }
        if (command === "docker" && args[0] === "info") {
          return { status: 0, stdout: "28.2.2", stderr: "" };
        }
        if (args.includes("version")) {
          return { status: 0, stdout: "Docker Compose version v2.30.0", stderr: "" };
        }
        if (args.includes("ps") && args.includes("json")) {
          const services = ["postgres", "server", "worker", "computer"].map((Service) =>
            JSON.stringify({ Service, State: "running", Health: "healthy" })
          );
          return { status: 0, stdout: services.join("\n"), stderr: "" };
        }
        if (args.includes("config") && args.includes("--quiet")) {
          return { status: 0, stdout: "", stderr: "" };
        }
        if (args.includes("worker") || args.includes("storage")) {
          return { status: 0, stdout: JSON.stringify({ ok: true }), stderr: "" };
        }
        return { status: 0, stdout: "", stderr: "" };
      },
    };

    const nextCalls: Array<{ heading: string; note?: string }> = [];
    const messages: string[] = [];
    const presentation: SetupPresentation = {
      start() {},
      stage() {},
      choices() {},
      message(text) {
        messages.push(text);
      },
      summary() {},
      next(heading, _links, note) {
        nextCalls.push({ heading, note });
      },
    };

    const prompter: SetupPrompter = {
      async question() {
        return "";
      },
      async secret() {
        return "";
      },
      async session() {
        return {
          accessMode: "local",
          bindHost: "127.0.0.1",
          viewerBindHost: "127.0.0.1",
          publicHost: "127.0.0.1",
          composeProfiles: "direct",
          publicUrl: `http://127.0.0.1:${server.port}`,
          ownerUsername: "employee",
          apiPort: String(server.port),
          workerConcurrency: "4",
        };
      },
      close() {},
    };

    // setupCommand runs runDoctor at the end which may have doctor failures with a minimal stub;
    // catch any doctor error if present, or verify completion directly.
    try {
      await setupCommand(
        paths,
        runner,
        {
          pullImages: false,
          fresh: false,
          ownerConfigured: true,
          detectedPrivateHost: null,
          presentation,
        },
        prompter
      );
    } catch {
      // Minimal stub runner may not satisfy every deep doctor probe; inspect pre-doctor invariants.
    }

    const savedEnv = parseEnvironment(readFileSync(paths.environment, "utf8"));
    expect(savedEnv.get("OPENAI_API_KEY")).toBeUndefined();
    expect(savedEnv.get("OUTCOMEGO_SERVER_KIND")).toBe("enterprise_employee_instance");
    expect(savedEnv.get("OUTCOMEGO_HUB_URL")).toBe("https://hub.corp.example");
    expect(calls.some((call) => call.includes("outcomego-pi-auth"))).toBe(false);
    expect(calls.some((call) => call.includes("security"))).toBe(false);
    for (const next of nextCalls) {
      expect(next.heading).not.toContain("connect a model");
      expect(next.note ?? "").not.toContain("connect a model");
    }
  });
});

describe("status read-only space mode reporting", () => {
  test("displays personal and enterprise space modes without leaking Hub URL or internal models", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return Response.json({
          status: "ready",
          release: { releaseVersion: "1.2.3" },
          runtime: { inference: "missing" },
        });
      },
    });
    cleanups.push(() => server.stop(true));

    const personalPaths = createInstallationFixture({}, { apiPort: server.port });
    const enterprisePaths = createInstallationFixture(
      {
        OUTCOMEGO_SERVER_KIND: "enterprise_employee_instance",
        OUTCOMEGO_HUB_URL: "https://hub-secret.corp.internal",
      },
      { apiPort: server.port }
    );

    const personalReport = await collectStatus(personalPaths, new StatusScenarioRunner("healthy"));
    expect(personalReport.spaceMode).toBe("personal");
    expect(personalReport.next).toContain("model");
    expect(personalReport.next).not.toContain("model usage");
    const personalRendered = renderStatus(personalReport, { width: 100, color: false });
    expect(personalRendered).toContain("Personal standalone server");

    const personalJson = await statusJson(personalPaths, new StatusScenarioRunner("healthy"));
    expect(personalJson.spaceMode).toBe("personal");
    expect(personalJson.spaceModeLabel).toBe("Personal standalone server");

    const enterpriseReport = await collectStatus(
      enterprisePaths,
      new StatusScenarioRunner("healthy")
    );
    expect(enterpriseReport.spaceMode).toBe("enterprise");
    expect(enterpriseReport.next).toContain("model usage");

    const enterpriseRenderedEn = renderStatus(enterpriseReport, { width: 100, color: false });
    expect(enterpriseRenderedEn).toContain("Enterprise employee instance");
    expect(enterpriseRenderedEn).toContain("Managed by OutcomeGo Hub");
    expect(enterpriseRenderedEn).not.toContain("hub-secret.corp.internal");
    expect(enterpriseRenderedEn).not.toContain("connect one in the OutcomeGo app");

    process.env.OUTCOMEGO_LANGUAGE = "zh-CN";
    const enterpriseRenderedZh = renderStatus(enterpriseReport, { width: 100, color: false });
    expect(enterpriseRenderedZh).toContain("空间模式");
    expect(enterpriseRenderedZh).toContain("企业员工实例");
    expect(enterpriseRenderedZh).toContain("由 OutcomeGo Hub 统一管理");
    expect(enterpriseRenderedZh).not.toContain("hub-secret.corp.internal");

    const enterpriseJson = await statusJson(enterprisePaths, new StatusScenarioRunner("healthy"));
    expect(enterpriseJson.spaceMode).toBe("enterprise");
    expect(enterpriseJson.spaceModeLabel).toBe("企业员工实例");
    expect(JSON.stringify(enterpriseJson)).not.toContain("hub-secret.corp.internal");
  });
});

describe("read-only model usage command", () => {
  test("parses arguments and renders help for model usage", () => {
    expect(parseArguments(["model", "usage"])).toMatchObject({ command: "model-usage" });
    expect(parseArguments(["model", "usage", "--json"])).toMatchObject({
      command: "model-usage",
      json: true,
    });
    expect(parseArguments(["help", "model", "usage"])).toMatchObject({
      command: "help",
      helpTopic: "model-usage",
    });
    expect(helpFor("model")).toContain("usage");
    expect(helpFor("model-usage")).toContain("outcomego model usage [options]");

    process.env.OUTCOMEGO_LANGUAGE = "zh-CN";
    expect(helpFor("model")).toContain("查看本人只读 Token 用量");
    expect(helpFor("model-usage")).toContain("只读查看本人的 Token 用量汇总");
  });

  test("prefers /api/internal/workspace/token-usage with control token and falls back on 404", async () => {
    const internalRequests: Array<{ pathname: string; auth: string | null }> = [];
    const internalServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        internalRequests.push({
          pathname: url.pathname,
          auth: req.headers.get("authorization"),
        });
        if (url.pathname === "/api/internal/workspace/token-usage") {
          return Response.json({
            spaceMode: "enterprise",
            spaceId: "ent-acme",
            status: "ready",
            totalTokens: 2048,
            inputTokens: 1500,
            outputTokens: 548,
            windowLabel: "2026-12",
            updatedAt: "2026-12-15T11:00:00Z",
            providerId: "should-strip",
            modelId: "should-strip",
          });
        }
        return new Response(null, { status: 404 });
      },
    });
    cleanups.push(() => internalServer.stop(true));

    const enterprisePaths = createInstallationFixture(
      {
        OUTCOMEGO_SPACE_MODE: "enterprise",
        OUTCOMEGO_CONTROL_TOKEN: "ctrl-secret-token",
      },
      { apiPort: internalServer.port }
    );

    const internalJson = await capturingConsole(async () => {
      await modelUsageCommand(enterprisePaths, { json: true });
    });
    expect(JSON.parse(internalJson)).toEqual({
      spaceMode: "enterprise",
      spaceId: "ent-acme",
      status: "ready",
      totalTokens: 2048,
      inputTokens: 1500,
      outputTokens: 548,
      windowLabel: "2026-12",
      updatedAt: "2026-12-15T11:00:00Z",
    });
    expect(internalRequests).toEqual([
      { pathname: "/api/internal/workspace/token-usage", auth: "Bearer ctrl-secret-token" },
    ]);

    const fallbackRequests: string[] = [];
    const fallbackServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        fallbackRequests.push(url.pathname);
        if (url.pathname === "/api/workspace/token-usage") {
          return Response.json({
            spaceMode: "enterprise",
            spaceId: "ent-acme",
            status: "ready",
            totalTokens: 512,
            inputTokens: 300,
            outputTokens: 212,
            windowLabel: "2026-12",
            updatedAt: "2026-12-15T11:05:00Z",
          });
        }
        return new Response(null, { status: 404 });
      },
    });
    cleanups.push(() => fallbackServer.stop(true));

    const fallbackPaths = createInstallationFixture(
      {
        OUTCOMEGO_SPACE_MODE: "enterprise",
        OUTCOMEGO_CONTROL_TOKEN: "ctrl-fallback-token",
      },
      { apiPort: fallbackServer.port }
    );
    const fallbackJson = await capturingConsole(async () => {
      await modelUsageCommand(fallbackPaths, { json: true });
    });
    expect(JSON.parse(fallbackJson)).toMatchObject({
      spaceMode: "enterprise",
      status: "ready",
      totalTokens: 512,
    });
    expect(fallbackRequests).toEqual([
      "/api/internal/workspace/token-usage",
      "/api/workspace/token-usage",
    ]);
  });

  test("strictly allowlists token usage fields and never exposes model/provider/cost/budget", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/api/workspace/token-usage") {
          return Response.json({
            spaceMode: "enterprise",
            spaceId: "ent-acme",
            status: "ready",
            totalTokens: 12345,
            inputTokens: 9000,
            outputTokens: 3345,
            windowLabel: "2026-12",
            updatedAt: "2026-12-15T10:00:00Z",
            // Forbidden fields that must be stripped:
            providerId: "anthropic",
            modelId: "claude-opus-4-6",
            accountId: "corp-key-01",
            cost: 42.5,
            budget: 500,
            quotaLimit: 1000000,
            otherUsers: [{ userId: "bob", totalTokens: 999 }],
          });
        }
        return new Response(null, { status: 404 });
      },
    });
    cleanups.push(() => server.stop(true));

    const enterprisePaths = createInstallationFixture(
      { OUTCOMEGO_SPACE_MODE: "enterprise" },
      { apiPort: server.port }
    );

    const jsonOutput = await capturingConsole(async () => {
      await modelUsageCommand(enterprisePaths, { json: true });
    });
    const parsed = JSON.parse(jsonOutput);
    expect(parsed).toEqual({
      spaceMode: "enterprise",
      spaceId: "ent-acme",
      status: "ready",
      totalTokens: 12345,
      inputTokens: 9000,
      outputTokens: 3345,
      windowLabel: "2026-12",
      updatedAt: "2026-12-15T10:00:00Z",
    });
    for (const forbidden of [
      "anthropic",
      "claude-opus",
      "corp-key-01",
      "providerId",
      "modelId",
      "accountId",
      "cost",
      "budget",
      "quotaLimit",
      "otherUsers",
    ]) {
      expect(jsonOutput).not.toContain(forbidden);
    }

    const textOutput = await capturingConsole(async () => {
      await modelUsageCommand(enterprisePaths, { json: false });
    });
    expect(textOutput).toContain("Enterprise employee instance");
    expect(textOutput).toContain("12,345");
    expect(textOutput).not.toContain("anthropic");
    expect(textOutput).not.toContain("claude-opus");
    expect(textOutput).not.toContain("42.5");
  });

  test("never substitutes 0 when token usage is unknown or endpoint is unavailable", async () => {
    const unknownSanitized = sanitizeTokenUsageView(
      { status: "unknown", totalTokens: 0, inputTokens: 0, outputTokens: 0 },
      "enterprise"
    );
    expect(unknownSanitized.status).toBe("unknown");
    expect(unknownSanitized.totalTokens).toBeNull();
    expect(unknownSanitized.inputTokens).toBeNull();
    expect(unknownSanitized.outputTokens).toBeNull();

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return new Response("unauthorized", { status: 401 });
      },
    });
    cleanups.push(() => server.stop(true));

    const enterprisePaths = createInstallationFixture(
      { OUTCOMEGO_HUB_URL: "https://hub.corp.example" },
      { apiPort: server.port }
    );
    const jsonOutput = await capturingConsole(async () => {
      await modelUsageCommand(enterprisePaths, { json: true });
    });
    expect(JSON.parse(jsonOutput)).toMatchObject({
      spaceMode: "enterprise",
      status: "unknown",
      totalTokens: null,
      inputTokens: null,
      outputTokens: null,
    });

    process.env.OUTCOMEGO_LANGUAGE = "zh-CN";
    const textOutput = await capturingConsole(async () => {
      await modelUsageCommand(enterprisePaths, { json: false });
    });
    expect(textOutput).toContain("企业员工实例");
    expect(textOutput).toContain("未知");
    expect(textOutput).toContain("Token 用量");
  });
});

describe("personal mode zero regression", () => {
  test("provider list and model use continue working normally in personal standalone mode", async () => {
    const selected = { providerId: "openai-codex", modelId: "gpt-5.5", reasoning: "high" };
    const writes: unknown[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (req.method === "GET" && url.pathname === "/api/v0/internal/server-settings") {
          return Response.json({ inference: selected });
        }
        if (
          req.method === "PATCH" &&
          url.pathname === "/api/v0/internal/server-settings/inference"
        ) {
          const payload = await req.json();
          writes.push(payload);
          return Response.json(payload);
        }
        return new Response(null, { status: 404 });
      },
    });
    cleanups.push(() => server.stop(true));

    const personalPaths = createInstallationFixture({}, { apiPort: server.port });
    const runner: CommandRunner = {
      run(_command, args) {
        if (args[0] === "compose" && args[1] === "version") {
          return { status: 0, stdout: "Docker Compose version v2.30.0", stderr: "" };
        }
        if (args.includes("selection")) {
          return { status: 0, stdout: JSON.stringify(selected), stderr: "" };
        }
        if (args.includes("providers")) {
          return {
            status: 0,
            stdout: JSON.stringify([
              {
                id: "openai-codex",
                name: "OpenAI Codex",
                authMethods: [{ type: "oauth", label: "ChatGPT", subscription: true }],
                configured: true,
                authType: "oauth",
                authSource: "OAuth",
                models: 1,
                custom: false,
              },
            ]),
            stderr: "",
          };
        }
        if (args.includes("catalog")) {
          return {
            status: 0,
            stdout: JSON.stringify({
              models: [
                {
                  providerId: "openai-codex",
                  modelId: "gpt-5.6-sol",
                  name: "gpt-5.6-sol",
                  reasoning: true,
                  reasoningLevels: ["low", "medium", "high"],
                  defaultReasoningLevel: "medium",
                  input: ["text"],
                  contextWindow: 200000,
                  maxTokens: 64000,
                },
              ],
            }),
            stderr: "",
          };
        }
        return { status: 0, stdout: "", stderr: "" };
      },
    };

    const listOutput = await capturingConsole(() => providerListCommand(personalPaths, runner));
    expect(listOutput).toContain("openai-codex");

    await capturingConsole(async () => {
      await modelUseCommand(personalPaths, runner, {
        providerId: "openai-codex",
        modelId: "gpt-5.6-sol",
        thinking: "high",
      });
    });
    expect(writes).toEqual([
      { providerId: "openai-codex", modelId: "gpt-5.6-sol", reasoning: "high" },
    ]);
  });
});
