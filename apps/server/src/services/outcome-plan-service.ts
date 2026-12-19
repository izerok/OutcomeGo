import {
  ApiError,
  TEMPLATE_CAPABILITY_HINTS,
  type ApprovalGateSpec,
  type OutcomeWorkflowTemplateV1,
  type RoleSlotSpec,
  type TemplateCapabilityHint,
} from "@outcomego/contracts";
import type { SavePlanInput } from "@outcomego/contracts/outcome-thread";
import {
  PLAN_LIMITS,
  PLAN_TASK_NATURES,
  parseOutcomePlan,
  type OutcomeDetail,
  type OutcomePlanView,
  type PlanTask,
  parseOffsetTimestamp,
  validatePlanSchedule,
  workItemScheduleFromPlanTask,
} from "@outcomego/contracts/outcomes";
import type { Prisma, PrismaClient } from "@outcomego/db";
import {
  appendOutcomeEvent,
  enqueueOutcomeTurn,
  isBotRunnable,
  recomputeOutcomeStatus,
  transitionWorkItem,
  type ActorRef,
  type AgentMessaging,
} from "@outcomego/messaging";
import { getServerSpaceConfig } from "../space-mode";
import { outcomeApiError, type OutcomeService } from "./outcome-service";
import { lockOutcome, outcomeWrite } from "./outcome-write";
import { metadataRecord, toJson } from "./service-utils";

type Tx = Prisma.TransactionClient;

export const findCycleKeys = (
  tasks: ReadonlyArray<{ key: string; dependsOn?: readonly string[] }>
): string[] => {
  const byKey = new Map(tasks.map((task) => [task.key, task]));
  const indegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const task of tasks) {
    const deps = task.dependsOn ?? [];
    indegree.set(task.key, deps.length);
    for (const dep of deps) {
      if (dep === task.key) return [task.key];
      const list = dependents.get(dep) ?? [];
      list.push(task.key);
      dependents.set(dep, list);
    }
  }
  const queue = tasks.filter((t) => (indegree.get(t.key) ?? 0) === 0).map((t) => t.key);
  const visited = new Set<string>();
  while (queue.length) {
    const current = queue.shift()!;
    visited.add(current);
    for (const next of dependents.get(current) ?? []) {
      const remaining = (indegree.get(next) ?? 0) - 1;
      indegree.set(next, remaining);
      if (remaining === 0) queue.push(next);
    }
  }
  if (visited.size === byKey.size) return [];
  return tasks.filter((t) => !visited.has(t.key)).map((t) => t.key);
};

const normalizePlanTask = (task: SavePlanInput["tasks"][number]): PlanTask => {
  const deps = [...new Set((task.dependsOn ?? []).map((dep) => dep.trim()).filter(Boolean))];
  const covers = [...new Set(task.covers.map((id) => id.trim()).filter(Boolean))];
  return {
    key: task.key.trim(),
    title: task.title.trim(),
    instructions: task.instructions.trim(),
    botId: task.botId.trim(),
    ...(deps.length ? { dependsOn: deps } : {}),
    covers,
    nature: task.nature,
    // Validated before this point (validatePlanSchedule); kept exactly as the planner wrote them.
    ...(task.startAt !== undefined ? { startAt: task.startAt } : {}),
    ...(task.dueAt !== undefined ? { dueAt: task.dueAt } : {}),
    ...(task.estimateMinutes !== undefined ? { estimateMinutes: task.estimateMinutes } : {}),
  };
};

export const topologicalPlanOrder = (tasks: readonly PlanTask[]): PlanTask[] => {
  const byKey = new Map(tasks.map((task) => [task.key, task]));
  const indegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const task of tasks) {
    const deps = task.dependsOn ?? [];
    indegree.set(task.key, deps.length);
    for (const dep of deps) {
      const list = dependents.get(dep) ?? [];
      list.push(task.key);
      dependents.set(dep, list);
    }
  }
  const queue = tasks.filter((t) => (indegree.get(t.key) ?? 0) === 0).map((t) => t.key);
  const ordered: PlanTask[] = [];
  while (queue.length) {
    const current = queue.shift()!;
    const task = byKey.get(current);
    if (task) ordered.push(task);
    for (const next of dependents.get(current) ?? []) {
      const remaining = (indegree.get(next) ?? 0) - 1;
      indegree.set(next, remaining);
      if (remaining === 0) queue.push(next);
    }
  }
  return ordered;
};

const asStringList = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];

const sameStringArray = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((val, index) => val === b[index]);

/** The schedule a plan task asks for, as comparable instants. Absent fields are null. */
const scheduleOfTask = (task: PlanTask) => ({
  scheduledAt: instantOf(task.startAt),
  dueAt: instantOf(task.dueAt),
  estimateMinutes: task.estimateMinutes ?? null,
});
/** The schedule a stored work item carries, in the same comparable form. */
const scheduleOfRow = (item: { scheduledAt: Date | null; dueAt: Date | null; estimateMinutes: number | null }) => ({
  scheduledAt: item.scheduledAt?.getTime() ?? null,
  dueAt: item.dueAt?.getTime() ?? null,
  estimateMinutes: item.estimateMinutes ?? null,
});
const sameSchedule = (a: ReturnType<typeof scheduleOfTask>, b: ReturnType<typeof scheduleOfTask>) =>
  a.scheduledAt === b.scheduledAt && a.dueAt === b.dueAt && a.estimateMinutes === b.estimateMinutes;

/**
 * The columns the planner actually changed between the plan it saw and the plan it sent. A field it left alone is not
 * written, so a date the owner moved since is not undone because the planner edited some other field.
 */
const scheduleColumnsChangedBy = (before: PlanTask, after: PlanTask) => {
  const a = scheduleOfTask(before);
  const b = scheduleOfTask(after);
  const written = workItemScheduleFromPlanTask(after);
  return {
    ...(a.scheduledAt !== b.scheduledAt ? { scheduledAt: written.scheduledAt } : {}),
    ...(a.dueAt !== b.dueAt ? { dueAt: written.dueAt } : {}),
    ...(a.estimateMinutes !== b.estimateMinutes ? { estimateMinutes: written.estimateMinutes } : {}),
  };
};

const instantOf = (value: string | undefined): number | null =>
  value === undefined ? null : (parseOffsetTimestamp(value)?.getTime() ?? null);

const plansEqual = (a: OutcomePlanView | null, b: OutcomePlanView): boolean => {
  if (!a) return false;
  const norm = (p: OutcomePlanView) => ({
    notes: p.notes?.trim() ? p.notes.trim() : null,
    tasks: p.tasks.map((task) => ({
      key: task.key,
      title: task.title,
      instructions: task.instructions,
      botId: task.botId,
      dependsOn: task.dependsOn ?? [],
      covers: task.covers,
      nature: task.nature,
      // Compared as instants, so the same moment written with another offset is not a change.
      startAt: instantOf(task.startAt),
      dueAt: instantOf(task.dueAt),
      estimateMinutes: task.estimateMinutes ?? null,
    })),
  });
  return JSON.stringify(norm(a)) === JSON.stringify(norm(b));
};

/**
 * Validates and saves structured task plans on a Contract Revision (specs/004.9).
 */
export class OutcomePlanService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly outcomes: Pick<OutcomeService, "getInTransaction">,
    private readonly messaging?: AgentMessaging
  ) {}

  async savePlan(outcomeId: string, input: SavePlanInput, actor: ActorRef): Promise<OutcomeDetail> {
    return outcomeWrite(this.prisma, `outcome-plan:${outcomeId}`, input.clientRequestId, input, async (tx) => {
      const outcome = await lockOutcome(tx, outcomeId);
      if (outcome.status === "accepted" || outcome.status === "cancelled") {
        throw outcomeApiError("outcome_terminal", `This goal is ${outcome.status}`, {
          currentStatus: outcome.status,
        });
      }
      const revision = outcome.currentRevisionId
        ? await tx.outcomeContractRevision.findUnique({
            where: { id: outcome.currentRevisionId },
            include: { criteria: { orderBy: { ordinal: "asc" } } },
          })
        : null;
      if (!revision || revision.revision !== input.expectedRevision || revision.status === "superseded") {
        throw outcomeApiError("plan_revision_conflict", "The contract revision changed; reload before saving plan", {
          currentRevision: revision?.revision ?? null,
        });
      }

      const rawNotes = input.notes === undefined ? null : input.notes.trim() || null;
      if (rawNotes && rawNotes.length > PLAN_LIMITS.notesChars) {
        throw new ApiError(400, "invalid_request", `Plan notes must be <= ${PLAN_LIMITS.notesChars} characters`, {
          field: "notes",
        });
      }
      if (!input.tasks.length || input.tasks.length > PLAN_LIMITS.maxTasks) {
        throw new ApiError(
          400,
          "invalid_request",
          `Plan must contain between 1 and ${PLAN_LIMITS.maxTasks} tasks`,
          { field: "tasks", limit: PLAN_LIMITS.maxTasks }
        );
      }

      const normalizedTasks: PlanTask[] = [];
      const seenKeys = new Set<string>();
      const checkedBots = new Map<string, boolean>();
      for (const rawTask of input.tasks) {
        const key = typeof rawTask.key === "string" ? rawTask.key.trim() : "";
        if (!key || key.length > PLAN_LIMITS.keyChars) {
          throw new ApiError(400, "invalid_request", "Each task requires a valid key", { field: "key", key });
        }
        if (seenKeys.has(key)) {
          throw new ApiError(400, "invalid_request", `Duplicate task key "${key}"`, { field: "key", key });
        }
        seenKeys.add(key);

        if (!(PLAN_TASK_NATURES as readonly unknown[]).includes(rawTask.nature)) {
          throw new ApiError(400, "invalid_request", `Task "${key}" must specify nature ("deliverable" or "action")`, {
            field: "nature",
            key,
          });
        }
        const title = rawTask.title.trim();
        if (!title || title.length > PLAN_LIMITS.titleChars) {
          throw new ApiError(400, "invalid_request", `Task "${key}" has an invalid title`, { field: "title", key });
        }
        const instructions = rawTask.instructions.trim();
        if (!instructions || instructions.length > PLAN_LIMITS.instructionsChars) {
          throw new ApiError(400, "invalid_request", `Task "${key}" has invalid instructions`, {
            field: "instructions",
            key,
          });
        }
        const schedule = validatePlanSchedule(rawTask);
        if (!schedule.ok) {
          throw outcomeApiError("invalid_schedule", `Task "${key}" has an invalid schedule`, { key, fields: schedule.fields });
        }
        const botId = rawTask.botId.trim();
        let runnable = checkedBots.get(botId);
        if (runnable === undefined) {
          runnable = await isBotRunnable(tx, botId);
          checkedBots.set(botId, runnable);
        }
        if (!runnable) {
          throw new ApiError(400, "invalid_request", `Assigned Bot ${botId} for task "${key}" is not active or runnable`, {
            field: "botId",
            key,
            botId,
          });
        }
        normalizedTasks.push(normalizePlanTask(rawTask));
      }

      for (const task of normalizedTasks) {
        for (const dep of task.dependsOn ?? []) {
          if (!seenKeys.has(dep)) {
            throw new ApiError(400, "invalid_request", `Task "${task.key}" depends on unknown key "${dep}"`, {
              field: "dependsOn",
              key: task.key,
              missingDependency: dep,
            });
          }
        }
      }

      const cycleKeys = findCycleKeys(normalizedTasks);
      if (cycleKeys.length) {
        throw outcomeApiError(
          "plan_cycle",
          `Task dependencies form a cycle involving: ${cycleKeys.join(", ")}`,
          { keys: cycleKeys }
        );
      }

      const criterionById = new Map(revision.criteria.map((criterion) => [criterion.id, criterion]));
      const coveredRequiredIds = new Set<string>();
      for (const task of normalizedTasks) {
        for (const criterionId of task.covers) {
          const found = criterionById.get(criterionId);
          if (!found) {
            throw new ApiError(400, "invalid_request", `Task "${task.key}" covers unknown criterion ${criterionId}`, {
              field: "covers",
              key: task.key,
              criterionId,
            });
          }
          if (found.required) coveredRequiredIds.add(criterionId);
        }
      }
      const uncoveredCriterionIds = revision.criteria
        .filter((criterion) => criterion.required && !coveredRequiredIds.has(criterion.id))
        .map((criterion) => criterion.id);
      if (uncoveredCriterionIds.length) {
        throw outcomeApiError(
          "plan_uncovered_criteria",
          `Plan must cover all required acceptance criteria (${uncoveredCriterionIds.join(", ")})`,
          { uncoveredCriterionIds }
        );
      }

      const nextPlan: OutcomePlanView = {
        ...(rawNotes ? { notes: rawNotes } : {}),
        tasks: normalizedTasks,
      };
      const existingPlan = parseOutcomePlan(revision.plan);
      if (plansEqual(existingPlan, nextPlan)) {
        throw outcomeApiError("plan_unchanged", "Plan matches the currently saved plan");
      }

      if (revision.status !== "draft" && revision.status !== "pending_approval") {
        if (revision.status !== "approved") {
          throw outcomeApiError("invalid_outcome_transition", `Cannot save plan for revision in status ${revision.status}`, {
            currentStatus: revision.status,
          });
        }
        await this.applyApprovedPlanChanges(
          tx,
          outcomeId,
          revision.id,
          revision.revision,
          existingPlan,
          nextPlan,
          actor,
          input.clientRequestId
        );
        await recomputeOutcomeStatus(tx, outcomeId, actor);
      } else {
        await tx.outcomeContractRevision.update({
          where: { id: revision.id },
          data: { plan: toJson(nextPlan) },
        });
      }
      await appendOutcomeEvent(tx, "outcome.plan.saved", outcomeId, {
        actor,
        idempotencyKey: input.clientRequestId,
        contractRevision: revision.revision,
        payload: { revision: revision.revision, taskKeys: normalizedTasks.map((task) => task.key) },
      });
      return this.outcomes.getInTransaction(tx, outcomeId);
    });
  }

  private async applyApprovedPlanChanges(
    tx: Tx,
    outcomeId: string,
    revisionId: string,
    revisionNumber: number,
    existingPlan: OutcomePlanView | null,
    nextPlan: OutcomePlanView,
    actor: ActorRef,
    clientRequestId: string
  ) {
    const workItems = await tx.outcomeWorkItem.findMany({
      where: { outcomeId, contractRevisionId: revisionId },
      orderBy: { ordinal: "asc" },
    });
    const lastOutcomeItem = await tx.outcomeWorkItem.findFirst({
      where: { outcomeId },
      orderBy: { ordinal: "desc" },
      select: { ordinal: true },
    });
    let nextOrdinal = lastOutcomeItem?.ordinal ?? 0;

    const existingPlanTaskByKey = new Map((existingPlan?.tasks ?? []).map((task) => [task.key, task]));
    const existingItemByKey = new Map(
      workItems.filter((item) => item.planKey).map((item) => [item.planKey!, item])
    );
    const keyByItemId = new Map(
      workItems.filter((item) => item.planKey).map((item) => [item.id, item.planKey!])
    );
    const nextTaskByKey = new Map(nextPlan.tasks.map((task) => [task.key, task]));

    const isUnlocked = (item: typeof workItems[number]) =>
      item.executorType === "agent" && item.status === "queued" && item.rootRunId === null;

    // 1. Verify all started/finished/enqueued tasks appear verbatim without modification.
    for (const [planKey, item] of existingItemByKey) {
      if (isUnlocked(item)) continue;
      const candidate = nextTaskByKey.get(planKey);
      if (!candidate) {
        throw outcomeApiError("plan_task_locked", `Task "${planKey}" is already ${item.status} and cannot be removed`, {
          key: planKey,
        });
      }
      const prevTask = existingPlanTaskByKey.get(planKey);
      const currentDepKeys = asStringList(item.dependsOn).map((depId) => keyByItemId.get(depId) ?? depId);
      const nextDepKeys = candidate.dependsOn ?? [];
      const natureDiffers = prevTask ? prevTask.nature !== candidate.nature : false;
      const coversDiffers = prevTask ? !sameStringArray(prevTask.covers, candidate.covers) : false;
      if (
        item.title !== candidate.title ||
        item.instructions !== candidate.instructions ||
        item.botId !== candidate.botId ||
        !sameStringArray(currentDepKeys, nextDepKeys) ||
        natureDiffers ||
        coversDiffers ||
        // The planner is shown the saved plan, so what it sends back is compared with that plan. The owner may have
        // moved the task since, which changes the task row but not the plan; that must not make an echo look like a change.
        (prevTask ? !sameSchedule(scheduleOfTask(prevTask), scheduleOfTask(candidate)) : !sameSchedule(scheduleOfRow(item), scheduleOfTask(candidate)))
      ) {
        throw outcomeApiError(
          "plan_task_locked",
          `Task "${planKey}" has already started or finished and cannot be modified`,
          { key: planKey }
        );
      }
    }

    // 2. Remove unstarted tasks dropped from the updated plan.
    for (const [planKey, item] of existingItemByKey) {
      if (nextTaskByKey.has(planKey) || !isUnlocked(item)) continue;
      await tx.idempotencyRecord.deleteMany({
        where: { scope: `outcome-turn:${item.id}`, status: "processing" },
      });
      await transitionWorkItem(tx, {
        workItemId: item.id,
        to: "cancelled",
        reason: "plan_task_removed",
        actor,
        idempotencyKey: `save-plan:${clientRequestId}:remove:${item.id}`,
      });
    }

    // 3. Materialize new tasks and update modified unstarted tasks in topological order.
    const itemIdByKey = new Map<string, string>(
      [...existingItemByKey.entries()]
        .filter(([planKey]) => nextTaskByKey.has(planKey))
        .map(([planKey, item]) => [planKey, item.id])
    );

    for (const task of topologicalPlanOrder(nextPlan.tasks)) {
      const existing = existingItemByKey.get(task.key);
      const depIds = (task.dependsOn ?? []).map((depKey) => {
        const depId = itemIdByKey.get(depKey);
        if (!depId) {
          throw new ApiError(400, "invalid_request", `Dependency "${depKey}" for task "${task.key}" could not be resolved`, {
            field: "dependsOn",
            key: task.key,
          });
        }
        return depId;
      });

      if (!existing) {
        nextOrdinal += 1;
        const created = await tx.outcomeWorkItem.create({
          data: {
            outcomeId,
            contractRevisionId: revisionId,
            botId: task.botId,
            executorType: "agent",
            kind: "initial",
            title: task.title,
            instructions: task.instructions,
            planKey: task.key,
            dependsOn: depIds,
            status: "queued",
            ordinal: nextOrdinal,
            ...workItemScheduleFromPlanTask(task),
          },
        });
        itemIdByKey.set(task.key, created.id);
        await appendOutcomeEvent(tx, "outcome.work_item.created", outcomeId, {
          actor,
          contractRevision: revisionNumber,
          workItemId: created.id,
          idempotencyKey: `${clientRequestId}:${task.key}`,
          payload: { workItemId: created.id, executorType: "agent", kind: "initial" },
        });
        if (this.messaging) {
          await enqueueOutcomeTurn(tx, this.messaging, {
            workItemId: created.id,
            content: created.instructions,
            reason: "start",
            clientId: `outcome-plan:${outcomeId}:${revisionNumber}:${created.id}:${clientRequestId}`,
          });
        }
        continue;
      }

      if (!isUnlocked(existing)) continue;

      const currentDeps = asStringList(existing.dependsOn);
      // The saved plan is the baseline for the schedule: if the planner left it as it was, the task keeps whatever
      // the owner has since set. Only a schedule the planner actually changed is written to the task.
      const prevTask = existingPlanTaskByKey.get(task.key);
      // With no saved plan to compare against (a task the plan never described), the task row is the baseline.
      const scheduleColumns = prevTask
        ? scheduleColumnsChangedBy(prevTask, task)
        : sameSchedule(scheduleOfRow(existing), scheduleOfTask(task))
          ? {}
          : workItemScheduleFromPlanTask(task);
      const scheduleChangedByPlanner = Object.keys(scheduleColumns).length > 0;
      const changed =
        existing.title !== task.title ||
        existing.instructions !== task.instructions ||
        existing.botId !== task.botId ||
        !sameStringArray(currentDeps, depIds) ||
        scheduleChangedByPlanner;
      if (changed) {
        await tx.outcomeWorkItem.update({
          where: { id: existing.id },
          data: {
            title: task.title,
            instructions: task.instructions,
            botId: task.botId,
            dependsOn: depIds,
            ...scheduleColumns,
          },
        });
        if (this.messaging) {
          // Delete old processing record so enqueueOutcomeTurn does not hit idempotency_conflict on updated payload.
          await tx.idempotencyRecord.deleteMany({
            where: { scope: `outcome-turn:${existing.id}`, status: "processing" },
          });
          await enqueueOutcomeTurn(tx, this.messaging, {
            workItemId: existing.id,
            content: task.instructions,
            reason: "start",
            clientId: `outcome-plan:${outcomeId}:${revisionNumber}:${existing.id}:${clientRequestId}`,
          });
        }
      }
    }

    await tx.outcomeContractRevision.update({
      where: { id: revisionId },
      data: { plan: toJson(nextPlan) },
    });
  }

  /**
   * Read-only extraction of a sanitized `OutcomeWorkflowTemplateV1` blueprint from an accepted
   * enterprise Outcome (`acceptedAt != null`). Personal-space drafts and unaccepted Outcomes are
   * strictly rejected so they can never be auto-exported to enterprise templates.
   */
  async extractAcceptedOutcomeWorkflowBlueprint(
    outcomeId: string,
    options?: ExtractAcceptedOutcomeBlueprintOptions
  ): Promise<ExtractedOutcomeWorkflowBlueprint> {
    return extractAcceptedOutcomeWorkflowBlueprint(this.prisma, outcomeId, options);
  }
}

export interface ExtractAcceptedOutcomeBlueprintOptions {
  /** Override environment lookup for deterministic tests. */
  env?: NodeJS.ProcessEnv;
}

export interface ExtractedOutcomeWorkflowBlueprint {
  blueprint: OutcomeWorkflowTemplateV1;
  strippedFields: string[];
  sourceOutcomeId: string;
  sourceContractRevisionId: string;
  acceptedAt: string;
}

const VALID_CAPABILITY_HINTS = new Set<string>(TEMPLATE_CAPABILITY_HINTS);

const readStringArray = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string").map((item) => item.trim()).filter(Boolean)
    : [];

/**
 * Extracts a read-only sanitized `OutcomeWorkflowTemplateV1` blueprint from an accepted enterprise
 * Outcome (`acceptedAt != null`). Never mutates the Outcome and strips historical approvals,
 * outputs, evidence, reviews, budgets, personal model bindings, and concrete user/bot IDs.
 */
export async function extractAcceptedOutcomeWorkflowBlueprint(
  prisma: PrismaClient,
  outcomeId: string,
  options: ExtractAcceptedOutcomeBlueprintOptions = {}
): Promise<ExtractedOutcomeWorkflowBlueprint> {
  const space = getServerSpaceConfig(options.env);
  if (space.spaceKind !== "enterprise") {
    throw new ApiError(
      403,
      "personal_space_export_forbidden",
      "Personal space Outcomes cannot be exported as enterprise workflow templates"
    );
  }

  const outcome = await prisma.outcome.findUnique({
    where: { id: outcomeId },
    include: {
      currentRevision: { include: { criteria: { orderBy: { ordinal: "asc" } } } },
      revisions: {
        where: { status: "approved" },
        orderBy: { revision: "desc" },
        take: 1,
        include: { criteria: { orderBy: { ordinal: "asc" } } },
      },
      workItems: { orderBy: { ordinal: "asc" } },
      decisions: { orderBy: { createdAt: "asc" } },
      outputs: { select: { id: true } },
      evidence: { select: { id: true } },
      reviews: { select: { id: true } },
      humanReceipts: { select: { id: true } },
      enterpriseDelegations: { select: { id: true, workItemId: true, purpose: true } },
    },
  });

  if (!outcome) {
    throw new ApiError(404, "outcome_not_found", "Outcome not found");
  }

  if (!outcome.enterpriseId || (space.enterpriseId && outcome.enterpriseId !== space.enterpriseId)) {
    throw new ApiError(
      403,
      "personal_space_export_forbidden",
      "Only enterprise Outcomes belonging to the active enterprise workspace can be exported"
    );
  }

  if (outcome.acceptedAt == null) {
    throw new ApiError(
      422,
      "outcome_not_accepted",
      "Only accepted Outcomes (acceptedAt != null) can be exported as workflow templates",
      { outcomeId: outcome.id, status: outcome.status }
    );
  }

  const revision =
    outcome.currentRevision?.status === "approved"
      ? outcome.currentRevision
      : outcome.revisions[0] ?? outcome.currentRevision;

  if (!revision || revision.status !== "approved") {
    throw new ApiError(
      422,
      "outcome_contract_not_approved",
      "Accepted Outcome must have an approved contract revision before blueprint extraction",
      { outcomeId: outcome.id }
    );
  }

  const strippedFields: string[] = [];
  if (outcome.ownerId) strippedFields.push("outcome.ownerId");
  if (outcome.ownerUserId) strippedFields.push("outcome.ownerUserId");
  if (outcome.botId) strippedFields.push("outcome.botId");
  if (Array.isArray(outcome.attachments) && outcome.attachments.length > 0) {
    strippedFields.push("outcome.attachments");
  }
  if (outcome.outputs.length > 0) strippedFields.push("outcome.outputs");
  if (outcome.evidence.length > 0) strippedFields.push("outcome.evidence");
  if (outcome.reviews.length > 0) strippedFields.push("outcome.reviews");
  if (outcome.humanReceipts.length > 0) strippedFields.push("outcome.humanReceipts");
  if (revision.executionBotId) strippedFields.push("contractRevision.executionBotId");
  if (revision.approvedBy) strippedFields.push("contractRevision.approvedBy");
  if (revision.approvedAt) strippedFields.push("contractRevision.approvedAt");
  if (revision.approvalProof != null) strippedFields.push("contractRevision.approvalProof");
  if (revision.budget != null) strippedFields.push("contractRevision.budget");

  const goalItems = readStringArray(revision.goal);
  const boundariesRecord = metadataRecord(revision.boundaries);
  const includedDeliverables = readStringArray(boundariesRecord.included);
  const excludedBoundaries = readStringArray(boundariesRecord.excluded);

  const objective =
    goalItems[0] || outcome.description.trim() || outcome.title.trim();
  const deliverables =
    includedDeliverables.length > 0
      ? includedDeliverables
      : goalItems.length > 1
        ? goalItems.slice(1)
        : [objective];

  const criteriaTemplates: OutcomeWorkflowTemplateV1["criteriaTemplates"] =
    revision.criteria.length > 0
      ? revision.criteria.map((criterion) => ({
          ordinal: criterion.ordinal,
          statement: criterion.statement,
          required: criterion.required,
          verificationMethod: criterion.verificationMethod,
          evidenceRequired: criterion.evidenceRequired,
        }))
      : [
          {
            ordinal: 1,
            statement: "All workflow deliverables satisfy the defined goal boundaries.",
            required: true,
            verificationMethod: "human_review",
            evidenceRequired: true,
          },
        ];

  const criterionOrdinalById = new Map<string, number>(
    revision.criteria.map((criterion) => [criterion.id, criterion.ordinal])
  );

  // Build abstract role slots without leaking concrete botId or userId.
  const roleSlots: RoleSlotSpec[] = [];
  const slotKeyByBotId = new Map<string, string>();
  const ensureSlotForBot = (
    botId: string | null | undefined,
    collaborationMode: "self" | "cross_employee_delegation",
    fallbackRoleName: string
  ): string => {
    if (botId && slotKeyByBotId.has(botId)) {
      return slotKeyByBotId.get(botId)!;
    }
    const isPrimary =
      collaborationMode === "self" &&
      (botId === revision.executionBotId || roleSlots.length === 0);
    const slotKey = isPrimary
      ? "role_primary"
      : collaborationMode === "cross_employee_delegation"
        ? `role_delegation_${roleSlots.length + 1}`
        : `role_assistant_${roleSlots.length + 1}`;
    const roleName = isPrimary ? "Primary Owner Assistant" : fallbackRoleName;
    roleSlots.push({
      slotKey,
      roleName,
      requiredBotTemplateId: null,
      collaborationMode,
    });
    if (botId) slotKeyByBotId.set(botId, slotKey);
    return slotKey;
  };

  const primarySlotKey = ensureSlotForBot(revision.executionBotId, "self", "Primary Owner Assistant");
  const delegatedWorkItemIds = new Set(
    outcome.enterpriseDelegations
      .map((item) => item.workItemId)
      .filter((id): id is string => typeof id === "string" && id.length > 0)
  );

  const parsedPlan = parseOutcomePlan(revision.plan);
  const taskTemplates: OutcomeWorkflowTemplateV1["taskTemplates"] = [];

  if (parsedPlan && parsedPlan.tasks.length > 0) {
    for (const task of parsedPlan.tasks) {
      const matchingWorkItem = outcome.workItems.find((item) => item.planKey === task.key);
      const isRemoteDelegation =
        matchingWorkItem?.executorType === "remote_delegation" ||
        (matchingWorkItem ? delegatedWorkItemIds.has(matchingWorkItem.id) : false);
      const isHuman = matchingWorkItem?.executorType === "human";
      const roleSlotKey = isRemoteDelegation
        ? ensureSlotForBot(null, "cross_employee_delegation", `Collaborator (${task.title})`)
        : task.botId === revision.executionBotId
          ? primarySlotKey
          : ensureSlotForBot(task.botId, "self", `Specialist (${task.title})`);

      const covers = task.covers
        .map((id) => criterionOrdinalById.get(id))
        .filter((ordinal): ordinal is number => typeof ordinal === "number");

      taskTemplates.push({
        planKey: task.key,
        title: task.title,
        instructions: task.instructions,
        roleSlotKey,
        executorType: isRemoteDelegation ? "remote_delegation" : isHuman ? "human" : "agent",
        dependsOn: [...(task.dependsOn ?? [])],
        covers: covers.length > 0 ? covers : [criteriaTemplates[0]!.ordinal],
        ...(task.estimateMinutes !== undefined ? { estimateMinutes: task.estimateMinutes } : {}),
      });
    }
  } else if (outcome.workItems.length > 0) {
    const planKeyByWorkItemId = new Map<string, string>();
    outcome.workItems.forEach((item, index) => {
      planKeyByWorkItemId.set(item.id, item.planKey?.trim() || `step_${index + 1}`);
    });
    for (const item of outcome.workItems) {
      const planKey = planKeyByWorkItemId.get(item.id)!;
      const isRemoteDelegation =
        item.executorType === "remote_delegation" || delegatedWorkItemIds.has(item.id);
      const roleSlotKey = isRemoteDelegation
        ? ensureSlotForBot(null, "cross_employee_delegation", `Collaborator (${item.title})`)
        : item.botId === revision.executionBotId
          ? primarySlotKey
          : ensureSlotForBot(item.botId, "self", `Specialist (${item.title})`);
      const dependsOn = asStringList(item.dependsOn)
        .map((depId) => planKeyByWorkItemId.get(depId) ?? depId)
        .filter((depKey) => depKey !== planKey);

      taskTemplates.push({
        planKey,
        title: item.title,
        instructions: item.instructions || item.title,
        roleSlotKey,
        executorType: isRemoteDelegation
          ? "remote_delegation"
          : item.executorType === "human"
            ? "human"
            : "agent",
        dependsOn,
        covers: [criteriaTemplates[0]!.ordinal],
        ...(item.estimateMinutes != null ? { estimateMinutes: item.estimateMinutes } : {}),
      });
    }
  } else {
    taskTemplates.push({
      planKey: "step_1",
      title: outcome.title,
      instructions: objective,
      roleSlotKey: primarySlotKey,
      executorType: "agent",
      dependsOn: [],
      covers: criteriaTemplates.map((criterion) => criterion.ordinal),
    });
  }

  const approvalGates: ApprovalGateSpec[] = [
    {
      gateKey: "contract_approval",
      afterPlanKey: null,
      title: "Contract & Reauthorization Approval",
      required: true,
    },
  ];
  for (const [index, decision] of outcome.decisions.entries()) {
    if (decision.resolvedBy) strippedFields.push(`decisions[${index}].resolvedBy`);
    if (decision.resolvedAt) strippedFields.push(`decisions[${index}].resolvedAt`);
    const relatedItem = decision.workItemId
      ? outcome.workItems.find((item) => item.id === decision.workItemId)
      : undefined;
    approvalGates.push({
      gateKey: `gate_${index + 1}`,
      afterPlanKey: relatedItem?.planKey ?? null,
      title: decision.problemSummary.trim() || decision.reasonCode || `Approval Gate ${index + 1}`,
      required: true,
    });
  }

  const kindMeta = metadataRecord(outcome.kindMeta);
  const rawPlugins = Array.isArray(kindMeta.requiredPlugins) ? kindMeta.requiredPlugins : [];
  const requiredPlugins = rawPlugins
    .map((entry) => {
      if (typeof entry === "string" && entry.trim()) {
        return { pluginId: entry.trim() };
      }
      if (entry && typeof entry === "object" && !Array.isArray(entry)) {
        const record = entry as Record<string, unknown>;
        if (typeof record.pluginId === "string" && record.pluginId.trim()) {
          return {
            pluginId: record.pluginId.trim(),
            ...(typeof record.scopeHint === "string" && record.scopeHint.trim()
              ? { scopeHint: record.scopeHint.trim() }
              : {}),
          };
        }
      }
      return null;
    })
    .filter((item): item is { pluginId: string; scopeHint?: string } => item !== null);

  const capabilityHints = readStringArray(kindMeta.capabilityHints).filter((hint): hint is TemplateCapabilityHint =>
    VALID_CAPABILITY_HINTS.has(hint)
  );

  let recurrenceSuggestion: OutcomeWorkflowTemplateV1["recurrenceSuggestion"] = null;
  if (kindMeta.recurrenceSuggestion && typeof kindMeta.recurrenceSuggestion === "object" && !Array.isArray(kindMeta.recurrenceSuggestion)) {
    const rec = kindMeta.recurrenceSuggestion as Record<string, unknown>;
    if (rec.scheduleKind === "cron" || rec.scheduleKind === "interval") {
      recurrenceSuggestion = {
        scheduleKind: rec.scheduleKind,
        cronExpression: typeof rec.cronExpression === "string" ? rec.cronExpression : null,
        intervalSeconds: typeof rec.intervalSeconds === "number" ? rec.intervalSeconds : null,
        timezoneMode: typeof rec.timezoneMode === "string" && rec.timezoneMode.trim() ? rec.timezoneMode.trim() : "installation",
      };
    }
  }

  const blueprint: OutcomeWorkflowTemplateV1 = {
    schemaVersion: "1",
    templateKind: "outcome_workflow",
    title: outcome.title.trim(),
    summary: outcome.description.trim() || objective,
    goalTemplate: {
      objective,
      deliverables,
      ...(excludedBoundaries.length > 0 ? { boundaries: excludedBoundaries } : {}),
    },
    criteriaTemplates,
    roleSlots,
    taskTemplates,
    approvalGates,
    ...(requiredPlugins.length > 0 ? { requiredPlugins } : {}),
    ...(capabilityHints.length > 0 ? { capabilityHints } : {}),
    recurrenceSuggestion,
  };

  return {
    blueprint,
    strippedFields: [...new Set(strippedFields)],
    sourceOutcomeId: outcome.id,
    sourceContractRevisionId: revision.id,
    acceptedAt: outcome.acceptedAt.toISOString(),
  };
}
