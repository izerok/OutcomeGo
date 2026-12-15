export const WORKSPACE_SPACE_TYPES = ["personal", "enterprise"] as const;
export type WorkspaceSpaceType = (typeof WORKSPACE_SPACE_TYPES)[number];

export const ENTERPRISE_BOT_LIFECYCLE_STATUSES = [
  "active",
  "frozen",
  "handover_pending",
  "transferred",
] as const;
export type EnterpriseBotLifecycleStatus = (typeof ENTERPRISE_BOT_LIFECYCLE_STATUSES)[number];

export const isEnterpriseBotLifecycleStatus = (
  value: unknown
): value is EnterpriseBotLifecycleStatus =>
  typeof value === "string" &&
  (ENTERPRISE_BOT_LIFECYCLE_STATUSES as readonly string[]).includes(value);

export const MEMORY_VISIBILITY_CLASSES = [
  "personal_private",
  "business_approved",
] as const;
export type MemoryVisibilityClass = (typeof MEMORY_VISIBILITY_CLASSES)[number];

export const isMemoryVisibilityClass = (value: unknown): value is MemoryVisibilityClass =>
  typeof value === "string" &&
  (MEMORY_VISIBILITY_CLASSES as readonly string[]).includes(value);

export const BOT_HANDOVER_ERROR_CODES = [
  "authority_unverified",
  "ownership_epoch_stale",
  "bot_frozen",
  "bot_transferred",
  "handover_assignee_invalid",
  "privacy_separation_uncertain",
  "handover_transfer_interrupted",
  "handover_already_completed",
  "external_side_effect_uncertain",
  "source_cleanup_retry_pending",
  "handover_capability_missing",
  "handover_bundle_invalid",
] as const;
export type BotHandoverErrorCode = (typeof BOT_HANDOVER_ERROR_CODES)[number];

export type BotHandoverTriggerType =
  | "scheduled_offboarding"
  | "post_suspension_offboarding";

export interface BotHandoverDirective {
  handoverId: string;
  enterpriseId: string;
  botId: string;
  triggerType: BotHandoverTriggerType;
  sourceOwnerUserId: string;
  targetOwnerUserId: string;
  expectedSourceEpoch: number;
  targetEpoch: number;
  idempotencyKey: string;
}

export interface SanitizedBotHandoverUncertainSideEffect {
  actionId: string;
  actionType: string;
  occurredAt: string;
  externalRef?: string | null;
  status: "uncertain" | "pending_verify";
  summary: string;
}

export interface SanitizedBotHandoverBundle {
  schemaVersion: 1;
  handoverId: string;
  botId: string;
  enterpriseId: string;
  targetEpoch: number;
  bundleSha256: string;
  profile: {
    name: string;
    title: string;
    description: string;
    voice: string;
    icon: string;
    color: string;
    namedBy: string;
    notificationsEnabled: boolean;
    imageGenerationEnabled: boolean;
    runtimeEngine: string;
  };
  businessInstructions: string;
  savedSkills: Array<{
    slug: string;
    name: string;
    description: string;
    body: string;
    frontmatter?: Record<string, unknown>;
  }>;
  businessMemories: Array<{
    tier: "profile" | "log" | "note";
    fact: string;
    logicalId: string;
    importance: number;
    origin: string;
  }>;
  pausedRoutines: Array<{
    slug: string;
    name: string;
    prompt: string;
    scheduleText: string;
    scheduleKind: "cron" | "interval" | "event";
    cronExpression?: string | null;
    intervalSeconds?: number | null;
    timezoneMode: string;
    timezone: string;
    enabled: false;
  }>;
  uncertainSideEffects: SanitizedBotHandoverUncertainSideEffect[];
}

export interface BotHandoverAuthorityView {
  handoverId: string;
  enterpriseId: string;
  botId: string;
  status: "pending" | "committed" | "cancelled" | "failed";
  authoritativeOwnerUserId: string;
  authoritativeEpoch: number;
  authoritativeLifecycleStatus: EnterpriseBotLifecycleStatus;
  committedAt: string | null;
  cancelledAt: string | null;
  reasonCode?: string | null;
}

export interface BotOwnershipLocalState {
  botId: string;
  localOwnerUserId: string | null;
  localEpoch: number;
  localLifecycleStatus: EnterpriseBotLifecycleStatus;
}

export interface BotOwnershipReconcileRequest {
  enterpriseId: string;
  instanceId: string;
  bots: BotOwnershipLocalState[];
}

export interface BotOwnershipAuthoritativeEntry {
  botId: string;
  ownerUserId: string;
  ownershipEpoch: number;
  lifecycleStatus: EnterpriseBotLifecycleStatus;
  revocationRequired: boolean;
  reasonCode?: string | null;
}

export interface BotOwnershipReconcileResponse {
  authoritative: BotOwnershipAuthoritativeEntry[];
  serverTime: string;
}

const FORBIDDEN_HANDOVER_ROOT_KEYS = new Set([
  "conversation",
  "messages",
  "channelMessages",
  "memorySnapshots",
  "pendingMemoryExchanges",
  "processSecrets",
  "credentials",
  "browserProfile",
  "externalMessagingBindings",
  "identityRevisions",
]);

const FORBIDDEN_HANDOVER_PROFILE_KEYS = new Set([
  "inferenceProvider",
  "inferenceModel",
  "inferenceReasoning",
  "draftAllowedRecipients",
  "draftingDisabled",
  "defaultDirectory",
]);

/**
 * Validates that a bot handover bundle contains no forbidden private or model-override fields
 * and that every migrated routine is forced into the paused (`enabled: false`) state.
 */
export const validateSanitizedBotHandoverBundle = (raw: unknown): SanitizedBotHandoverBundle => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Handover bundle must be an object");
  }
  const record = raw as Record<string, unknown>;
  for (const forbiddenKey of FORBIDDEN_HANDOVER_ROOT_KEYS) {
    if (forbiddenKey in record && record[forbiddenKey] !== undefined) {
      throw new Error(`Handover bundle contains forbidden private field: ${forbiddenKey}`);
    }
  }
  if (record.schemaVersion !== 1) {
    throw new Error("Unsupported handover bundle schemaVersion");
  }
  for (const field of ["handoverId", "botId", "enterpriseId", "bundleSha256"] as const) {
    if (typeof record[field] !== "string" || !record[field].trim()) {
      throw new Error(`Handover bundle missing required string field: ${field}`);
    }
  }
  if (!/^[0-9a-f]{64}$/i.test(record.bundleSha256 as string)) {
    throw new Error("Handover bundle bundleSha256 must be a 64-character hex digest");
  }
  if (
    typeof record.targetEpoch !== "number" ||
    !Number.isInteger(record.targetEpoch) ||
    record.targetEpoch < 2
  ) {
    throw new Error("Handover bundle targetEpoch must be an integer >= 2");
  }
  if (!record.profile || typeof record.profile !== "object" || Array.isArray(record.profile)) {
    throw new Error("Handover bundle profile is invalid");
  }
  const profile = record.profile as Record<string, unknown>;
  for (const forbiddenKey of FORBIDDEN_HANDOVER_PROFILE_KEYS) {
    if (forbiddenKey in profile && profile[forbiddenKey] !== undefined) {
      throw new Error(`Handover bundle profile contains forbidden field: ${forbiddenKey}`);
    }
  }
  if (typeof profile.name !== "string" || !profile.name.trim()) {
    throw new Error("Handover bundle profile.name is required");
  }
  if (!Array.isArray(record.pausedRoutines)) {
    throw new Error("Handover bundle pausedRoutines must be an array");
  }
  for (const routine of record.pausedRoutines) {
    if (!routine || typeof routine !== "object" || (routine as Record<string, unknown>).enabled !== false) {
      throw new Error("Handover bundle routines must be paused (enabled: false)");
    }
  }
  if (!Array.isArray(record.savedSkills) || !Array.isArray(record.businessMemories)) {
    throw new Error("Handover bundle skills and memories must be arrays");
  }
  if (!Array.isArray(record.uncertainSideEffects)) {
    throw new Error("Handover bundle uncertainSideEffects must be an array");
  }
  return record as unknown as SanitizedBotHandoverBundle;
};
