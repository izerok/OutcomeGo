import { describe, expect, test } from "bun:test";
import { MANDATORY_ENTERPRISE_INSTANCE_CAPABILITIES } from "@outcomego/contracts";
import { OUTCOMEGO_API_PROTOCOL_VERSION, systemVersion } from "../src/system-version";

describe("system version metadata", () => {
  test("allows compatible patch clients in the same release line by default", () => {
    expect(systemVersion({ OUTCOMEGO_VERSION: "1.4.2" })).toEqual({
      releaseVersion: "1.4.2",
      apiProtocolVersion: OUTCOMEGO_API_PROTOCOL_VERSION,
      minimumClientVersion: "1.4.0-0",
      maximumClientVersionExclusive: "1.5.0-0",
      recommendedClientVersion: "1.4.2",
      updateChannel: "stable",
      serverKind: "personal",
      instanceCapabilities: [],
    });
  });

  test("declares enterprise employee instance kind and mandatory instance capabilities", () => {
    const view = systemVersion({
      OUTCOMEGO_VERSION: "1.4.2",
      OUTCOMEGO_SERVER_KIND: "enterprise_employee_instance",
    });
    expect(view.serverKind).toBe("enterprise_employee_instance");
    expect(view.instanceCapabilities).toEqual([...MANDATORY_ENTERPRISE_INSTANCE_CAPABILITIES]);
  });

  test("a prerelease server accepts clients of its own prerelease line", () => {
    const view = systemVersion({ OUTCOMEGO_VERSION: "0.1.0-beta.1" });
    expect(view.minimumClientVersion).toBe("0.1.0-0");
    expect(view.maximumClientVersionExclusive).toBe("0.2.0-0");
    expect(view.recommendedClientVersion).toBe("0.1.0-beta.1");
  });

  test("accepts explicit compatibility boundaries and rejects malformed values", () => {
    expect(
      systemVersion({
        OUTCOMEGO_VERSION: "2.0.0",
        OUTCOMEGO_MIN_CLIENT_VERSION: "1.9.0",
        OUTCOMEGO_MAX_CLIENT_VERSION_EXCLUSIVE: "2.1.0",
        OUTCOMEGO_RECOMMENDED_CLIENT_VERSION: "2.0.0",
        OUTCOMEGO_UPDATE_CHANNEL: "beta",
      })
    ).toMatchObject({
      minimumClientVersion: "1.9.0",
      maximumClientVersionExclusive: "2.1.0",
      recommendedClientVersion: "2.0.0",
      updateChannel: "beta",
      serverKind: "personal",
    });
    expect(systemVersion({ OUTCOMEGO_VERSION: "latest" }).releaseVersion).toBe("0.0.0");
  });
});
