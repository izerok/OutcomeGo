import { describe, expect, test } from "bun:test";
import { Schema } from "effect";
import { ChannelKind, type ClientBootstrapView, type SystemVersionView } from "../src/index";
import { parseBotRecipe, stripDisallowedTemplateFields } from "../src/bot-recipe";
import {
  validateSanitizedBotHandoverBundle,
  type BotHandoverAuthorityView,
  type BotOwnershipReconcileRequest,
  type BotOwnershipReconcileResponse,
} from "../src/bot-ownership";
import {
  BOT_ENVIRONMENT_MODES,
  BROWSER_PROFILE_MODES,
  COMPUTER_LIFECYCLE_STATES,
  COMPUTER_ROLES,
  EXTERNAL_SIDE_EFFECT_STATES,
} from "../src/execution-environment";
import {
  validateForwardDelegationOriginChain,
  type ForwardDelegationRequest,
  type OriginChain,
} from "../src/enterprise-collaboration";
import { parseOutcomeWorkflowTemplateV1 } from "../src/workflow-template";
import { COMPUTER_API_PATHS, parseComputerInferenceRequest } from "../src/service-protocol";

describe("enterprise foundation contracts", () => {
  test("ChannelKind adds enterprise_channel while preserving existing kinds", () => {
    const decode = Schema.decodeUnknownSync(ChannelKind);
    for (const kind of [
      "bot_dm",
      "agent_dm",
      "group",
      "external_dm",
      "enterprise_channel",
    ] as const) {
      expect(decode(kind)).toBe(kind);
    }
    expect(() => decode("unknown_kind")).toThrow();
  });

  test("service-protocol exposes runtime drain/wipe paths and optional enterprise fields", () => {
    expect(COMPUTER_API_PATHS.runtimeDrain).toBe("/v1/runtime/drain");
    expect(COMPUTER_API_PATHS.runtimeWipeUserState).toBe("/v1/runtime/wipe-user-state");

    const parsed = parseComputerInferenceRequest({
      kind: "planning",
      instructions: "Plan safely",
      prompt: "Create plan",
      timeoutMs: 10_000,
      model: "hub/default",
      reasoning: "medium",
      enterprisePolicy: {
        spaceMode: "enterprise",
        spaceId: "ent_1",
        modelSourceMode: "hub_managed",
      },
      targetComputerContext: {
        computerId: "comp-1",
        role: "dedicated",
        isolationTier: "sensitive",
        isolationRank: 2,
        browserProfileMode: "isolated",
        controlTokenEpoch: 3,
      },
      retryBudget: {
        retryOwner: "hub",
        attemptNo: 1,
        maxAttempts: 2,
        allowPiInternalRetries: false,
        allowQueueReplay: false,
      },
    });
    expect(parsed.enterprisePolicy?.modelSourceMode).toBe("hub_managed");
    expect(parsed.targetComputerContext?.role).toBe("dedicated");
    expect(parsed.retryBudget?.retryOwner).toBe("hub");
  });

  test("bot-ownership validates sanitized handover bundles and rejects private/model leakage", () => {
    const validBundle = {
      schemaVersion: 1,
      handoverId: "00000000-0000-4000-8000-000000000010",
      botId: "00000000-0000-4000-8000-000000000020",
      enterpriseId: "ent_1",
      targetEpoch: 2,
      bundleSha256: "a".repeat(64),
      profile: {
        name: "Finance Bot",
        title: "Ops",
        description: "Handles approved workflows",
        voice: "",
        icon: "●",
        color: "#4f7cff",
        namedBy: "user",
        notificationsEnabled: true,
        imageGenerationEnabled: false,
        runtimeEngine: "pi",
      },
      businessInstructions: "Follow finance policy",
      savedSkills: [],
      businessMemories: [],
      pausedRoutines: [
        {
          slug: "daily-close",
          name: "Daily close",
          prompt: "Summarize",
          scheduleText: "0 18 * * 1-5",
          scheduleKind: "cron",
          cronExpression: "0 18 * * 1-5",
          timezoneMode: "installation",
          timezone: "UTC",
          enabled: false,
        },
      ],
      uncertainSideEffects: [],
    };
    expect(validateSanitizedBotHandoverBundle(validBundle).botId).toBe(validBundle.botId);

    // Rejects private messages
    expect(() =>
      validateSanitizedBotHandoverBundle({ ...validBundle, messages: [{ content: "secret" }] })
    ).toThrow("forbidden private field: messages");

    // Rejects personal model binding in profile
    expect(() =>
      validateSanitizedBotHandoverBundle({
        ...validBundle,
        profile: { ...validBundle.profile, inferenceModel: "gpt-5" },
      })
    ).toThrow("forbidden field: inferenceModel");

    // Rejects enabled routines
    expect(() =>
      validateSanitizedBotHandoverBundle({
        ...validBundle,
        pausedRoutines: [{ ...validBundle.pausedRoutines[0], enabled: true }],
      })
    ).toThrow("enabled: false");

    // Type-check reconcile & authority contracts
    const req: BotOwnershipReconcileRequest = {
      enterpriseId: "ent_1",
      instanceId: "inst_1",
      bots: [
        {
          botId: validBundle.botId,
          localOwnerUserId: "emp_old",
          localEpoch: 1,
          localLifecycleStatus: "active",
        },
      ],
    };
    const res: BotOwnershipReconcileResponse = {
      authoritative: [
        {
          botId: validBundle.botId,
          ownerUserId: "emp_new",
          ownershipEpoch: 2,
          lifecycleStatus: "active",
          revocationRequired: true,
        },
      ],
      serverTime: "2026-12-15T10:00:00Z",
    };
    const auth: BotHandoverAuthorityView = {
      handoverId: validBundle.handoverId,
      enterpriseId: "ent_1",
      botId: validBundle.botId,
      status: "committed",
      authoritativeOwnerUserId: "emp_new",
      authoritativeEpoch: 2,
      authoritativeLifecycleStatus: "active",
      committedAt: "2026-12-15T10:00:00Z",
      cancelledAt: null,
    };
    expect(req.bots).toHaveLength(1);
    expect(res.authoritative[0]?.ownershipEpoch).toBe(2);
    expect(auth.status).toBe("committed");
  });

  test("execution-environment enums match specification vocabularies", () => {
    expect(COMPUTER_ROLES).toEqual(["default", "dedicated", "ephemeral"]);
    expect(COMPUTER_LIFECYCLE_STATES).toEqual([
      "provisioning",
      "ready",
      "degraded",
      "draining",
      "frozen",
      "revoked",
      "reclaimed",
    ]);
    expect(BROWSER_PROFILE_MODES).toEqual(["shared", "isolated"]);
    expect(BOT_ENVIRONMENT_MODES).toEqual([
      "default_shared",
      "dedicated_isolated",
      "ephemeral_per_task",
      "headless_only",
    ]);
    expect(EXTERNAL_SIDE_EFFECT_STATES).toEqual(["none", "pending_verify", "confirmed"]);
  });

  test("enterprise-collaboration preserves immutable originChain and monotonic scope narrowing", () => {
    const parent: OriginChain = {
      originInitiatorUserId: "emp_alice",
      originOutcomeRef: "ent_1:outcome:100",
      originScopeCeiling: {
        projectId: "proj_1",
        allowedResources: ["doc_a", "doc_b"],
      },
      hopCount: 1,
    };

    const validForward: ForwardDelegationRequest = {
      idempotencyKey: "fwd-1",
      parentDelegationId: "del-1",
      originChain: { ...parent, hopCount: 2, parentDelegationId: "del-1" },
      assigneeUserId: "emp_carol",
      costCenterOrProject: "proj_1",
      purpose: "Review doc_a",
      scope: { projectId: "proj_1", allowedResources: ["doc_a"] },
      expectedDeliverable: "Summary",
      acceptanceCriteria: [{ statement: "Accurate summary", required: true }],
    };
    expect(validateForwardDelegationOriginChain(parent, validForward)).toEqual({ valid: true });

    // Tampering with originInitiatorUserId fails
    const tamperedOrigin = validateForwardDelegationOriginChain(parent, {
      ...validForward,
      originChain: { ...validForward.originChain, originInitiatorUserId: "emp_bob" },
    });
    expect(tamperedOrigin.valid).toBe(false);
    if (!tamperedOrigin.valid) expect(tamperedOrigin.code).toBe("delegation_origin_mismatch");

    // Expanding scope beyond ceiling fails
    const expandedScope = validateForwardDelegationOriginChain(parent, {
      ...validForward,
      scope: { projectId: "proj_1", allowedResources: ["doc_a", "doc_secret"] },
    });
    expect(expandedScope.valid).toBe(false);
    if (!expandedScope.valid) expect(expandedScope.code).toBe("delegation_scope_exceeded");
  });

  test("workflow-template strips disallowed model/budget fields, validates DAG cycles, and preserves BotRecipe compatibility", () => {
    // Legacy personal BotRecipe still parses cleanly
    const personalRecipe = parseBotRecipe({
      profile: { name: "Helper", description: "Helps with personal notes" },
      memory: [{ kind: "profile", content: "Prefers concise lists" }],
      skills: [{ name: "summarize", content: "Summarize carefully." }],
      routines: [],
      plugins: [],
      visibility: "team",
      capabilityHints: ["reasoning"],
    });
    expect(personalRecipe.profile.name).toBe("Helper");
    expect(personalRecipe.capabilityHints).toEqual(["reasoning"]);

    const stripped = stripDisallowedTemplateFields({
      title: "Monthly Close",
      inferenceProvider: "openai",
      inferenceModel: "gpt-5",
      budget: { maxUsd: 50 },
      nested: { approvedBy: "alice", keep: "yes" },
    });
    expect(stripped.strippedFields.sort()).toEqual([
      "budget",
      "inferenceModel",
      "inferenceProvider",
      "nested.approvedBy",
    ]);
    expect(stripped.sanitized).toEqual({
      title: "Monthly Close",
      nested: { keep: "yes" },
    });

    const validWorkflow = {
      schemaVersion: "1",
      templateKind: "outcome_workflow",
      title: "Quarterly Audit",
      summary: "Sanitized quarterly audit workflow",
      inferenceModel: "should-be-ignored",
      budget: { amount: 999 },
      goalTemplate: { objective: "Complete audit", deliverables: ["Report"] },
      criteriaTemplates: [
        {
          ordinal: 1,
          statement: "All checks pass",
          required: true,
          verificationMethod: "human_review",
          evidenceRequired: true,
        },
      ],
      roleSlots: [
        { slotKey: "lead", roleName: "Audit Lead", collaborationMode: "self" },
        {
          slotKey: "reviewer",
          roleName: "Peer Reviewer",
          collaborationMode: "cross_employee_delegation",
        },
      ],
      taskTemplates: [
        {
          planKey: "gather",
          title: "Gather evidence",
          instructions: "Collect approved metrics",
          roleSlotKey: "lead",
          executorType: "agent",
          dependsOn: [],
          covers: [1],
        },
        {
          planKey: "review",
          title: "Peer review",
          instructions: "Verify summary",
          roleSlotKey: "reviewer",
          executorType: "remote_delegation",
          dependsOn: ["gather"],
          covers: [1],
        },
      ],
    };

    const parsedWorkflow = parseOutcomeWorkflowTemplateV1(validWorkflow);
    expect(parsedWorkflow.template.title).toBe("Quarterly Audit");
    expect(parsedWorkflow.ignoredFields.sort()).toEqual(["budget", "inferenceModel"]);

    // Rejects cyclic DAG
    expect(() =>
      parseOutcomeWorkflowTemplateV1({
        ...validWorkflow,
        taskTemplates: [
          { ...validWorkflow.taskTemplates[0], dependsOn: ["review"] },
          { ...validWorkflow.taskTemplates[1], dependsOn: ["gather"] },
        ],
      })
    ).toThrow("cycle");

    // Rejects unknown roleSlotKey
    expect(() =>
      parseOutcomeWorkflowTemplateV1({
        ...validWorkflow,
        taskTemplates: [{ ...validWorkflow.taskTemplates[0], roleSlotKey: "missing" }],
      })
    ).toThrow("unknown roleSlotKey");
  });

  test("ClientBootstrapView and SystemVersionView accept optional enterprise metadata", () => {
    const versionView: SystemVersionView = {
      releaseVersion: "0.2.0",
      apiProtocolVersion: 2,
      minimumClientVersion: "0.2.0",
      maximumClientVersionExclusive: "0.3.0",
      recommendedClientVersion: "0.2.0",
      updateChannel: "stable",
      serverKind: "enterprise_employee_instance",
      instanceCapabilities: ["enterprise_model_lock_v1", "bot_ownership_guard_v1"],
    };
    const bootstrapPatch: Pick<ClientBootstrapView, "spaceContext"> = {
      spaceContext: {
        spaceKind: "enterprise",
        enterpriseId: "ent_1",
        enterpriseName: "Acme Corp",
        serverDisplayUrl: "https://hub.acme.example",
        userDisplayName: "Alice",
        policyState: "active",
        grantedCapabilities: ["space_isolation_v1", "hide_model_settings_v1"],
      },
    };
    expect(versionView.serverKind).toBe("enterprise_employee_instance");
    expect(bootstrapPatch.spaceContext?.spaceKind).toBe("enterprise");
  });
});
