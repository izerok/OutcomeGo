import type { ServerUpdateView } from "@outcomego/contracts";
import type { ReplyPreviewSnapshot } from "@outcomego/contracts";
import type { DingTalkActionInput, DingTalkStatus } from "@outcomego/contracts";
import type { BotMessageNotifyLevel, NotificationPresenceInput, NotificationRouting } from "@outcomego/contracts/notification-presence";
import type { BrowserNetworkView, NetworkSettingsUpdate, NetworkEgress, NetworkQuality } from "@outcomego/contracts/browser-network";
import type {
  AutomationWebhookInput,
  AutomationWebhookView,
  RoutineWebhookView,
} from "@outcomego/contracts/automation-webhooks";
import type { WebProviderCheckInput, WebProvidersInput, WebProvidersView } from "@outcomego/contracts/web-search";
import type {
  ImageGenerationSettingsInput,
  ImageGenerationSettingsView,
  ImageGenerationTestInput,
  ImageGenerationTestResult,
} from "@outcomego/contracts/image-generation";
import type {
  PluginComposerView,
  PluginTestInput,
  PluginConfigurationInput,
  PluginConfigurationView,
  PluginManagementView,
  PluginPackageView,
  PluginSkillInput,
  PluginDraftView,
  PluginOAuthCallbackInput,
} from "@outcomego/contracts/plugin-management";
import type {
  AddCustomMcpInput,
  AddInferenceProviderInput,
  AddInferenceProviderResult,
  InferenceProviderPreset,
  UpdateUserTimeZoneInput,
  FeatureSettingsView,
  UpdateFeatureSettingsInput,
  UserTimeZoneView,
  ScreenClipboardInput,
  ScreenClipboardView,
  AssetRef,
  BotStopView,
  ChannelRoundStopView,
  RunCancelView,
  BusyBotsView,
  BotTranscriptView,
  BotView,
  BotMemoryList,
  BotMemoryCreateInput,
  BotMemoryUpdateInput,
  BotMemorySnapshotSummary,
  BotMemorySnapshotDetail,
  BotMemoryCurationView,
  BotMemoryCurationUpdateInput,
  BotMemoryCurationRunResult,
  BotIdentityRevisionSummary,
  BotIdentityRevisionDetail,
  ChannelClientState,
  ChannelHistoryPage,
  ChannelLibraryPage,
  GroupTaskBoard,
  GroupTaskUserAction,
  GroupTaskView,
  ChannelMessageContextOptions,
  ChannelMessageContextView,
  ChannelMessageView,
  ChannelView,
  ClientBootstrapView,
  ClientRuntimeView,
  ComputerHandoffMutationInput,
  ConfigurePluginConnectionInput,
  CreateBotInput,
  CreateGroupInput,
  CreateRoutineInput,
  ExternalMessagingView,
  InferenceProviderAuthSessionView,
  InferenceTestResult,
  MessageDeliveryStatusView,
  PluginConnectionStatusesView,
  PluginNotificationDeliveryResult,
  PluginNotificationSubscriptionResponse,
  PluginNotificationSubscriptionUpdate,
  PluginSettingsView,
  PutExternalMessagingInput,
  ReactToChannelMessageInput,
  ReactToChannelMessageView,
  RegisterPushDeviceInput,
  RichMessageMutationView,
  RootSettingsView,
  RoutineExecutionView,
  RoutineView,
  ScreenActionInput,
  ScreenStatusView,
  ScreenVncSessionView,
  SearchCategory,
  SearchResponse,
  SendMessageInput,
  ServerInferenceSettings,
  ServerSettingsView,
  SetChannelHiddenInput,
  SetChannelMembersInput,
  SidebarPreferencesSaved,
  SidebarPreferencesWrite,
  SystemVersionView,
  SystemActivityView,
  UpdateBotInput,
  UpdateChannelProfileInput,
  UpdateGroupCoordinationInput,
  UpdateRoutineInput,
  UploadAssetInput,
} from "@outcomego/contracts";
import { PLUGIN_CONNECTION_STATUS_MAX_IDS } from "@outcomego/contracts/plugin-settings";
import type {
  TranscriptionSettingsInput,
  TranscriptionSettingsView,
  TranscriptionCheck,
  TranscriptionResult,
} from "@outcomego/contracts/transcription";
import {
  consumeProductEventStream,
  type ProductEventHandlers,
  readProductEventBatch,
} from "./events";
import { createJsonTransport } from "./http";
import { createLibraryClient } from "./library";
import { createUserLocationClient, type UserLocationClientOptions } from "./user-location";
import { createEnterpriseCollabClient } from "./enterprise-collab-client";
import { createEnterpriseTemplateClient } from "./enterprise-template-client";
import { createWorkspaceModelClient } from "./workspace-model-client";
import { createExecutionEnvironmentClient } from "./execution-environment-client";

/** A Mac's send settings: skip every approval card, or only for allowed recipients. */
export interface MachineMessagesSettings { machineId: string; sendWithoutAsking: boolean; allowedRecipients: Array<{ recipient: string; recipientName: string | null }> }
export interface OutcomeGoClientOptions extends UserLocationClientOptions {
  createId?: () => string;
  timeZone?: () => string;
  sourceMachineId?: () => string | undefined;
  /** Use long polling where fetch does not expose an incrementally readable SSE body. */
  eventTransport?: "stream" | "long-poll";
}

export interface SendMessageOptions {
  richText?: string;
  isFork?: boolean;
  goalMode?: boolean;
  /** Stable idempotency nonce supplied by the durable client send journal. */
  clientId?: string;
}

export interface UploadAssetOptions {
  signal?: AbortSignal;
  onProgress?: (loadedBytes: number) => void;
}

const fallbackId = (): string =>
  globalThis.crypto?.randomUUID?.() ??
  `mobile-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

const fallbackTimeZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

export const createOutcomeGoClient = (options: OutcomeGoClientOptions) => {
  const transport = createJsonTransport(options);
  const location = createUserLocationClient(options);
  const library = createLibraryClient(transport);
  const workspaceModel = createWorkspaceModelClient(transport);
  const executionEnvironment = createExecutionEnvironmentClient(transport);
  const enterpriseCollab = createEnterpriseCollabClient(transport);
  const enterpriseTemplates = createEnterpriseTemplateClient(transport);
  const createId = options.createId ?? fallbackId;
  const timeZone = options.timeZone ?? fallbackTimeZone;

  function uploadAsset(input: UploadAssetInput): Promise<AssetRef>;
  function uploadAsset(input: Blob, fileName?: string, mimeType?: string, options?: UploadAssetOptions): Promise<AssetRef>;
  function uploadAsset(
    input: UploadAssetInput | Blob,
    fileName?: string,
    mimeType?: string,
    options?: UploadAssetOptions
  ): Promise<AssetRef> {
    const blobLike =
      typeof input === "object" &&
      input !== null &&
      !("bytesBase64" in input) &&
      typeof input.arrayBuffer === "function";
    if (blobLike) {
      const headers = new Headers({
        "content-type": mimeType || input.type || "application/octet-stream",
      });
      if (fileName) headers.set("x-file-name", encodeURIComponent(fileName));
      return transport.request<AssetRef>("/api/v0/assets", {
        method: "POST",
        headers,
        body: input,
        signal: options?.signal,
      }, options?.onProgress);
    }
    return transport.request<AssetRef>("/api/v0/assets", {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  function assetUrl(asset: string | Pick<AssetRef, "assetId" | "fileName">, download = false) {
    const assetId = typeof asset === "string" ? asset : asset.assetId;
    const params = new URLSearchParams();
    if (typeof asset !== "string") params.set("name", asset.fileName);
    if (download) params.set("download", "1");
    const query = params.size > 0 ? `?${params}` : "";
    return `${transport.baseUrl}/api/v0/assets/${encodeURIComponent(assetId)}${query}`;
  }

  const withComputerId = (path: string, computerId?: string | null): string => {
    const id = computerId?.trim();
    if (!id) return path;
    const separator = path.includes("?") ? "&" : "?";
    return `${path}${separator}computerId=${encodeURIComponent(id)}`;
  };

  return {
    userLocation: location.userLocation,
    writeUserLocation: location.writeUserLocation,
    updateLocationSharing: location.updateLocationSharing,
    clearUserLocation: location.clearUserLocation,
    cancelPendingLocationRequests: location.cancelPendingLocationRequests,
    baseUrl: transport.baseUrl,
    botIdentityRevisions: (botId: string) => transport.request<BotIdentityRevisionSummary[]>(`/api/v0/bots/${encodeURIComponent(botId)}/identity/revisions`),
    botIdentityRevision: (botId: string, revisionId: string) => transport.request<BotIdentityRevisionDetail>(`/api/v0/bots/${encodeURIComponent(botId)}/identity/revisions/${encodeURIComponent(revisionId)}`),
    restoreBotIdentityRevision: (botId: string, revisionId: string) => transport.request<BotView>(`/api/v0/bots/${encodeURIComponent(botId)}/identity/revisions/${encodeURIComponent(revisionId)}/restore`, { method: "POST" }),
    botMemories: (botId: string) => transport.request<BotMemoryList>(`/api/v0/bots/${encodeURIComponent(botId)}/memories`),
    createBotMemory: (botId: string, input: BotMemoryCreateInput) => transport.request<BotMemoryList>(`/api/v0/bots/${encodeURIComponent(botId)}/memories`, { method: "POST", body: JSON.stringify(input) }),
    updateBotMemory: (botId: string, memoryId: string, input: BotMemoryUpdateInput) => transport.request<BotMemoryList>(`/api/v0/bots/${encodeURIComponent(botId)}/memories/${encodeURIComponent(memoryId)}`, { method: "PATCH", body: JSON.stringify(input) }),
    botMemorySnapshots: (botId: string) => transport.request<BotMemorySnapshotSummary[]>(`/api/v0/bots/${encodeURIComponent(botId)}/memory-snapshots`),
    botMemorySnapshot: (botId: string, snapshotId: string) => transport.request<BotMemorySnapshotDetail>(`/api/v0/bots/${encodeURIComponent(botId)}/memory-snapshots/${encodeURIComponent(snapshotId)}`),
    restoreBotMemorySnapshot: (botId: string, snapshotId: string) => transport.request<BotMemoryList>(`/api/v0/bots/${encodeURIComponent(botId)}/memory-snapshots/${encodeURIComponent(snapshotId)}/restore`, { method: "POST" }),
    botMemoryCuration: (botId: string) => transport.request<BotMemoryCurationView>(`/api/v0/bots/${encodeURIComponent(botId)}/memory-curation`),
    updateBotMemoryCuration: (botId: string, input: BotMemoryCurationUpdateInput) => transport.request<BotMemoryCurationView>(`/api/v0/bots/${encodeURIComponent(botId)}/memory-curation`, { method: "PATCH", body: JSON.stringify(input) }),
    runBotMemoryCuration: (botId: string) => transport.request<BotMemoryCurationRunResult>(`/api/v0/bots/${encodeURIComponent(botId)}/memory-curation/run`, { method: "POST" }),
    deleteBotMemory: (botId: string, memoryId: string) => transport.request<BotMemoryList>(`/api/v0/bots/${encodeURIComponent(botId)}/memories/${encodeURIComponent(memoryId)}`, { method: "DELETE" }),
    clearBotMemories: (botId: string) => transport.request<BotMemoryList>(`/api/v0/bots/${encodeURIComponent(botId)}/memories`, { method: "DELETE" }),
    serverUpdateStatus: () => transport.request<ServerUpdateView>("/api/v0/system/update"),
    updateServer: (targetVersion: string) => transport.request<ServerUpdateView>("/api/v0/system/update", {
      method: "POST", body: JSON.stringify({ targetVersion }),
    }),
    systemVersion: () => transport.request<SystemVersionView>("/api/v0/system/version"),
    setUpdateChannel: (channel: "stable" | "beta") =>
      transport.request<{ updateChannel: "stable" | "beta" }>("/api/v0/system/update-channel", {
        method: "PUT", body: JSON.stringify({ channel }),
      }),
    systemActivity: (signal?: AbortSignal) =>
      transport.request<SystemActivityView>("/api/v0/system/activity", { signal }),
    rootSettings: () => transport.request<RootSettingsView>("/api/v0/settings"),
    transcriptionSettings: () =>
      transport.request<TranscriptionSettingsView>("/api/v0/server-settings/transcription"),
    updateTranscriptionSettings: (input: TranscriptionSettingsInput) =>
      transport.request<TranscriptionSettingsView>("/api/v0/server-settings/transcription", {
        method: "PUT",
        body: JSON.stringify(input),
      }),
    checkTranscription: () =>
      transport.request<TranscriptionCheck>("/api/v0/server-settings/transcription/check", {
        method: "POST",
      }),
    transcribeAudio: (audio: Blob, signal?: AbortSignal) =>
      transport.request<TranscriptionResult>("/api/v0/transcriptions", {
        method: "POST",
        headers: { "content-type": audio.type || "audio/wav" },
        body: audio,
        signal,
      }),
    machines: () => transport.request<Array<{machineId:string;label:string;deviceKind?:"desktop"|"mobile";bridgeUrl:string|null;transport?:string;connected:boolean;enabled:boolean;lastSeenAt:string|null;messages:"ready"|"needs_permission"|"off"|"unavailable";messagesPermissions:{fullDiskAccess:boolean;automation:string;contacts:string}|null}>>("/api/v0/server-settings/machines"),
    machineMessages: (machineId:string) => transport.request<MachineMessagesSettings>(`/api/v0/server-settings/machines/${encodeURIComponent(machineId)}/messages`),
    updateMachineMessages: (machineId:string, input:{sendWithoutAsking?:boolean;removeRecipient?:string}) => transport.request<MachineMessagesSettings>(`/api/v0/server-settings/machines/${encodeURIComponent(machineId)}/messages`,{method:"PATCH",body:JSON.stringify(input)}),
    browserNetwork: (computerId?: string | null) =>
      transport.request<BrowserNetworkView>(
        withComputerId("/api/v0/server-settings/browser-network", computerId)
      ),
    updateBrowserNetwork: (input: NetworkSettingsUpdate, computerId?: string | null) =>
      transport.request<BrowserNetworkView>(
        withComputerId("/api/v0/server-settings/browser-network", computerId),
        { method: "PATCH", body: JSON.stringify(input) }
      ),
    browserNetworkQuality: (computerId?: string | null) =>
      transport.request<NetworkQuality>(
        withComputerId("/api/v0/server-settings/browser-network/quality", computerId),
        { method: "POST", body: "{}" }
      ),
    browserNetworkEgress: (computerId?: string | null) =>
      transport.request<NetworkEgress>(
        withComputerId("/api/v0/server-settings/browser-network/egress", computerId),
        { method: "POST", body: "{}" }
      ),
    retryBrowserNetwork: (computerId?: string | null) =>
      transport.request<BrowserNetworkView>(
        withComputerId("/api/v0/server-settings/browser-network/retry", computerId),
        { method: "POST", body: "{}" }
      ),
    computerDisplay: (computerId?: string | null) =>
      transport.request<{ width: number; height: number }>(
        withComputerId("/api/v0/server-settings/computer-display", computerId)
      ),
    saveComputerDisplay: (value: { width: number; height: number }, computerId?: string | null) =>
      transport.request<{ width: number; height: number }>(
        withComputerId("/api/v0/server-settings/computer-display", computerId),
        { method: "PATCH", body: JSON.stringify(value) }
      ),
    computerNetworkPolicy: (computerId?: string | null) =>
      transport.request<import("@outcomego/contracts").ComputerNetworkPolicyView>(
        withComputerId("/api/v0/server-settings/computer-network-policy", computerId)
      ),
    updateComputerNetworkPolicy: (
      input: import("@outcomego/contracts").ComputerNetworkPolicyUpdate,
      computerId?: string | null
    ) =>
      transport.request<import("@outcomego/contracts").ComputerNetworkPolicyView>(
        withComputerId("/api/v0/server-settings/computer-network-policy", computerId),
        { method: "PATCH", body: JSON.stringify(input) }
      ),
    registerMachine: (bridgeUrl:string) => transport.request("/api/v0/server-settings/machines",{method:"POST",body:JSON.stringify({bridgeUrl})}),
    setMachineEnabled: (machineId:string, enabled:boolean) => transport.request(`/api/v0/server-settings/machines/${encodeURIComponent(machineId)}`,{method:"PATCH",body:JSON.stringify({enabled})}),
    removeMachine: (machineId:string) => transport.request(`/api/v0/server-settings/machines/${encodeURIComponent(machineId)}`,{method:"DELETE"}),
    cleanupMachines: (input?:{mode?:"offline"|"duplicates";excludeMachineId?:string}) => transport.request<{removedCount:number;removedMachineIds:string[]}>("/api/v0/server-settings/machines/cleanup",{method:"POST",body:JSON.stringify(input ?? {})}),
    automationWebhooks: () => transport.request<AutomationWebhookView[]>("/api/v0/server-settings/automation-webhooks"),
    saveAutomationWebhook: (input: AutomationWebhookInput) => transport.request<AutomationWebhookView>("/api/v0/server-settings/automation-webhooks",{method:"POST",body:JSON.stringify(input)}),
    removeAutomationWebhook: (id: string) => transport.request<{removed:boolean;notice:string|null}>(`/api/v0/server-settings/automation-webhooks/${encodeURIComponent(id)}`,{method:"DELETE"}),
    connectAutomationWebhook: (id: string) => transport.request<AutomationWebhookView>(`/api/v0/server-settings/automation-webhooks/${encodeURIComponent(id)}/connect`,{method:"POST"}),
    webProviders: () => transport.request<WebProvidersView>("/api/v0/server-settings/web-providers"),
    imageGenerationSettings: (options?: { catalog?: boolean }, signal?: AbortSignal) =>
      transport.request<ImageGenerationSettingsView>(
        `/api/v0/server-settings/image-generation${options?.catalog === false ? "?catalog=false" : ""}`, { signal }
      ),
    updateImageGenerationSettings: (input: ImageGenerationSettingsInput, signal?: AbortSignal) =>
      transport.request<ImageGenerationSettingsView>("/api/v0/server-settings/image-generation", {
        method: "PUT", body: JSON.stringify(input), signal,
      }),
    testImageGeneration: (input: ImageGenerationTestInput, signal?: AbortSignal) =>
      transport.request<ImageGenerationTestResult>("/api/v0/server-settings/image-generation/test", {
        method: "POST", body: JSON.stringify(input), signal,
      }),
    updateWebProviders: (input: WebProvidersInput) =>
      transport.request<WebProvidersView>("/api/v0/server-settings/web-providers", {
        method: "PATCH",
        body: JSON.stringify(input),
      }),
    /** Runs a real search or fetch with the saved fields and stores the outcome. */
    checkWebProvider: (input: WebProviderCheckInput) =>
      transport.request<WebProvidersView>("/api/v0/server-settings/web-providers/check", {
        method: "POST",
        body: JSON.stringify(input),
      }),
    serverSettings: (providerId?: string, signal?: AbortSignal) => {
      const query = providerId
        ? `?${new URLSearchParams({ provider: providerId }).toString()}`
        : "";
      return transport.request<ServerSettingsView>(`/api/v0/server-settings${query}`, { signal });
    },
    updateInferenceSettings: (input: ServerInferenceSettings) =>
      transport.request<ServerInferenceSettings>("/api/v0/server-settings/inference", {
        method: "PATCH",
        body: JSON.stringify(input),
      }),
    /** Sends one minimal request to the model; omit input to test the saved choice. */
    testInferenceSettings: (input?: ServerInferenceSettings, signal?: AbortSignal) =>
      transport.request<InferenceTestResult>("/api/v0/server-settings/inference/test", {
        method: "POST",
        signal,
        ...(input ? { body: JSON.stringify(input) } : {}),
      }),
    startInferenceProviderAuth: (providerId: string, authType: "api_key" | "oauth") =>
      transport.request<InferenceProviderAuthSessionView>(
        `/api/v0/inference-providers/${encodeURIComponent(providerId)}/auth-sessions`,
        { method: "POST", body: JSON.stringify({ authType }) }
      ),
    inferenceProviderAuthSession: (sessionId: string) =>
      transport.request<InferenceProviderAuthSessionView>(
        `/api/v0/inference-provider-auth-sessions/${encodeURIComponent(sessionId)}`
      ),
    respondToInferenceProviderAuth: (sessionId: string, promptId: string, value: string) =>
      transport.request<InferenceProviderAuthSessionView>(
        `/api/v0/inference-provider-auth-sessions/${encodeURIComponent(sessionId)}/respond`,
        { method: "POST", body: JSON.stringify({ promptId, value }) }
      ),
    cancelInferenceProviderAuth: (sessionId: string) =>
      transport.request(
        `/api/v0/inference-provider-auth-sessions/${encodeURIComponent(sessionId)}`,
        { method: "DELETE" }
      ),
    inferenceProviderPresets: () =>
      transport.request<InferenceProviderPreset[]>("/api/v0/inference-provider-presets"),
    addInferenceProvider: (input: AddInferenceProviderInput) =>
      transport.request<AddInferenceProviderResult>("/api/v0/inference-providers", {
        method: "POST",
        body: JSON.stringify(input),
      }),
    removeInferenceProvider: (providerId: string) =>
      transport.request(`/api/v0/inference-custom-providers/${encodeURIComponent(providerId)}`, {
        method: "DELETE",
      }),
    disconnectInferenceProvider: (providerId: string) =>
      transport.request(`/api/v0/inference-providers/${encodeURIComponent(providerId)}`, {
        method: "DELETE",
      }),
    bots: (includeHidden = false) =>
      transport.request<BotView[]>(`/api/v0/bots${includeHidden ? "?includeHidden=1" : ""}`),
    groups: (includeHidden = false) =>
      transport.request<ChannelView[]>(`/api/v0/groups${includeHidden ? "?includeHidden=1" : ""}`),
    updateSidebarPreferences: (input: SidebarPreferencesWrite) =>
      transport.request<SidebarPreferencesSaved>("/api/v0/settings/sidebar", {
        method: "PATCH",
        body: JSON.stringify(input),
      }),
    activeAgent: () => transport.request<{ activeAgentId: string | null }>("/api/v0/active-agent"),
    setActiveAgent: (activeAgentId: string) =>
      transport.request("/api/v0/active-agent", {
        method: "PATCH",
        body: JSON.stringify({ activeAgentId }),
      }),
    pluginComposer: (botId: string) =>
      transport.request<PluginComposerView>(
        `/api/v0/plugins/composer?${new URLSearchParams({ botId })}`
      ),
    testPluginConnection: (id: string, input: PluginTestInput) =>
      transport.request<{ result: unknown }>(
        `/api/v0/plugin-connections/${encodeURIComponent(id)}/test`,
        { method: "POST", body: JSON.stringify(input) }
      ),
    pluginManagement: () => transport.request<PluginManagementView>("/api/v0/plugin-management"),
    pluginConfiguration: (id: string) =>
      transport.request<PluginConfigurationView>(
        `/api/v0/plugin-connections/${encodeURIComponent(id)}/configuration`
      ),
    pairDshAccount: (id: string, input: { hostUrl: string; username: string; password: string }) =>
      transport.request<{ ok: boolean }>(`/api/v0/plugin-connections/${encodeURIComponent(id)}/dsh-pair`, {
        method: "POST", body: JSON.stringify(input),
      }),
    savePluginConfiguration: (id: string, input: PluginConfigurationInput) =>
      transport.request(`/api/v0/plugin-connections/${encodeURIComponent(id)}/configuration`, {
        method: "PUT",
        body: JSON.stringify(input),
      }),
    importPluginFiles: (files: Record<string, string>) =>
      transport.request<PluginDraftView>("/api/v0/plugin-drafts/import", {
        method: "POST",
        body: JSON.stringify({ files }),
      }),
    importPluginArchive: (bytes: Uint8Array) =>
      transport.request<PluginDraftView>("/api/v0/plugin-drafts/archive", {
        method: "POST",
        body: bytes as unknown as BodyInit,
        headers: { "content-type": "application/zip" },
      }),
    importPluginUrl: (url: string) =>
      transport.request<PluginDraftView>("/api/v0/plugin-drafts/url", {
        method: "POST",
        body: JSON.stringify({ url }),
      }),
    savePluginDraft: (id: string, definition: unknown) =>
      transport.request<PluginDraftView>(`/api/v0/plugin-drafts/${encodeURIComponent(id)}`, {
        method: "PUT",
        body: JSON.stringify({ definition }),
      }),
    deletePluginDraft: (id: string) =>
      transport.request(`/api/v0/plugin-drafts/${encodeURIComponent(id)}`, { method: "DELETE" }),
    installPluginDraft: (id: string) =>
      transport.request(`/api/v0/plugin-drafts/${encodeURIComponent(id)}/install`, {
        method: "POST",
      }),
    exportPlugin: (id: string, draft = false) =>
      transport.request<{ filename: string; base64: string }>(
        `/api/v0/${draft ? "plugin-drafts" : "plugins"}/${encodeURIComponent(id)}/export`
      ),
    addPluginSource: (url: string, name?: string) =>
      transport.request("/api/v0/plugin-sources", {
        method: "POST",
        body: JSON.stringify({ url, name }),
      }),
    updatePluginSource: (id: string, url: string, name?: string) =>
      transport.request(`/api/v0/plugin-sources/${encodeURIComponent(id)}`, {
        method: "PUT",
        body: JSON.stringify({ url, name }),
      }),
    refreshPluginSource: (id: string) =>
      transport.request(`/api/v0/plugin-sources/${encodeURIComponent(id)}/refresh`, {
        method: "POST",
      }),
    removePluginSource: (id: string) =>
      transport.request(`/api/v0/plugin-sources/${encodeURIComponent(id)}`, { method: "DELETE" }),
    pluginPackage: (key: string) =>
      transport.request<PluginPackageView>(`/api/v0/plugins/${encodeURIComponent(key)}/package`),
    updatePlugin: (key: string, digest: string) =>
      transport.request(`/api/v0/plugins/${encodeURIComponent(key)}/update`, {
        method: "POST",
        body: JSON.stringify({ digest }),
      }),
    rollbackPlugin: (key: string) =>
      transport.request(`/api/v0/plugins/${encodeURIComponent(key)}/rollback`, { method: "POST" }),
    syncPluginSkills: () => transport.request("/api/v0/plugins/sync", { method: "POST" }),
    savePluginSkill: (id: string | null, input: PluginSkillInput) =>
      transport.request<{ id: string }>(
        `/api/v0/plugin-skills${id ? `/${encodeURIComponent(id)}` : ""}`,
        { method: id ? "PUT" : "POST", body: JSON.stringify(input) }
      ),
    deletePluginSkill: (id: string) =>
      transport.request(`/api/v0/plugin-skills/${encodeURIComponent(id)}`, { method: "DELETE" }),
    pluginSettings: () => transport.request<PluginSettingsView>("/api/v0/plugins"),
    dingTalkStatus: () => transport.request<DingTalkStatus>("/api/v0/plugins/dingtalk-workspace/runtime"),
    dingTalkAction: (input: DingTalkActionInput) => transport.request<DingTalkStatus>("/api/v0/plugins/dingtalk-workspace/runtime", {
      method: "POST", body: JSON.stringify(input),
    }),
    pluginConnectionStatuses: (connectionIds: readonly string[]) => {
      const params = new URLSearchParams();
      for (const connectionId of connectionIds.slice(0, PLUGIN_CONNECTION_STATUS_MAX_IDS)) {
        params.append("id", connectionId);
      }
      return transport.request<PluginConnectionStatusesView>(
        `/api/v0/plugin-connections/status?${params}`
      );
    },
    installPlugin: (pluginKey: string, values?: Record<string, string | number | boolean>) =>
      transport.request("/api/v0/plugins/install", {
        method: "POST",
        body: JSON.stringify({ pluginKey, values }),
      }),
    addCustomMcp: (input: AddCustomMcpInput) =>
      transport.request("/api/v0/plugins/custom-mcp", {
        method: "POST",
        body: JSON.stringify(input),
      }),
    uninstallPlugin: (pluginKey: string) =>
      transport.request(`/api/v0/plugins/${encodeURIComponent(pluginKey)}`, {
        method: "DELETE",
      }),
    updatePluginEnvironment: (pluginKey: string, values: Record<string, string>) =>
      transport.request<{ updated: string[] }>(
        `/api/v0/plugins/${encodeURIComponent(pluginKey)}/environment`,
        { method: "PUT", body: JSON.stringify({ values }) }
      ),
    connectPlugin: (connectionId: string) =>
      transport.request(`/api/v0/plugin-connections/${encodeURIComponent(connectionId)}/connect`, {
        method: "POST",
      }),
    disconnectPlugin: (connectionId: string) =>
      transport.request(
        `/api/v0/plugin-connections/${encodeURIComponent(connectionId)}/disconnect`,
        { method: "POST" }
      ),
    addPluginAccount: (connectionId: string, alias: string) =>
      transport.request(`/api/v0/plugin-connections/${encodeURIComponent(connectionId)}/accounts`, {
        method: "POST",
        body: JSON.stringify({ alias }),
      }),
    configurePluginConnection: (connectionId: string, input: ConfigurePluginConnectionInput) =>
      transport.request(
        `/api/v0/plugin-connections/${encodeURIComponent(connectionId)}/configure`,
        { method: "POST", body: JSON.stringify(input) }
      ),
    authenticatePlugin: (connectionId: string, force = false, redirectUrl?: string) =>
      transport.request<{ authorizationUrl: string; status: string }>(
        `/api/v0/plugin-connections/${encodeURIComponent(connectionId)}/authenticate`,
        { method: "POST", body: JSON.stringify({ force, redirectUrl }) }
      ),
    finishManualPluginAuthentication: (connectionId: string, callbackUrl: string) =>
      transport.request(`/api/v0/plugin-connections/${encodeURIComponent(connectionId)}/authenticate/manual`, { method: "POST", body: JSON.stringify({ callbackUrl }) }),
    finishPluginAuthentication: (connectionId: string, input: PluginOAuthCallbackInput) =>
      transport.request<{ status?: string; cancelled?: boolean }>(
        `/api/v0/plugin-connections/${encodeURIComponent(connectionId)}/authenticate/callback`,
        { method: "POST", body: JSON.stringify(input) }
      ),
    cancelPluginAuthentication: (connectionId: string, state: string, redirectUrl?: string) =>
      transport.request(`/api/v0/plugin-connections/${encodeURIComponent(connectionId)}/authenticate/cancel`, {
        method: "POST", body: JSON.stringify({ state, redirectUrl }),
      }),
    restartPluginConnection: (connectionId: string) =>
      transport.request(`/api/v0/plugin-connections/${encodeURIComponent(connectionId)}/restart`, {
        method: "POST",
      }),
    renamePluginAccount: (connectionId: string, alias: string) =>
      transport.request(`/api/v0/plugin-connections/${encodeURIComponent(connectionId)}/account`, {
        method: "PATCH",
        body: JSON.stringify({ alias }),
      }),
    removePluginAccount: (connectionId: string) =>
      transport.request(`/api/v0/plugin-connections/${encodeURIComponent(connectionId)}/account`, {
        method: "DELETE",
      }),
    /** Advances a pending QR approval and may rotate the code; call before reading status. */
    pollPluginDeviceLink: (connectionId: string) =>
      transport.request(`/api/v0/plugin-connections/${encodeURIComponent(connectionId)}/device-link/poll`, {
        method: "POST",
      }),
    cancelPluginDeviceLink: (connectionId: string, sessionId: string) =>
      transport.request(`/api/v0/plugin-connections/${encodeURIComponent(connectionId)}/device-link/cancel`, {
        method: "POST",
        body: JSON.stringify({ sessionId }),
      }),
    pluginNotifications: (connectionId: string) =>
      transport.request<PluginNotificationSubscriptionResponse>(
        `/api/v0/plugin-connections/${encodeURIComponent(connectionId)}/notifications`
      ),
    putPluginNotifications: (connectionId: string, input: PluginNotificationSubscriptionUpdate) =>
      transport.request<PluginNotificationSubscriptionResponse>(
        `/api/v0/plugin-connections/${encodeURIComponent(connectionId)}/notifications`,
        { method: "PUT", body: JSON.stringify(input) }
      ),
    testPluginNotification: (connectionId: string) =>
      transport.request<PluginNotificationDeliveryResult>(
        `/api/v0/plugin-connections/${encodeURIComponent(connectionId)}/notifications/test`,
        { method: "POST" }
      ),
    externalMessaging: (connectionId: string) =>
      transport.request<ExternalMessagingView>(
        `/api/v0/plugin-connections/${encodeURIComponent(connectionId)}/messaging`
      ),
    putExternalMessaging: (connectionId: string, input: PutExternalMessagingInput) =>
      transport.request<ExternalMessagingView>(
        `/api/v0/plugin-connections/${encodeURIComponent(connectionId)}/messaging`,
        { method: "PUT", body: JSON.stringify(input) }
      ),
    deleteExternalMessaging: (connectionId: string) =>
      transport.request<{ deleted: true }>(
        `/api/v0/plugin-connections/${encodeURIComponent(connectionId)}/messaging`,
        { method: "DELETE" }
      ),
    setMcpInstructions: (connectionId: string, instructions: string) =>
      transport.request(
        `/api/v0/plugin-connections/${encodeURIComponent(connectionId)}/instructions`,
        { method: "PATCH", body: JSON.stringify({ instructions }) }
      ),
    bootstrap: (signal?: AbortSignal) =>
      transport.request<ClientBootstrapView>("/api/v0/client-bootstrap", { signal }),
    listenForEvents: async (
      after: string,
      handlers: ProductEventHandlers,
      signal?: AbortSignal
    ) => {
      let cursor = /^\d+$/.test(after) ? after : "0";
      if (options.eventTransport === "long-poll") {
        let opened = false;
        while (!signal?.aborted) {
          const params = new URLSearchParams({
            after: cursor,
            waitMs: opened ? "25000" : "0",
          });
          const response = await transport.open(`/api/v0/events/poll?${params}`, {
            headers: { accept: "application/json" },
            signal,
          });
          const events = await readProductEventBatch(response);
          if (!opened) {
            opened = true;
            handlers.onOpen?.();
          }
          for (const event of events) {
            cursor = /^\d+$/.test(event.sequence) ? event.sequence : cursor;
            handlers.onEvent(event);
          }
        }
        return;
      }
      const response = await transport.open(`/api/v0/events?after=${encodeURIComponent(cursor)}`, {
        headers: { accept: "text/event-stream" },
        signal,
      });
      return consumeProductEventStream(response, handlers, signal);
    },
    runtime: (signal?: AbortSignal) =>
      transport.request<ClientRuntimeView>("/api/v0/client-runtime", { signal }),
    channelHistory: (
      channelId: string,
      options: { beforeSequence?: string; limit?: number } = {}
    ) => {
      const params = new URLSearchParams();
      if (options.beforeSequence) params.set("before", options.beforeSequence);
      if (options.limit !== undefined) params.set("limit", String(options.limit));
      const query = params.size > 0 ? `?${params}` : "";
      return transport.request<ChannelHistoryPage>(
        `/api/v0/channels/${encodeURIComponent(channelId)}/history${query}`
      );
    },
    channelState: (channelId: string) =>
      transport.request<ChannelClientState>(
        `/api/v0/channels/${encodeURIComponent(channelId)}/client-state`
      ),
    messageContext: (messageId: string, options: ChannelMessageContextOptions = {}) => {
      const params = new URLSearchParams();
      if (options.direction) {
        params.set("direction", options.direction);
        if (options.limit !== undefined) params.set("limit", String(options.limit));
      } else {
        if (options.before !== undefined) params.set("before", String(options.before));
        if (options.after !== undefined) params.set("after", String(options.after));
      }
      const query = params.size > 0 ? `?${params}` : "";
      return transport.request<ChannelMessageContextView>(
        `/api/v0/channel-messages/${encodeURIComponent(messageId)}/context${query}`
      );
    },
    messageDeliveryStatus: (channelId: string, clientId: string) =>
      transport.request<MessageDeliveryStatusView>(
        `/api/v0/channels/${encodeURIComponent(channelId)}/message-deliveries/${encodeURIComponent(clientId)}`
      ),
    uploadAsset,
    assetUrl,
    library,
    channelLibrary: (channelId: string, before: string | null = null, signal?: AbortSignal) => {
      const query = before ? `?before=${encodeURIComponent(before)}` : "";
      return transport.request<ChannelLibraryPage>(
        `/api/v0/channels/${encodeURIComponent(channelId)}/library${query}`,
        { signal }
      );
    },
    /** The group's shared task board (specs/010-群任务看板). Only group chats have one. */
    groupTasks: (channelId: string, includeClosed = false, signal?: AbortSignal) =>
      transport.request<GroupTaskBoard>(
        `/api/v0/channels/${encodeURIComponent(channelId)}/tasks${includeClosed ? "?includeClosed=true" : ""}`,
        { signal }
      ),
    actOnGroupTask: (channelId: string, number: number, input: GroupTaskUserAction) =>
      transport.request<{ task: GroupTaskView }>(
        `/api/v0/channels/${encodeURIComponent(channelId)}/tasks/${number}`,
        { method: "PATCH", body: JSON.stringify(input) }
      ),
    search: (query: string, category: SearchCategory = "all", signal?: AbortSignal) => {
      const params = new URLSearchParams({ q: query, category });
      return transport.request<SearchResponse>(`/api/v0/search?${params}`, { signal });
    },
    botTranscript: (botId: string) =>
      transport.request<BotTranscriptView>(`/api/v0/bots/${encodeURIComponent(botId)}/transcript`),
    createBot: (input: CreateBotInput, signal?: AbortSignal) =>
      transport.request<BotView>("/api/v0/bots", {
        method: "POST",
        body: JSON.stringify(input),
        signal,
      }),
    updateBot: (botId: string, input: UpdateBotInput) =>
      transport.request<BotView>(`/api/v0/bots/${encodeURIComponent(botId)}`, {
        method: "PATCH",
        body: JSON.stringify(input),
      }),
    archiveBot: (botId: string) =>
      transport.request(`/api/v0/bots/${encodeURIComponent(botId)}`, { method: "DELETE" }),
    retryBot: (botId: string) =>
      transport.request<BotView>(`/api/v0/bots/${encodeURIComponent(botId)}/retry`, {
        method: "POST",
      }),
    createGroup: (input: CreateGroupInput) =>
      transport.request<ChannelView>("/api/v0/channels", {
        method: "POST",
        body: JSON.stringify(input),
      }),
    renameChannel: (channelId: string, name: string) =>
      transport.request<ChannelView>(`/api/v0/channels/${encodeURIComponent(channelId)}/name`, {
        method: "PATCH",
        body: JSON.stringify({ name, clientId: createId(), timeZone: timeZone() }),
      }),
    updateChannelProfile: (channelId: string, name: string, description: string) => {
      const input: UpdateChannelProfileInput = {
        name,
        description,
        clientId: createId(),
      };
      return transport.request<ChannelView>(
        `/api/v0/channels/${encodeURIComponent(channelId)}/profile`,
        {
          method: "PATCH",
          body: JSON.stringify(input),
        }
      );
    },
    setGroupNotificationMute: (channelId: string, muted: boolean) =>
      transport.request<{ channelId: string; muted: boolean }>(
        `/api/v0/channels/${encodeURIComponent(channelId)}/notification-mute`,
        { method: "PATCH", body: JSON.stringify({ muted }) }
      ),
    setChannelAvatar: (channelId: string, pngBase64: string | null) =>
      transport.request<ChannelView>(`/api/v0/channels/${encodeURIComponent(channelId)}/avatar`, {
        method: "PUT",
        body: JSON.stringify({ pngBase64, clientId: createId() }),
      }),
    /** specs/021: mode/coordinator/policy and the user-editable goal of a group. */
    updateGroupCoordination: (
      channelId: string,
      input: Omit<UpdateGroupCoordinationInput, "clientId"> & { clientId?: string }
    ) =>
      transport.request<ChannelView>(
        `/api/v0/channels/${encodeURIComponent(channelId)}/coordination`,
        {
          method: "PATCH",
          body: JSON.stringify({ ...input, clientId: input.clientId ?? createId() }),
        }
      ),
    setChannelMembers: (channelId: string, botIds: string[]) => {
      const input: SetChannelMembersInput = { botIds, clientId: createId() };
      return transport.request<ChannelView>(
        `/api/v0/channels/${encodeURIComponent(channelId)}/members`,
        {
          method: "PUT",
          body: JSON.stringify(input),
        }
      );
    },
    setChannelHidden: (channelId: string, hidden: boolean) => {
      const input: SetChannelHiddenInput = { hidden, clientId: createId() };
      return transport.request<ChannelView>(
        `/api/v0/channels/${encodeURIComponent(channelId)}/hidden`,
        {
          method: "PATCH",
          body: JSON.stringify(input),
        }
      );
    },
    deleteGroup: (channelId: string) =>
      transport.request<{ deleted: true; channelId: string }>(
        `/api/v0/channels/${encodeURIComponent(channelId)}`,
        { method: "DELETE" }
      ),
    sendDirectMessage: (
      conversationId: string,
      content: string,
      attachments: readonly AssetRef[] = [],
      replyToMessageId?: string,
      messageOptions?: SendMessageOptions
    ) => {
      const sourceMachineId = options.sourceMachineId?.();
      const input: SendMessageInput = {
        content,
        ...(sourceMachineId ? { sourceMachineId } : {}),
        attachments: [...attachments],
        replyToMessageId,
        ...(messageOptions?.richText ? { richText: messageOptions.richText } : {}),
        ...(messageOptions?.isFork !== undefined ? { isFork: messageOptions.isFork } : {}),
        ...(messageOptions?.goalMode !== undefined ? { goalMode: messageOptions.goalMode } : {}),
        clientId: messageOptions?.clientId ?? createId(),
        timeZone: timeZone(),
      };
      return location.sendMessage<{ message: ChannelMessageView }>(
        `/api/v0/conversations/${encodeURIComponent(conversationId)}/messages`,
        input
      );
    },
    sendChannelMessage: (
      channelId: string,
      content: string,
      attachments: readonly AssetRef[] = [],
      replyToMessageId?: string,
      messageOptions?: SendMessageOptions
    ) => {
      const sourceMachineId = options.sourceMachineId?.();
      const input: SendMessageInput = {
        content,
        ...(sourceMachineId ? { sourceMachineId } : {}),
        attachments: [...attachments],
        replyToMessageId,
        ...(messageOptions?.richText ? { richText: messageOptions.richText } : {}),
        ...(messageOptions?.isFork !== undefined ? { isFork: messageOptions.isFork } : {}),
        clientId: messageOptions?.clientId ?? createId(),
        timeZone: timeZone(),
      };
      return location.sendMessage<{ message: ChannelMessageView }>(
        `/api/v0/channels/${encodeURIComponent(channelId)}/messages`,
        input
      );
    },
    reactToMessage: (messageId: string, emoji: string) => {
      const input: ReactToChannelMessageInput = {
        emoji,
        clientId: createId(),
        timeZone: timeZone(),
      };
      return transport.request<ReactToChannelMessageView>(
        `/api/v0/channel-messages/${encodeURIComponent(messageId)}/reaction`,
        {
          method: "POST",
          body: JSON.stringify(input),
        }
      );
    },
    respondToWidget: (messageId: string, value: string) =>
      transport.request<RichMessageMutationView>(
        `/api/v0/channel-messages/${encodeURIComponent(messageId)}/widget-response`,
        {
          method: "POST",
          body: JSON.stringify({ value, clientId: createId() }),
        }
      ),
    dismissWidget: (messageId: string) =>
      transport.request<RichMessageMutationView>(
        `/api/v0/channel-messages/${encodeURIComponent(messageId)}/widget-dismiss`,
        {
          method: "POST",
          body: JSON.stringify({ clientId: createId() }),
        }
      ),
    submitSecret: (messageId: string, value: string) =>
      transport.request<RichMessageMutationView>(
        `/api/v0/channel-messages/${encodeURIComponent(messageId)}/secret`,
        {
          method: "POST",
          body: JSON.stringify({ value, clientId: createId() }),
        }
      ),
    mutateSharedTemplate: (messageId: string, action: "import" | "publish" | "unpublish", clientId?: string) =>
      transport.request<RichMessageMutationView & { botId?: string }>(`/api/v0/channel-messages/${encodeURIComponent(messageId)}/bot-template`, { method: "POST", body: JSON.stringify({ action, clientId }) }),
    sharedTemplateRecipe: (messageId: string) => transport.request<import("@outcomego/contracts").BotRecipe>(`/api/v0/channel-messages/${encodeURIComponent(messageId)}/bot-template/recipe`),
    mutateIMessageSend: (messageId: string, action: "send" | "allow" | "cancel" | "refresh") =>
      transport.request<RichMessageMutationView>(`/api/v0/channel-messages/${encodeURIComponent(messageId)}/imessage-send`, { method: "POST", body: JSON.stringify({ action }) }),
    mutateExternalDraft: (messageId: string, action: "send" | "cancel" | "refresh", edits?: Record<string, unknown>) =>
      transport.request<RichMessageMutationView>(`/api/v0/channel-messages/${encodeURIComponent(messageId)}/external-draft`, { method: "POST", body: JSON.stringify({ action, edits }) }),
    /** Sets how the card's Bot gets later drafts approved; `edits` carries unsent recipient changes. */
    setExternalDraftApproval: (messageId: string, mode: import("@outcomego/contracts").ExternalDraftApprovalMode, edits?: Record<string, unknown>) =>
      transport.request<RichMessageMutationView>(`/api/v0/channel-messages/${encodeURIComponent(messageId)}/external-draft`, { method: "POST", body: JSON.stringify({ action: "approval", mode, edits }) }),
    submitUserForm: (messageId: string, values: Record<string, string | boolean>, saveToVault = false) =>
      transport.request<RichMessageMutationView>(`/api/v0/channel-messages/${encodeURIComponent(messageId)}/user-form`, {
        method: "POST", body: JSON.stringify({ action: "submit", values, saveToVault }),
      }),
    dismissUserForm: (messageId: string, mode: "dismissed" | "escalated" = "dismissed") =>
      transport.request<RichMessageMutationView>(`/api/v0/channel-messages/${encodeURIComponent(messageId)}/user-form`, {
        method: "POST", body: JSON.stringify({ action: "dismiss", mode }),
      }),
    userFormPrefill: (messageId: string) =>
      transport.request<Record<string, string>>(`/api/v0/channel-messages/${encodeURIComponent(messageId)}/user-form/prefill`, { method: "POST", body: "{}" }),
    mutateComputerHandoff: (messageId: string, action: ComputerHandoffMutationInput["action"]) =>
      transport.request<RichMessageMutationView>(
        `/api/v0/channel-messages/${encodeURIComponent(messageId)}/computer-handoff`,
        {
          method: "POST",
          body: JSON.stringify({ action, clientId: createId() }),
        }
      ),
    cancelRun: (runId: string) =>
      transport.request<RunCancelView>(`/api/v0/runs/${encodeURIComponent(runId)}/cancel`, { method: "POST" }),
    /**
     * Stops a group channel's running round chains as a whole; no member
     * relays after it. `expectedRunIds` names the runs the client saw when
     * it asked to stop, so a late stop cannot kill a newer reply: the server
     * answers `stale` and stops nothing when none of them is still running.
     */
    stopChannelRound: (channelId: string, expectedRunIds?: readonly string[]) =>
      transport.request<ChannelRoundStopView>(
        `/api/v0/channels/${encodeURIComponent(channelId)}/round/stop`,
        expectedRunIds?.length
          ? { method: "POST", body: JSON.stringify({ expectedRunIds: [...expectedRunIds] }) }
          : { method: "POST" }
      ),
    getWorkspaceModelPolicy: workspaceModel.getWorkspaceModelPolicy,
    getPersonalTokenUsage: workspaceModel.getPersonalTokenUsage,
    getPersonalTokenUsageDetails: workspaceModel.getPersonalTokenUsageDetails,
    resolvePausedRunVerification: workspaceModel.resolvePausedRunVerification,
    listExecutionEnvironments: executionEnvironment.listExecutionEnvironments,
    getExecutionEnvironmentTelemetry: executionEnvironment.getExecutionEnvironmentTelemetry,
    createPersonalComputer: executionEnvironment.createPersonalComputer,
    updatePersonalComputer: executionEnvironment.updatePersonalComputer,
    testPersonalComputer: executionEnvironment.testPersonalComputer,
    deletePersonalComputer: executionEnvironment.deletePersonalComputer,
    listEnterpriseComputerImageUpdates: executionEnvironment.listEnterpriseComputerImageUpdates,
    triggerEnterpriseComputerImageUpgrade:
      executionEnvironment.triggerEnterpriseComputerImageUpgrade,
    enterpriseCollab,
    enterpriseTemplates,
    stopBot: (botId: string) =>
      transport.request<BotStopView>(`/api/v0/bots/${encodeURIComponent(botId)}/stop`, { method: "POST" }),
    busyBots: () => transport.request<BusyBotsView>("/api/v0/system/busy-bots"),
    registerPushDevice: (input: RegisterPushDeviceInput) =>
      transport.request("/api/v0/notification-devices", {
        method: "POST",
        body: JSON.stringify(input),
      }),
    unregisterPushDevice: (installationId: string) =>
      transport.request(`/api/v0/notification-devices/${encodeURIComponent(installationId)}`, {
        method: "DELETE",
      }),
    featureSettings: () => transport.request<FeatureSettingsView>("/api/v0/feature-settings"),
    updateFeatureSettings: (input: UpdateFeatureSettingsInput) =>
      transport.request<FeatureSettingsView>("/api/v0/feature-settings", { method: "PATCH", body: JSON.stringify(input) }),
    pollReplyPreview: (channelId: string, after: string, signal: AbortSignal) =>
      transport.request<ReplyPreviewSnapshot>(
        `/api/v0/channels/${encodeURIComponent(channelId)}/reply-preview?${new URLSearchParams({ after })}`,
        { signal }
      ),
    userTimeZone: () => transport.request<UserTimeZoneView>("/api/v0/time-zone"),
    /** Reports the zone this device detects, or sets/clears (null) the Settings override. */
    updateUserTimeZone: (input: UpdateUserTimeZoneInput) =>
      transport.request<UserTimeZoneView>("/api/v0/time-zone", { method: "PATCH", body: JSON.stringify(input) }),
    notificationPreferences: () => transport.request<NotificationRouting>("/api/v0/notification-preferences"),
    updateNotificationPreferences: (changes: { smartEnabled?: boolean; botMessageLevel?: BotMessageNotifyLevel }) => transport.request<NotificationRouting>("/api/v0/notification-preferences", { method: "PATCH", body: JSON.stringify(changes) }),
    updateNotificationPresence: (input: NotificationPresenceInput) => transport.request<NotificationRouting>("/api/v0/notification-presence", { method: "POST", body: JSON.stringify(input) }),
    markChannelRead: (channelId: string, throughSequence?: string, throughNotificationSequence?: string) =>
      transport.request<{
        channelId: string;
        lastReadSequence: string;
        lastReadNotificationSequence?: string;
        unreadCount: number;
      }>(`/api/v0/channels/${encodeURIComponent(channelId)}/read`, {
        method: "POST",
        body: JSON.stringify({ throughSequence, throughNotificationSequence }),
      }),
    screenStatus: (botId: string) =>
      transport.request<ScreenStatusView>(`/api/v0/bots/${encodeURIComponent(botId)}/screen`),
    screenAction: (botId: string, input: ScreenActionInput) =>
      transport.request<ScreenStatusView>(
        `/api/v0/bots/${encodeURIComponent(botId)}/screen/actions`,
        {
          method: "POST",
          body: JSON.stringify(input),
        }
      ),
    screenClipboard: (botId: string, input: ScreenClipboardInput, signal?: AbortSignal) =>
      transport.request<ScreenClipboardView>(
        `/api/v0/bots/${encodeURIComponent(botId)}/screen/clipboard`,
        { method: "POST", body: JSON.stringify(input), signal }
      ),
    /** `renew` is a heartbeat: it extends a held lease and never acquires one. */
    setScreenTakeover: (botId: string, active: boolean, renew = false) =>
      transport.request<ScreenStatusView>(
        `/api/v0/bots/${encodeURIComponent(botId)}/screen/takeover`,
        {
          method: "POST",
          body: JSON.stringify(renew ? { active, renew } : { active }),
        }
      ),
    routines: (ownerId: string, ownerKind: "bot" | "group" = "bot") =>
      transport.request<RoutineView[]>(
        ownerKind === "bot"
          ? `/api/v0/bots/${encodeURIComponent(ownerId)}/routines`
          : `/api/v0/channels/${encodeURIComponent(ownerId)}/routines`
      ),
    routine: (routineId: string) =>
      transport.request<RoutineView>(`/api/v0/routines/${encodeURIComponent(routineId)}`),
    routineWebhook: (routineId: string) =>
      transport.request<RoutineWebhookView | null>(
        `/api/v0/routines/${encodeURIComponent(routineId)}/webhook`
      ),
    createRoutine: (ownerId: string, ownerKind: "bot" | "group", input: CreateRoutineInput, clientId?: string) =>
      transport.request<RoutineView>(
        ownerKind === "bot"
          ? `/api/v0/bots/${encodeURIComponent(ownerId)}/routines`
          : `/api/v0/channels/${encodeURIComponent(ownerId)}/routines`,
        {
          method: "POST",
          body: JSON.stringify({ ...input, clientId: clientId ?? createId() }),
        }
      ),
    updateRoutine: (routineId: string, input: UpdateRoutineInput) =>
      transport.request<RoutineView>(`/api/v0/routines/${encodeURIComponent(routineId)}`, {
        method: "PATCH",
        body: JSON.stringify({ ...input, clientId: createId() }),
      }),
    setRoutineEnabled: (routine: RoutineView, enabled: boolean) =>
      transport.request<RoutineView>(
        `/api/v0/routines/${encodeURIComponent(routine.id)}/${enabled ? "resume" : "pause"}`,
        {
          method: "POST",
          body: JSON.stringify({ expectedRevision: routine.revision, clientId: createId() }),
        }
      ),
    deleteRoutine: (routine: RoutineView) =>
      transport.request(`/api/v0/routines/${encodeURIComponent(routine.id)}`, {
        method: "DELETE",
        body: JSON.stringify({ expectedRevision: routine.revision, clientId: createId() }),
      }),
    runRoutineNow: (routineId: string) =>
      transport.request<RoutineExecutionView>(
        `/api/v0/routines/${encodeURIComponent(routineId)}/test`,
        { method: "POST", body: JSON.stringify({ clientId: createId() }) }
      ),
    routineExecutions: (routineId: string, limit = 20) =>
      transport.request<RoutineExecutionView[]>(
        `/api/v0/routines/${encodeURIComponent(routineId)}/executions?limit=${encodeURIComponent(
          String(limit)
        )}`
      ),
    screenPause: (botId: string, paused: boolean) =>
      transport.request<ScreenStatusView>(
        `/api/v0/bots/${encodeURIComponent(botId)}/screen/pause`,
        { method: "POST", body: JSON.stringify({ paused }) }
      ),
    screenVncSession: (botId: string, signal?: AbortSignal) =>
      transport.request<ScreenVncSessionView>(
        `/api/v0/bots/${encodeURIComponent(botId)}/screen/vnc`, { method: "POST", signal }
      ),
    screenFrameUrl: (botId: string, revision = Date.now()) =>
      `${transport.baseUrl}/api/v0/bots/${encodeURIComponent(botId)}/screen/frame?v=${revision}`,
  };
};

export type OutcomeGoClient = ReturnType<typeof createOutcomeGoClient>;

// Compatibility aliases for upstream client fixtures and integrations. OutcomeGo remains the canonical API.
export type OpenTeamClientOptions = OutcomeGoClientOptions;
export const createOpenTeamClient = createOutcomeGoClient;
export type OpenTeamClient = OutcomeGoClient;
