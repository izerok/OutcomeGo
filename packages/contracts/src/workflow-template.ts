import { stripDisallowedTemplateFields } from "./bot-recipe";

export const TEMPLATE_CAPABILITY_HINTS = ["reasoning", "image", "voice", "browser"] as const;
export type TemplateCapabilityHint = (typeof TEMPLATE_CAPABILITY_HINTS)[number];

export const TEMPLATE_POLICY_STATUSES = [
  "active",
  "review_required",
  "paused_by_policy",
  "paused_by_auth",
] as const;
export type TemplatePolicyStatus = (typeof TEMPLATE_POLICY_STATUSES)[number];

export const TEMPLATE_ENTITY_TYPES = ["bot", "outcome", "routine"] as const;
export type TemplateEntityType = (typeof TEMPLATE_ENTITY_TYPES)[number];

export interface TemplatePolicyDirective {
  policyId: string;
  policyType: string;
  policyVersion: string;
  enforcement: "mandatory" | "advisory";
  action: "pause_active" | "block_new_import" | "require_reauth";
  summary?: string;
}

export interface EnterpriseBotTemplateV1 {
  schemaVersion: "1";
  templateKind: "enterprise_bot";
  profile: {
    name: string;
    title?: string;
    description: string;
    avatarColor?: string;
    avatarShape?: string;
  };
  instructions: string;
  memory: Array<{ kind: "profile" | "log"; content: string }>;
  skills: Array<{ name: string; description?: string; content: string }>;
  routines: Array<{
    slug: string;
    name?: string;
    description: string;
    content: string;
    scheduleText?: string;
  }>;
  requiredPlugins: Array<{ pluginId: string; scopeHint?: string }>;
  capabilityHints?: TemplateCapabilityHint[];
  runtimeEngine?: "pi" | "acp";
  gettingStarted?: { skill: string };
  mandatoryPolicies?: TemplatePolicyDirective[];
}

export interface RoleSlotSpec {
  slotKey: string;
  roleName: string;
  requiredBotTemplateId?: string | null;
  collaborationMode: "self" | "cross_employee_delegation";
}

export interface ApprovalGateSpec {
  gateKey: string;
  afterPlanKey?: string | null;
  title: string;
  required: boolean;
}

export interface OutcomeWorkflowTemplateV1 {
  schemaVersion: "1";
  templateKind: "outcome_workflow";
  title: string;
  summary: string;
  goalTemplate: {
    objective: string;
    deliverables: string[];
    boundaries?: string[];
  };
  criteriaTemplates: Array<{
    ordinal: number;
    statement: string;
    required: boolean;
    verificationMethod: "human_review" | "deterministic_check";
    evidenceRequired: boolean;
  }>;
  roleSlots: RoleSlotSpec[];
  taskTemplates: Array<{
    planKey: string;
    title: string;
    instructions: string;
    roleSlotKey: string;
    executorType: "agent" | "human" | "remote_delegation";
    dependsOn: string[];
    covers: number[];
    estimateMinutes?: number | null;
  }>;
  approvalGates?: ApprovalGateSpec[];
  requiredPlugins?: Array<{ pluginId: string; scopeHint?: string }>;
  capabilityHints?: TemplateCapabilityHint[];
  recurrenceSuggestion?: {
    scheduleKind: "cron" | "interval";
    cronExpression?: string | null;
    intervalSeconds?: number | null;
    timezoneMode: string;
  } | null;
  mandatoryPolicies?: TemplatePolicyDirective[];
}

export interface TemplateSanitizationIssue {
  code: string;
  fieldPath: string;
  message: string;
  severity: "warning" | "blocker";
}

export interface TemplateSanitizationReport {
  strippedFields: string[];
  warnings: TemplateSanitizationIssue[];
  blockers: TemplateSanitizationIssue[];
  canSubmit: boolean;
}

export interface WorkflowRoleAssignmentInput {
  slotKey: string;
  assigneeType: "self_bot" | "self_human" | "colleague_delegation";
  botId?: string | null;
  userId?: string | null;
}

export interface WorkflowReauthInput {
  ownerId: string;
  roleAssignments: WorkflowRoleAssignmentInput[];
  pluginGrants: Array<{ pluginId: string; connectionId?: string | null; approved: boolean }>;
  environmentId: string;
  chargebackProjectId: string;
  approvalConfirmed: boolean;
  recurrence?: {
    enabled: boolean;
    scheduleKind: "cron" | "interval";
    cronExpression?: string | null;
    intervalSeconds?: number | null;
    timezone: string;
  } | null;
}

export interface KnowledgeOrToolAssetView {
  id: string;
  kind: "skill" | "routine_draft" | "plugin_requirement" | "business_memory";
  name: string;
  description?: string;
  sourceTemplateId?: string | null;
  sourceTemplateVersion?: string | null;
  requiresReauthorization: boolean;
}

export interface TemplatePreflightResult {
  allowed: boolean;
  ownerAndProjectAuthorized: boolean;
  pluginAndDataGrantsValid: boolean;
  templateNotForceRevoked: boolean;
  policyVersionCurrent: boolean;
  blockingReasons: string[];
  unknownMandatoryPolicies?: string[];
  recommendedPolicyStatus: TemplatePolicyStatus;
  checkedAt: string;
}

const detectTaskDagCycle = (
  tasks: ReadonlyArray<{ planKey: string; dependsOn: readonly string[] }>
): string | null => {
  const byKey = new Map(tasks.map((task) => [task.planKey, task]));
  const state = new Map<string, "visiting" | "visited">();

  const visit = (key: string): string | null => {
    const current = state.get(key);
    if (current === "visiting") return key;
    if (current === "visited") return null;
    state.set(key, "visiting");
    const task = byKey.get(key);
    if (task) {
      for (const dep of task.dependsOn) {
        if (!byKey.has(dep)) {
          throw new Error(`Task ${key} depends on unknown planKey: ${dep}`);
        }
        const cycle = visit(dep);
        if (cycle) return cycle;
      }
    }
    state.set(key, "visited");
    return null;
  };

  for (const task of tasks) {
    const cycle = visit(task.planKey);
    if (cycle) return cycle;
  }
  return null;
};

/**
 * Parses and validates an `OutcomeWorkflowTemplateV1`, stripping disallowed model/budget/cost
 * bindings into `ignoredFields`, verifying role slot references, and rejecting DAG cycles.
 */
export const parseOutcomeWorkflowTemplateV1 = (
  raw: unknown
): { template: OutcomeWorkflowTemplateV1; ignoredFields: string[] } => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Workflow template must be an object");
  }
  const { sanitized, strippedFields } = stripDisallowedTemplateFields(
    raw as Record<string, unknown>
  );

  if (sanitized.schemaVersion !== "1") {
    throw new Error("Workflow template schemaVersion must be '1'");
  }
  if (sanitized.templateKind !== "outcome_workflow") {
    throw new Error("Workflow template templateKind must be 'outcome_workflow'");
  }
  if (typeof sanitized.title !== "string" || !sanitized.title.trim()) {
    throw new Error("Workflow template title is required");
  }
  if (typeof sanitized.summary !== "string") {
    throw new Error("Workflow template summary is required");
  }
  if (
    !sanitized.goalTemplate ||
    typeof sanitized.goalTemplate !== "object" ||
    Array.isArray(sanitized.goalTemplate)
  ) {
    throw new Error("Workflow template goalTemplate is required");
  }
  if (!Array.isArray(sanitized.criteriaTemplates) || sanitized.criteriaTemplates.length === 0) {
    throw new Error("Workflow template requires at least one acceptance criterion");
  }
  if (!Array.isArray(sanitized.roleSlots) || sanitized.roleSlots.length === 0) {
    throw new Error("Workflow template requires at least one roleSlot");
  }
  if (!Array.isArray(sanitized.taskTemplates) || sanitized.taskTemplates.length === 0) {
    throw new Error("Workflow template requires at least one taskTemplate");
  }

  const slotKeys = new Set<string>();
  for (const slot of sanitized.roleSlots as RoleSlotSpec[]) {
    if (!slot || typeof slot.slotKey !== "string" || !slot.slotKey.trim()) {
      throw new Error("Each roleSlot requires a non-empty slotKey");
    }
    if (slotKeys.has(slot.slotKey)) {
      throw new Error(`Duplicate roleSlot slotKey: ${slot.slotKey}`);
    }
    slotKeys.add(slot.slotKey);
  }

  const planKeys = new Set<string>();
  const tasks = sanitized.taskTemplates as OutcomeWorkflowTemplateV1["taskTemplates"];
  for (const task of tasks) {
    if (!task || typeof task.planKey !== "string" || !task.planKey.trim()) {
      throw new Error("Each taskTemplate requires a non-empty planKey");
    }
    if (planKeys.has(task.planKey)) {
      throw new Error(`Duplicate taskTemplate planKey: ${task.planKey}`);
    }
    planKeys.add(task.planKey);
    if (!slotKeys.has(task.roleSlotKey)) {
      throw new Error(`Task ${task.planKey} references unknown roleSlotKey: ${task.roleSlotKey}`);
    }
    if (!Array.isArray(task.dependsOn)) {
      throw new Error(`Task ${task.planKey} dependsOn must be an array`);
    }
  }

  const cycleAt = detectTaskDagCycle(tasks);
  if (cycleAt) {
    throw new Error(`Workflow template taskTemplates contains a cycle involving ${cycleAt}`);
  }

  return {
    template: sanitized as unknown as OutcomeWorkflowTemplateV1,
    ignoredFields: strippedFields,
  };
};
