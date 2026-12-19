import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import vectorsFixture from "./fixtures/space-partition-vectors.json";
import {
  MANDATORY_ENTERPRISE_CLIENT_CAPABILITIES,
  MANDATORY_ENTERPRISE_INSTANCE_CAPABILITIES,
  canonicalizeSpacePartitionKey,
  enterpriseJoinDeepLink,
  evaluateEnterpriseCompatibility,
  hashSpacePartitionKey,
  normalizeEnterpriseErrorCode,
  parseEnterpriseInviteUrl,
  type SpacePartitionKeyInput,
} from "../src/space-access";
import { outcomeGoCompatibility } from "../src/version-compatibility";

describe("space-access contracts", () => {
  test("matches deterministic cross-language SHA-256 space partition vectors", () => {
    expect(vectorsFixture.schemaVersion).toBe(1);
    for (const vector of vectorsFixture.vectors) {
      const input = vector.input as SpacePartitionKeyInput;
      const canonical = canonicalizeSpacePartitionKey(input);
      expect(canonical).toBe(vector.canonical);
      const digest = hashSpacePartitionKey(input);
      expect(digest).toBe(vector.sha256);
      expect(hashSpacePartitionKey(canonical)).toBe(vector.sha256);
      expect(createHash("sha256").update(canonical, "utf8").digest("hex")).toBe(vector.sha256);
    }
  });

  test("rejects malformed or injection-prone space partition inputs", () => {
    expect(() =>
      canonicalizeSpacePartitionKey({
        spaceKind: "enterprise",
        serverUrl: "https://hub.corp.example",
        enterpriseId: "",
        userId: "u1",
      })
    ).toThrow("enterpriseId");
    expect(() =>
      canonicalizeSpacePartitionKey({
        spaceKind: "enterprise",
        serverUrl: "https://hub.corp.example",
        enterpriseId: "ent|injected",
        userId: "u1",
      })
    ).toThrow("Invalid space partition");
    expect(() =>
      canonicalizeSpacePartitionKey({
        spaceKind: "personal",
        serverUrl: "https://user:pass@home.example",
        userId: "u1",
      })
    ).toThrow("credentials");
    expect(() =>
      canonicalizeSpacePartitionKey({
        spaceKind: "personal",
        serverUrl: "ftp://home.example",
        userId: "u1",
      })
    ).toThrow("scheme");
  });

  test("normalizes Hub 002 uppercase error codes and canonical snake_case codes", () => {
    expect(normalizeEnterpriseErrorCode("SERVER_TYPE_MISMATCH")).toBe("space_kind_mismatch");
    expect(normalizeEnterpriseErrorCode("CLIENT_INCOMPATIBLE_MANDATORY")).toBe(
      "enterprise_capability_missing"
    );
    expect(normalizeEnterpriseErrorCode("INSTANCE_UNASSIGNED")).toBe(
      "employee_instance_unassigned"
    );
    expect(normalizeEnterpriseErrorCode("MEMBER_ACCESS_BLOCKED")).toBe(
      "enterprise_member_blocked"
    );
    expect(normalizeEnterpriseErrorCode("SESSION_REVOKED")).toBe("enterprise_session_revoked");
    expect(normalizeEnterpriseErrorCode("space_kind_mismatch")).toBe("space_kind_mismatch");
    expect(normalizeEnterpriseErrorCode("enterprise_policy_unverified")).toBe(
      "enterprise_policy_unverified"
    );
    expect(normalizeEnterpriseErrorCode("UNKNOWN_CUSTOM_CODE")).toBeNull();
    expect(normalizeEnterpriseErrorCode(null)).toBeNull();
  });

  test("enforces three-party enterprise capability gating while keeping personal compatibility intact", () => {
    // Personal two-party compatibility remains unchanged
    expect(outcomeGoCompatibility("0.1.9", "0.1.9")).toBe("compatible");

    // Client missing hide_model_settings_v1 must be hard-blocked
    const missingModelHide = evaluateEnterpriseCompatibility(
      {
        version: "0.2.0",
        capabilities: [
          "space_isolation_v1",
          "enterprise_disconnect_fail_closed_v1",
          "bot_ownership_guard_v1",
        ],
      },
      {
        version: "0.2.0",
        capabilities: [...MANDATORY_ENTERPRISE_INSTANCE_CAPABILITIES],
      },
      {
        minimumClientVersion: "0.2.0",
        mandatoryClientCapabilities: [...MANDATORY_ENTERPRISE_CLIENT_CAPABILITIES],
      }
    );
    expect(missingModelHide.allowed).toBe(false);
    expect(missingModelHide.verdict).toBe("enterprise-blocked-client-upgrade-required");
    expect(missingModelHide.missingClientCapabilities).toEqual(["hide_model_settings_v1"]);
    expect(missingModelHide.errorCode).toBe("enterprise_capability_missing");

    // Exiting/restricted enterprise requires enterprise_exit_notice_v1
    const exitingBlocked = evaluateEnterpriseCompatibility(
      {
        version: "0.2.0",
        capabilities: [...MANDATORY_ENTERPRISE_CLIENT_CAPABILITIES],
      },
      {
        version: "0.2.0",
        capabilities: [...MANDATORY_ENTERPRISE_INSTANCE_CAPABILITIES],
      },
      {
        policyState: "exiting",
      }
    );
    expect(exitingBlocked.allowed).toBe(false);
    expect(exitingBlocked.missingClientCapabilities).toContain("enterprise_exit_notice_v1");

    // Instance missing enterprise_model_lock_v1 must be blocked
    const instanceBlocked = evaluateEnterpriseCompatibility(
      {
        version: "0.2.0",
        capabilities: [...MANDATORY_ENTERPRISE_CLIENT_CAPABILITIES],
      },
      {
        version: "0.2.0",
        capabilities: ["enterprise_disconnect_fail_closed_v1", "bot_ownership_guard_v1"],
      },
      {}
    );
    expect(instanceBlocked.allowed).toBe(false);
    expect(instanceBlocked.verdict).toBe("enterprise-blocked-instance-upgrade-required");
    expect(instanceBlocked.missingInstanceCapabilities).toEqual(["enterprise_model_lock_v1"]);

    // Compatible with intersection capabilities when Hub does not advertise new optional capability
    const degraded = evaluateEnterpriseCompatibility(
      {
        version: "0.2.0",
        capabilities: [...MANDATORY_ENTERPRISE_CLIENT_CAPABILITIES, "multi_computer_routing"],
      },
      {
        version: "0.2.0",
        capabilities: [...MANDATORY_ENTERPRISE_INSTANCE_CAPABILITIES, "multi_computer_routing"],
      },
      {
        optionalCapabilities: [],
      }
    );
    expect(degraded.allowed).toBe(true);
    expect(degraded.verdict).toBe("compatible-degraded");
    expect(degraded.effectiveCapabilities).not.toContain("multi_computer_routing");

    // Full match + recommended version
    const recommended = evaluateEnterpriseCompatibility(
      {
        version: "0.2.0",
        capabilities: [...MANDATORY_ENTERPRISE_CLIENT_CAPABILITIES],
      },
      {
        version: "0.2.0",
        capabilities: [...MANDATORY_ENTERPRISE_INSTANCE_CAPABILITIES],
      },
      {
        minimumClientVersion: "0.2.0",
        recommendedClientVersion: "0.2.1",
      }
    );
    expect(recommended.allowed).toBe(true);
    expect(recommended.verdict).toBe("update-recommended");
    expect(recommended.recommendedClientVersion).toBe("0.2.1");
  });

  test("parses and validates enterprise invite deep links and web links", () => {
    const built = enterpriseJoinDeepLink({
      hubUrl: "https://Hub.Corp.Example:443/ignored",
      inviteToken: "inv_12345",
      expectedEnterpriseName: "Acme Corp",
    });
    expect(built).toBe(
      "outcomego://app/v1/enterprise/join?hub=https%3A%2F%2Fhub.corp.example&invite=inv_12345&enterpriseName=Acme+Corp"
    );

    expect(parseEnterpriseInviteUrl(built)).toEqual({
      hubUrl: "https://hub.corp.example",
      inviteToken: "inv_12345",
      expectedEnterpriseName: "Acme Corp",
      source: "deep_link",
    });

    expect(
      parseEnterpriseInviteUrl("https://hub.corp.example/enterprise/join?invite=tok_9")
    ).toEqual({
      hubUrl: "https://hub.corp.example",
      inviteToken: "tok_9",
      source: "web_link",
    });

    // Rejects embedded credentials, invalid schemes, duplicate params, and unknown params
    expect(
      parseEnterpriseInviteUrl("outcomego://app/v1/enterprise/join?hub=javascript:alert(1)")
    ).toBeNull();
    expect(
      parseEnterpriseInviteUrl("outcomego://app/v1/enterprise/join?hub=https://a:b@hub.corp.example")
    ).toBeNull();
    expect(
      parseEnterpriseInviteUrl(
        "outcomego://app/v1/enterprise/join?hub=https://a.example&hub=https://b.example"
      )
    ).toBeNull();
    expect(
      parseEnterpriseInviteUrl(
        "outcomego://app/v1/enterprise/join?hub=https://a.example&extra=1"
      )
    ).toBeNull();
  });
});
