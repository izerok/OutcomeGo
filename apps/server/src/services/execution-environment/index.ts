export {
  BROWSER_PROFILE_MODE_HEADER,
  CONTROL_EPOCH_HEADER,
  ComputerRegistry,
  DEFAULT_HEALTH_FRESHNESS_MS,
  DEFAULT_PERSONAL_COMPUTER_ID,
  DIRECTORY_SCOPE_HEADER,
  sanitizeExecutionAuditPayload,
  type ComputerHealthProbeResult,
  type ComputerRegistryOptions,
  type PublicComputerView,
  type SyncEnvironmentAllocationsInput,
  type SyncEnvironmentAllocationsResult,
} from "./computer-registry";

export {
  ComputerClientPool,
  type ComputerClientPoolOptions,
  type ComputerRequestContext,
  type ComputerWipeRequestPayload,
} from "./computer-client-pool";

export {
  ExecutionEnvironmentRouter,
  computeDirectoryScope,
  type BotEnvironmentMutationInput,
  type BotExecutionSnapshot,
  type EnvironmentRemediationOption,
  type EnvironmentRouteDecision,
  type ExecutionEnvironmentRouterOptions,
  type HostMachineAuthorizationRequest,
  type HostMachineAuthorizer,
  type ResolveEnvironmentContext,
} from "./environment-router";

export {
  HostMachineGrantService,
  type AssertHostMachineAuthorizedInput,
  type CreateHostMachineGrantInput,
  type HostMachineGrantServiceOptions,
} from "./host-machine-grant-service";

export {
  EnvironmentLifecycleCoordinator,
  type DrainAndSwitchInput,
  type DrainAndSwitchResult,
  type EnvironmentLifecycleCoordinatorOptions,
  type FreezeAndPreserveForReclaimInput,
  type FreezeAndPreserveForReclaimResult,
  type FreezeEmployeeEnvironmentsInput,
  type FreezeEmployeeEnvironmentsResult,
} from "./environment-lifecycle";
