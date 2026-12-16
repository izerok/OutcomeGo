import type { BotMemorySnapshotSummary, MemoryChangeOp, SnapshotFact } from "@outcomego/contracts/memory-management";
import type { MemoryProvenance } from "./memory-facts";
import { MEMORY_PRE_CURATION_RETENTION_MS, MEMORY_REASON_MAX_LENGTH } from "@outcomego/contracts/memory-curation";
import type { Prisma } from "@outcomego/db";

type SnapshotSource = BotMemorySnapshotSummary["source"];

export function normalizeMemoryReason(reason?: string | null): string | undefined {
  if (typeof reason !== "string") return undefined;
  const trimmed = reason.trim().replace(/\s+/g, " ");
  return trimmed ? trimmed.slice(0, MEMORY_REASON_MAX_LENGTH) : undefined;
}

export function defaultAddReason(source: SnapshotSource): string {
  switch (source) {
    case "curation":
      return "Merged duplicate facts during curation";
    case "owner":
      return "Added by owner";
    case "extract":
      return "Learned from conversation";
    case "template":
      return "Imported from template";
    case "restore":
      return "restore";
    default:
      return "Added during conversation";
  }
}

export function defaultReplaceReason(source: SnapshotSource): string {
  switch (source) {
    case "owner":
      return "Updated by owner";
    case "extract":
      return "Corrected from conversation";
    default:
      return "Corrected during conversation";
  }
}

export const visibleMemorySnapshot = (ownershipEpoch?: number): Prisma.BotMemorySnapshotWhereInput => ({
  ...(ownershipEpoch !== undefined ? { ownershipEpoch } : {}),
  OR: [{ kind: "rolling" }, { kind: "pre_curation", createdAt: { gt: new Date(Date.now() - MEMORY_PRE_CURATION_RETENTION_MS) } }],
});

export const snapshotFactKey = (fact: Pick<SnapshotFact, "logicalId" | "tier">) => `${fact.logicalId}:${fact.tier}`;

export const memorySnapshotSource = (source: MemoryProvenance["source"] | "restore" | "baseline"): SnapshotSource =>
  source === "tool" ? "bot" : source;

export function summarizeMemoryChanges(changes: readonly MemoryChangeOp[]): BotMemorySnapshotSummary["counts"] {
  const counts = { add: 0, replace: 0, retire: 0, forget: 0 };
  for (const change of changes) counts[change.op]++;
  return counts;
}

export function eraseSnapshotFacts(facts: SnapshotFact[], changes: MemoryChangeOp[], logicalIds: ReadonlySet<string>) {
  let erased = false;
  const remainingFacts = facts.filter((fact) => !logicalIds.has(fact.logicalId));
  const remainingChanges = changes.map((change): MemoryChangeOp => {
    if (change.op === "forget") return change;
    const eraseFact = logicalIds.has(change.logicalId) && !change.erased;
    const erasePrevious = change.op === "replace" && logicalIds.has(change.from.logicalId) && !change.from.erased;
    if (!eraseFact && !erasePrevious) return change;
    erased = true;
    const copy = { ...change, ...(eraseFact ? { fact: null, erased: true as const } : {}) };
    if (copy.op === "retire") return { ...copy, reason: "" };
    delete copy.reason;
    if (copy.op === "replace" && erasePrevious) {
      copy.from = { logicalId: copy.from.logicalId, fact: null, erased: true };
    }
    return copy;
  });
  return erased || remainingFacts.length !== facts.length ? { facts: remainingFacts, changes: remainingChanges } : null;
}
