export const COMPUTER_ROLES = ["default", "dedicated", "ephemeral"] as const;
export type ComputerRole = (typeof COMPUTER_ROLES)[number];

export const isComputerRole = (value: unknown): value is ComputerRole =>
  typeof value === "string" && (COMPUTER_ROLES as readonly string[]).includes(value);

export const COMPUTER_LIFECYCLE_STATES = [
  "provisioning",
  "ready",
  "degraded",
  "draining",
  "frozen",
  "revoked",
  "reclaimed",
] as const;
export type ComputerLifecycleState = (typeof COMPUTER_LIFECYCLE_STATES)[number];

export const isComputerLifecycleState = (value: unknown): value is ComputerLifecycleState =>
  typeof value === "string" && (COMPUTER_LIFECYCLE_STATES as readonly string[]).includes(value);

export const BROWSER_PROFILE_MODES = ["shared", "isolated"] as const;
export type BrowserProfileMode = (typeof BROWSER_PROFILE_MODES)[number];

export const BOT_ENVIRONMENT_MODES = [
  "default_shared",
  "dedicated_isolated",
  "ephemeral_per_task",
  "headless_only",
] as const;
export type BotEnvironmentMode = (typeof BOT_ENVIRONMENT_MODES)[number];

export const EXTERNAL_SIDE_EFFECT_STATES = [
  "none",
  "pending_verify",
  "confirmed",
] as const;
export type ExternalSideEffectState = (typeof EXTERNAL_SIDE_EFFECT_STATES)[number];

export const EXECUTION_ENVIRONMENT_ERROR_CODES = [
  "env_frozen_by_lifecycle",
  "env_dedicated_unavailable",
  "env_isolation_policy_unverified",
  "env_host_machine_unauthorized",
  "env_control_token_epoch_stale",
  "preservation_required",
  "env_wipe_failed",
  "assigned_computer_unavailable",
] as const;
export type ExecutionEnvironmentErrorCode = (typeof EXECUTION_ENVIRONMENT_ERROR_CODES)[number];

export interface ExecutionEnvironmentView {
  id: string;
  name: string;
  hubAllocationId: string | null;
  role: ComputerRole;
  isDefault: boolean;
  isolationTier: string;
  isolationRank: number;
  lifecycleState: ComputerLifecycleState;
  status: string;
  controlTokenEpoch: number;
  allocationRevision: number;
  policyRevision: number;
  browserProfileMode: BrowserProfileMode;
  hasControlToken: boolean;
  boundBotCount: number;
  notes: string | null;
  /** Only returned in personal space; stripped in enterprise space. */
  endpointUrl?: string;
  expiresAt: string | null;
  lastSeenAt: string | null;
  capabilities: Record<string, unknown>;
}

export type CloudComputerOsFamily =
  | "debian"
  | "ubuntu"
  | "alpine"
  | "fedora"
  | "arch"
  | "linux"
  | "macos"
  | "windows"
  | "unknown";

export interface CloudComputerOsInfo {
  platform: "linux" | "darwin" | "win32" | "unknown";
  name: string;
  family: CloudComputerOsFamily;
  arch: string | null;
  release?: string | null;
}

export interface CloudComputerResourceUsage {
  cpuPercent: number | null;
  memoryPercent: number | null;
  memoryUsedBytes: number | null;
  memoryTotalBytes: number | null;
  diskPercent: number | null;
  diskUsedBytes: number | null;
  diskTotalBytes: number | null;
  sampledAt: string;
}

export interface CloudComputerTelemetryItem {
  computerId: string;
  reachable: boolean;
  os: CloudComputerOsInfo | null;
  resources: CloudComputerResourceUsage | null;
  source: "computer" | "unavailable";
}

export interface ExecutionEnvironmentTelemetryResponse {
  items: CloudComputerTelemetryItem[];
}

export interface ExecutionEnvironmentsResponse {
  spaceKind: "personal" | "enterprise";
  computers: ExecutionEnvironmentView[];
  capabilities: string[];
  hostMachinePolicyEnabled: boolean;
}

export interface CreatePersonalComputerInput {
  displayName?: string;
  name?: string;
  endpointUrl: string;
  controlToken?: string;
  browserProfileMode?: BrowserProfileMode;
  isDefault?: boolean;
  notes?: string | null;
  viewerHost?: string | null;
}

export interface UpdatePersonalComputerInput {
  displayName?: string;
  name?: string;
  endpointUrl?: string;
  controlToken?: string;
  browserProfileMode?: BrowserProfileMode;
  isDefault?: boolean;
  notes?: string | null;
  viewerHost?: string | null;
}

export interface PersonalComputerTestResult {
  computerId: string;
  healthy: boolean;
  reachable: boolean;
  tokenValid: boolean;
  latencyMs: number;
  version: string | null;
  status: string;
  lifecycleState: ComputerLifecycleState;
  inferenceReady: boolean;
  inferenceAuthenticated: boolean;
  appliedPolicyRevision: number | null;
  policyState: string | null;
  error: string | null;
}

export interface DeletePersonalComputerResult {
  deleted: true;
  computerId: string;
  reassignedBotCount: number;
}

export type ComputerImageUpdatePolicy =
  | "ADMIN_ONLY"
  | "USER_OPT_IN"
  | "MANDATORY_MIN_VERSION";

export interface EnterpriseComputerImageUpdateItem {
  bindingId: string;
  computerId: string;
  computerLabel: string;
  isolationLevel: "STANDARD" | "HIGH_ISOLATION";
  imageProfileId: string | null;
  imageProfileName: string | null;
  currentImageVersion: string | null;
  targetImageVersionId: string | null;
  targetImageVersion: string | null;
  releaseNotes: string | null;
  updatePolicy: ComputerImageUpdatePolicy;
  updateAvailable: boolean;
  canSelfUpgrade: boolean;
  mandatoryUpgrade: boolean;
  upgradeStatus: "IDLE" | "DRAINING" | "SWITCHING" | "READY" | "ROLLED_BACK" | "FAILED";
  lastUpgradeMessage: string | null;
}

export interface EnterpriseComputerImageUpdatesResponse {
  items: EnterpriseComputerImageUpdateItem[];
}

export interface EnterpriseComputerImageUpgradeResult {
  bindingId: string;
  computerId: string;
  upgraded: boolean;
  rolledBack: boolean;
  status: "READY" | "ROLLED_BACK" | "FAILED";
  currentImageVersion: string | null;
  previousImageVersion: string | null;
  controlTokenEpoch: number;
  message: string;
}

export interface EnvironmentAllocationDescriptor {
  hubAllocationId: string;
  computerId?: string;
  name?: string;
  endpointUrl: string;
  viewerHost?: string | null;
  role: ComputerRole;
  isolationTier: string;
  isolationRank: number;
  lifecycleState: ComputerLifecycleState;
  controlTokenEpoch: number;
  allocationRevision: number;
  policyRevision: number;
  browserProfileMode: BrowserProfileMode;
  expiresAt?: string | null;
}

export interface TargetComputerContext {
  computerId: string;
  role: ComputerRole;
  isolationTier: string;
  isolationRank: number;
  browserProfileMode: BrowserProfileMode;
  controlTokenEpoch: number;
  directoryScope?: string;
}

export interface HostMachineGrantView {
  id: string;
  machineId: string;
  ownerUserId: string;
  scopeType: "task" | "bot";
  scopeId: string;
  allowedCapabilities: string[];
  allowBrowserEgress: boolean;
  expiresAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

export interface DrainEnvironmentResult {
  computerId: string;
  hubAllocationId?: string | null;
  status: "drained" | "timed_out_paused" | "failed";
  controlTokenEpoch: number;
  cancelledRunIds: string[];
  pendingVerificationRunIds: string[];
  releasedScreenSessions: number;
  drainedAt: string;
  error?: string | null;
}

export interface PreservationCheckResult {
  computerId: string;
  hubAllocationId?: string | null;
  status: "reclaim_ready" | "preservation_required" | "wipe_failed";
  blockingBotIds: string[];
  skippedTransferredBotIds: string[];
  reason?: string | null;
  checkedAt: string;
}
