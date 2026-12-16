import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { DevicesView } from "../src/renderer/client/devices-api";
import {
  DevicesPageView,
  type DevicesActions,
} from "../src/renderer/components/outcomego/settings/devices";
import { I18nProvider } from "../src/renderer/lib/i18n";

const actions: DevicesActions = {
  onRenameNode: () => undefined,
  onRevokeNode: () => undefined,
  onEnableNode: () => undefined,
  onKickClient: () => undefined,
  onRedispatchMismatch: () => undefined,
  onDismissMismatch: () => undefined,
};

const render = (data: DevicesView) =>
  renderToStaticMarkup(
    createElement(I18nProvider, {
      children: createElement(DevicesPageView, { data, actions }),
    })
  );

const center = {
  label: "Home center",
  online: true,
  platform: "server",
  botsRunning: 3,
  capabilities: ["Task queue", "Memory", "Virtual desktop"],
};

const windowsNode = {
  machineId: "win-1",
  label: "Living room Windows",
  platform: "win32",
  shellKind: "powershell",
  appVersion: "0.1.9",
  online: true,
  enabled: true,
  revoked: false,
  capabilities: {
    shell: true,
    files: true,
    browser: true,
    desktopControl: false,
    imessage: false,
    contacts: false,
    chromeImport: false,
  },
  lastSeenAt: new Date().toISOString(),
  currentTask: "Deleting old files from Downloads",
  queuedCount: 0,
  messages: "unavailable" as const,
};

describe("devices page", () => {
  test("shows center, nodes and clients with capability tags and a mismatch banner", () => {
    const html = render({
      center,
      nodes: [windowsNode],
      clients: [
        {
          sessionId: "s1",
          label: "iPhone",
          platform: "ios",
          online: true,
          lastSeenAt: new Date().toISOString(),
          isCurrent: false,
        },
        {
          sessionId: "s2",
          label: "Web (Chrome)",
          platform: "web",
          online: true,
          lastSeenAt: new Date().toISOString(),
          isCurrent: true,
        },
      ],
      mismatches: [
        {
          id: "m1",
          machineId: "win-1",
          machineLabel: "Living room Windows",
          missingCapability: "imessage",
          humanLabel: "Send iMessage",
          alternatives: [{ machineId: "mac-1", label: "Study Mac" }],
          redispatchable: true,
          createdAt: new Date().toISOString(),
        },
      ],
    });
    expect(html).toContain("Home center");
    expect(html).toContain("3 bots running");
    expect(html).toContain("Living room Windows");
    expect(html).toContain("Windows");
    expect(html).toContain("Deleting old files from Downloads");
    expect(html).toContain("PowerShell");
    // Missing capabilities stay visible, greyed and struck through.
    expect(html).toContain('data-capability="imessage" data-capability-available="false"');
    expect(html).toContain("line-through");
    expect(html).toContain('data-capability="shell" data-capability-available="true"');
    expect(html).toContain("Capability mismatch");
    expect(html).toContain("Redispatch to Study Mac");
    expect(html).toContain("Cancel task");
    expect(html).toContain("iPhone");
    expect(html).toContain("This device");
    expect(html).toContain("Rename");
    expect(html).toContain("Kick offline");
    expect(html).not.toContain("卡住");
  });

  test("empty state explains how a computer becomes an execution node", () => {
    const html = render({ center, nodes: [], clients: [], mismatches: [] });
    expect(html).toContain("No execution nodes yet");
    expect(html).toContain("Mac or Windows");
    expect(html).toContain("No interface clients yet.");
  });

  test("offline node is dimmed and shows last activity plus queued work", () => {
    const html = render({
      center,
      nodes: [
        {
          ...windowsNode,
          machineId: "linux-1",
          label: "Balcony Linux",
          platform: "linux",
          shellKind: "bash",
          online: false,
          currentTask: null,
          queuedCount: 2,
          lastSeenAt: new Date(Date.now() - 3 * 86_400_000).toISOString(),
        },
      ],
      clients: [],
      mismatches: [],
    });
    expect(html).toContain("Balcony Linux");
    expect(html).toContain("Offline");
    expect(html).toContain("opacity-55");
    expect(html).toContain("2 task(s) queued");
    expect(html).toContain("Last active");
  });

  test("online with no known task says Online, never Idle", () => {
    const html = render({
      center,
      nodes: [{ ...windowsNode, currentTask: null, queuedCount: 0 }],
      clients: [],
      mismatches: [],
    });
    expect(html).toContain("Online");
    expect(html).not.toContain("Idle");
    expect(html).not.toContain("空闲");
  });

  test("a non-redispatchable mismatch offers cancel only", () => {
    const html = render({
      center,
      nodes: [windowsNode],
      clients: [],
      mismatches: [
        {
          id: "m2",
          machineId: "win-1",
          machineLabel: "Living room Windows",
          missingCapability: "files",
          humanLabel: "Read/write files",
          alternatives: [{ machineId: "mac-1", label: "Study Mac" }],
          redispatchable: false,
          createdAt: new Date().toISOString(),
        },
      ],
    });
    expect(html).toContain("Capability mismatch");
    expect(html).toContain("cannot be redispatched");
    expect(html).not.toContain("Redispatch to");
    expect(html).toContain("Cancel task");
  });

  test("a node that never reported capabilities says so instead of guessing", () => {
    const html = render({
      center,
      nodes: [{ ...windowsNode, platform: null, shellKind: null, capabilities: null }],
      clients: [],
      mismatches: [],
    });
    expect(html).toContain("Capabilities unknown");
    expect(html).toContain("Unknown platform");
  });
});
