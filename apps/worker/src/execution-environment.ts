import type {
  BrowserProfileMode,
  ExecutionEnvironmentErrorCode,
  TargetComputerContext,
} from "@outcomego/contracts";
import type { Computer, Prisma, PrismaClient } from "@outcomego/db";

export const WORKER_CONTROL_EPOCH_HEADER = "x-outcomego-control-epoch";
export const WORKER_BROWSER_PROFILE_MODE_HEADER = "x-outcomego-browser-profile-mode";
export const WORKER_DIRECTORY_SCOPE_HEADER = "x-outcomego-directory-scope";

const DEFAULT_HEALTH_FRESHNESS_MS = 60_000;
const DEFAULT_PERSONAL_COMPUTER_ID = "00000000-0000-0000-0000-000000000001";
const FROZEN_BOT_STATES = new Set(["frozen", "handover_pending", "transferred"]);

export const isWorkerEnterpriseMode = (env: NodeJS.ProcessEnv = process.env): boolean =>
  env.OUTCOMEGO_SERVER_KIND?.trim() === "enterprise_employee_instance";

export interface WorkerExecutionTargetAllowed {
  allowed: true;
  computerId: string | null;
  endpointUrl: string;
  controlToken?: string;
  targetContext: TargetComputerContext | null;
  headless: boolean;
  effectiveIsolationRank: number;
}

export interface WorkerExecutionTargetBlocked {
  allowed: false;
  code: ExecutionEnvironmentErrorCode;
  message: string;
  computerId: string | null;
  requiredIsolationRank: number;
}

export type WorkerExecutionTargetDecision =
  | WorkerExecutionTargetAllowed
  | WorkerExecutionTargetBlocked;

export interface WorkerExecutionTargetInput {
  botId: string;
  runId?: string | null;
  targetComputerId?: string | null;
  requiredIsolationRank?: number;
  desktopRequired?: boolean;
  outcomeWorkItemId?: string | null;
  now?: Date;
}

const normalizeUrl = (value: string): string => value.trim().replace(/\/+$/, "");

const recordObject = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const extractComputerControlToken = (capabilities: unknown): string | undefined => {
  const caps = recordObject(capabilities);
  const raw = typeof caps._controlToken === "string" ? caps._controlToken.trim() : "";
  return raw || undefined;
};

const computeScope = (
  computerId: string,
  botId: string,
  mode: BrowserProfileMode,
  existing?: string | null
): string => {
  if (existing && existing.trim()) return existing.trim();
  return mode === "isolated" ? `isolated:${computerId}:${botId}` : `default:${computerId}`;
};

export const buildWorkerComputerHeaders = (
  controlToken: string,
  targetContext?: TargetComputerContext | null,
  extraHeaders?: HeadersInit
): Headers => {
  const headers = new Headers(extraHeaders);
  headers.set("authorization", `Bearer ${controlToken}`);
  if (!headers.has("content-type")) headers.set("content-type", "application/json");
  if (!headers.has("connection")) headers.set("connection", "close");
  if (targetContext) {
    headers.set(WORKER_CONTROL_EPOCH_HEADER, String(targetContext.controlTokenEpoch));
    headers.set(WORKER_BROWSER_PROFILE_MODE_HEADER, targetContext.browserProfileMode);
    if (targetContext.directoryScope) {
      headers.set(WORKER_DIRECTORY_SCOPE_HEADER, targetContext.directoryScope);
    }
  }
  return headers;
};

/**
 * Resolves the target Computer for a worker run following 017.5 fail-closed isolation rules.
 * Personal mode always routes to `defaultComputerUrl` with zero overhead or regression.
 */
export async function resolveWorkerExecutionTarget(
  db: PrismaClient | Prisma.TransactionClient,
  input: WorkerExecutionTargetInput,
  options: {
    defaultComputerUrl: string;
    healthFreshnessMs?: number;
    env?: NodeJS.ProcessEnv;
  }
): Promise<WorkerExecutionTargetDecision> {
  const env = options.env ?? process.env;
  const now = input.now ?? new Date();
  const freshnessMs = options.healthFreshnessMs ?? DEFAULT_HEALTH_FRESHNESS_MS;

  const bot = await db.bot.findUnique({
    where: { id: input.botId },
    select: {
      id: true,
      spaceType: true,
      enterpriseLifecycleStatus: true,
      assignedComputerId: true,
      requiredIsolationRank: true,
      environmentMode: true,
      directoryScope: true,
    },
  });

  const enterprise = isWorkerEnterpriseMode(env) || bot?.spaceType === "enterprise";
  if (!enterprise) {
    const personalTargetId = input.targetComputerId ?? bot?.assignedComputerId ?? null;
    if (personalTargetId) {
      const bound = db?.computer?.findUnique
        ? await db.computer.findUnique({ where: { id: personalTargetId } })
        : null;
      if (!bound) {
        return {
          allowed: false,
          code: "assigned_computer_unavailable",
          message: `Bound cloud computer ${personalTargetId} is missing; refusing silent fallback`,
          computerId: personalTargetId,
          requiredIsolationRank: 0,
        };
      }
      if (
        bound.lifecycleState !== "ready" ||
        bound.status === "degraded" ||
        bound.status === "unavailable"
      ) {
        return {
          allowed: false,
          code: "assigned_computer_unavailable",
          message: `Bound cloud computer "${bound.name}" is offline (${bound.status}); refusing silent fallback`,
          computerId: bound.id,
          requiredIsolationRank: 0,
        };
      }
      const browserProfileMode: BrowserProfileMode = bound.browserProfileMode ?? "shared";
      return {
        allowed: true,
        computerId: bound.id,
        endpointUrl: bound.endpointUrl?.trim()
          ? normalizeUrl(bound.endpointUrl)
          : normalizeUrl(options.defaultComputerUrl),
        controlToken: extractComputerControlToken(bound.capabilities),
        targetContext: {
          computerId: bound.id,
          role: bound.role,
          isolationTier: bound.isolationTier,
          isolationRank: bound.isolationRank,
          browserProfileMode,
          controlTokenEpoch: bound.controlTokenEpoch,
          directoryScope: computeScope(bound.id, input.botId, browserProfileMode, bot?.directoryScope),
        },
        headless: bot?.environmentMode === "headless_only" && input.desktopRequired !== true,
        effectiveIsolationRank: 0,
      };
    }

    const personalDefault = db?.computer?.findFirst
      ? await db.computer.findFirst({
          where: {
            role: "default",
            lifecycleState: { notIn: ["revoked", "reclaimed"] },
          },
          orderBy: [{ createdAt: "asc" }],
        })
      : null;
    if (
      personalDefault?.endpointUrl?.trim() &&
      recordObject(personalDefault.capabilities).userConfigured === true
    ) {
      const browserProfileMode: BrowserProfileMode = personalDefault.browserProfileMode ?? "shared";
      return {
        allowed: true,
        computerId: personalDefault.id,
        endpointUrl: normalizeUrl(personalDefault.endpointUrl),
        controlToken: extractComputerControlToken(personalDefault.capabilities),
        targetContext: {
          computerId: personalDefault.id,
          role: personalDefault.role,
          isolationTier: personalDefault.isolationTier,
          isolationRank: personalDefault.isolationRank,
          browserProfileMode,
          controlTokenEpoch: personalDefault.controlTokenEpoch,
          directoryScope: computeScope(
            personalDefault.id,
            input.botId,
            browserProfileMode,
            bot?.directoryScope
          ),
        },
        headless: bot?.environmentMode === "headless_only" && input.desktopRequired !== true,
        effectiveIsolationRank: 0,
      };
    }

    return {
      allowed: true,
      computerId: null,
      endpointUrl: normalizeUrl(options.defaultComputerUrl),
      targetContext: null,
      headless: bot?.environmentMode === "headless_only" && input.desktopRequired !== true,
      effectiveIsolationRank: 0,
    };
  }

  // Step A: Lifecycle freeze check.
  if (bot && FROZEN_BOT_STATES.has(bot.enterpriseLifecycleStatus)) {
    return {
      allowed: false,
      code: "env_frozen_by_lifecycle",
      message: `Enterprise bot is ${bot.enterpriseLifecycleStatus} and cannot execute turns`,
      computerId: bot.assignedComputerId,
      requiredIsolationRank: bot.requiredIsolationRank,
    };
  }

  let taskRank = input.requiredIsolationRank ?? 0;
  let explicitComputerId = input.targetComputerId ?? null;
  let desktopRequired = input.desktopRequired ?? false;

  if (input.outcomeWorkItemId) {
    const workItem = await db.outcomeWorkItem.findUnique({
      where: { id: input.outcomeWorkItemId },
      select: { targetComputerId: true, requiredIsolationRank: true, desktopRequired: true },
    });
    if (workItem) {
      taskRank = Math.max(taskRank, workItem.requiredIsolationRank);
      if (!explicitComputerId && workItem.targetComputerId) {
        explicitComputerId = workItem.targetComputerId;
      }
      if (workItem.desktopRequired) desktopRequired = true;
    }
  }

  const effectiveRank = Math.max(bot?.requiredIsolationRank ?? 0, taskRank);

  // If no Hub computers have been synced yet in legacy enterprise tests that don't seed Computer
  // rows and require rank 0 without dedicated binding, preserve compatibility with defaultComputerUrl.
  const hubComputerCount = await db.computer.count({
    where: { hubAllocationId: { not: null } },
  });
  if (
    hubComputerCount === 0 &&
    !explicitComputerId &&
    !bot?.assignedComputerId &&
    effectiveRank === 0 &&
    bot?.environmentMode !== "dedicated_isolated" &&
    bot?.environmentMode !== "ephemeral_per_task"
  ) {
    return {
      allowed: true,
      computerId: null,
      endpointUrl: normalizeUrl(options.defaultComputerUrl),
      targetContext: null,
      headless: bot?.environmentMode === "headless_only" && !desktopRequired,
      effectiveIsolationRank: 0,
    };
  }

  const defaultComputer = await db.computer.findFirst({
    where: {
      role: "default",
      lifecycleState: { notIn: ["revoked", "reclaimed"] },
    },
    orderBy: [{ allocationRevision: "desc" }, { updatedAt: "desc" }],
  });

  const requiresDedicatedOrHigher =
    bot?.environmentMode === "dedicated_isolated" ||
    Boolean(bot?.assignedComputerId) ||
    effectiveRank > (defaultComputer?.isolationRank ?? 0);

  let target: Computer | null = null;
  const candidateId = explicitComputerId ?? bot?.assignedComputerId ?? null;

  if (candidateId) {
    target = await db.computer.findUnique({ where: { id: candidateId } });
    if (!target) {
      return {
        allowed: false,
        code: "env_dedicated_unavailable",
        message: `Bound computer ${candidateId} is missing; refusing downgrade`,
        computerId: candidateId,
        requiredIsolationRank: effectiveRank,
      };
    }
  } else if (bot?.environmentMode === "ephemeral_per_task") {
    target = await db.computer.findFirst({
      where: {
        role: "ephemeral",
        lifecycleState: "ready",
        status: "ready",
        isolationRank: { gte: effectiveRank },
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      },
      orderBy: [{ isolationRank: "asc" }, { createdAt: "desc" }],
    });
  } else if (requiresDedicatedOrHigher) {
    target = await db.computer.findFirst({
      where: {
        role: { in: ["dedicated", "ephemeral"] },
        lifecycleState: "ready",
        status: "ready",
        isolationRank: { gte: effectiveRank },
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      },
      orderBy: [{ role: "asc" }, { isolationRank: "asc" }],
    });
  } else {
    target = defaultComputer;
  }

  if (!target) {
    return {
      allowed: false,
      code: "env_dedicated_unavailable",
      message: "No ready enterprise computer satisfies required isolation tier; refusing downgrade",
      computerId: candidateId,
      requiredIsolationRank: effectiveRank,
    };
  }

  // Isolation rank non-downgrade invariant.
  if (target.isolationRank < effectiveRank) {
    return {
      allowed: false,
      code: "env_isolation_policy_unverified",
      message: `Target computer isolationRank (${target.isolationRank}) is lower than required (${effectiveRank})`,
      computerId: target.id,
      requiredIsolationRank: effectiveRank,
    };
  }

  if (
    bot?.environmentMode === "dedicated_isolated" &&
    target.role === "default" &&
    target.isolationRank < Math.max(1, effectiveRank)
  ) {
    return {
      allowed: false,
      code: "env_isolation_policy_unverified",
      message: "Dedicated isolated bot cannot execute on default shared computer",
      computerId: target.id,
      requiredIsolationRank: effectiveRank,
    };
  }

  if (target.lifecycleState === "frozen") {
    return {
      allowed: false,
      code: "env_frozen_by_lifecycle",
      message: `Target computer ${target.id} is frozen`,
      computerId: target.id,
      requiredIsolationRank: effectiveRank,
    };
  }

  if (target.lifecycleState !== "ready" || target.status !== "ready") {
    return {
      allowed: false,
      code: "env_dedicated_unavailable",
      message: `Target computer ${target.id} is ${target.lifecycleState} (${target.status}); refusing downgrade`,
      computerId: target.id,
      requiredIsolationRank: effectiveRank,
    };
  }

  if (target.expiresAt && target.expiresAt.getTime() <= now.getTime()) {
    return {
      allowed: false,
      code: "env_dedicated_unavailable",
      message: `Target computer ${target.id} has expired`,
      computerId: target.id,
      requiredIsolationRank: effectiveRank,
    };
  }

  if (
    freshnessMs > 0 &&
    (!target.lastSeenAt || now.getTime() - target.lastSeenAt.getTime() > freshnessMs)
  ) {
    return {
      allowed: false,
      code: "env_dedicated_unavailable",
      message: `Target computer ${target.id} health probe is stale`,
      computerId: target.id,
      requiredIsolationRank: effectiveRank,
    };
  }

  const policyRow = await db.computerNetworkPolicy.findUnique({
    where: { computerId: target.id },
    select: { revision: true },
  });
  const caps = recordObject(target.capabilities);
  const expectedRevision = Math.max(
    target.policyRevision,
    policyRow?.revision ?? 0,
    typeof caps.expectedPolicyRevision === "number" ? caps.expectedPolicyRevision : 0
  );
  const appliedRevision =
    typeof caps.appliedPolicyRevision === "number" ? caps.appliedPolicyRevision : null;
  if (
    (policyRow && target.policyRevision < policyRow.revision) ||
    (appliedRevision !== null && appliedRevision < expectedRevision)
  ) {
    return {
      allowed: false,
      code: "env_isolation_policy_unverified",
      message: `Target computer ${target.id} network policy revision is not aligned`,
      computerId: target.id,
      requiredIsolationRank: effectiveRank,
    };
  }

  const browserProfileMode: BrowserProfileMode =
    target.role === "dedicated" ||
    target.isolationRank > 0 ||
    bot?.environmentMode === "dedicated_isolated"
      ? "isolated"
      : target.browserProfileMode;

  const directoryScope = computeScope(
    target.id,
    input.botId,
    browserProfileMode,
    bot?.directoryScope
  );

  const endpointUrl = target.endpointUrl?.trim()
    ? normalizeUrl(target.endpointUrl)
    : normalizeUrl(options.defaultComputerUrl);

  return {
    allowed: true,
    computerId: target.id,
    endpointUrl,
    targetContext: {
      computerId: target.id,
      role: target.role,
      isolationTier: target.isolationTier,
      isolationRank: target.isolationRank,
      browserProfileMode,
      controlTokenEpoch: target.controlTokenEpoch,
      directoryScope,
    },
    headless: bot?.environmentMode === "headless_only" && !desktopRequired,
    effectiveIsolationRank: effectiveRank,
  };
}

/**
 * Resolves a computer endpoint + context headers for operational worker calls (workspace setup,
 * transcript mirror, cancel) without failing personal mode.
 */
export async function resolveWorkerComputerConnection(
  db: PrismaClient,
  options: {
    defaultComputerUrl: string;
    botId?: string | null;
    computerId?: string | null;
  }
): Promise<{
  endpointUrl: string;
  controlToken?: string;
  targetContext: TargetComputerContext | null;
}> {
  let computerId = options.computerId ?? null;
  let botScope: string | null = null;
  let botDedicated = false;
  let botSpaceType: string | null = null;

  if (!computerId && options.botId && db?.bot?.findUnique) {
    const bot = await db.bot.findUnique({
      where: { id: options.botId },
      select: {
        spaceType: true,
        assignedComputerId: true,
        directoryScope: true,
        environmentMode: true,
        requiredIsolationRank: true,
      },
    });
    botSpaceType = bot?.spaceType ?? null;
    computerId = bot?.assignedComputerId ?? null;
    botScope = bot?.directoryScope ?? null;
    botDedicated =
      bot?.environmentMode === "dedicated_isolated" || (bot?.requiredIsolationRank ?? 0) > 0;
  }

  const computer = !db?.computer
    ? null
    : computerId
      ? await db.computer.findUnique({ where: { id: computerId } })
      : isWorkerEnterpriseMode() || botSpaceType === "enterprise"
        ? await db.computer.findFirst({
            where: { role: "default", lifecycleState: { notIn: ["revoked", "reclaimed"] } },
            orderBy: [{ allocationRevision: "desc" }, { updatedAt: "desc" }],
          })
        : await db.computer.findFirst({
            where: { role: "default", lifecycleState: { notIn: ["revoked", "reclaimed"] } },
            orderBy: [{ createdAt: "asc" }],
          });

  if (!computer) {
    return {
      endpointUrl: normalizeUrl(options.defaultComputerUrl),
      targetContext: null,
    };
  }

  const browserProfileMode: BrowserProfileMode =
    computer.role === "dedicated" || computer.isolationRank > 0 || botDedicated
      ? "isolated"
      : computer.browserProfileMode;

  const caps = recordObject(computer.capabilities);
  const useDefaultEnvEndpoint =
    computer.role === "default" &&
    computer.id === DEFAULT_PERSONAL_COMPUTER_ID &&
    caps.userConfigured !== true;

  return {
    endpointUrl: useDefaultEnvEndpoint
      ? normalizeUrl(options.defaultComputerUrl)
      : computer.endpointUrl?.trim()
        ? normalizeUrl(computer.endpointUrl)
        : normalizeUrl(options.defaultComputerUrl),
    controlToken: extractComputerControlToken(computer.capabilities),
    targetContext: {
      computerId: computer.id,
      role: computer.role,
      isolationTier: computer.isolationTier,
      isolationRank: computer.isolationRank,
      browserProfileMode,
      controlTokenEpoch: computer.controlTokenEpoch,
      directoryScope: options.botId
        ? computeScope(computer.id, options.botId, browserProfileMode, botScope)
        : undefined,
    },
  };
}
