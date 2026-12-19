import {
  ApiError,
  type BrowserProfileMode,
  type ComputerNetworkPolicyStatus,
} from "@outcomego/contracts";
import {
  COMPUTER_API_PATHS,
  type ComputerRuntimeDrainRequest,
  type ComputerRuntimeDrainResponse,
  type ComputerRuntimeWipeResponse,
} from "@outcomego/contracts/service-protocol";
import type { Computer, PrismaClient } from "@outcomego/db";
import { getServerSpaceConfig } from "../../space-mode";
import { appendSegmentedAuditEvent } from "../service-utils";
import {
  BROWSER_PROFILE_MODE_HEADER,
  CONTROL_EPOCH_HEADER,
  ComputerRegistry,
  DEFAULT_PERSONAL_COMPUTER_ID,
  DIRECTORY_SCOPE_HEADER,
  sanitizeExecutionAuditPayload,
} from "./computer-registry";

export interface ComputerRequestContext {
  browserProfileMode?: BrowserProfileMode;
  directoryScope?: string | null;
  allowRevoked?: boolean;
  controlTokenEpochOverride?: number;
}

export interface ComputerWipeRequestPayload {
  controlTokenEpoch: number;
  botIds?: string[];
  mode: "bots_only" | "wipe_all";
  clearClientCertificates?: boolean;
  reason?: string;
}

export interface ComputerClientPoolOptions {
  controlToken?: string;
  fetcher?: typeof fetch;
  env?: () => NodeJS.ProcessEnv;
}

export class ComputerClientPool {
  private readonly controlToken: string;
  private readonly fetcher: typeof fetch;
  private readonly getEnv: () => NodeJS.ProcessEnv;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly registry: ComputerRegistry,
    options: ComputerClientPoolOptions = {}
  ) {
    this.controlToken =
      options.controlToken ?? process.env.OUTCOMEGO_CONTROL_TOKEN ?? "local-compose-only-change-me";
    this.fetcher = options.fetcher ?? fetch;
    this.getEnv = options.env ?? (() => process.env);
  }

  buildHeaders(
    computer: Pick<Computer, "controlTokenEpoch" | "browserProfileMode" | "capabilities">,
    initHeaders?: HeadersInit,
    context?: ComputerRequestContext
  ): Headers {
    const headers = new Headers(initHeaders);
    headers.set("authorization", `Bearer ${this.registry.resolveControlToken(computer)}`);
    if (!headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }
    const epoch = context?.controlTokenEpochOverride ?? computer.controlTokenEpoch;
    headers.set(CONTROL_EPOCH_HEADER, String(epoch));
    headers.set(
      BROWSER_PROFILE_MODE_HEADER,
      context?.browserProfileMode ?? computer.browserProfileMode
    );
    if (context?.directoryScope) {
      headers.set(DIRECTORY_SCOPE_HEADER, context.directoryScope);
    }
    return headers;
  }

  async fetchForComputer(
    computerId: string,
    path: string,
    init: RequestInit = {},
    context: ComputerRequestContext = {}
  ): Promise<Response> {
    const computer = await this.registry.getComputer(computerId);
    if (!computer) {
      throw new ApiError(404, "computer_not_found", `Target computer ${computerId} not found`);
    }
    if (
      !context.allowRevoked &&
      (computer.lifecycleState === "revoked" || computer.lifecycleState === "reclaimed")
    ) {
      throw new ApiError(
        409,
        "env_control_token_epoch_stale",
        `Computer ${computer.id} is ${computer.lifecycleState} and cannot accept requests`
      );
    }
    const endpointUrl = this.registry.resolveEndpointUrl(computer);
    const headers = this.buildHeaders(computer, init.headers, context);
    return this.fetcher(`${endpointUrl}${path}`, {
      ...init,
      headers,
      signal: init.signal ?? AbortSignal.timeout(10_000),
    });
  }

  /**
   * Resolves a bot's target computer and forwards the request with epoch/profile/scope headers.
   * Preserves personal single-computer compatibility when no enterprise allocation exists.
   */
  async fetchForBot(
    botId: string,
    path: string,
    init: RequestInit = {},
    options: { computerId?: string | null; allowRevoked?: boolean } = {}
  ): Promise<Response> {
    const bot = await this.prisma.bot.findUnique({
      where: { id: botId },
      select: {
        id: true,
        spaceType: true,
        assignedComputerId: true,
        requiredIsolationRank: true,
        environmentMode: true,
        directoryScope: true,
      },
    });
    const targetComputerId =
      options.computerId ??
      bot?.assignedComputerId ??
      (await this.registry.getDefaultComputer())?.id ??
      DEFAULT_PERSONAL_COMPUTER_ID;

    const browserProfileMode: BrowserProfileMode | undefined =
      bot && (bot.environmentMode === "dedicated_isolated" || bot.requiredIsolationRank > 0)
        ? "isolated"
        : undefined;

    return this.fetchForComputer(targetComputerId, path, init, {
      browserProfileMode,
      directoryScope: bot?.directoryScope ?? undefined,
      allowRevoked: options.allowRevoked,
    });
  }

  /**
   * Validates inbound callbacks / status reports carrying `X-OutcomeGo-Control-Epoch`.
   * Rejects stale or revoked epochs with HTTP 409 (`env_control_token_epoch_stale`) and records
   * a sanitized audit event so old computers cannot overwrite state after switch/revocation.
   */
  async validateCallbackEpoch(
    computerId: string,
    suppliedEpochRaw: number | string | null | undefined,
    actorUserId?: string | null
  ): Promise<{ ok: true; computer: Computer }> {
    const space = getServerSpaceConfig(this.getEnv());
    const parsedEpoch =
      typeof suppliedEpochRaw === "number"
        ? suppliedEpochRaw
        : typeof suppliedEpochRaw === "string" && suppliedEpochRaw.trim() !== ""
          ? Number(suppliedEpochRaw.trim())
          : NaN;

    if (!Number.isSafeInteger(parsedEpoch) || parsedEpoch < 1) {
      throw new ApiError(
        401,
        "env_control_token_epoch_stale",
        "Missing or invalid X-OutcomeGo-Control-Epoch header"
      );
    }

    const computer = await this.prisma.computer.findUnique({ where: { id: computerId } });
    if (!computer) {
      throw new ApiError(
        409,
        "env_control_token_epoch_stale",
        `Unknown computer ${computerId} rejected`
      );
    }

    const revoked =
      computer.lifecycleState === "revoked" || computer.lifecycleState === "reclaimed";
    if (revoked || parsedEpoch !== computer.controlTokenEpoch) {
      await this.prisma.$transaction((tx) =>
        appendSegmentedAuditEvent(
          tx,
          "env.stale_epoch_rejected",
          computer.id,
          sanitizeExecutionAuditPayload({
            computerId: computer.id,
            hubAllocationId: computer.hubAllocationId,
            isolationTier: computer.isolationTier,
            isolationRank: computer.isolationRank,
            lifecycleState: computer.lifecycleState,
            suppliedEpoch: parsedEpoch,
            currentEpoch: computer.controlTokenEpoch,
            reasonCode: "env_control_token_epoch_stale",
          }),
          { actorUserId: actorUserId ?? space.enterpriseOwnerUserId }
        )
      );
      throw new ApiError(
        409,
        "env_control_token_epoch_stale",
        `Stale control token epoch ${parsedEpoch} for computer ${computer.id} (current: ${computer.controlTokenEpoch}, state: ${computer.lifecycleState})`,
        {
          computerId: computer.id,
          suppliedEpoch: parsedEpoch,
          currentEpoch: computer.controlTokenEpoch,
          lifecycleState: computer.lifecycleState,
        }
      );
    }

    return { ok: true, computer };
  }

  async drainRuntime(
    computer: Computer,
    payload: ComputerRuntimeDrainRequest,
    timeoutMs = 15_000
  ): Promise<ComputerRuntimeDrainResponse & { drainedAt?: string }> {
    const response = await this.fetchForComputer(
      computer.id,
      COMPUTER_API_PATHS.runtimeDrain,
      {
        method: "POST",
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      },
      {
        allowRevoked: true,
        controlTokenEpochOverride: payload.controlTokenEpoch,
      }
    );
    const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok) {
      const code = typeof body.error === "string" ? body.error : `drain_http_${response.status}`;
      return {
        status: "failed",
        controlTokenEpoch: payload.controlTokenEpoch,
        cancelledRunIds: [],
        pendingVerificationRunIds: [],
        releasedScreenSessions: 0,
        error: code,
      };
    }
    return {
      status:
        body.status === "timed_out_paused" || body.status === "failed" ? body.status : "drained",
      controlTokenEpoch:
        typeof body.controlTokenEpoch === "number"
          ? body.controlTokenEpoch
          : payload.controlTokenEpoch,
      cancelledRunIds: Array.isArray(body.cancelledRunIds)
        ? body.cancelledRunIds.filter((id): id is string => typeof id === "string")
        : [],
      pendingVerificationRunIds: Array.isArray(body.pendingVerificationRunIds)
        ? body.pendingVerificationRunIds.filter((id): id is string => typeof id === "string")
        : [],
      releasedScreenSessions:
        typeof body.releasedScreenSessions === "number" ? body.releasedScreenSessions : 0,
      drainedAt: typeof body.drainedAt === "string" ? body.drainedAt : undefined,
      error: typeof body.error === "string" ? body.error : null,
    };
  }

  async wipeUserState(
    computer: Computer,
    payload: ComputerWipeRequestPayload,
    timeoutMs = 30_000
  ): Promise<
    ComputerRuntimeWipeResponse & {
      ok: boolean;
      failedSteps?: string[];
    }
  > {
    const response = await this.fetchForComputer(
      computer.id,
      COMPUTER_API_PATHS.runtimeWipeUserState,
      {
        method: "POST",
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      },
      {
        allowRevoked: true,
        controlTokenEpochOverride: payload.controlTokenEpoch,
      }
    );
    const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    const failedSteps = Array.isArray(body.failedSteps)
      ? body.failedSteps.filter((step): step is string => typeof step === "string")
      : undefined;
    const explicitFailure =
      !response.ok || body.wiped === false || body.error === "env_wipe_failed";

    if (explicitFailure) {
      return {
        ok: false,
        wiped: false,
        controlTokenEpoch: payload.controlTokenEpoch,
        clearedBotIds: [],
        clearedBrowserProfiles: false,
        error: typeof body.error === "string" ? body.error : `wipe_http_${response.status}`,
        failedSteps,
      };
    }

    return {
      ok: true,
      wiped: true,
      controlTokenEpoch:
        typeof body.controlTokenEpoch === "number"
          ? body.controlTokenEpoch
          : payload.controlTokenEpoch,
      clearedBotIds: Array.isArray(body.clearedBotIds)
        ? body.clearedBotIds.filter((id): id is string => typeof id === "string")
        : [],
      clearedBrowserProfiles: body.clearedBrowserProfiles !== false,
      error: null,
    };
  }

  async getNetworkPolicyStatus(
    computerId: string,
    timeoutMs = 1_500
  ): Promise<ComputerNetworkPolicyStatus | undefined> {
    try {
      const response = await this.fetchForComputer(computerId, "/v1/computer-network-policy", {
        method: "GET",
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) return undefined;
      return (await response.json()) as ComputerNetworkPolicyStatus;
    } catch {
      return undefined;
    }
  }
}
