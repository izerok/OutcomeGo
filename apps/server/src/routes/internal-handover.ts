import {
  ApiError,
  type BotHandoverAuthorityView,
  type BotHandoverDirective,
  type BotOwnershipReconcileResponse,
} from "@outcomego/contracts";
import { json } from "../http";
import type { BotHandoverExporter } from "../services/bot-handover-exporter";
import {
  type BotHandoverImporter,
  createHttpHubHandoverAuthorityClient,
  type HubHandoverAuthorityClient,
} from "../services/bot-handover-importer";
import type { BotRevocationService } from "../services/bot-revocation-service";
import {
  reconcileEnterpriseBotOwnership,
  type OwnershipReconcileHubClient,
} from "../services/startup-recovery";
import type { PrismaClient } from "@outcomego/db";

export interface InternalHandoverRouteDeps {
  prisma: PrismaClient;
  revocation: BotRevocationService;
  exporter: BotHandoverExporter;
  importer: BotHandoverImporter;
  authorizedInternal: (request: Request) => boolean;
  hubAuthorityClient?: HubHandoverAuthorityClient;
  hubOwnershipClient?: OwnershipReconcileHubClient;
}

const parseJsonObject = async (request: Request): Promise<Record<string, unknown>> => {
  const raw = await request.json().catch(() => null);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ApiError(400, "invalid_request", "Expected a JSON object body");
  }
  return raw as Record<string, unknown>;
};

export async function internalHandoverRoutes(
  request: Request,
  path: string,
  deps: InternalHandoverRouteDeps
): Promise<Response | undefined> {
  if (!path.startsWith("/api/internal/handover/")) return undefined;
  if (!deps.authorizedInternal(request)) {
    return json({ error: { code: "unauthorized", message: "Unauthorized" } }, 401);
  }
  if (request.method !== "POST") {
    return json({ error: { code: "method_not_allowed", message: "Method not allowed" } }, 405);
  }

  const body = await parseJsonObject(request);

  if (path === "/api/internal/handover/freeze") {
    const botId = typeof body.botId === "string" ? body.botId : "";
    const reason = typeof body.reason === "string" ? body.reason : "suspended";
    const actorUserId = typeof body.actorUserId === "string" ? body.actorUserId : null;
    const enterpriseId = typeof body.enterpriseId === "string" ? body.enterpriseId : null;
    return json(await deps.revocation.freezeBot(botId, reason, { actorUserId, enterpriseId }));
  }

  if (path === "/api/internal/handover/unfreeze") {
    const botId = typeof body.botId === "string" ? body.botId : "";
    const reason = typeof body.reason === "string" ? body.reason : undefined;
    const actorUserId = typeof body.actorUserId === "string" ? body.actorUserId : null;
    return json(await deps.revocation.unfreezeBot(botId, { actorUserId, reason }));
  }

  if (path === "/api/internal/handover/export") {
    const directive = body as unknown as BotHandoverDirective;
    const actorUserId = typeof body.actorUserId === "string" ? body.actorUserId : null;
    return json(await deps.exporter.exportForHandover(directive, { actorUserId }));
  }

  if (path === "/api/internal/handover/rollback-export") {
    const handoverId = typeof body.handoverId === "string" ? body.handoverId : "";
    const botId = typeof body.botId === "string" ? body.botId : "";
    const reason = typeof body.reason === "string" ? body.reason : "handover_cancelled";
    const actorUserId = typeof body.actorUserId === "string" ? body.actorUserId : null;
    return json(await deps.exporter.rollbackExportToFrozen(handoverId, botId, reason, actorUserId));
  }

  if (path === "/api/internal/handover/stage-import") {
    return json(
      await deps.importer.stageImport({
        bundle: body.bundle,
        sourceOwnerUserId: String(body.sourceOwnerUserId ?? ""),
        targetOwnerUserId: String(body.targetOwnerUserId ?? ""),
        triggerType:
          body.triggerType === "post_suspension_offboarding"
            ? "post_suspension_offboarding"
            : "scheduled_offboarding",
        idempotencyKey: typeof body.idempotencyKey === "string" ? body.idempotencyKey : undefined,
      })
    );
  }

  if (path === "/api/internal/handover/activate") {
    const handoverId = typeof body.handoverId === "string" ? body.handoverId : "";
    const authorityReceipt = body.authorityReceipt as BotHandoverAuthorityView;
    if (!authorityReceipt || typeof authorityReceipt !== "object") {
      throw new ApiError(400, "authority_unverified", "authorityReceipt is required");
    }
    return json(await deps.importer.activateHandover(handoverId, authorityReceipt));
  }

  if (path === "/api/internal/handover/cleanup-staged") {
    const handoverId = typeof body.handoverId === "string" ? body.handoverId : "";
    const reason = typeof body.reason === "string" ? body.reason : "handover_cancelled";
    return json(await deps.importer.cleanupStagedHandover(handoverId, reason));
  }

  if (path === "/api/internal/handover/reconcile-timeout") {
    const handoverId = typeof body.handoverId === "string" ? body.handoverId : "";
    const client = deps.hubAuthorityClient ?? createHttpHubHandoverAuthorityClient();
    return json(await deps.importer.reconcileHandoverTimeout(handoverId, client));
  }

  if (path === "/api/internal/handover/finalize-source-cleanup") {
    const botId = typeof body.botId === "string" ? body.botId : "";
    const handoverId = typeof body.handoverId === "string" ? body.handoverId : "";
    const targetEpoch = Number(body.targetEpoch);
    if (!Number.isInteger(targetEpoch) || targetEpoch < 2) {
      throw new ApiError(400, "invalid_request", "Valid integer targetEpoch >= 2 is required");
    }
    const actorUserId = typeof body.actorUserId === "string" ? body.actorUserId : null;
    return json(
      await deps.revocation.finalizeSourceTransfer(botId, handoverId, targetEpoch, { actorUserId })
    );
  }

  if (path === "/api/internal/handover/reconcile-ownership") {
    const inlineResponse =
      body.authoritative && Array.isArray(body.authoritative)
        ? (body as unknown as BotOwnershipReconcileResponse)
        : null;
    const hubClient: OwnershipReconcileHubClient | undefined = inlineResponse
      ? { reconcileOwnership: async () => inlineResponse }
      : deps.hubOwnershipClient;
    return json(
      await reconcileEnterpriseBotOwnership(deps.prisma, deps.revocation, {
        hubClient,
      })
    );
  }

  return json({ error: { code: "not_found", message: "Handover route not found" } }, 404);
}
