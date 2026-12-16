import { ApiError } from "@outcomego/contracts";
import type { ActorRef } from "@outcomego/messaging";
import { getServerSpaceConfig } from "../space-mode";
import type { RouteContext } from "./context";

export async function outcomeOwner(context: RouteContext): Promise<{ ownerId: string; actor: ActorRef }> {
  const space = getServerSpaceConfig();
  if (context.authMode === "disabled") {
    const headerUserId =
      context.authenticatedUserId?.trim() ||
      context.request.headers.get("x-outcomego-actor-user-id")?.trim() ||
      context.request.headers.get("x-enterprise-user-id")?.trim() ||
      null;
    if (space.spaceKind === "enterprise") {
      const enterpriseUserId = headerUserId ?? space.enterpriseOwnerUserId ?? "local";
      return {
        ownerId: enterpriseUserId,
        actor: enterpriseUserId === "local" ? "owner:local" : `user:${enterpriseUserId}`,
      };
    }
    if (headerUserId) {
      return { ownerId: headerUserId, actor: `user:${headerUserId}` };
    }
    return { ownerId: "local", actor: "owner:local" };
  }
  const session = context.authenticatedSessionId ? await context.app.prisma.session.findUnique({
    where: { id: context.authenticatedSessionId }, select: { userId: true, expiresAt: true },
  }) : null;
  if (!session || session.expiresAt <= new Date()) throw new ApiError(401, "unauthorized", "Sign in to OutcomeGo to continue");
  return { ownerId: session.userId, actor: `user:${session.userId}` };
}

/**
 * Verifies independent Outcome ownership (ownerId or enterprise ownerUserId).
 * Acquiring a Bot via offboarding handover NEVER grants Outcome acceptance or ownership rights.
 */
export async function requireOutcomeOwner(context: RouteContext, id: string, ownerId: string): Promise<void> {
  const outcomeRepo = context.app?.prisma?.outcome;
  if (typeof outcomeRepo?.findUnique !== "function") {
    if (typeof outcomeRepo?.findFirst === "function") {
      const owned = await outcomeRepo.findFirst({ where: { id, ownerId }, select: { id: true } });
      if (!owned) {
        throw new ApiError(404, "outcome_not_found", "Outcome not found", { retryable: false });
      }
    }
    return;
  }
  const outcome = await outcomeRepo.findUnique({
    where: { id },
    select: { id: true, ownerId: true, ownerUserId: true, enterpriseId: true },
  });
  if (!outcome) {
    throw new ApiError(404, "outcome_not_found", "Outcome not found", { retryable: false });
  }
  const effectiveOwner = outcome.ownerUserId ?? outcome.ownerId;
  if (outcome.ownerId === ownerId || effectiveOwner === ownerId) return;
  if (outcome.enterpriseId || outcome.ownerUserId) {
    throw new ApiError(
      403,
      "outcome_acceptance_forbidden",
      "Only the Outcome owner or an authorized task successor may operate on or accept this Outcome",
      { retryable: false }
    );
  }
  throw new ApiError(404, "outcome_not_found", "Outcome not found", { retryable: false });
}
