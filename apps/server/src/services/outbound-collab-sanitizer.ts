import {
  ApiError,
  type DelegationAuthorizedEvidenceRef,
  type DelegationDeliveryPayload,
  type MinimalHandoverManifestPayload,
} from "@outcomego/contracts";
import type { Prisma, PrismaClient } from "@outcomego/db";

export interface PendingVerificationItem {
  itemId: string;
  summary: string;
  occurredAt: string;
}

export interface SanitizedDelegationDeliveryPayload extends DelegationDeliveryPayload {
  evidenceRestricted: boolean;
  pendingVerificationItems: PendingVerificationItem[];
}

const ALLOWED_DELIVERY_TOP_LEVEL_KEYS = new Set([
  "delegationId",
  "deliveryVersion",
  "summaryText",
  "authorizedEvidenceRefs",
  "evidenceRestricted",
  "uncoveredGaps",
  "pendingVerificationItems",
  "progressMilestone",
  "needsVerification",
]);

const ALLOWED_EVIDENCE_REF_KEYS = new Set([
  "evidenceId",
  "title",
  "summary",
  "contentHash",
  "sourceType",
]);

const FORBIDDEN_KEY_FRAGMENTS = [
  "privatechat",
  "privatemessage",
  "conversationmessage",
  "dmhistory",
  "botdm",
  "memoryfact",
  "privatememory",
  "personalmemory",
  "personalnote",
  "transcript",
  "secret",
  "credential",
  "password",
  "apikey",
  "accesstoken",
  "refreshtoken",
  "sessiontoken",
  "cookie",
  "bitwarden",
  "privatekey",
  "authstate",
  "browserstorage",
  "rawfile",
  "rawattachment",
  "rawcontent",
  "filebytes",
  "bytesbase64",
  "localpath",
  "filepath",
  "diskpath",
  "sourcepath",
  "workspacepath",
  "reasoning",
  "thinking",
  "thoughtprocess",
  "chainofthought",
  "cot",
  "rawprompt",
  "systemprompt",
  "modelname",
  "inferencemodel",
  "inferenceprovider",
  "modelpricing",
  "unitprice",
  "budget",
] as const;

const FORBIDDEN_EVIDENCE_SOURCE_TYPES = new Set([
  "bot_dm",
  "private_chat",
  "personal_private",
  "memory_fact",
  "private_memory",
  "process_secret",
  "bitwarden",
  "credential",
  "raw_file",
  "local_file",
  "browser_cookie",
  "chain_of_thought",
]);

const FORBIDDEN_CONTENT_PATTERNS: Array<{ label: string; pattern: RegExp }> = [
  {
    label: "private_key_material",
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i,
  },
  {
    label: "api_secret_token",
    pattern: /\b(?:sk-[a-zA-Z0-9_-]{16,}|ghp_[a-zA-Z0-9]{20,}|AKIA[0-9A-Z]{16})\b/,
  },
  {
    label: "bearer_credential",
    pattern: /\bBearer\s+[A-Za-z0-9._-]{20,}\b/i,
  },
  {
    label: "inline_password_credential",
    pattern: /\b(?:password|passwd|api_key|secret_key|private_token)\s*[:=]\s*["']?[^\s"',;]{4,}/i,
  },
  {
    label: "local_filesystem_path",
    pattern: /(?:file:\/\/\/|(?:^|[\s("'])(?:\/Users\/|\/home\/|\/Volumes\/|\/workspace\/bots\/|\/agent-data\/|[A-Za-z]:\\Users\\))/i,
  },
  {
    label: "model_chain_of_thought",
    pattern: /<(?:think|thinking|reasoning|chain_of_thought)>|\[chain-of-thought\]/i,
  },
  {
    label: "private_context_marker",
    pattern: /\b(?:bot_dm|personal_private|process_secret|bitwarden_vault)\b/i,
  },
];

const normalizeKey = (key: string): string => key.replace(/[^a-zA-Z0-9]/g, "").toLowerCase();

const findForbiddenKey = (value: unknown, path = ""): string | null => {
  if (!value || typeof value !== "object") return null;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const hit = findForbiddenKey(value[i], `${path}[${i}]`);
      if (hit) return hit;
    }
    return null;
  }
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    const norm = normalizeKey(key);
    for (const fragment of FORBIDDEN_KEY_FRAGMENTS) {
      if (norm === fragment || norm.includes(fragment)) {
        return path ? `${path}.${key}` : key;
      }
    }
    const nestedHit = findForbiddenKey(nested, path ? `${path}.${key}` : key);
    if (nestedHit) return nestedHit;
  }
  return null;
};

export const assertSafeOutboundText = (text: string, fieldName: string): string => {
  for (const { label, pattern } of FORBIDDEN_CONTENT_PATTERNS) {
    if (pattern.test(text)) {
      throw new ApiError(
        400,
        "outbound_privacy_violation",
        `Outbound collaboration field "${fieldName}" contains forbidden private or sensitive content (${label})`,
        { field: fieldName, reason: label }
      );
    }
  }
  return text;
};

const sanitizeAuthorizedEvidenceRef = (
  raw: unknown,
  index: number
): DelegationAuthorizedEvidenceRef => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ApiError(
      400,
      "outbound_privacy_violation",
      `authorizedEvidenceRefs[${index}] must be an object`
    );
  }
  const record = raw as Record<string, unknown>;
  const forbiddenKey = findForbiddenKey(record, `authorizedEvidenceRefs[${index}]`);
  if (forbiddenKey) {
    throw new ApiError(
      400,
      "outbound_privacy_violation",
      `Forbidden private field "${forbiddenKey}" cannot be included in outbound evidence references`,
      { field: forbiddenKey }
    );
  }
  for (const key of Object.keys(record)) {
    if (!ALLOWED_EVIDENCE_REF_KEYS.has(key)) {
      throw new ApiError(
        400,
        "outbound_privacy_violation",
        `Disallowed field "authorizedEvidenceRefs[${index}].${key}" is not on the outbound allow-list`,
        { field: `authorizedEvidenceRefs[${index}].${key}` }
      );
    }
  }

  const evidenceId = typeof record.evidenceId === "string" ? record.evidenceId.trim() : "";
  const title = typeof record.title === "string" ? record.title.trim() : "";
  const summary = typeof record.summary === "string" ? record.summary.trim() : "";
  const contentHash = typeof record.contentHash === "string" ? record.contentHash.trim() : "";
  const sourceType = typeof record.sourceType === "string" ? record.sourceType.trim() : "";

  if (!evidenceId || !title || !contentHash || !sourceType) {
    throw new ApiError(
      400,
      "invalid_request",
      `authorizedEvidenceRefs[${index}] requires evidenceId, title, contentHash, and sourceType`
    );
  }

  if (FORBIDDEN_EVIDENCE_SOURCE_TYPES.has(sourceType.toLowerCase())) {
    throw new ApiError(
      400,
      "outbound_privacy_violation",
      `Evidence sourceType "${sourceType}" is forbidden in cross-employee collaboration`,
      { field: `authorizedEvidenceRefs[${index}].sourceType`, sourceType }
    );
  }

  assertSafeOutboundText(evidenceId, `authorizedEvidenceRefs[${index}].evidenceId`);
  assertSafeOutboundText(title, `authorizedEvidenceRefs[${index}].title`);
  assertSafeOutboundText(summary, `authorizedEvidenceRefs[${index}].summary`);

  return {
    evidenceId,
    title: title.slice(0, 300),
    summary: summary.slice(0, 2000),
    contentHash: contentHash.slice(0, 128),
    sourceType: sourceType.slice(0, 80),
  };
};

const sanitizePendingVerificationItem = (
  raw: unknown,
  index: number
): PendingVerificationItem => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ApiError(
      400,
      "invalid_request",
      `pendingVerificationItems[${index}] must be an object`
    );
  }
  const record = raw as Record<string, unknown>;
  const forbiddenKey = findForbiddenKey(record, `pendingVerificationItems[${index}]`);
  if (forbiddenKey) {
    throw new ApiError(
      400,
      "outbound_privacy_violation",
      `Forbidden private field "${forbiddenKey}" in pendingVerificationItems`,
      { field: forbiddenKey }
    );
  }
  const itemId = typeof record.itemId === "string" ? record.itemId.trim() : "";
  const summary = typeof record.summary === "string" ? record.summary.trim() : "";
  const occurredAt =
    typeof record.occurredAt === "string" && Number.isFinite(Date.parse(record.occurredAt))
      ? new Date(record.occurredAt).toISOString()
      : new Date().toISOString();
  if (!itemId || !summary) {
    throw new ApiError(
      400,
      "invalid_request",
      `pendingVerificationItems[${index}] requires itemId and summary`
    );
  }
  assertSafeOutboundText(summary, `pendingVerificationItems[${index}].summary`);
  return { itemId: itemId.slice(0, 128), summary: summary.slice(0, 1000), occurredAt };
};

/**
 * Strict allow-list outbound sanitizer for cross-employee delegation deliveries.
 * Only permits: `summaryText`, `authorizedEvidenceRefs`, `evidenceRestricted`,
 * `uncoveredGaps`, `pendingVerificationItems` (plus protocol envelope fields
 * `delegationId`, `deliveryVersion`, `progressMilestone`, `needsVerification`).
 * Rejects private chats, personal memory, credentials, raw files, local paths, and CoT.
 */
export const sanitizeDelegationDeliveryPayload = (
  raw: unknown,
  defaults?: { delegationId?: string; deliveryVersion?: number }
): SanitizedDelegationDeliveryPayload => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ApiError(400, "invalid_request", "Delivery payload must be a JSON object");
  }
  const record = raw as Record<string, unknown>;

  const forbiddenKey = findForbiddenKey(record);
  if (forbiddenKey) {
    throw new ApiError(
      400,
      "outbound_privacy_violation",
      `Outbound delivery rejected: forbidden private field "${forbiddenKey}" detected`,
      { field: forbiddenKey }
    );
  }

  for (const key of Object.keys(record)) {
    if (!ALLOWED_DELIVERY_TOP_LEVEL_KEYS.has(key)) {
      throw new ApiError(
        400,
        "outbound_privacy_violation",
        `Outbound delivery rejected: field "${key}" is not on the strict allow-list`,
        { field: key }
      );
    }
  }

  const summaryText = typeof record.summaryText === "string" ? record.summaryText.trim() : "";
  if (!summaryText) {
    throw new ApiError(400, "invalid_request", "summaryText is required for delegation delivery");
  }
  assertSafeOutboundText(summaryText, "summaryText");

  const evidenceRestricted = record.evidenceRestricted === true;
  const rawEvidence = record.authorizedEvidenceRefs ?? [];
  if (!Array.isArray(rawEvidence)) {
    throw new ApiError(400, "invalid_request", "authorizedEvidenceRefs must be an array");
  }
  const authorizedEvidenceRefs = evidenceRestricted
    ? []
    : rawEvidence.map((item, idx) => sanitizeAuthorizedEvidenceRef(item, idx));

  const rawGaps = record.uncoveredGaps ?? [];
  if (!Array.isArray(rawGaps)) {
    throw new ApiError(400, "invalid_request", "uncoveredGaps must be an array");
  }
  const uncoveredGaps = rawGaps.map((gap, idx) => {
    if (typeof gap !== "string" || !gap.trim()) {
      throw new ApiError(400, "invalid_request", `uncoveredGaps[${idx}] must be a non-empty string`);
    }
    const trimmed = gap.trim();
    assertSafeOutboundText(trimmed, `uncoveredGaps[${idx}]`);
    return trimmed.slice(0, 1000);
  });

  const rawPending = record.pendingVerificationItems ?? [];
  if (!Array.isArray(rawPending)) {
    throw new ApiError(400, "invalid_request", "pendingVerificationItems must be an array");
  }
  const pendingVerificationItems = rawPending.map((item, idx) =>
    sanitizePendingVerificationItem(item, idx)
  );

  let progressMilestone: string | null | undefined = undefined;
  if (record.progressMilestone !== undefined) {
    if (record.progressMilestone === null) {
      progressMilestone = null;
    } else if (typeof record.progressMilestone === "string") {
      const trimmed = record.progressMilestone.trim();
      if (trimmed) assertSafeOutboundText(trimmed, "progressMilestone");
      progressMilestone = trimmed || null;
    } else {
      throw new ApiError(400, "invalid_request", "progressMilestone must be a string or null");
    }
  }

  const delegationId =
    typeof record.delegationId === "string" && record.delegationId.trim()
      ? record.delegationId.trim()
      : defaults?.delegationId ?? "";

  const deliveryVersion =
    typeof record.deliveryVersion === "number" &&
    Number.isInteger(record.deliveryVersion) &&
    record.deliveryVersion > 0
      ? record.deliveryVersion
      : defaults?.deliveryVersion ?? 1;

  const needsVerification =
    record.needsVerification === true || pendingVerificationItems.length > 0;

  return {
    delegationId,
    deliveryVersion,
    summaryText: summaryText.slice(0, 12_000),
    authorizedEvidenceRefs,
    evidenceRestricted,
    uncoveredGaps,
    pendingVerificationItems,
    ...(progressMilestone !== undefined ? { progressMilestone } : {}),
    needsVerification,
  };
};

/**
 * Verifies referenced local evidence records do not originate from private chat,
 * personal memory, or unapproved local file sources.
 */
export const assertLocalEvidenceRefsSafe = async (
  db: PrismaClient | Prisma.TransactionClient,
  refs: readonly DelegationAuthorizedEvidenceRef[]
): Promise<void> => {
  const uuidRefs = refs
    .map((r) => r.evidenceId)
    .filter((id) => /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id));
  if (uuidRefs.length === 0) return;

  const rows = await db.outcomeEvidence.findMany({
    where: { id: { in: uuidRefs } },
    select: { id: true, sourceType: true, sourceRef: true },
  });
  for (const row of rows) {
    if (FORBIDDEN_EVIDENCE_SOURCE_TYPES.has(row.sourceType.toLowerCase())) {
      throw new ApiError(
        400,
        "outbound_privacy_violation",
        `Referenced evidence ${row.id} has forbidden sourceType "${row.sourceType}"`
      );
    }
    assertSafeOutboundText(row.sourceRef, `evidence(${row.id}).sourceRef`);
  }
};

/**
 * Strict allow-list sanitizer for `MinimalHandoverManifestPayload` leaving the employee instance.
 */
export const sanitizeHandoverManifestPayload = (
  payload: MinimalHandoverManifestPayload
): MinimalHandoverManifestPayload => {
  const forbiddenKey = findForbiddenKey(payload);
  if (forbiddenKey) {
    throw new ApiError(
      400,
      "outbound_privacy_violation",
      `Handover manifest rejected: forbidden private field "${forbiddenKey}" detected`,
      { field: forbiddenKey }
    );
  }

  const title = assertSafeOutboundText(payload.title.trim(), "manifest.title").slice(0, 300);
  const goalSummary = assertSafeOutboundText(
    payload.goalSummary.trim(),
    "manifest.goalSummary"
  ).slice(0, 4000);

  const acceptanceCriteriaSnapshot = payload.acceptanceCriteriaSnapshot.map((c, idx) => ({
    ordinal: c.ordinal,
    statement: assertSafeOutboundText(
      c.statement.trim(),
      `manifest.acceptanceCriteriaSnapshot[${idx}].statement`
    ).slice(0, 1000),
    required: Boolean(c.required),
    verificationMethod:
      c.verificationMethod === "deterministic_check"
        ? ("deterministic_check" as const)
        : ("human_review" as const),
  }));

  const openWorkItems = payload.openWorkItems.map((item, idx) => ({
    workItemId: item.workItemId,
    title: assertSafeOutboundText(
      item.title.trim(),
      `manifest.openWorkItems[${idx}].title`
    ).slice(0, 300),
    status: item.status,
    executorType: item.executorType,
  }));

  const activeDelegations = payload.activeDelegations.map((d) => ({
    hubDelegationId: d.hubDelegationId,
    originInitiatorUserId: d.originInitiatorUserId,
    senderUserId: d.senderUserId,
    assigneeUserId: d.assigneeUserId,
    status: d.status,
    ...(d.needsVerification !== undefined ? { needsVerification: Boolean(d.needsVerification) } : {}),
  }));

  const authorizedEvidenceRefs = payload.authorizedEvidenceRefs.map((ref, idx) =>
    sanitizeAuthorizedEvidenceRef(ref, idx)
  );

  const materialGaps = payload.materialGaps.map((gap, idx) =>
    assertSafeOutboundText(gap.trim(), `manifest.materialGaps[${idx}]`).slice(0, 1000)
  );

  const pendingVerificationItems = payload.pendingVerificationItems.map((item, idx) =>
    sanitizePendingVerificationItem(item, idx)
  );

  return {
    schemaVersion: 1,
    outcomeRef: payload.outcomeRef,
    enterpriseId: payload.enterpriseId,
    ownerUserId: payload.ownerUserId,
    title,
    goalSummary,
    acceptanceCriteriaSnapshot,
    openWorkItems,
    activeDelegations,
    authorizedEvidenceRefs,
    materialGaps,
    pendingVerificationItems,
    manifestRevision: payload.manifestRevision,
    updatedAt: payload.updatedAt,
  };
};
