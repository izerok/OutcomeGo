import { describe, expect, test } from "bun:test";
import type { CloudComputerTelemetryItem, EnterpriseComputerImageUpdateItem } from "@outcomego/contracts";
import {
  createExecutionEnvironmentClient,
  createJsonTransport,
  createOutcomeGoClient,
} from "@outcomego/client-core";
import {
  getEnterpriseImageUpgradeUiState,
  resolveCloudComputerOsPresentation,
} from "../src/renderer/components/outcomego/settings/cloud-computers";

describe("017.5.1 Cloud computers client & enterprise self-upgrade UI (AC-2 & AC-3)", () => {
  test("client-core scrubs leaked sensitive fields from enterprise image update responses", async () => {
    const requests: Array<{ url: string; method: string; body?: string }> = [];
    const transport = createJsonTransport({
      baseUrl: "https://hub.example.test",
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        requests.push({
          url: String(url),
          method: init?.method ?? "GET",
          body: typeof init?.body === "string" ? init.body : undefined,
        });
        if (String(url).endsWith("/api/v1/me/computers/image-updates")) {
          return new Response(
            JSON.stringify({
              items: [
                {
                  bindingId: "bind-dev-1",
                  computerId: "cmp-dev-1",
                  computerLabel: "Dev Computer",
                  isolationLevel: "STANDARD",
                  imageProfileId: "prof-dev",
                  imageProfileName: "研发专用云电脑",
                  currentImageVersion: "1.0.0",
                  targetImageVersionId: "ver-110",
                  targetImageVersion: "1.1.0",
                  releaseNotes: "Upgraded Node 22 & ripgrep",
                  updatePolicy: "USER_OPT_IN",
                  updateAvailable: true,
                  canSelfUpgrade: true,
                  upgradeStatus: "IDLE",
                  endpointUrl: "http://172.20.0.15:8790",
                  registrySecret: "should-never-leak",
                  hostPath: "/srv/outcomego/data/secret",
                },
                {
                  bindingId: "bind-fin-1",
                  computerId: "cmp-fin-1",
                  computerLabel: "Finance Computer",
                  isolationLevel: "HIGH_ISOLATION",
                  imageProfileId: "prof-fin",
                  imageProfileName: "财务高隔离云电脑",
                  currentImageVersion: "1.0.0",
                  targetImageVersionId: "ver-110-fin",
                  targetImageVersion: "1.1.0",
                  releaseNotes: "Tax plugin update",
                  updatePolicy: "ADMIN_ONLY",
                  updateAvailable: true,
                  canSelfUpgrade: true,
                  upgradeStatus: "IDLE",
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        }
        if (String(url).includes("/api/execution-environments/cmp-2?reassignToDefault=true")) {
          return new Response(
            JSON.stringify({ deleted: true, computerId: "cmp-2", reassignedBotCount: 2 }),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        }
        return new Response(
          JSON.stringify({
            bindingId: "bind-dev-1",
            computerId: "cmp-dev-1",
            upgraded: true,
            rolledBack: false,
            status: "READY",
            currentImageVersion: "1.1.0",
            previousImageVersion: "1.0.0",
            controlTokenEpoch: 2,
            message: "Upgraded cleanly",
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }) as typeof fetch,
    });

    const client = createExecutionEnvironmentClient(transport);
    const updates = await client.listEnterpriseComputerImageUpdates();
    expect(updates.items).toHaveLength(2);
    expect(JSON.stringify(updates)).not.toContain("172.20.0.15");
    expect(JSON.stringify(updates)).not.toContain("should-never-leak");
    expect(JSON.stringify(updates)).not.toContain("/srv/outcomego");

    // ADMIN_ONLY must never allow self-upgrade even if upstream flag was mis-set.
    expect(updates.items[0]!.canSelfUpgrade).toBe(true);
    expect(updates.items[1]!.canSelfUpgrade).toBe(false);

    const upgraded = await client.triggerEnterpriseComputerImageUpgrade("bind-dev-1", {
      targetVersionId: "ver-110",
    });
    expect(upgraded.upgraded).toBe(true);
    expect(upgraded.currentImageVersion).toBe("1.1.0");

    const deleted = await client.deletePersonalComputer("cmp-2", { reassignToDefault: true });
    expect(deleted.reassignedBotCount).toBe(2);
    expect(requests.some((r) => r.url.endsWith("/api/execution-environments/cmp-2?reassignToDefault=true"))).toBe(true);
  });

  test("AC-3: enterprise image UI shows self-upgrade for USER_OPT_IN and hides it for ADMIN_ONLY", () => {
    const devItem: EnterpriseComputerImageUpdateItem = {
      bindingId: "bind-dev",
      computerId: "cmp-dev",
      computerLabel: "Dev Box",
      isolationLevel: "STANDARD",
      imageProfileId: "prof-dev",
      imageProfileName: "研发专用云电脑",
      currentImageVersion: "1.0.0",
      targetImageVersionId: "ver-110",
      targetImageVersion: "1.1.0",
      releaseNotes: "Added Go 1.24",
      updatePolicy: "USER_OPT_IN",
      updateAvailable: true,
      canSelfUpgrade: true,
      mandatoryUpgrade: false,
      upgradeStatus: "IDLE",
      lastUpgradeMessage: null,
    };

    const financeItem: EnterpriseComputerImageUpdateItem = {
      ...devItem,
      bindingId: "bind-fin",
      computerId: "cmp-fin",
      imageProfileName: "财务专用云电脑",
      isolationLevel: "HIGH_ISOLATION",
      updatePolicy: "ADMIN_ONLY",
      canSelfUpgrade: false,
    };

    const devUi = getEnterpriseImageUpgradeUiState(devItem);
    expect(devUi.versionLabel).toBe("研发专用云电脑 · v1.0.0");
    expect(devUi.canSelfUpgrade).toBe(true);
    expect(devUi.showUpgradeBanner).toBe(true);

    const financeUi = getEnterpriseImageUpgradeUiState(financeItem);
    expect(financeUi.versionLabel).toBe("财务专用云电脑 · v1.0.0");
    expect(financeUi.canSelfUpgrade).toBe(false);
    expect(financeUi.showUpgradeBanner).toBe(false);

    const rolledBackUi = getEnterpriseImageUpgradeUiState({
      ...devItem,
      upgradeStatus: "ROLLED_BACK",
    });
    expect(rolledBackUi.statusLabel).toBe("Upgrade failed and rolled back safely");
  });

  test("resolves monitor card OS display from telemetry, capabilities, and Linux desktop fallback", () => {
    const telemetry: CloudComputerTelemetryItem = {
      computerId: "cmp-1",
      reachable: true,
      os: {
        platform: "linux",
        name: "Debian GNU/Linux 12 (bookworm)",
        family: "debian",
        arch: "x64",
      },
      resources: {
        cpuPercent: 18.4,
        memoryPercent: 42.1,
        memoryUsedBytes: 3 * 1024 ** 3,
        memoryTotalBytes: 8 * 1024 ** 3,
        diskPercent: 31.5,
        diskUsedBytes: 15 * 1024 ** 3,
        diskTotalBytes: 50 * 1024 ** 3,
        sampledAt: "2026-12-16T00:00:00.000Z",
      },
      source: "computer",
    };

    expect(resolveCloudComputerOsPresentation({ capabilities: {} }, telemetry)).toEqual({
      name: "Debian GNU/Linux 12 (bookworm)",
      family: "debian",
      archLabel: "x86_64",
    });

    expect(
      resolveCloudComputerOsPresentation({ capabilities: { os: "Ubuntu 24.04 LTS", arch: "arm64" } }, null)
    ).toEqual({
      name: "Ubuntu 24.04 LTS",
      family: "ubuntu",
      archLabel: "ARM64",
    });

    expect(
      resolveCloudComputerOsPresentation({ capabilities: { graphical: true, fileManager: "thunar" } }, null)
    ).toEqual({
      name: "Linux Desktop",
      family: "linux",
      archLabel: null,
    });
  });

  test("client-core scopes browser-network, firewall policy, and display requests to computerId", async () => {
    const requestedUrls: string[] = [];
    const client = createOutcomeGoClient({
      baseUrl: "https://server.example.test",
      fetch: (async (url: string | URL | Request) => {
        requestedUrls.push(String(url));
        return new Response(JSON.stringify({}), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch,
    });

    await client.browserNetwork("cmp-a");
    await client.computerNetworkPolicy("cmp-b");
    await client.computerDisplay("cmp-c");
    await client.browserNetwork();

    expect(requestedUrls).toEqual([
      "https://server.example.test/api/v0/server-settings/browser-network?computerId=cmp-a",
      "https://server.example.test/api/v0/server-settings/computer-network-policy?computerId=cmp-b",
      "https://server.example.test/api/v0/server-settings/computer-display?computerId=cmp-c",
      "https://server.example.test/api/v0/server-settings/browser-network",
    ]);
  });
});
