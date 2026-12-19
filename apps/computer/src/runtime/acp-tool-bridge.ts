import { randomUUID } from "node:crypto";
import { isAbsolute, relative, resolve } from "node:path";
import type {
  ComputerEvent,
  RunSideEffectSummary,
  SideEffectClassification,
} from "@outcomego/contracts";
import type { TurnAccessMode } from "@outcomego/contracts/outcome-plan";
import { isReadonlyConnectorRead } from "@outcomego/contracts/plugin-namespaces";
import {
  decodeDynamicArguments,
  resolveDynamicTool,
  type DynamicNamespaceDefinition,
  type DynamicToolDefinition,
} from "../dynamic-tool-gateway";
import { allowsCursorTool, researchNativeTools, strictNativeTools } from "./access-mode";

export type SideEffectRecordedEvent = Extract<ComputerEvent, { type: "side_effect.recorded" }>;

export interface AcpToolCallRequest {
  callId: string;
  toolName: string;
  namespace?: string | null;
  arguments?: unknown;
  declaredClassification?: SideEffectClassification;
  targetSummary?: string;
  actionId?: string;
}

export interface AcpToolExecutionOutput {
  output: unknown;
  externalRef?: string | null;
  noEffect?: boolean;
  uncertain?: boolean;
}

export type AcpToolExecutor = (input: {
  toolName: string;
  namespace: string | null;
  arguments: Record<string, unknown>;
  classification: SideEffectClassification;
  actionId: string;
  signal?: AbortSignal;
}) => Promise<AcpToolExecutionOutput>;

export interface AcpToolBridgeOptions {
  runId: string;
  turnId: string;
  botId: string;
  adapterId: string;
  cwd: string;
  workspaceRoot?: string;
  accessMode: TurnAccessMode;
  dynamicCatalog?: readonly DynamicNamespaceDefinition[];
  executeTool?: AcpToolExecutor;
  emitEvent: (event: ComputerEvent) => void;
  onAuditEvent?: (event: Record<string, unknown>) => void;
}

export interface AcpToolCallResult {
  ok: boolean;
  actionId: string;
  classification: SideEffectClassification;
  denied?: boolean;
  output?: unknown;
  error?: string;
}

const READ_ONLY_TOOL_NAMES = new Set([
  "Read",
  "ListSections",
  "RecallMemory",
  "GetDynamicTools",
  "AwaitShell",
  "WebSearch",
  "WebFetch",
  "SearchPlugins",
  "GetPlugin",
  "GetMcpServerStatus",
  "ListMachines",
  "ReadTranscript",
  "ReadAgentActivity",
  "Screenshot",
]);

const LOCAL_WRITE_TOOL_NAMES = new Set([
  "Write",
  "Edit",
  "TodoWrite",
  "UpdateMemory",
  "GenerateImage",
  "UpdateRoutine",
]);

const EXTERNAL_SIDE_EFFECT_TOOL_NAMES = new Set([
  "SendToUser",
  "SendRichMessageToUser",
  "ReactToMessage",
  "SendEmail",
  "CreateDraft",
  "PostMessage",
  "CreateTicket",
  "UpdateTicket",
  "Webhook",
  "HttpPost",
  "GitPush",
  "Publish",
  "Approve",
  "Pay",
  "Transfer",
]);

const EXTERNAL_ACTION_VERB_PATTERN =
  /(?:^|_|-)(?:send|post|publish|push|email|mail|deliver|notify|webhook|dispatch|transfer|pay|approve|create_ticket|delete_remote|comment|reply|invite|revoke|mutate|submit)(?:$|_|-|[A-Z])/i;

const EXTERNAL_SHELL_COMMAND_PATTERN =
  /\b(?:git\s+push|curl\b.*(?:-X\s*(?:POST|PUT|PATCH|DELETE)|--data|-d\b|-F\b)|wget\b.*--post|gh\s+(?:pr|issue|release)\s+(?:create|comment|close|merge)|npm\s+publish|bun\s+publish|sendmail|mailx|scp\b|rsync\b.*@)\b/i;

const READ_ONLY_SHELL_COMMAND_PATTERN =
  /^\s*(?:ls|pwd|cat|head|tail|rg|grep|find|wc|stat|git\s+(?:status|log|diff|show|branch)|echo)\b/;

const PATH_ARGUMENT_KEYS = ["path", "filePath", "file_path", "targetPath", "cwd", "working_directory"] as const;

const isSideEffectClassification = (value: unknown): value is SideEffectClassification =>
  value === "read_only" || value === "local_write" || value === "external_side_effect";

const SIDE_EFFECT_RISK_RANK: Record<SideEffectClassification, number> = {
  read_only: 0,
  local_write: 1,
  external_side_effect: 2,
};

function inferAcpToolSideEffect(input: {
  toolName: string;
  namespace?: string | null;
  arguments?: Record<string, unknown>;
}): SideEffectClassification {
  const toolName = input.toolName.trim();
  const namespace = input.namespace?.trim() || null;

  if (EXTERNAL_SIDE_EFFECT_TOOL_NAMES.has(toolName)) {
    return "external_side_effect";
  }

  if (toolName === "Shell" || toolName === "ExternalShell") {
    const command = typeof input.arguments?.command === "string" ? input.arguments.command : "";
    if (EXTERNAL_SHELL_COMMAND_PATTERN.test(command)) return "external_side_effect";
    if (command && READ_ONLY_SHELL_COMMAND_PATTERN.test(command) && !/[>|;&`$(]/.test(command)) {
      return "read_only";
    }
    return "local_write";
  }

  if (namespace && namespace !== "cursor" && namespace !== "first-party") {
    if (isReadonlyConnectorRead({ source: "mcp", name: toolName })) return "read_only";
    return "external_side_effect";
  }

  if (READ_ONLY_TOOL_NAMES.has(toolName)) {
    return "read_only";
  }
  if (LOCAL_WRITE_TOOL_NAMES.has(toolName)) {
    return "local_write";
  }
  if (EXTERNAL_ACTION_VERB_PATTERN.test(toolName)) {
    return "external_side_effect";
  }
  if (isReadonlyConnectorRead({ source: namespace ?? "mcp", name: toolName })) {
    return "read_only";
  }
  return "local_write";
}

/**
 * Classifies an ACP tool invocation into `read_only`, `local_write`, or `external_side_effect`.
 * Runs internal classification rules first and only allows `declaredClassification` to escalate
 * risk (never downgrade `external_side_effect` or `local_write` to `read_only`).
 */
export function classifyAcpToolSideEffect(input: {
  toolName: string;
  namespace?: string | null;
  arguments?: Record<string, unknown>;
  declaredClassification?: SideEffectClassification;
}): SideEffectClassification {
  const inferred = inferAcpToolSideEffect(input);
  if (
    isSideEffectClassification(input.declaredClassification) &&
    SIDE_EFFECT_RISK_RANK[input.declaredClassification] > SIDE_EFFECT_RISK_RANK[inferred]
  ) {
    return input.declaredClassification;
  }
  return inferred;
}

/**
 * Produces a content-free, sanitized target summary (never including message bodies, prompts, or secrets).
 */
export function sanitizeSideEffectTargetSummary(
  toolName: string,
  namespace: string | null,
  explicitSummary?: string
): string {
  const base = (explicitSummary?.trim() || (namespace ? `${namespace}/${toolName}` : toolName))
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\b(?:sk-[a-zA-Z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._~+/-]+=*)\b/gi, "[redacted]")
    .trim();
  return base.slice(0, 120) || toolName;
}

const isPathWithinRoot = (candidate: string, allowedRoot: string): boolean => {
  const normalizedRoot = resolve(allowedRoot);
  const resolvedCandidate = isAbsolute(candidate)
    ? resolve(candidate)
    : resolve(normalizedRoot, candidate);
  const rel = relative(normalizedRoot, resolvedCandidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

const isDefiniteNoEffectError = (error: unknown): boolean => {
  if (!error || typeof error !== "object") return false;
  const record = error as Record<string, unknown>;
  if (record.noEffect === true) return true;
  if (record.uncertain === true) return false;
  const status = typeof record.status === "number" ? record.status : null;
  if (status !== null && status >= 400 && status < 500 && status !== 408 && status !== 409) {
    return true;
  }
  const code = typeof record.code === "string" ? record.code.toLowerCase() : "";
  return (
    code === "invalid_arguments" ||
    code === "permission_denied" ||
    code === "validation_error" ||
    code === "no_effect"
  );
};

/**
 * Routes all ACP external tool callbacks through OutcomeGo's `DynamicToolGateway`,
 * `access-mode` boundary, authorized workspace directory check, and `external_side_effect`
 * pre-registration ledger.
 */
export class AcpToolBridge {
  private readonly sideEffects = new Map<string, RunSideEffectSummary>();

  constructor(private readonly options: AcpToolBridgeOptions) {}

  getAllSideEffects(): RunSideEffectSummary[] {
    return [...this.sideEffects.values()].map((item) => ({ ...item }));
  }

  getPendingExternalSideEffects(): RunSideEffectSummary[] {
    return [...this.sideEffects.values()]
      .filter((item) => item.classification === "external_side_effect" && item.status === "pending")
      .map((item) => ({ ...item }));
  }

  hasPendingExternalSideEffects(): boolean {
    for (const item of this.sideEffects.values()) {
      if (item.classification === "external_side_effect" && item.status === "pending") {
        return true;
      }
    }
    return false;
  }

  /**
   * Registers an ACP-native external action that was initiated without a resolved receipt
   * (for example, when an ACP runtime emits a side-effect notification directly).
   */
  recordSideEffect(input: {
    actionId?: string;
    actionType: string;
    classification: SideEffectClassification;
    targetSummary?: string;
    status: "pending" | "confirmed" | "failed_no_effect";
    externalRef?: string | null;
    initiatedAt?: string;
    resolvedAt?: string | null;
  }): RunSideEffectSummary {
    const actionId = input.actionId?.trim() || `acp-se-${randomUUID()}`;
    const existing = this.sideEffects.get(actionId);
    const nowIso = new Date().toISOString();
    const initiatedAt = existing?.initiatedAt ?? input.initiatedAt ?? nowIso;
    const resolvedAt =
      input.status === "pending"
        ? null
        : input.resolvedAt ?? existing?.resolvedAt ?? nowIso;
    const summary: RunSideEffectSummary = {
      actionId,
      actionType: input.actionType,
      classification: input.classification,
      targetSummary: sanitizeSideEffectTargetSummary(
        input.actionType,
        null,
        input.targetSummary ?? existing?.targetSummary
      ),
      status: input.status,
      initiatedAt,
      resolvedAt,
    };
    this.sideEffects.set(actionId, summary);

    const event: SideEffectRecordedEvent = {
      type: "side_effect.recorded",
      turnId: this.options.turnId,
      actionId: summary.actionId,
      actionType: summary.actionType,
      classification: summary.classification,
      targetSummary: summary.targetSummary,
      ...(input.externalRef !== undefined ? { externalRef: input.externalRef } : {}),
      status: summary.status,
      initiatedAt: summary.initiatedAt,
      ...(summary.resolvedAt ? { resolvedAt: summary.resolvedAt } : {}),
    };
    this.options.emitEvent(event);
    return { ...summary };
  }

  private emitAudit(payload: Record<string, unknown>): void {
    const record = {
      runId: this.options.runId,
      botId: this.options.botId,
      adapterId: this.options.adapterId,
      occurredAt: new Date().toISOString(),
      ...payload,
    };
    this.options.onAuditEvent?.(record);
    console.warn(JSON.stringify(record));
  }

  private checkAccessBoundary(
    toolName: string,
    namespace: string | null,
    classification: SideEffectClassification,
    args: Record<string, unknown>
  ): string | null {
    const { accessMode, cwd, workspaceRoot } = this.options;

    if (accessMode === "readonly_strict") {
      if (classification !== "read_only") {
        return `Tool "${toolName}" (${classification}) is denied under accessMode "readonly_strict".`;
      }
      const allowed =
        strictNativeTools.has(toolName) ||
        allowsCursorTool({ accessMode }, toolName) ||
        (namespace !== null &&
          namespace !== "cursor" &&
          isReadonlyConnectorRead({ source: "mcp", name: toolName }));
      if (!allowed) {
        return `Tool "${toolName}" is not permitted under accessMode "readonly_strict".`;
      }
    } else if (accessMode === "research_readonly") {
      if (classification === "external_side_effect") {
        return `Tool "${toolName}" (external_side_effect) is denied under accessMode "research_readonly".`;
      }
      const allowed =
        researchNativeTools.has(toolName) ||
        allowsCursorTool({ accessMode }, toolName) ||
        (namespace !== null &&
          namespace !== "cursor" &&
          isReadonlyConnectorRead({ source: "mcp", name: toolName }));
      if (!allowed) {
        return `Tool "${toolName}" is not permitted under accessMode "research_readonly".`;
      }
    }

    const allowedRoot = workspaceRoot ?? cwd;
    for (const key of PATH_ARGUMENT_KEYS) {
      const value = args[key];
      if (typeof value === "string" && value.trim()) {
        if (!isPathWithinRoot(value.trim(), cwd) && !isPathWithinRoot(value.trim(), allowedRoot)) {
          return `Path argument "${key}" escapes the authorized Bot workspace boundary.`;
        }
      }
    }

    return null;
  }

  async invokeTool(request: AcpToolCallRequest, signal?: AbortSignal): Promise<AcpToolCallResult> {
    const toolName = request.toolName.trim();
    const namespace = request.namespace?.trim() || null;
    const actionId = request.actionId?.trim() || `acp-act-${request.callId || randomUUID()}`;

    let decodedArgs: Record<string, unknown>;
    try {
      decodedArgs = decodeDynamicArguments(request.arguments);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.emitAudit({
        event: "acp.tool_denied",
        toolName,
        namespace,
        reason: "invalid_arguments",
      });
      return {
        ok: false,
        actionId,
        classification: "read_only",
        denied: true,
        error: message,
      };
    }

    const classification = classifyAcpToolSideEffect({
      toolName,
      namespace,
      arguments: decodedArgs,
      declaredClassification: request.declaredClassification,
    });

    const boundaryDenial = this.checkAccessBoundary(toolName, namespace, classification, decodedArgs);
    if (boundaryDenial) {
      this.emitAudit({
        event: "acp.tool_denied",
        toolName,
        namespace,
        classification,
        accessMode: this.options.accessMode,
        reason: "access_boundary_violation",
      });
      return {
        ok: false,
        actionId,
        classification,
        denied: true,
        error: boundaryDenial,
      };
    }

    let resolvedTool: DynamicToolDefinition | null = null;
    let validatedArgs: Record<string, unknown> = decodedArgs;
    if (this.options.dynamicCatalog && this.options.dynamicCatalog.length > 0 && namespace) {
      try {
        const resolved = resolveDynamicTool(this.options.dynamicCatalog, {
          namespace,
          toolName,
          arguments: decodedArgs,
        });
        resolvedTool = resolved.tool;
        validatedArgs =
          resolved.arguments && typeof resolved.arguments === "object" && !Array.isArray(resolved.arguments)
            ? (resolved.arguments as Record<string, unknown>)
            : decodedArgs;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.emitAudit({
          event: "acp.tool_denied",
          toolName,
          namespace,
          classification,
          reason: "dynamic_gateway_rejected",
        });
        return {
          ok: false,
          actionId,
          classification,
          denied: true,
          error: message,
        };
      }
    }

    const targetSummary = sanitizeSideEffectTargetSummary(
      resolvedTool ? `${namespace}/${resolvedTool.name}` : toolName,
      resolvedTool ? null : namespace,
      request.targetSummary
    );

    if (classification === "external_side_effect") {
      this.recordSideEffect({
        actionId,
        actionType: namespace ? `${namespace}/${toolName}` : toolName,
        classification: "external_side_effect",
        targetSummary,
        status: "pending",
      });
    }

    if (!this.options.executeTool) {
      if (classification === "external_side_effect") {
        this.recordSideEffect({
          actionId,
          actionType: namespace ? `${namespace}/${toolName}` : toolName,
          classification: "external_side_effect",
          targetSummary,
          status: "failed_no_effect",
        });
      }
      return {
        ok: false,
        actionId,
        classification,
        denied: true,
        error: `No tool executor is bound for "${toolName}".`,
      };
    }

    try {
      const execution = await this.options.executeTool({
        toolName,
        namespace,
        arguments: validatedArgs,
        classification,
        actionId,
        signal,
      });

      if (classification === "external_side_effect") {
        if (execution.uncertain) {
          // Remain pending until verified by the Bot's sole owner.
        } else if (execution.noEffect) {
          this.recordSideEffect({
            actionId,
            actionType: namespace ? `${namespace}/${toolName}` : toolName,
            classification: "external_side_effect",
            targetSummary,
            externalRef: execution.externalRef ?? null,
            status: "failed_no_effect",
          });
        } else {
          this.recordSideEffect({
            actionId,
            actionType: namespace ? `${namespace}/${toolName}` : toolName,
            classification: "external_side_effect",
            targetSummary,
            externalRef: execution.externalRef ?? null,
            status: "confirmed",
          });
        }
      }

      return {
        ok: true,
        actionId,
        classification,
        output: execution.output,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (classification === "external_side_effect" && isDefiniteNoEffectError(error)) {
        this.recordSideEffect({
          actionId,
          actionType: namespace ? `${namespace}/${toolName}` : toolName,
          classification: "external_side_effect",
          targetSummary,
          status: "failed_no_effect",
        });
      }
      // For uncertain/transport/timeout errors on external_side_effect, intentionally leave
      // status as "pending" so abnormal interruption enters paused_needs_verification.
      return {
        ok: false,
        actionId,
        classification,
        error: message,
      };
    }
  }
}
