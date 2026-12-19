import { ApiError } from "@outcomego/contracts";
import { COMPUTER_API_PATHS } from "@outcomego/contracts/service-protocol";
import type { Prisma } from "@outcomego/db";
import { Effect } from "effect";
import { createHash } from "node:crypto";

export const toJson = (value: unknown): Prisma.InputJsonValue =>
  JSON.parse(
    JSON.stringify(value, (_key, nested) =>
      typeof nested === "bigint" ? nested.toString() : nested
    )
  ) as Prisma.InputJsonValue;

export const hashRequest = (value: unknown): string =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

export const slugify = (value: string): string => {
  const slug = value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 48);
  return slug || "bot";
};

export interface AuditContext {
  actorUserId?: string | null;
  ownershipEpoch?: number | null;
}

const SENSITIVE_AUDIT_KEYS = new Set([
  "password",
  "secret",
  "token",
  "cookie",
  "cookies",
  "messageText",
  "privateMemory",
  "rawContent",
]);

const sanitizeAuditRecord = (value: Record<string, unknown>): Record<string, unknown> => {
  const sanitized: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (SENSITIVE_AUDIT_KEYS.has(key)) continue;
    sanitized[key] = entry;
  }
  return sanitized;
};

export const appendEvent = (
  tx: Prisma.TransactionClient,
  topic: string,
  entityId: string | null,
  payload: unknown,
  audit?: AuditContext
) => {
  const enrichedPayload =
    audit && payload && typeof payload === "object" && !Array.isArray(payload)
      ? {
          ...sanitizeAuditRecord(payload as Record<string, unknown>),
          ...(audit.actorUserId !== undefined ? { actorUserId: audit.actorUserId } : {}),
          ...(audit.ownershipEpoch !== undefined ? { ownershipEpoch: audit.ownershipEpoch } : {}),
        }
      : payload;
  return tx.event.create({ data: { topic, entityId, payload: toJson(enrichedPayload) } });
};

export const appendSegmentedAuditEvent = (
  tx: Prisma.TransactionClient,
  topic: string,
  entityId: string | null,
  payload: Record<string, unknown>,
  audit: AuditContext
) => appendEvent(tx, topic, entityId, sanitizeAuditRecord(payload), audit);

export const toError = (error: unknown) =>
  error instanceof Error ? error : new Error(String(error));

export type ComputerFetch = (path: string, init: RequestInit) => Promise<Response>;

/** A stopped subagent is torn down with what it ran: its background box shells end too. */
export const stopSubagentShells = async (computerFetch: ComputerFetch, childBotId: string) => {
  const response = await computerFetch(COMPUTER_API_PATHS.backgroundShellsStop(childBotId), {
    method: "POST",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new ApiError(502, "subagent_shells_not_stopped", `The subagent's background commands could not be stopped: ${await response.text()}`);
};

export const metadataRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? { ...(value as Record<string, unknown>) }
    : {};

export const serviceEffect = <A>(
  operation: (signal: AbortSignal) => PromiseLike<A>
): Effect.Effect<A, Error> => Effect.tryPromise({ try: operation, catch: toError });

/** Resolve a service's bound arrow method lazily, after constructor wiring. */
export const forwardServiceMethod =
  <Args extends unknown[], Result>(method: () => (...args: Args) => Result) =>
  (...args: Args): Result =>
    method()(...args);
