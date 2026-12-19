import type {
  CreatePersonalComputerInput,
  DeletePersonalComputerResult,
  EnterpriseComputerImageUpdateItem,
  EnterpriseComputerImageUpdatesResponse,
  EnterpriseComputerImageUpgradeResult,
  ExecutionEnvironmentTelemetryResponse,
  ExecutionEnvironmentView,
  ExecutionEnvironmentsResponse,
  PersonalComputerTestResult,
  UpdatePersonalComputerInput,
} from "@outcomego/contracts";
import { OutcomeGoClientError, type createJsonTransport } from "./http";

type Transport = ReturnType<typeof createJsonTransport>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const sanitizeEnterpriseImageUpdateItem = (
  raw: unknown
): EnterpriseComputerImageUpdateItem | null => {
  if (!isRecord(raw) || typeof raw.bindingId !== "string" || typeof raw.computerId !== "string") {
    return null;
  }
  const updatePolicy =
    raw.updatePolicy === "USER_OPT_IN" ||
    raw.updatePolicy === "MANDATORY_MIN_VERSION" ||
    raw.updatePolicy === "ADMIN_ONLY"
      ? raw.updatePolicy
      : "ADMIN_ONLY";
  const upgradeStatus =
    raw.upgradeStatus === "DRAINING" ||
    raw.upgradeStatus === "SWITCHING" ||
    raw.upgradeStatus === "READY" ||
    raw.upgradeStatus === "ROLLED_BACK" ||
    raw.upgradeStatus === "FAILED"
      ? raw.upgradeStatus
      : "IDLE";
  const isolationLevel =
    raw.isolationLevel === "HIGH_ISOLATION" ? "HIGH_ISOLATION" : "STANDARD";
  const updateAvailable = raw.updateAvailable === true;
  const mandatoryUpgrade =
    raw.mandatoryUpgrade === true || (updateAvailable && updatePolicy === "MANDATORY_MIN_VERSION");
  const canSelfUpgrade =
    updateAvailable &&
    (updatePolicy === "USER_OPT_IN" || updatePolicy === "MANDATORY_MIN_VERSION") &&
    raw.canSelfUpgrade !== false;

  // Allow-list scrub so no internal endpoint, registry secret, or host path can ever reach UI.
  return {
    bindingId: raw.bindingId,
    computerId: raw.computerId,
    computerLabel:
      typeof raw.computerLabel === "string" && raw.computerLabel.trim()
        ? raw.computerLabel.trim()
        : raw.computerId,
    isolationLevel,
    imageProfileId: typeof raw.imageProfileId === "string" ? raw.imageProfileId : null,
    imageProfileName: typeof raw.imageProfileName === "string" ? raw.imageProfileName : null,
    currentImageVersion:
      typeof raw.currentImageVersion === "string" ? raw.currentImageVersion : null,
    targetImageVersionId:
      typeof raw.targetImageVersionId === "string" ? raw.targetImageVersionId : null,
    targetImageVersion:
      typeof raw.targetImageVersion === "string" ? raw.targetImageVersion : null,
    releaseNotes: typeof raw.releaseNotes === "string" ? raw.releaseNotes : null,
    updatePolicy,
    updateAvailable,
    canSelfUpgrade,
    mandatoryUpgrade,
    upgradeStatus,
    lastUpgradeMessage: typeof raw.lastUpgradeMessage === "string" ? raw.lastUpgradeMessage : null,
  };
};

export const createExecutionEnvironmentClient = (transport: Transport) => ({
  listExecutionEnvironments: (signal?: AbortSignal): Promise<ExecutionEnvironmentsResponse> =>
    transport.request<ExecutionEnvironmentsResponse>("/api/execution-environments", { signal }),

  getExecutionEnvironmentTelemetry: (
    signal?: AbortSignal
  ): Promise<ExecutionEnvironmentTelemetryResponse> =>
    transport.request<ExecutionEnvironmentTelemetryResponse>(
      "/api/execution-environments/telemetry",
      { signal }
    ),

  createPersonalComputer: async (
    input: CreatePersonalComputerInput
  ): Promise<ExecutionEnvironmentView> => {
    const res = await transport.request<{ computer: ExecutionEnvironmentView }>(
      "/api/execution-environments",
      {
        method: "POST",
        body: JSON.stringify(input),
      }
    );
    return res.computer;
  },

  updatePersonalComputer: async (
    computerId: string,
    input: UpdatePersonalComputerInput
  ): Promise<ExecutionEnvironmentView> => {
    const normalizedId = computerId.trim();
    if (!normalizedId) {
      throw new OutcomeGoClientError("Computer ID is required", "invalid_request");
    }
    const res = await transport.request<{ computer: ExecutionEnvironmentView }>(
      `/api/execution-environments/${encodeURIComponent(normalizedId)}`,
      {
        method: "PATCH",
        body: JSON.stringify(input),
      }
    );
    return res.computer;
  },

  testPersonalComputer: (
    computerId: string,
    signal?: AbortSignal
  ): Promise<PersonalComputerTestResult> => {
    const normalizedId = computerId.trim();
    if (!normalizedId) {
      throw new OutcomeGoClientError("Computer ID is required", "invalid_request");
    }
    return transport.request<PersonalComputerTestResult>(
      `/api/execution-environments/${encodeURIComponent(normalizedId)}/test`,
      { method: "POST", signal }
    );
  },

  deletePersonalComputer: (
    computerId: string,
    options?: { reassignToDefault?: boolean }
  ): Promise<DeletePersonalComputerResult> => {
    const normalizedId = computerId.trim();
    if (!normalizedId) {
      throw new OutcomeGoClientError("Computer ID is required", "invalid_request");
    }
    const query = options?.reassignToDefault ? "?reassignToDefault=true" : "";
    return transport.request<DeletePersonalComputerResult>(
      `/api/execution-environments/${encodeURIComponent(normalizedId)}${query}`,
      { method: "DELETE" }
    );
  },

  listEnterpriseComputerImageUpdates: async (
    signal?: AbortSignal
  ): Promise<EnterpriseComputerImageUpdatesResponse> => {
    const raw = await transport.request<unknown>("/api/v1/me/computers/image-updates", { signal });
    const rawItems = isRecord(raw) && Array.isArray(raw.items) ? raw.items : [];
    const items = rawItems
      .map(sanitizeEnterpriseImageUpdateItem)
      .filter((item): item is EnterpriseComputerImageUpdateItem => item !== null);
    return { items };
  },

  triggerEnterpriseComputerImageUpgrade: (
    bindingId: string,
    options?: { targetVersionId?: string; signal?: AbortSignal }
  ): Promise<EnterpriseComputerImageUpgradeResult> => {
    const normalizedId = bindingId.trim();
    if (!normalizedId) {
      throw new OutcomeGoClientError("Computer binding ID is required", "invalid_request");
    }
    return transport.request<EnterpriseComputerImageUpgradeResult>(
      `/api/v1/me/computers/${encodeURIComponent(normalizedId)}/upgrade`,
      {
        method: "POST",
        signal: options?.signal,
        body: JSON.stringify(
          options?.targetVersionId ? { targetVersionId: options.targetVersionId } : {}
        ),
      }
    );
  },
});

export type ExecutionEnvironmentClient = ReturnType<typeof createExecutionEnvironmentClient>;
