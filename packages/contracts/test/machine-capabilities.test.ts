import { describe, expect, test } from "bun:test";
import {
  MACHINE_CAPABILITY_KEYS,
  findSensitivePayloadKey,
  parseMachineCapabilities,
  parseMachineReport,
  redactSensitivePayload,
  requiredCapabilityForBridgePath,
  requiredCapabilityForTool,
} from "../src/machine-capabilities";
import { notificationPresenceLifetime } from "../src/notification-presence";

const winReport = {
  platform: "win32",
  shellKind: "powershell",
  appVersion: "0.1.9",
  capabilities: {
    shell: true,
    files: true,
    browser: true,
    desktopControl: false,
    imessage: false,
    contacts: false,
    chromeImport: false,
  },
};

describe("machine capability report", () => {
  test("parses a full report with exactly the seven keys", () => {
    const report = parseMachineReport(winReport);
    expect(report?.platform).toBe("win32");
    expect(report?.shellKind).toBe("powershell");
    expect(Object.keys(report!.capabilities).sort()).toEqual([...MACHINE_CAPABILITY_KEYS].sort());
    expect(report?.capabilities.imessage).toBe(false);
  });

  test("rejects absent or malformed reports so old nodes stay unknown", () => {
    expect(parseMachineReport(undefined)).toBeNull();
    expect(parseMachineReport({ platform: "win32" })).toBeNull();
    expect(parseMachineReport({ capabilities: { shell: true } })).toBeNull();
    expect(parseMachineCapabilities(null)).toBeNull();
    expect(parseMachineCapabilities("win32")).toBeNull();
  });

  test("a non-darwin report claiming macOS-only capabilities is clamped", () => {
    const report = parseMachineReport({
      ...winReport,
      capabilities: {
        ...winReport.capabilities,
        imessage: true,
        contacts: true,
        chromeImport: true,
      },
    });
    expect(report?.capabilities.imessage).toBe(false);
    expect(report?.capabilities.contacts).toBe(false);
    expect(report?.capabilities.chromeImport).toBe(false);
    expect(report?.capabilities.shell).toBe(true);
    const mac = parseMachineReport({
      platform: "darwin",
      shellKind: "zsh",
      appVersion: "0.1.9",
      capabilities: { ...winReport.capabilities, imessage: true, contacts: true, chromeImport: true },
    });
    expect(mac?.capabilities.imessage).toBe(true);
    expect(mac?.capabilities.chromeImport).toBe(true);
  });

  test("missing capability keys count as absent, not unknown", () => {
    const capabilities = parseMachineCapabilities({ shell: true });
    expect(capabilities?.shell).toBe(true);
    expect(capabilities?.imessage).toBe(false);
  });
});

describe("required capability mapping", () => {
  test("bridge paths map to shell/files and tool decides capabilities path", () => {
    expect(requiredCapabilityForBridgePath("/v1/shell")).toBe("shell");
    expect(requiredCapabilityForBridgePath("/v1/await-shell")).toBe("shell");
    expect(requiredCapabilityForBridgePath("/v1/read")).toBe("files");
    expect(requiredCapabilityForBridgePath("/v1/file-transfer/abc")).toBe("files");
    expect(requiredCapabilityForBridgePath("/v1/capabilities", { tool: "SendIMessage" })).toBe(
      "imessage"
    );
    expect(requiredCapabilityForBridgePath("/v1/capabilities", { tool: "FindContacts" })).toBe(
      "contacts"
    );
    expect(
      requiredCapabilityForBridgePath("/v1/capabilities", { tool: "RequestCookieOriginApproval" })
    ).toBe("chromeImport");
    expect(requiredCapabilityForBridgePath("/v1/machines")).toBeNull();
  });

  test("tools map to capabilities", () => {
    expect(requiredCapabilityForTool("FindContacts")).toBe("contacts");
    expect(requiredCapabilityForTool("ChatItems")).toBe("imessage");
    expect(requiredCapabilityForTool("SendIMessageWithAttachments")).toBe("imessage");
    expect(requiredCapabilityForTool("SomethingElse")).toBeNull();
    expect(requiredCapabilityForTool(undefined)).toBeNull();
  });
});

describe("payload redaction", () => {
  test("masks credential-shaped fields at any depth, keeps the rest", () => {
    const redacted = redactSensitivePayload({
      command: "echo hi",
      token: "abc",
      nested: { apiKey: "k", password: "p", list: [{ authorization: "Bearer x", keep: 1 }] },
    }) as Record<string, any>;
    expect(redacted.command).toBe("echo hi");
    expect(redacted.token).toBe("[redacted]");
    expect(redacted.nested.apiKey).toBe("[redacted]");
    expect(redacted.nested.password).toBe("[redacted]");
    expect(redacted.nested.list[0].authorization).toBe("[redacted]");
    expect(redacted.nested.list[0].keep).toBe(1);
  });
});

describe("sensitive payload keys", () => {
  test("finds credential-shaped keys at any depth, ignores the rest", () => {
    expect(findSensitivePayloadKey({ command: "echo hi", path: "/tmp/x" })).toBeNull();
    expect(findSensitivePayloadKey({ arguments: { text: "hi", token: "t" } })).toBe("token");
    expect(findSensitivePayloadKey({ list: [{ nested: { apiKey: "k" } }] })).toBe("apiKey");
    expect(findSensitivePayloadKey("text")).toBeNull();
    expect(findSensitivePayloadKey(null)).toBeNull();
  });
});

describe("web presence lifetime", () => {
  test("web lease follows idleSeconds like desktop, full TTL at idle 0", () => {
    const base = {
      clientId: crypto.randomUUID(),
      sequence: 1,
      platform: "web" as const,
      active: true,
    };
    expect(notificationPresenceLifetime({ ...base, idleSeconds: 0 })).toBe(60_000);
    expect(notificationPresenceLifetime({ ...base, idleSeconds: 270 })).toBe(30_000);
    expect(notificationPresenceLifetime({ ...base, active: false, idleSeconds: 0 })).toBe(0);
  });
});
