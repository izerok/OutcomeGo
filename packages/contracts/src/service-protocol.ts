import type { ComputerEvent } from "./index";
import { isRuntimeEngine, normalizePiReasoningLevel, type PiReasoningLevel, type RuntimeEngine } from "./inference";
import type { TargetComputerContext } from "./execution-environment";
import type { CostBearerRef, RetryBudget } from "./model-governance";

export const COMPUTER_API_PATHS = {
  turns: "/v1/turns",
  inference: "/v1/infer",
  inferenceStream: "/v1/infer/stream",
  inferenceProviders: "/v1/inference/providers",
  inferenceCustomProviders: "/v1/inference/custom-providers",
  inferenceCustomProvider: (providerId: string) =>
    `/v1/inference/custom-providers/${encodeURIComponent(providerId)}`,
  inferenceSettingsVerify: "/v1/inference/settings/verify",
  imageGenerationProviders: "/v1/image-generation/providers",
  imageGenerationVerify: "/v1/image-generation/verify",
  imageGenerationTest: "/v1/image-generation/test",
  inferenceProvider: (providerId: string) =>
    `/v1/inference/providers/${encodeURIComponent(providerId)}`,
  inferenceProviderAuthSessions: (providerId: string) =>
    `/v1/inference/providers/${encodeURIComponent(providerId)}/auth-sessions`,
  inferenceAuthSession: (sessionId: string) =>
    `/v1/inference/auth-sessions/${encodeURIComponent(sessionId)}`,
  inferenceAuthSessionResponse: (sessionId: string) =>
    `/v1/inference/auth-sessions/${encodeURIComponent(sessionId)}/respond`,
  agentStores: "/v1/agent-stores",
  reconcileAgentStores: "/v1/agent-stores/reconcile",
  turnCancel: (runId: string) => `/v1/turns/${encodeURIComponent(runId)}/cancel`,
  backgroundShellsStop: (botId: string) => `/v1/bots/${encodeURIComponent(botId)}/background-shells/stop`,
  backgroundShellRunsStop: (botId: string) => `/v1/bots/${encodeURIComponent(botId)}/background-shells/stop-runs`,
  agentStore: (ownerId: string) => `/v1/agent-stores/${encodeURIComponent(ownerId)}`,
  runtimeDrain: "/v1/runtime/drain",
  runtimeWipeUserState: "/v1/runtime/wipe-user-state",
} as const;

export interface ComputerEnterprisePolicyEnvelope {
  spaceMode: "personal" | "enterprise";
  spaceId: string;
  enterpriseId?: string | null;
  ownerUserId?: string | null;
  ownershipEpoch?: number;
  modelSourceMode: "personal" | "hub_managed";
  hubGatewayUrl?: string | null;
  hubRouteHandle?: string | null;
  runtimeEngine?: RuntimeEngine;
  acpAdapterId?: string | null;
  hardBudgetGuard?: boolean;
  costBearer?: CostBearerRef | null;
}

export interface ComputerRuntimeDrainRequest {
  controlTokenEpoch: number;
  botIds?: string[];
  mode: "drain" | "freeze";
  reason?: string;
  timeoutMs?: number;
}

export interface ComputerRuntimeDrainResponse {
  status: "drained" | "timed_out_paused" | "failed";
  controlTokenEpoch: number;
  cancelledRunIds: string[];
  pendingVerificationRunIds: string[];
  releasedScreenSessions: number;
  error?: string | null;
}

export interface ComputerRuntimeWipeRequest {
  controlTokenEpoch: number;
  botIds?: string[];
  mode: "wipe_bot" | "wipe_all";
  reason?: string;
}

export interface ComputerRuntimeWipeResponse {
  wiped: boolean;
  controlTokenEpoch: number;
  clearedBotIds: string[];
  clearedBrowserProfiles: boolean;
  error?: string | null;
}

export const HOST_BRIDGE_PATHS = {
  health: "/health",
  shell: "/v1/shell",
  awaitShell: "/v1/await-shell",
  read: "/v1/read",
  transfer: "/v1/file-transfer",
  machines: "/v1/machines",
  capabilities: "/v1/capabilities",
  screenVoiceSession: "/v1/screen/voice-session",
  screenSyncFrame: "/v1/screen/sync-frame",
  screenAxList: "/v1/screen/ax-list",
} as const;

export const HOST_INLINE_OUTPUT_MAX_BYTES = 100_000;
// Streaming transport is limited only by representable file sizes and available storage.
export const HOST_TRANSFER_MAX_BYTES = Number.MAX_SAFE_INTEGER;

export interface HostTransferRequest {
  direction: "read" | "write";
  path: string;
  machineId: string;
  bytes?: number;
}

export function parseHostTransferRequest(value: unknown): HostTransferRequest {
  if (!isRecord(value)) throw new Error("File transfer request is invalid");
  if (value.direction !== "read" && value.direction !== "write")
    throw new Error("Invalid transfer direction");
  const path = requiredString(value.path, "path").trim();
  if (!path || path.includes("\0") || path.length > 4096) throw new Error("Invalid file path");
  const machineId = requiredString(value.machineId, "machineId");
  if (
    value.direction === "write" &&
    (!Number.isSafeInteger(value.bytes) ||
      Number(value.bytes) < 0 ||
      Number(value.bytes) > HOST_TRANSFER_MAX_BYTES)
  ) {
    throw new Error(`File transfer supports at most ${HOST_TRANSFER_MAX_BYTES} bytes`);
  }
  return {
    direction: value.direction,
    path,
    machineId,
    ...(value.direction === "write" ? { bytes: Number(value.bytes) } : {}),
  };
}

export const imageMimeTypeForPath = (path: string): string | null => {
  const extension = /(?:^|\.)([^./]+)$/.exec(path.toLowerCase())?.[1];
  if (extension === "png") return "image/png";
  if (extension === "jpg" || extension === "jpeg") return "image/jpeg";
  if (extension === "gif") return "image/gif";
  if (extension === "webp") return "image/webp";
  return null;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const requiredString = (value: unknown, field: string): string => {
  if (typeof value !== "string") throw new Error(`${field} must be a string`);
  return value;
};

export const parseComputerEvent = (value: unknown): ComputerEvent => {
  if (!isRecord(value)) throw new Error("Computer event must be an object");
  const type = requiredString(value.type, "Computer event type");
  switch (type) {
    case "session.attached":
      for (const field of [
        "runtimeEngine",
        "inferenceProvider",
        "contextSessionId",
        "sessionId",
        "sessionPath",
        "model",
      ] as const) {
        requiredString(value[field], field);
      }
      if (!isRuntimeEngine(value.runtimeEngine))
        throw new Error("Computer runtime engine is invalid");
      break;
    case "turn.started":
    case "prompt.delivered":
      requiredString(value.turnId, "turnId");
      break;
    case "item.started":
    case "item.completed":
      requiredString(value.turnId, "turnId");
      if (!("item" in value)) throw new Error("Computer event item is required");
      break;
    case "agent.delta":
      for (const field of ["turnId", "itemId", "delta"] as const) {
        requiredString(value[field], field);
      }
      break;
    case "context.state":
      requiredString(value.contextSessionId, "contextSessionId");
      if (typeof value.epoch !== "number" || !Array.isArray(value.archives)) {
        throw new Error("Computer context state is invalid");
      }
      break;
    case "compaction":
      for (const field of [
        "turnId",
        "contextSessionId",
        "compactionId",
        "reason",
        "prefixDigest",
        "summaryDigest",
        "startedAt",
        "completedAt",
      ] as const) {
        requiredString(value[field], field);
      }
      if (typeof value.epoch !== "number") throw new Error("Compaction epoch is invalid");
      break;
    case "runtime.error":
      requiredString(value.message, "message");
      if (typeof value.retrying !== "boolean") throw new Error("Runtime retrying is invalid");
      break;
    case "turn.completed":
      requiredString(value.turnId, "turnId");
      requiredString(value.status, "status");
      if (value.backgroundWorkPending !== undefined && typeof value.backgroundWorkPending !== "boolean")
        throw new Error("backgroundWorkPending must be a boolean");
      if (value.needsVerification !== undefined && typeof value.needsVerification !== "boolean")
        throw new Error("needsVerification must be a boolean");
      if (value.pauseReason !== undefined && typeof value.pauseReason !== "string")
        throw new Error("pauseReason must be a string");
      if (value.budgetAction !== undefined && value.budgetAction !== "allow" && value.budgetAction !== "pause")
        throw new Error("budgetAction must be allow or pause");
      break;
    case "usage.reported":
      for (const field of ["invocationId", "usageStatus", "occurredAt"] as const) {
        requiredString(value[field], field);
      }
      if (!["known", "unknown", "not_applicable"].includes(String(value.usageStatus))) {
        throw new Error("Usage status is invalid");
      }
      if (value.runtimeEngine !== undefined && !isRuntimeEngine(value.runtimeEngine)) {
        throw new Error("Usage runtimeEngine is invalid");
      }
      if (value.providerId !== undefined && value.providerId !== null && typeof value.providerId !== "string") {
        throw new Error("Usage providerId is invalid");
      }
      if (value.modelId !== undefined && value.modelId !== null && typeof value.modelId !== "string") {
        throw new Error("Usage modelId is invalid");
      }
      if (value.usedCloudComputerTool !== undefined && typeof value.usedCloudComputerTool !== "boolean") {
        throw new Error("Usage usedCloudComputerTool is invalid");
      }
      break;
    case "side_effect.recorded":
      for (const field of ["actionId", "actionType", "classification", "status", "initiatedAt"] as const) {
        requiredString(value[field], field);
      }
      if (!["read_only", "local_write", "external_side_effect"].includes(String(value.classification))) {
        throw new Error("Side effect classification is invalid");
      }
      if (!["pending", "confirmed", "failed_no_effect"].includes(String(value.status))) {
        throw new Error("Side effect status is invalid");
      }
      break;
    default:
      throw new Error(`Unsupported computer event: ${type}`);
  }
  return value as unknown as ComputerEvent;
};

export interface AgentDirectoryRecord {
  id: string;
  kind: "agent" | "group";
  name: string;
  description: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  hasStore: boolean;
  notifyOnAgentUpdates: boolean;
  hiddenFromSidebar: boolean;
  memberIds: string[];
}

export interface AgentDirectorySnapshot {
  agents: AgentDirectoryRecord[];
  revision: string;
}

export interface ComputerInferenceRequest {
  kind: "extraction" | "verification" | "connection-check" | "planning" | "prereview";
  /** Internal verification only: capture this desktop locally, never accept image bytes from the actor. */
  screenBotId?: string;
  instructions: string;
  prompt: string;
  timeoutMs: number;
  cwd?: string;
  model: string;
  reasoning: PiReasoningLevel;
  enterprisePolicy?: ComputerEnterprisePolicyEnvelope;
  targetComputerContext?: TargetComputerContext;
  retryBudget?: RetryBudget;
}

export interface ComputerInferenceUsage {
  status: "known" | "unknown" | "not_applicable";
  inputTokens?: number | null;
  cachedInputTokens?: number | null;
  outputTokens?: number | null;
  reasoningTokens?: number | null;
}

export interface ComputerInferenceResponse {
  text: string;
  providerId?: string | null;
  modelId?: string | null;
  usage?: ComputerInferenceUsage;
}

export interface ComputerStreamInferenceImage {
  mimeType: "image/jpeg" | "image/png" | "image/webp";
  data: string;
}

export interface ComputerStreamInferenceMessage {
  role: "user" | "assistant";
  text: string;
  images?: ComputerStreamInferenceImage[];
}

export interface ComputerStreamInferenceRequest {
  instructions: string;
  messages: ComputerStreamInferenceMessage[];
  model?: string;
  reasoning: PiReasoningLevel;
  maxTokens?: number;
  timeoutMs: number;
  cwd?: string;
}

export type ComputerStreamInferenceEvent =
  | { type: "delta"; text: string }
  | {
      type: "done";
      text: string;
      providerId?: string | null;
      modelId?: string | null;
      usage?: ComputerInferenceUsage;
    }
  | { type: "error"; code?: string; message: string };

const STREAM_INFERENCE_ALLOWED_IMAGE_MIMES = new Set(["image/jpeg", "image/png", "image/webp"]);

export const parseComputerStreamInferenceRequest = (
  value: unknown
): ComputerStreamInferenceRequest => {
  const input = isRecord(value) ? value : {};
  const instructions = requiredString(input.instructions, "Stream inference instructions");
  if (!instructions.trim() || instructions.length > 20_000) {
    throw new Error("Stream inference instructions are invalid");
  }
  if (!Array.isArray(input.messages) || input.messages.length === 0 || input.messages.length > 40) {
    throw new Error("Stream inference messages are invalid");
  }
  let totalChars = 0;
  let totalImages = 0;
  const messages: ComputerStreamInferenceMessage[] = input.messages.map((raw) => {
    if (!isRecord(raw) || (raw.role !== "user" && raw.role !== "assistant")) {
      throw new Error("Stream inference message role is invalid");
    }
    const text = typeof raw.text === "string" ? raw.text : "";
    totalChars += text.length;
    if (totalChars > 200_000) {
      throw new Error("Stream inference messages exceed size limit");
    }
    let images: ComputerStreamInferenceImage[] | undefined;
    if (raw.images !== undefined) {
      if (!Array.isArray(raw.images) || raw.role !== "user") {
        throw new Error("Stream inference images are invalid");
      }
      images = raw.images.map((item) => {
        if (
          !isRecord(item) ||
          typeof item.mimeType !== "string" ||
          !STREAM_INFERENCE_ALLOWED_IMAGE_MIMES.has(item.mimeType) ||
          typeof item.data !== "string" ||
          !item.data.trim() ||
          item.data.length > 4_000_000
        ) {
          throw new Error("Stream inference image entry is invalid");
        }
        totalImages += 1;
        if (totalImages > 2) {
          throw new Error("Stream inference accepts at most 2 images");
        }
        return {
          mimeType: item.mimeType as ComputerStreamInferenceImage["mimeType"],
          data: item.data,
        };
      });
    }
    if (!text.trim() && (!images || images.length === 0)) {
      throw new Error("Stream inference message cannot be empty");
    }
    return {
      role: raw.role,
      text,
      ...(images && images.length > 0 ? { images } : {}),
    };
  });
  if (input.model !== undefined && (typeof input.model !== "string" || !input.model.trim())) {
    throw new Error("Stream inference model is invalid");
  }
  const reasoning = input.reasoning === undefined ? "off" : normalizePiReasoningLevel(input.reasoning);
  const timeoutMs =
    input.timeoutMs === undefined
      ? 30_000
      : typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs)
        ? Math.max(1_000, Math.min(90_000, Math.round(input.timeoutMs)))
        : (() => {
            throw new Error("Stream inference timeout is invalid");
          })();
  let maxTokens: number | undefined;
  if (input.maxTokens !== undefined) {
    if (typeof input.maxTokens !== "number" || !Number.isFinite(input.maxTokens)) {
      throw new Error("Stream inference maxTokens is invalid");
    }
    maxTokens = Math.max(64, Math.min(8_192, Math.round(input.maxTokens)));
  }
  if (input.cwd !== undefined && typeof input.cwd !== "string") {
    throw new Error("Stream inference cwd is invalid");
  }
  return {
    instructions,
    messages,
    ...(typeof input.model === "string" ? { model: input.model.trim() } : {}),
    reasoning,
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    timeoutMs,
    ...(typeof input.cwd === "string" ? { cwd: input.cwd } : {}),
  };
};

export const parseComputerInferenceRequest = (value: unknown): ComputerInferenceRequest => {
  const input = isRecord(value) ? value : {};
  if (!["extraction", "verification", "connection-check", "planning", "prereview"].includes(String(input.kind))) {
    throw new Error("Inference kind is invalid");
  }
  const instructions = requiredString(input.instructions, "Inference instructions");
  const prompt = requiredString(input.prompt, "Inference prompt");
  if (!instructions.trim() || instructions.length > 20_000) {
    throw new Error("Inference instructions are invalid");
  }
  if (!prompt.trim() || prompt.length > 2_000_000) {
    throw new Error("Inference prompt is invalid");
  }
  if (typeof input.timeoutMs !== "number" || !Number.isFinite(input.timeoutMs)) {
    throw new Error("Inference timeout is invalid");
  }
  if (input.cwd !== undefined && typeof input.cwd !== "string") {
    throw new Error("Inference cwd is invalid");
  }
  if (typeof input.model !== "string" || !input.model.trim()) {
    throw new Error("Inference model is invalid");
  }
  const reasoning = normalizePiReasoningLevel(input.reasoning);
  if (input.screenBotId !== undefined && (input.kind !== "verification" ||
    typeof input.screenBotId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.screenBotId))) {
    throw new Error("Inference screen observation is invalid");
  }
  if (input.enterprisePolicy !== undefined && !isRecord(input.enterprisePolicy)) {
    throw new Error("Inference enterprisePolicy is invalid");
  }
  if (input.targetComputerContext !== undefined && !isRecord(input.targetComputerContext)) {
    throw new Error("Inference targetComputerContext is invalid");
  }
  if (input.retryBudget !== undefined && !isRecord(input.retryBudget)) {
    throw new Error("Inference retryBudget is invalid");
  }
  return {
    kind: input.kind as ComputerInferenceRequest["kind"],
    ...(typeof input.screenBotId === "string" ? { screenBotId: input.screenBotId } : {}),
    instructions,
    prompt,
    timeoutMs: input.timeoutMs,
    ...(typeof input.cwd === "string" ? { cwd: input.cwd } : {}),
    model: input.model,
    reasoning,
    ...(isRecord(input.enterprisePolicy)
      ? { enterprisePolicy: input.enterprisePolicy as unknown as ComputerEnterprisePolicyEnvelope }
      : {}),
    ...(isRecord(input.targetComputerContext)
      ? { targetComputerContext: input.targetComputerContext as unknown as TargetComputerContext }
      : {}),
    ...(isRecord(input.retryBudget)
      ? { retryBudget: input.retryBudget as unknown as RetryBudget }
      : {}),
  };
};

export const parseAgentDirectorySnapshot = (value: unknown): AgentDirectorySnapshot => {
  if (!isRecord(value) || !Array.isArray(value.agents)) {
    throw new Error("Agent directory response is invalid");
  }
  const agents = value.agents.map((input) => {
    if (!isRecord(input) || (input.kind !== "agent" && input.kind !== "group")) {
      throw new Error("Agent directory record is invalid");
    }
    for (const field of ["id", "name", "description", "title"] as const) {
      requiredString(input[field], field);
    }
    if (
      typeof input.createdAt !== "number" ||
      typeof input.updatedAt !== "number" ||
      typeof input.hasStore !== "boolean" ||
      typeof input.notifyOnAgentUpdates !== "boolean" ||
      typeof input.hiddenFromSidebar !== "boolean" ||
      !Array.isArray(input.memberIds) ||
      input.memberIds.some((id) => typeof id !== "string")
    ) {
      throw new Error("Agent directory record fields are invalid");
    }
    return input as unknown as AgentDirectoryRecord;
  });
  return {
    agents,
    revision: typeof value.revision === "string" ? value.revision : "",
  };
};

export interface HostMachine {
  machineId: string;
  label: string;
}

export interface HostReadRequest {
  path: string;
  offset?: number;
  limit?: number;
  machineId?: string;
}

export interface HostShellRequest {
  command: string;
  working_directory?: string;
  block_until_ms?: number;
  description?: string;
  machineId?: string;
}

export interface ShellAwaitRequest {
  shell_id?: string;
  block_until_ms?: number;
  pattern?: string;
}

export interface HostAwaitShellRequest extends ShellAwaitRequest {
  machineId?: string;
}

export interface ShellAwaitResponse {
  status: "running" | "completed" | "failed" | "slept";
  waited_ms: number;
  shell_id?: string;
  exit_code?: number | null;
  output_path?: string;
  output_length?: number;
  elapsed_ms?: number;
  pid?: number;
  pattern_matched?: boolean;
  regex_match?: string;
  error?: string;
}

export const parseHostAwaitShellRequest = (raw: unknown): HostAwaitShellRequest => {
  if (!isRecord(raw)) throw new Error("AwaitShell arguments must be an object");
  let value = raw;
  if (typeof value.block_until_ms === "string" && value.block_until_ms.trim()) {
    const number = Number(value.block_until_ms.trim());
    if (!Number.isNaN(number)) value = { ...value, block_until_ms: number };
  }
  for (const key of ["pattern", "machineId"] as const) {
    if (value[key] !== undefined && typeof value[key] !== "string") {
      throw new Error(`AwaitShell ${key} must be a string`);
    }
  }
  if (
    value.block_until_ms !== undefined &&
    (typeof value.block_until_ms !== "number" ||
      !Number.isFinite(value.block_until_ms) ||
      value.block_until_ms > 7_140_000)
  ) {
    throw new Error("AwaitShell block_until_ms must be between 0 and 7140000");
  }
  const rawId = value.shell_id ?? value.task_id;
  if (
    rawId !== undefined &&
    typeof rawId !== "string" &&
    !(typeof rawId === "number" && Number.isFinite(rawId))
  )
    throw new Error("AwaitShell shell_id must be a string or number");
  const id = rawId === undefined ? "" : String(rawId).trim();
  const shellId = id.toLowerCase() === "none" ? "" : id;
  const blockMs =
    typeof value.block_until_ms === "number" && value.block_until_ms >= 0
      ? Math.floor(value.block_until_ms)
      : 30_000;
  return {
    ...(shellId ? { shell_id: shellId } : {}),
    ...(shellId && typeof value.pattern === "string" && value.pattern.trim()
      ? { pattern: value.pattern }
      : {}),
    ...(typeof value.machineId === "string" ? { machineId: value.machineId } : {}),
    block_until_ms: blockMs,
  };
};

export const parseShellAwaitResponse = (value: unknown): ShellAwaitResponse => {
  if (
    !isRecord(value) ||
    !["running", "completed", "failed", "slept"].includes(String(value.status)) ||
    typeof value.waited_ms !== "number" ||
    !Number.isFinite(value.waited_ms) ||
    (value.status !== "slept" &&
      (typeof value.shell_id !== "string" ||
        typeof value.output_path !== "string" ||
        typeof value.output_length !== "number" ||
        typeof value.elapsed_ms !== "number" ||
        (value.exit_code !== null && typeof value.exit_code !== "number"))) ||
    (value.pattern_matched !== undefined && typeof value.pattern_matched !== "boolean")
  ) {
    throw new Error("Physical-host AwaitShell response is invalid");
  }
  return value as unknown as ShellAwaitResponse;
};

export interface HostReadResponse {
  kind: "text" | "image";
  text?: string;
  data?: string;
  mimeType?: string;
  path: string;
  lines?: number;
  totalLines?: number;
  offset?: number;
  fileSize?: number;
  isEmpty?: boolean;
  exceededLimit?: boolean;
}

export interface HostShellResponse {
  shell_id: string;
  status: "completed" | "running";
  exit_code: number | null;
  output: string;
  output_path: string;
  elapsed_ms: number;
}

export interface HostMachinesResponse {
  machines: HostMachine[];
}

export const parseHostShellRequest = (value: unknown): HostShellRequest => {
  const input = isRecord(value) ? value : {};
  const command = requiredString(input.command, "ExternalShell command");
  if (input.working_directory !== undefined && typeof input.working_directory !== "string") {
    throw new Error("ExternalShell working_directory must be a string");
  }
  if (input.block_until_ms !== undefined && typeof input.block_until_ms !== "number") {
    throw new Error("ExternalShell block_until_ms must be a number");
  }
  if (input.description !== undefined && typeof input.description !== "string") {
    throw new Error("ExternalShell description must be a string");
  }
  if (input.machineId !== undefined && typeof input.machineId !== "string") {
    throw new Error("ExternalShell machineId must be a string");
  }
  return {
    command,
    ...(typeof input.working_directory === "string"
      ? { working_directory: input.working_directory }
      : {}),
    ...(typeof input.block_until_ms === "number" ? { block_until_ms: input.block_until_ms } : {}),
    ...(typeof input.description === "string" ? { description: input.description } : {}),
    ...(typeof input.machineId === "string" ? { machineId: input.machineId } : {}),
  };
};

export const parseHostReadRequest = (value: unknown): HostReadRequest => {
  const input = isRecord(value) ? value : {};
  const path = requiredString(input.path, "ExternalRead path");
  if (input.offset !== undefined && typeof input.offset !== "number") {
    throw new Error("ExternalRead offset must be a number");
  }
  if (input.limit !== undefined && typeof input.limit !== "number") {
    throw new Error("ExternalRead limit must be a number");
  }
  if (input.machineId !== undefined && typeof input.machineId !== "string") {
    throw new Error("ExternalRead machineId must be a string");
  }
  return {
    path,
    ...(typeof input.offset === "number" ? { offset: input.offset } : {}),
    ...(typeof input.limit === "number" ? { limit: input.limit } : {}),
    ...(typeof input.machineId === "string" ? { machineId: input.machineId } : {}),
  };
};

export const parseHostReadResponse = (value: unknown): HostReadResponse => {
  if (
    !isRecord(value) ||
    (value.kind !== "text" && value.kind !== "image") ||
    typeof value.path !== "string"
  ) {
    throw new Error("Physical-host read response is invalid");
  }
  if (
    value.kind === "image" &&
    (typeof value.data !== "string" || typeof value.mimeType !== "string")
  ) {
    throw new Error("Physical-host image response is invalid");
  }
  return value as unknown as HostReadResponse;
};

export const parseHostShellResponse = (value: unknown): HostShellResponse => {
  if (
    !isRecord(value) ||
    typeof value.shell_id !== "string" ||
    (value.status !== "completed" && value.status !== "running") ||
    (value.exit_code !== null && typeof value.exit_code !== "number") ||
    typeof value.output !== "string" ||
    typeof value.output_path !== "string" ||
    typeof value.elapsed_ms !== "number"
  ) {
    throw new Error("Physical-host shell response is invalid");
  }
  return value as unknown as HostShellResponse;
};

export const parseHostMachinesResponse = (value: unknown): HostMachinesResponse => {
  if (!isRecord(value) || !Array.isArray(value.machines)) {
    throw new Error("Physical-host machine response is invalid");
  }
  const machines = value.machines.map((machine) => {
    if (
      !isRecord(machine) ||
      typeof machine.machineId !== "string" ||
      typeof machine.label !== "string"
    ) {
      throw new Error("Physical-host machine is invalid");
    }
    return machine as unknown as HostMachine;
  });
  return { machines };
};
