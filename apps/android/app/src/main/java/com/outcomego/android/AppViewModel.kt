package com.outcomego.android

import android.app.Application
import android.media.MediaPlayer
import android.net.Uri
import android.util.Log
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.outcomego.android.data.AttachmentCache
import com.outcomego.android.data.ChatMessage
import com.outcomego.android.data.ChatHistoryPage
import com.outcomego.android.data.Conversation
import com.outcomego.android.data.Delivery
import com.outcomego.android.data.DraftStore
import com.outcomego.android.data.EnterprisePausedOfflineException
import com.outcomego.android.data.EnterpriseUpgradeBlockedException
import com.outcomego.android.data.HttpMobileGateway
import com.outcomego.android.data.LiveMessagingApi
import com.outcomego.android.data.ReplyPreview
import com.outcomego.android.data.ReplyPreviewSnapshot
import com.outcomego.android.data.SavedSpacePartition
import com.outcomego.android.data.SessionExpiredException
import com.outcomego.android.data.SessionRestoreResult
import com.outcomego.android.data.SpaceSwitchValidation
import com.outcomego.mobile.core.ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR
import com.outcomego.mobile.core.EnterpriseCompatibilityResult
import com.outcomego.mobile.core.EnterpriseInviteTarget
import com.outcomego.mobile.core.OutcomeGoRequestException
import com.outcomego.mobile.core.PersonalEnterpriseTokenUsageView
import com.outcomego.mobile.core.PersonalTokenUsageDetailsView
import com.outcomego.mobile.core.PersonalUsagePeriod
import com.outcomego.android.data.MobileGateway
import com.outcomego.android.data.PanelApproval
import com.outcomego.android.data.PanelApprovalGuidance
import com.outcomego.android.data.PanelBotData
import com.outcomego.android.data.PanelTask
import com.outcomego.android.data.PanelTaskDetail
import com.outcomego.android.data.panelApprovalGuidance
import com.outcomego.android.data.parsePanelApprovalDecision
import com.outcomego.android.data.parsePanelBotData
import com.outcomego.android.data.parsePanelTaskDetail
import com.outcomego.android.data.shouldRefreshPanelForTopic
import com.outcomego.android.data.MobileFeatureApi
import com.outcomego.android.data.MessageAttachment
import com.outcomego.android.data.MobileSession
import com.outcomego.android.data.SavedServer
import com.outcomego.android.data.accountScopeKey
import com.outcomego.android.data.OutgoingShare
import com.outcomego.android.data.OutboxStore
import com.outcomego.android.data.PendingSend
import com.outcomego.android.data.PreviewMobileGateway
import com.outcomego.android.data.ServerValidationApi
import com.outcomego.android.data.SidebarLayoutConflictException
import com.outcomego.android.data.SidebarPreferences
import com.outcomego.android.data.SidebarVersion
import com.outcomego.android.data.VoiceTranscriptionApi
import com.outcomego.android.data.SearchResult
import com.outcomego.android.data.newClientId
import com.outcomego.android.navigation.ChatTarget
import com.outcomego.android.navigation.DeepLinkRouter
import com.outcomego.features.AccountMemoryState
import com.outcomego.features.AppSettings
import com.outcomego.features.Attachment
import com.outcomego.features.NewCalendarSubscription
import com.outcomego.features.NewCalendarSyncAccount
import com.outcomego.features.AttachmentState
import com.outcomego.features.CHANNEL_LIBRARY_PIN_LIMIT
import com.outcomego.features.ChannelLibraryItem
import com.outcomego.features.ChannelLibraryState
import com.outcomego.features.FeatureGateway
import com.outcomego.android.data.botInferenceFallback
import com.outcomego.android.data.botModelSelection
import com.outcomego.android.data.imageGenerationEnabled
import com.outcomego.features.ImageGenerationSettings
import com.outcomego.features.InferenceModelSelection
import com.outcomego.features.ServerInferenceCatalog
import com.outcomego.features.ImageModelRef
import com.outcomego.features.ImageTestMode
import com.outcomego.features.FeatureLoadState
import com.outcomego.features.FeatureOperationState
import com.outcomego.features.LiveFeatureGateway
import com.outcomego.features.Plugin
import com.outcomego.features.ProviderConnection
import com.outcomego.features.ProviderPreset
import com.outcomego.features.ProviderProtocol
import com.outcomego.features.Routine
import com.outcomego.features.RoutineSchedule
import com.outcomego.features.UnsupportedFeatureGateway
import com.outcomego.features.ChannelRun
import com.outcomego.features.StoppedNotice
import com.outcomego.features.performStop
import com.outcomego.features.stopLeavesTrace
import com.outcomego.features.stopNoticeSuperseded
import com.outcomego.features.stopSettled
import com.outcomego.features.stopTargetFor
import com.outcomego.features.withStopping
import com.outcomego.features.withoutStopping
import com.outcomego.features.VoiceCheckOutcome
import com.outcomego.features.GroupStopChoice
import com.outcomego.features.stopTimeoutWarningApplies
import com.outcomego.features.VoiceSettings
import com.outcomego.features.WebProvider
import com.outcomego.features.WebProvidersState
import com.outcomego.features.mergeChannelLibraryItems
import com.outcomego.features.togglePinnedLibraryItem
import com.outcomego.features.updateLibraryItemAttachment
import com.outcomego.platform.SharePayload
import com.outcomego.platform.AndroidPersistentSearchIndex
import com.outcomego.platform.AndroidAppSearchIndex
import com.outcomego.platform.AndroidLauncherShortcuts
import com.outcomego.platform.AndroidServerUpdateCache
import com.outcomego.platform.AndroidUpdateManager
import com.outcomego.platform.AndroidUpdateState
import com.outcomego.platform.ServerUpdateController
import com.outcomego.platform.ServerUpdateUiState
import com.outcomego.platform.SearchableItem
import com.outcomego.platform.AndroidVoiceCapture
import com.outcomego.platform.AndroidLiveVoiceSnapshot
import com.outcomego.platform.AndroidLiveVoiceState
import com.outcomego.platform.AndroidLiveVoiceForeground
import com.outcomego.platform.AndroidNetworkProvider
import com.outcomego.platform.ComputerVncGrant
import com.outcomego.platform.VoiceRecordingController
import com.outcomego.platform.VoiceRecordingState
import com.outcomego.platform.VoiceTranscriber
import com.outcomego.mobile.core.HttpMethod
import com.outcomego.mobile.core.MobileMessage
import com.outcomego.mobile.core.ProductEvent
import com.outcomego.mobile.core.VOICE_INPUT_MODE_HOLD
import com.outcomego.mobile.core.VOICE_INPUT_MODE_OPEN
import com.outcomego.mobile.core.VoiceCheckResult
import com.outcomego.mobile.core.VoiceLocalModelsView
import com.outcomego.mobile.core.mobileJson
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import java.io.File
import java.net.URI
import java.net.URLDecoder

data class EnterprisePausedNotice(
    val server: String,
    val enterpriseName: String?,
    val message: String,
    val errorCode: String = "enterprise_policy_unverified",
)

data class EnterpriseUpgradeBlock(
    val server: String,
    val enterpriseName: String?,
    val compatibility: EnterpriseCompatibilityResult,
    val message: String,
)

sealed interface EnterpriseInvitePromptState {
    data class Probing(val target: EnterpriseInviteTarget) : EnterpriseInvitePromptState
    data class Confirm(
        val target: EnterpriseInviteTarget,
        val verifiedHubUrl: String,
        val verifiedEnterpriseId: String?,
        val verifiedEnterpriseName: String,
    ) : EnterpriseInvitePromptState
    data class Error(
        val target: EnterpriseInviteTarget,
        val message: String,
    ) : EnterpriseInvitePromptState
}

data class AppState(
    val session: MobileSession? = null,
    val savedServers: List<SavedServer> = emptyList(),
    /** True while a connect/switch is in flight; auth actions are mutually exclusive. */
    val authBusy: Boolean = false,
    /** Prefill for the add-server / re-authentication login flow. */
    val prefillServer: String? = null,
    val prefillUsername: String? = null,
    /** True until the saved session has been read, so the UI does not flash the sign-in screen. */
    val restoringSession: Boolean = true,
    val conversations: List<Conversation> = emptyList(),
    val hiddenConversations: List<Conversation> = emptyList(),
    val searchResults: List<SearchResult> = emptyList(),
    val searchLoading: Boolean = false,
    val searchError: String? = null,
    val sidebar: SidebarPreferences = SidebarPreferences(),
    val activeConversationId: String? = null,
    val activeMessageId: String? = null,
    val messages: List<ChatMessage> = emptyList(),
    val threadContext: List<ChatMessage> = emptyList(),
    val threadContextTruncated: Boolean = false,
    val historyBeforeSequence: String? = null,
    val hasMoreHistory: Boolean = false,
    val historyLoading: Boolean = false,
    /** What the bot is doing in the open conversation; null when it is idle. */
    val activity: com.outcomego.android.data.ChannelActivity? = null,
    /** Queued/running runs in the open conversation; Stop names its target from these. */
    val activeRuns: List<ChannelRun> = emptyList(),
    /** In-flight stops by channel, with the runs each one targets. */
    val stoppingByChannel: Map<String, Set<String>> = emptyMap(),
    /** Local "Stopped by you" trace per channel, until newer work supersedes it. */
    val stoppedNotices: Map<String, StoppedNotice> = emptyMap(),
    /** Transient stop warning (for example background work still running). */
    val stopWarning: String? = null,
    val pendingAttachments: List<Attachment> = emptyList(),
    val draft: String = "",
    /** Message the composer is replying to; cleared when the conversation changes or the reply is sent. */
    val replyingTo: ChatMessage? = null,
    val error: String? = null,
    val liveVoice: AndroidLiveVoiceSnapshot = AndroidLiveVoiceSnapshot(),
    val liveVoiceConversationId: String? = null,
    /** The bot that answers a group call when nobody is named; null outside a group call. */
    val liveVoiceDefaultSpeakerId: String? = null,
    val loading: Boolean = false,
    val authChecking: Boolean = false,
    val validatedServer: String? = null,
    val validatedConnectToEnterprise: Boolean = false,
    val validatedEnterpriseName: String? = null,
    val signInPrefillServer: String? = null,
    val signInPrefillEnterprise: Boolean = false,
    val signInPrefillUsername: String? = null,
    val signInInviteToken: String? = null,
    val enterprisePausedOffline: EnterprisePausedNotice? = null,
    val enterpriseBlockedUpgrade: EnterpriseUpgradeBlock? = null,
    val enterpriseInvitePrompt: EnterpriseInvitePromptState? = null,
    val savedSpaces: List<SavedSpacePartition> = emptyList(),
    val switchingSpace: Boolean = false,
    val pendingLink: ChatTarget? = null,
    val pendingOutcomeLink: com.outcomego.mobile.core.OutcomeLinkTarget? = null,
    val pendingVoiceShortcut: Boolean = false,
    val pendingShare: SharePayload? = null,
    val pendingExternalUrl: String? = null,
    val pendingSystemAction: String? = null,
    val pendingSystemIdentifier: String? = null,
    val pendingSystemPayload: String? = null,
    val pendingOutgoingShare: OutgoingShare? = null,
    val outbox: List<PendingSend> = emptyList(),
    val features: FeatureState = FeatureState(),
    val memoryRefresh: Map<String, Long> = emptyMap(),
    val memoryReconnect: Long = 0,
    val unseenMemoryBots: Set<String> = emptySet(),
    /** Activity panel projection for the open bot conversation. */
    val activityPanel: ActivityPanelUiState = ActivityPanelUiState(),
)

data class FeatureState(
    val routines: FeatureLoadState<List<Routine>> = FeatureLoadState.Loading,
    val routinesByBotId: Map<String, FeatureLoadState<List<Routine>>> = emptyMap(),
    val libraryByChannelId: Map<String, ChannelLibraryState> = emptyMap(),
    val account: FeatureLoadState<AccountMemoryState> = FeatureLoadState.Loading,
    val providers: FeatureLoadState<List<ProviderConnection>> = FeatureLoadState.Loading,
    val enterpriseTokenUsage: FeatureLoadState<PersonalEnterpriseTokenUsageView> = FeatureLoadState.Loading,
    val personalTokenUsagePeriod: PersonalUsagePeriod = PersonalUsagePeriod.LAST_30_DAYS,
    val personalTokenUsageDetails: FeatureLoadState<PersonalTokenUsageDetailsView> = FeatureLoadState.Loading,
    val personalTokenUsageUnsupported: Boolean = false,
    val webProviders: FeatureLoadState<WebProvidersState> = FeatureLoadState.Loading,
    val voiceSettings: FeatureLoadState<VoiceSettings> = FeatureLoadState.Loading,
    val voiceCheckBusy: String? = null,
    val voiceSttCheck: VoiceCheckResult? = null,
    val voiceTtsCheck: VoiceCheckResult? = null,
    val voicePreviewPlaying: Boolean = false,
    val voicePreviewError: String? = null,
    val voiceLocalModels: FeatureLoadState<VoiceLocalModelsView?> = FeatureLoadState.Loading,
    val voiceLocalModelBusyId: String? = null,
    val voiceLocalModelError: String? = null,
    val voiceInputModePreference: String = VOICE_INPUT_MODE_OPEN,
    val plugins: FeatureLoadState<List<Plugin>> = FeatureLoadState.Loading,
    val settings: AppSettings = AppSettings(),
    val operation: FeatureOperationState = FeatureOperationState.Idle,
    val routineDraft: Routine? = null,
)

/** One transient panel notice; the UI renders it in the app language. */
sealed interface PanelNotice {
    val id: Long
    data class Approved(override val id: Long, val kind: String) : PanelNotice
    data class Rejected(override val id: Long) : PanelNotice
    data class Guidance(override val id: Long, val guidance: PanelApprovalGuidance) : PanelNotice
    data class ServerError(override val id: Long, val message: String) : PanelNotice
    data class DecideFailed(override val id: Long, val approve: Boolean) : PanelNotice
    data class RemoveFailed(override val id: Long) : PanelNotice

    /** Still in the queue after deciding (draft mid-send or reopened). */
    data class StillPending(override val id: Long, val sending: Boolean) : PanelNotice
}

/**
 * Activity panel state for the bot whose conversation is open. [streamHealthy]
 * tracks the product-event channel: events drive refreshes while it is up,
 * and a 3s poll covers the gap while it is down.
 */
data class ActivityPanelUiState(
    val botId: String? = null,
    val data: PanelBotData? = null,
    val loaded: Boolean = false,
    val loadError: Boolean = false,
    val stale: Boolean = false,
    val streamHealthy: Boolean = false,
    val busyApprovalId: String? = null,
    val notice: PanelNotice? = null,
)

class AppViewModel @JvmOverloads constructor(
    application: Application,
    private val gateway: MobileGateway = HttpMobileGateway(application),
    private val previewGateway: MobileGateway = PreviewMobileGateway(),
    private val drafts: DraftStore = DraftStore(application),
    private val outboxStore: OutboxStore = OutboxStore(application),
    private val featureGateway: FeatureGateway? = null,
) : AndroidViewModel(application) {
    private val settingsPreferences = application.getSharedPreferences("outcomego-settings", 0)
    private val libraryPinPreferences = application.getSharedPreferences("outcomego-library-pins", 0)
    private val inFlightLibraryDownloads = mutableSetOf<String>()
    private val inFlightChatDownloads = mutableSetOf<String>()
    private val systemSearch = AndroidPersistentSearchIndex(application)
    private val appSearch = AndroidAppSearchIndex(application)
    private val launcherShortcuts = AndroidLauncherShortcuts(application)
    private val localIndexDispatcher = Dispatchers.IO.limitedParallelism(1)
    private var activeGateway: MobileGateway = gateway
    private var activeFeatureGateway: FeatureGateway = featureGateway
        ?: (gateway as? MobileFeatureApi)?.let(::LiveFeatureGateway)
        ?: UnsupportedFeatureGateway
    val outcomeReadGateway: FeatureGateway get() = activeFeatureGateway
    internal val pluginFeatureApi: MobileFeatureApi? get() = activeGateway as? MobileFeatureApi
    private var searchGeneration = 0L

    /**
     * Bumped on every session identity change (space switch, sign-in/out, expiry).
     * In-flight loads, activity-panel loaders, and in-flight stops capture it and
     * drop their results when it has moved on, so a late response from the previous
     * space cannot paint another server's panel or land a stop trace on the new
     * session's chats.
     */
    @Volatile
    private var sessionGeneration = 0L

    /** The in-flight connect/switch, if any; auth actions do not overlap. */
    private var authJob: Job? = null

    private fun retireSessionGeneration() {
        sessionGeneration += 1
        searchGeneration += 1
        directoryRefreshJob?.cancel()
        conversationRefreshJob?.cancel()
        activityJob?.cancel()
        panelJob?.cancel()
        panelJob = null
        panelPollJob?.cancel()
        panelPollJob = null
        // In-flight stops lose their right to land on the next session too:
        // their unlock timers are cancelled with the generation bump above.
        stoppingTimeoutJobs.values.forEach { it.cancel() }
        stoppingTimeoutJobs.clear()
    }
    private var syncJob: Job? = null
    private var directoryRefreshJob: Job? = null
    private var activityJob: Job? = null
    private var panelJob: Job? = null
    private var panelJobGeneration = -1L
    private var panelPollJob: Job? = null
    private var panelPollGeneration = -1L
    private var panelQueued = false
    private var panelNoticeSeq = 0L

    /** Unlock timers for in-flight stops, by channel. */
    private val stoppingTimeoutJobs = mutableMapOf<String, Job>()

    /** Serializes sidebar saves so each one is based on the version the previous one produced. */
    private val sidebarSaveLock = Mutex()

    /** The newest sidebar version confirmed by the server; edits must name exactly this one. */
    private var confirmedSidebarVersion = SidebarVersion()
    private var activityQueued = false
    private var directoryRefreshQueued = false
    private var conversationRefreshJob: Job? = null
    private var conversationRefreshQueued: String? = null
    private var outboxJob: Job? = null
    private var voicePreviewPlayer: MediaPlayer? = null
    private var voicePreviewFile: File? = null
    private var voiceLocalModelsPollJob: Job? = null
    private var indexedAccount: String? = null
    private var routineOwnerId: String? = null
    private val mutableState = MutableStateFlow(AppState())
    val state: StateFlow<AppState> = mutableState.asStateFlow()
    private val voiceController = VoiceRecordingController(
        AndroidVoiceCapture(application),
        VoiceTranscriber { uri ->
            (activeGateway as? VoiceTranscriptionApi)?.transcribe(uri.toString())
                ?: error("Voice transcription is only available on a connected server.")
        },
        viewModelScope,
    )
    val voiceState: StateFlow<VoiceRecordingState> = voiceController.state
    private val androidUpdateManager = AndroidUpdateManager(application)
    val androidUpdateState: StateFlow<AndroidUpdateState> = androidUpdateManager.state

    val androidUpdateChannel: StateFlow<String> = androidUpdateManager.channel

    val androidVersionName: String
        get() = androidUpdateManager.currentVersionName

    private val serverUpdateCache = AndroidServerUpdateCache(application)
    private val serverUpdateController = ServerUpdateController(
        clientVersionProvider = { androidUpdateManager.currentVersionName },
        cache = serverUpdateCache,
    )
    val serverUpdateState: StateFlow<ServerUpdateUiState> = serverUpdateController.state

    fun checkForAndroidUpdateIfDue() = androidUpdateManager.checkIfDue()

    fun checkForAndroidUpdate() = androidUpdateManager.checkNow()

    fun downloadAndroidUpdate() = androidUpdateManager.download()

    fun installAndroidUpdate() = androidUpdateManager.install()

    fun setAndroidUpdateChannel(channel: String) {
        androidUpdateManager.setChannel(channel)
        androidUpdateManager.checkNow()
        val session = mutableState.value.session ?: return
        val server = session.server.takeIf(String::isNotBlank) ?: return
        if (serverUpdateController.state.value.updating) return
        viewModelScope.launch {
            serverUpdateController.setChannel(activeFeatureGateway, server, channel, session.partitionHash)
            serverUpdateController.refresh(activeFeatureGateway, server, session.partitionHash)
        }
    }

    fun refreshServerUpdate() {
        val session = mutableState.value.session
        val server = session?.server?.takeIf(String::isNotBlank) ?: run {
            serverUpdateController.reset()
            return
        }
        viewModelScope.launch {
            serverUpdateController.refresh(activeFeatureGateway, server, session.partitionHash)
        }
    }

    fun startServerUpdate() {
        val session = mutableState.value.session ?: return
        val server = session.server.takeIf(String::isNotBlank) ?: return
        viewModelScope.launch {
            serverUpdateController.startUpdate(activeFeatureGateway, server, session.partitionHash)
        }
    }

    fun stopBusyBotForServerUpdate(botId: String) {
        val session = mutableState.value.session ?: return
        val server = session.server.takeIf(String::isNotBlank) ?: return
        viewModelScope.launch {
            serverUpdateController.stopBusyBot(activeFeatureGateway, server, botId, session.partitionHash)
        }
    }

    init {
        val savedVoiceInputMode = settingsPreferences.getString("voice_input_mode", VOICE_INPUT_MODE_OPEN)
            ?.takeIf { it == VOICE_INPUT_MODE_HOLD || it == VOICE_INPUT_MODE_OPEN }
            ?: VOICE_INPUT_MODE_OPEN
        val initialSettings = readLocalSettings()
        mutableState.update {
            it.copy(
                features = it.features.copy(
                    settings = initialSettings,
                    voiceInputModePreference = savedVoiceInputMode,
                ),
            )
        }
        viewModelScope.launch {
            AndroidLiveVoiceForeground.snapshot.collect { snapshot ->
                mutableState.update { current ->
                    current.copy(
                        liveVoice = snapshot,
                        liveVoiceConversationId = if (snapshot.state == AndroidLiveVoiceState.Idle) {
                            null
                        } else {
                            current.liveVoiceConversationId
                        },
                        liveVoiceDefaultSpeakerId = if (snapshot.state == AndroidLiveVoiceState.Idle) {
                            null
                        } else {
                            current.liveVoiceDefaultSpeakerId
                        },
                    )
                }
            }
        }
        viewModelScope.launch {
            AndroidLiveVoiceForeground.conversationId.collect { conversationId ->
                mutableState.update { it.copy(liveVoiceConversationId = conversationId) }
            }
        }
        viewModelScope.launch {
            val restoreResult = runCatching { gateway.restoreSessionState() }
                .getOrElse { SessionRestoreResult.NoSession }
            applyRestoreResult(restoreResult)
        }
    }

    private fun applyRestoreResult(restoreResult: SessionRestoreResult) {
        when (restoreResult) {
            SessionRestoreResult.NoSession -> {
                mutableState.update { it.copy(restoringSession = false, switchingSpace = false) }
            }
            is SessionRestoreResult.Restored -> {
                val restored = restoreResult.session
                activeGateway = gateway
                activeFeatureGateway = featureGateway
                    ?: (gateway as? MobileFeatureApi)?.let(::LiveFeatureGateway)
                    ?: UnsupportedFeatureGateway
                migrateLegacyPersonalData(restored)
                indexedAccount = accountScope(restored)
                mutableState.update {
                    it.copy(
                        session = restored,
                        restoringSession = false,
                        switchingSpace = false,
                        loading = false,
                        enterprisePausedOffline = null,
                        enterpriseBlockedUpgrade = null,
                        error = null,
                        outbox = outboxStore.read(accountScope(restored)),
                    )
                }
                resetActivityPanelForNewSession()
                loadDirectory()
                loadFeatureData()
                refreshServerUpdate()
                scheduleActivityPanelRefresh()
                startLiveSync()
                flushOutbox()
            }
            is SessionRestoreResult.SessionExpired -> {
                activeGateway = gateway
                retireSessionGeneration()
                syncJob?.cancel()
                outboxJob?.cancel()
                mutableState.update {
                    it.copy(
                        session = null,
                        restoringSession = false,
                        switchingSpace = false,
                        loading = false,
                        enterprisePausedOffline = null,
                        enterpriseBlockedUpgrade = null,
                        activeRuns = emptyList(),
                        stoppingByChannel = emptyMap(),
                        stoppedNotices = emptyMap(),
                        stopWarning = null,
                        signInPrefillServer = restoreResult.server,
                        signInPrefillEnterprise = restoreResult.isEnterprise,
                        signInPrefillUsername = restoreResult.userId.takeIf(String::isNotBlank),
                        validatedServer = null,
                        validatedConnectToEnterprise = restoreResult.isEnterprise,
                        validatedEnterpriseName = restoreResult.enterpriseName,
                        error = restoreResult.message,
                    )
                }
            }
            is SessionRestoreResult.SwitchRejected -> {
                // Pre-validation failed before any switch state changed: keep the
                // current session (if any) and only surface why the switch was refused.
                mutableState.update {
                    it.copy(
                        restoringSession = false,
                        switchingSpace = false,
                        error = restoreResult.message,
                    )
                }
            }
            is SessionRestoreResult.EnterpriseRevoked -> {
                activeGateway = gateway
                retireSessionGeneration()
                syncJob?.cancel()
                outboxJob?.cancel()
                mutableState.update {
                    it.copy(
                        session = null,
                        restoringSession = false,
                        switchingSpace = false,
                        loading = false,
                        enterprisePausedOffline = null,
                        enterpriseBlockedUpgrade = null,
                        activeRuns = emptyList(),
                        stoppingByChannel = emptyMap(),
                        stoppedNotices = emptyMap(),
                        stopWarning = null,
                        signInPrefillServer = restoreResult.server,
                        signInPrefillEnterprise = true,
                        signInPrefillUsername = restoreResult.userId.takeIf(String::isNotBlank),
                        validatedServer = null,
                        validatedConnectToEnterprise = true,
                        validatedEnterpriseName = restoreResult.enterpriseName,
                        error = restoreResult.message,
                    )
                }
            }
            is SessionRestoreResult.EnterprisePausedOffline -> {
                activeGateway = gateway
                syncJob?.cancel()
                outboxJob?.cancel()
                mutableState.update {
                    it.copy(
                        session = restoreResult.session,
                        restoringSession = false,
                        switchingSpace = false,
                        loading = false,
                        enterprisePausedOffline = EnterprisePausedNotice(
                            server = restoreResult.session.server,
                            enterpriseName = restoreResult.session.enterpriseName,
                            message = restoreResult.message,
                            errorCode = restoreResult.errorCode,
                        ),
                        enterpriseBlockedUpgrade = null,
                        outbox = outboxStore.read(accountScope(restoreResult.session)),
                    )
                }
            }
            is SessionRestoreResult.EnterpriseBlockedUpgrade -> {
                activeGateway = gateway
                syncJob?.cancel()
                outboxJob?.cancel()
                mutableState.update {
                    it.copy(
                        session = null,
                        restoringSession = false,
                        switchingSpace = false,
                        loading = false,
                        enterprisePausedOffline = null,
                        enterpriseBlockedUpgrade = EnterpriseUpgradeBlock(
                            server = restoreResult.server,
                            enterpriseName = restoreResult.enterpriseName,
                            compatibility = restoreResult.compatibility,
                            message = restoreResult.message,
                        ),
                    )
                }
            }
        }
        refreshSavedSpaces()
        refreshSavedServers()
    }

    fun refreshSavedSpaces() {
        viewModelScope.launch {
            val spaces = runCatching { gateway.listSavedSpaces() }.getOrDefault(emptyList())
            mutableState.update { it.copy(savedSpaces = spaces) }
        }
    }

    /**
     * Switches directly to another saved space partition without deleting other partitions.
     * The target's saved sign-in is verified first; on rejection the current session is
     * left fully intact and only the reason is surfaced. An expired entry routes to
     * prefilled re-login instead of a doomed switch.
     */
    fun switchToSavedSpace(partitionHash: String) {
        val current = mutableState.value
        if (current.switchingSpace) return
        if (current.session?.partitionHash == partitionHash) return
        val target = current.savedSpaces.firstOrNull { it.partitionHash == partitionHash }
        if (target?.needsSignIn == true) {
            if (current.session == null) {
                switchSpaceToSignIn(
                    prefillServer = target.server,
                    prefillEnterprise = target.isEnterprise,
                    prefillUsername = target.userId.takeIf(String::isNotBlank),
                )
            } else {
                // Keep the active session intact when signed in; surface why the
                // target cannot be switched to directly.
                mutableState.update {
                    it.copy(
                        error = "Your saved sign-in for that space expired. Sign in again to continue.",
                    )
                }
            }
            return
        }
        mutableState.update { it.copy(switchingSpace = true, error = null) }
        viewModelScope.launch {
            when (val validation = runCatching { gateway.validatePartition(partitionHash) }
                .getOrElse { error ->
                    SpaceSwitchValidation.Rejected(error.message ?: "Unable to switch space.")
                }) {
                is SpaceSwitchValidation.Rejected -> {
                    val target = mutableState.value.savedSpaces
                        .firstOrNull { it.partitionHash == partitionHash }
                    if (validation.needsSignIn && mutableState.value.session == null && target != null) {
                        // No live session to preserve: land on prefilled re-login.
                        switchSpaceToSignIn(
                            prefillServer = target.server,
                            prefillEnterprise = target.isEnterprise,
                            prefillUsername = target.userId.takeIf(String::isNotBlank),
                        )
                    } else {
                        mutableState.update {
                            it.copy(switchingSpace = false, error = validation.message)
                        }
                        refreshSavedSpaces()
                    }
                }
                SpaceSwitchValidation.Allowed -> commitSpaceSwitch(partitionHash)
            }
        }
    }

    private fun commitSpaceSwitch(partitionHash: String) {
        val current = mutableState.value
        retireSessionGeneration()
        val preservedSettings = current.features.settings
        val preservedVoiceInputMode = current.features.voiceInputModePreference
        val preservedSavedSpaces = current.savedSpaces
        AndroidLiveVoiceForeground.stop(getApplication())
        AndroidNetworkProvider.stop(getApplication())
        inFlightLibraryDownloads.clear()
        inFlightChatDownloads.clear()
        runLocalIndexUpdate("launcher shortcuts") { launcherShortcuts.clear() }
        syncJob?.cancel()
        outboxJob?.cancel()
        activeGateway = gateway
        routineOwnerId = null
        confirmedSidebarVersion = SidebarVersion()
        serverUpdateController.reset()
        mutableState.value = AppState(
            session = current.session,
            restoringSession = true,
            switchingSpace = true,
            savedSpaces = preservedSavedSpaces,
            features = FeatureState(
                settings = preservedSettings,
                voiceInputModePreference = preservedVoiceInputMode,
            ),
        )
        viewModelScope.launch {
            val result = runCatching { gateway.switchToPartition(partitionHash) }
                .getOrElse { error ->
                    mutableState.update {
                        it.copy(
                            restoringSession = false,
                            switchingSpace = false,
                            error = error.message ?: "Unable to switch space.",
                        )
                    }
                    refreshSavedSpaces()
                    return@launch
                }
            applyRestoreResult(result)
        }
    }

    fun retryEnterpriseSession() {
        mutableState.update { it.copy(loading = true, error = null) }
        viewModelScope.launch {
            val result = runCatching { gateway.retryEnterpriseSession() }
                .getOrElse { error ->
                    val current = mutableState.value.session
                    if (current != null && current.isEnterprise) {
                        SessionRestoreResult.EnterprisePausedOffline(
                            session = current,
                            message = error.message ?: "Unable to reach the Enterprise Hub.",
                        )
                    } else {
                        SessionRestoreResult.NoSession
                    }
                }
            mutableState.update { it.copy(loading = false) }
            applyRestoreResult(result)
        }
    }

    /** Explicitly leaves the current space to sign into another space without deleting other saved partitions. */
    fun switchSpaceToSignIn(
        prefillServer: String? = null,
        prefillEnterprise: Boolean = false,
        prefillUsername: String? = null,
    ) {
        retireSessionGeneration()
        val preservedSettings = mutableState.value.features.settings
        val preservedVoiceInputMode = mutableState.value.features.voiceInputModePreference
        AndroidLiveVoiceForeground.stop(getApplication())
        AndroidNetworkProvider.stop(getApplication())
        inFlightLibraryDownloads.clear()
        inFlightChatDownloads.clear()
        runLocalIndexUpdate("launcher shortcuts") { launcherShortcuts.clear() }
        syncJob?.cancel()
        outboxJob?.cancel()
        viewModelScope.launch {
            runCatching { activeGateway.switchSpaceToSignIn() }
            refreshSavedSpaces()
        }
        activeGateway = gateway
        confirmedSidebarVersion = SidebarVersion()
        serverUpdateController.reset()
        mutableState.value = AppState(
            restoringSession = false,
            signInPrefillServer = prefillServer,
            signInPrefillEnterprise = prefillEnterprise,
            signInPrefillUsername = prefillUsername,
            features = FeatureState(
                settings = preservedSettings,
                voiceInputModePreference = preservedVoiceInputMode,
            ),
        )
    }

    fun acceptDeepLink(raw: String?) {
        DeepLinkRouter.parseEnterpriseInvite(raw)?.let { inviteTarget ->
            beginEnterpriseInviteFlow(inviteTarget)
            return
        }
        com.outcomego.mobile.core.parseOutcomeDeepLink(raw)?.let { target ->
            mutableState.update { it.copy(pendingOutcomeLink = target, pendingLink = null) }
            return
        }
        val actionUri = raw?.let { runCatching { URI(it) }.getOrNull() }
        if (actionUri?.scheme == "outcomego" && actionUri.host == "action") {
            mutableState.update {
                it.copy(
                    pendingSystemAction = actionUri.path.orEmpty().trim('/').ifBlank { null },
                    pendingSystemIdentifier = actionUri.getQueryParameterCompat("id"),
                    pendingSystemPayload = actionUri.getQueryParameterCompat("text"),
                )
            }
            return
        }
        val target = DeepLinkRouter.parse(raw) ?: return
        mutableState.update { it.copy(pendingLink = target, pendingOutcomeLink = null) }
        if (mutableState.value.session != null && mutableState.value.enterprisePausedOffline == null) {
            openConversation(target.conversationId, target.messageId)
        }
    }

    private fun beginEnterpriseInviteFlow(target: EnterpriseInviteTarget) {
        mutableState.update { it.copy(enterpriseInvitePrompt = EnterpriseInvitePromptState.Probing(target)) }
        viewModelScope.launch {
            val validator = gateway as? ServerValidationApi
            if (validator == null) {
                mutableState.update {
                    it.copy(
                        enterpriseInvitePrompt = EnterpriseInvitePromptState.Error(
                            target = target,
                            message = "Enterprise invite verification is unavailable.",
                        ),
                    )
                }
                return@launch
            }
            // Probe target Hub WITHOUT attaching any existing space credentials.
            validator.validateServer(target.hubUrl, connectToEnterprise = true).fold(
                onSuccess = { validation ->
                    val verifiedName = validation.space?.enterpriseName?.takeIf(String::isNotBlank)
                        ?: validation.space?.enterpriseId?.takeIf(String::isNotBlank)
                        ?: validation.server
                    mutableState.update {
                        it.copy(
                            enterpriseInvitePrompt = EnterpriseInvitePromptState.Confirm(
                                target = target,
                                verifiedHubUrl = validation.server,
                                verifiedEnterpriseId = validation.space?.enterpriseId,
                                verifiedEnterpriseName = verifiedName,
                            ),
                        )
                    }
                },
                onFailure = { error ->
                    if (error is EnterpriseUpgradeBlockedException) {
                        mutableState.update {
                            it.copy(
                                enterpriseInvitePrompt = null,
                                enterpriseBlockedUpgrade = EnterpriseUpgradeBlock(
                                    server = error.server,
                                    enterpriseName = error.enterpriseName,
                                    compatibility = error.compatibility,
                                    message = error.message,
                                ),
                            )
                        }
                    } else {
                        mutableState.update {
                            it.copy(
                                enterpriseInvitePrompt = EnterpriseInvitePromptState.Error(
                                    target = target,
                                    message = error.message ?: "Could not verify the target Enterprise Hub.",
                                ),
                            )
                        }
                    }
                },
            )
        }
    }

    fun confirmEnterpriseInvite() {
        val prompt = mutableState.value.enterpriseInvitePrompt as? EnterpriseInvitePromptState.Confirm ?: return
        AndroidLiveVoiceForeground.stop(getApplication())
        AndroidNetworkProvider.stop(getApplication())
        syncJob?.cancel()
        outboxJob?.cancel()
        viewModelScope.launch { runCatching { activeGateway.switchSpaceToSignIn() } }
        activeGateway = gateway
        confirmedSidebarVersion = SidebarVersion()
        serverUpdateController.reset()
        mutableState.value = AppState(
            restoringSession = false,
            signInPrefillServer = prompt.verifiedHubUrl,
            signInPrefillEnterprise = true,
            signInInviteToken = prompt.target.inviteToken,
            validatedServer = prompt.verifiedHubUrl,
            validatedConnectToEnterprise = true,
            validatedEnterpriseName = prompt.verifiedEnterpriseName,
            enterpriseInvitePrompt = null,
        )
    }

    fun dismissEnterpriseInvite() {
        mutableState.update { it.copy(enterpriseInvitePrompt = null) }
    }

    fun acceptVoiceShortcut(botId: String) {
        mutableState.update { it.copy(pendingVoiceShortcut = true) }
        acceptDeepLink("outcomego://chat/${Uri.encode(botId)}")
    }

    fun consumeOutcomeDeepLink() {
        mutableState.update { it.copy(pendingOutcomeLink = null) }
    }

    fun requireOutcomeAuthentication(
        target: com.outcomego.mobile.core.OutcomeLinkTarget,
        expectedSession: MobileSession?,
        expectedGateway: FeatureGateway,
    ): Boolean {
        if (activeFeatureGateway !== expectedGateway || mutableState.value.session != expectedSession) return false
        signOut()
        mutableState.update { it.copy(restoringSession = false, pendingOutcomeLink = target) }
        return true
    }

    fun consumeDeepLink() {
        mutableState.update { it.copy(pendingLink = null) }
    }

    fun consumeVoiceShortcut() {
        mutableState.update { it.copy(pendingVoiceShortcut = false) }
    }

    fun consumeExternalUrl() {
        mutableState.update { it.copy(pendingExternalUrl = null) }
    }

    fun consumeSystemAction() {
        mutableState.update { it.copy(pendingSystemAction = null, pendingSystemIdentifier = null, pendingSystemPayload = null) }
    }

    fun acceptShare(payload: SharePayload) {
        mutableState.update { it.copy(pendingShare = payload, error = null) }
    }

    fun cancelShare() {
        mutableState.update { it.copy(pendingShare = null) }
    }

    /** Returns true when the share was accepted for [conversationId]. */
    fun selectShareTarget(conversationId: String): Boolean {
        val share = mutableState.value.pendingShare ?: return false
        val text = share.text?.trim().orEmpty()
        val streams = share.streams.ifEmpty { listOfNotNull(share.stream) }
        if (streams.isNotEmpty() && activeFeatureGateway === UnsupportedFeatureGateway) {
            mutableState.update { it.copy(error = "File sharing requires a connected server that supports attachments.") }
            return false
        }
        val session = mutableState.value.session
        mutableState.update {
            it.copy(
                pendingShare = null,
                activeConversationId = conversationId,
                activeMessageId = null,
                draft = text,
                messages = emptyList(),
                error = null,
                loading = streams.isNotEmpty(),
            )
        }
        if (session != null) drafts.put(accountScope(session), conversationId, text)
        viewModelScope.launch {
            val history = runCatching { activeGateway.history(conversationId) }
            history.onSuccess { value -> mutableState.update { it.copy(messages = value) } }
                .onFailure { error -> mutableState.update { it.copy(error = error.message, loading = false) } }
            if (streams.isNotEmpty()) {
                val attachments = mutableListOf<Attachment>()
                var failure: Throwable? = null
                for (uri in streams) {
                    val result = activeFeatureGateway.uploadAttachment(uri.toString())
                    if (result.isFailure) {
                        failure = result.exceptionOrNull()
                        break
                    }
                    attachments += result.getOrThrow()
                }
                if (failure != null) {
                    mutableState.update { it.copy(error = failure?.message ?: "Attachment upload failed.", loading = false) }
                } else {
                    val id = newClientId()
                    val optimistic = ChatMessage(id, "You", text, isMine = true, delivery = Delivery.SENDING, attachments = attachments)
                    val pending = PendingSend(
                        id = id,
                        channelId = conversationId,
                        content = text,
                        attachments = attachments.map(Attachment::messageRef),
                    )
                    mutableState.update {
                        it.copy(
                            messages = it.messages + optimistic,
                            draft = "",
                            loading = false,
                            outbox = it.outbox + pending,
                        )
                    }
                    if (session != null) drafts.put(accountScope(session), conversationId, "")
                    persistOutbox()
                    flushOutbox()
                }
            }
        }
        return true
    }

    fun signIn(
        server: String,
        username: String,
        credential: String,
        connectToEnterprise: Boolean = false,
        inviteToken: String? = mutableState.value.signInInviteToken,
    ) {
        connect(gateway, server, username, credential, connectToEnterprise, inviteToken)
    }

    fun signInPreview(server: String, username: String, credential: String) {
        connect(
            previewGateway,
            server.ifBlank { "sample.local" },
            username.ifBlank { "Sample user" },
            credential.ifBlank { "sample" },
            connectToEnterprise = false,
            inviteToken = null,
        )
    }

    fun checkServer(server: String, connectToEnterprise: Boolean = false) {
        val validator = gateway as? ServerValidationApi
        if (validator == null) {
            mutableState.update {
                it.copy(
                    authChecking = false,
                    validatedServer = server.trim(),
                    validatedConnectToEnterprise = connectToEnterprise,
                    validatedEnterpriseName = null,
                    error = null,
                )
            }
            return
        }
        mutableState.update {
            it.copy(
                authChecking = true,
                validatedServer = null,
                validatedConnectToEnterprise = connectToEnterprise,
                validatedEnterpriseName = null,
                error = null,
            )
        }
        viewModelScope.launch {
            validator.validateServer(server, connectToEnterprise).fold(
                onSuccess = { validation ->
                    mutableState.update {
                        it.copy(
                            authChecking = false,
                            validatedServer = validation.server,
                            validatedConnectToEnterprise = validation.connectToEnterprise,
                            validatedEnterpriseName = validation.space?.enterpriseName,
                            enterpriseBlockedUpgrade = null,
                            error = null,
                        )
                    }
                },
                onFailure = { error ->
                    if (error is EnterpriseUpgradeBlockedException) {
                        mutableState.update {
                            it.copy(
                                authChecking = false,
                                validatedServer = null,
                                validatedEnterpriseName = null,
                                enterpriseBlockedUpgrade = EnterpriseUpgradeBlock(
                                    server = error.server,
                                    enterpriseName = error.enterpriseName,
                                    compatibility = error.compatibility,
                                    message = error.message,
                                ),
                                error = null,
                            )
                        }
                    } else {
                        mutableState.update {
                            it.copy(
                                authChecking = false,
                                validatedServer = null,
                                validatedEnterpriseName = null,
                                error = error.message,
                            )
                        }
                    }
                },
            )
        }
    }

    fun clearServerValidation() {
        mutableState.update {
            it.copy(
                validatedServer = null,
                validatedEnterpriseName = null,
                error = null,
            )
        }
    }

    /**
     * Opens the login flow to add another server (or re-authenticate an
     * expired entry) without touching the live session or the saved list.
     * The current session stays usable until the new sign-in verifies.
     */
    fun beginAddServer(server: String? = null, username: String? = null) {
        if (authJob?.isActive == true) return
        mutableState.update {
            it.copy(
                prefillServer = server?.takeIf(String::isNotBlank),
                prefillUsername = username?.takeIf(String::isNotBlank),
                validatedServer = server?.takeIf(String::isNotBlank),
                authChecking = false,
                error = null,
            )
        }
    }

    /**
     * One connect path for first sign-in, add-server/re-authentication,
     * enterprise sign-in and preview: the auth transition refuses overlap
     * (sign-out can cancel it), stops the previous session's loaders, and a
     * verified sign-in activates through the full per-server reset so no
     * slice of the previous server shows through. A failure leaves the
     * previous session live and resumes it.
     */
    private fun connect(
        target: MobileGateway,
        server: String,
        username: String,
        credential: String,
        connectToEnterprise: Boolean,
        inviteToken: String?,
    ) {
        val generation = beginAuthTransition() ?: return
        authJob = viewModelScope.launch {
            target.signIn(server, username, credential, connectToEnterprise, inviteToken).fold(
                onSuccess = { session ->
                    if (generation == sessionGeneration) activateSession(target, session)
                },
                onFailure = { error -> failAuthTransition(generation, error) },
            )
        }
    }

    fun cancelAddServer() {
        mutableState.update {
            it.copy(prefillServer = null, prefillUsername = null, validatedServer = null, error = null)
        }
    }

    /**
     * Starts a connect/switch: refuses to overlap another auth action, bumps
     * the session epoch so in-flight loaders from the old server drop their
     * results, and stops sync/outbox before the target server is touched.
     * Returns the epoch for this transition, or null if one is in flight.
     */
    private fun beginAuthTransition(): Long? {
        if (authJob?.isActive == true) return null
        val generation = ++sessionGeneration
        stopSessionJobs()
        mutableState.update { it.copy(loading = true, authBusy = true, error = null) }
        return generation
    }

    /** A failed connect/switch leaves the previous session live; resume it. */
    private fun failAuthTransition(generation: Long, error: Throwable) {
        if (generation != sessionGeneration) return
        if (error is EnterpriseUpgradeBlockedException) {
            mutableState.update {
                it.copy(
                    loading = false,
                    authBusy = false,
                    enterpriseBlockedUpgrade = EnterpriseUpgradeBlock(
                        server = error.server,
                        enterpriseName = error.enterpriseName,
                        compatibility = error.compatibility,
                        message = error.message,
                    ),
                    error = null,
                )
            }
        } else {
            mutableState.update { it.copy(loading = false, authBusy = false, error = error.message) }
        }
        // A 401 on switch cleared the saved token; show the entry as expired.
        refreshSavedServers()
        if (mutableState.value.session != null) {
            // Loaders from before the transition dropped their results with
            // the epoch bump; re-read the still-live server's data.
            loadDirectory()
            mutableState.value.activeConversationId?.let(::scheduleConversationRefresh)
            scheduleActivityRefresh()
            scheduleActivityPanelRefresh()
            startLiveSync()
            flushOutbox()
        }
    }

    private fun stopSessionJobs() {
        syncJob?.cancel()
        outboxJob?.cancel()
        directoryRefreshJob?.cancel()
        activityJob?.cancel()
        panelJob?.cancel()
        panelPollJob?.cancel()
        conversationRefreshJob?.cancel()
        stoppingTimeoutJobs.values.forEach { it.cancel() }
        stoppingTimeoutJobs.clear()
        directoryRefreshQueued = false
        activityQueued = false
        panelQueued = false
        conversationRefreshQueued = null
    }

    /**
     * Shared reset + activate tail for restore, connect and switch: every
     * per-server slice of state is cleared before the new session's data
     * loads, so nothing from the previous server can show through. Local
     * appearance/language settings survive; they are device preferences.
     */
    private fun activateSession(target: MobileGateway, session: MobileSession) {
        stopSessionJobs()
        searchGeneration += 1
        indexedAccount?.takeIf { it != accountScope(session) }?.let { previousAccount ->
            runLocalIndexUpdate("SQLite search") { systemSearch.clear(previousAccount) }
            launchAppSearch { clear(previousAccount) }
        }
        indexedAccount = accountScope(session)
        activeGateway = target
        routineOwnerId = null
        confirmedSidebarVersion = SidebarVersion()
        activeFeatureGateway = featureGateway
            ?: (target as? MobileFeatureApi)?.let(::LiveFeatureGateway)
            ?: UnsupportedFeatureGateway
        inFlightLibraryDownloads.clear()
        inFlightChatDownloads.clear()
        mutableState.update {
            it.copy(
                session = session,
                restoringSession = false,
                switchingSpace = false,
                loading = false,
                authBusy = false,
                prefillServer = null,
                prefillUsername = null,
                signInPrefillServer = null,
                signInPrefillEnterprise = false,
                signInPrefillUsername = null,
                signInInviteToken = null,
                enterprisePausedOffline = null,
                enterpriseBlockedUpgrade = null,
                enterpriseInvitePrompt = null,
                validatedServer = null,
                authChecking = false,
                conversations = emptyList(),
                hiddenConversations = emptyList(),
                searchResults = emptyList(),
                searchLoading = false,
                searchError = null,
                sidebar = SidebarPreferences(),
                activeConversationId = null,
                activeMessageId = null,
                messages = emptyList(),
                threadContext = emptyList(),
                threadContextTruncated = false,
                historyBeforeSequence = null,
                hasMoreHistory = false,
                historyLoading = false,
                activity = null,
                activeRuns = emptyList(),
                stoppingByChannel = emptyMap(),
                stoppedNotices = emptyMap(),
                stopWarning = null,
                pendingAttachments = emptyList(),
                draft = "",
                replyingTo = null,
                error = null,
                liveVoice = AndroidLiveVoiceSnapshot(),
                liveVoiceConversationId = null,
                liveVoiceDefaultSpeakerId = null,
                outbox = outboxStore.read(accountScope(session)),
                features = FeatureState(
                    settings = it.features.settings,
                    voiceInputModePreference = it.features.voiceInputModePreference,
                ),
                memoryRefresh = emptyMap(),
                unseenMemoryBots = emptySet(),
                activityPanel = ActivityPanelUiState(streamHealthy = it.activityPanel.streamHealthy),
            )
        }
        migrateLegacyPersonalData(session)
        refreshSavedServers()
        refreshSavedSpaces()
        loadDirectory()
        loadFeatureData()
        refreshServerUpdate()
        scheduleActivityPanelRefresh()
        startLiveSync()
        flushOutbox()
    }

    fun loadDirectory() {
        viewModelScope.launch { loadDirectoryNow() }
    }

    fun refreshDirectory() {
        scheduleDirectoryRefresh()
    }

    /**
     * Event bursts (a bot streaming several updates) collapse into one request in flight plus
     * at most one queued re-run, so the list stays current without a request per event.
     */
    private fun scheduleDirectoryRefresh() {
        if (directoryRefreshJob?.isActive == true) {
            directoryRefreshQueued = true
            return
        }
        directoryRefreshJob = viewModelScope.launch {
            do {
                directoryRefreshQueued = false
                loadDirectoryNow()
                if (directoryRefreshQueued) delay(250)
            } while (directoryRefreshQueued && isActive)
        }
    }

    private fun scheduleConversationRefresh(conversationId: String) {
        if (conversationRefreshJob?.isActive == true) {
            conversationRefreshQueued = conversationId
            return
        }
        conversationRefreshJob = viewModelScope.launch {
            var next: String? = conversationId
            while (next != null && isActive) {
                conversationRefreshQueued = null
                if (next == mutableState.value.activeConversationId) refreshConversationNow(next)
                next = conversationRefreshQueued
            }
        }
    }

    /** Re-reads the open chat's run state; bursts of run events share one request in flight. */
    private fun scheduleActivityRefresh() {
        if (activityJob?.isActive == true) {
            activityQueued = true
            return
        }
        val generation = sessionGeneration
        activityJob = viewModelScope.launch {
            do {
                activityQueued = false
                val id = mutableState.value.activeConversationId ?: break
                val live = activeGateway as? LiveMessagingApi ?: break
                runCatching { live.channelRunState(id) }.onSuccess { runState ->
                    if (generation == sessionGeneration && mutableState.value.activeConversationId == id) {
                        mutableState.update {
                            it.copy(activity = runState.activity, activeRuns = runState.activeRuns)
                        }
                        reconcileStopping(id, runState.activeRuns.map { run -> run.id }.toSet())
                    }
                }
                if (activityQueued) delay(150)
            } while (activityQueued && isActive && generation == sessionGeneration)
        }
    }

    /** The bot the activity panel describes: the focused bot (details/chat) or open single-bot chat. */
    private fun activePanelBotId(): String? {
        val state = mutableState.value
        val focused = state.activityPanel.botId?.takeIf(String::isNotBlank)
        if (focused != null) return focused
        val conversationId = state.activeConversationId ?: return null
        return state.conversations.firstOrNull { it.id == conversationId && it.isBot }?.botId
            ?.takeIf(String::isNotBlank)
    }

    /** Re-reads the activity panel now, optionally switching to a specific bot (e.g. from directory details). */
    fun refreshActivityPanel(botId: String? = null) {
        val target = botId?.takeIf(String::isNotBlank)
        if (target != null && mutableState.value.activityPanel.botId != target) {
            panelJob?.cancel()
            panelJob = null
            panelQueued = false
            mutableState.update { state ->
                state.copy(
                    activityPanel = ActivityPanelUiState(
                        botId = target,
                        streamHealthy = state.activityPanel.streamHealthy,
                    ),
                )
            }
        }
        scheduleActivityPanelRefresh()
    }

    /**
     * The signed-in session is being replaced or cleared: bump the epoch,
     * cancel panel work started against the old session (a queued refresh
     * behind a stale job would otherwise be swallowed when that job exits
     * on the generation change), and drop the old server's panel data so
     * it cannot show through under the new session.
     */
    private fun resetActivityPanelForNewSession() {
        sessionGeneration += 1
        panelJob?.cancel()
        panelJob = null
        panelPollJob?.cancel()
        panelPollJob = null
        panelQueued = false
        mutableState.update { state ->
            state.copy(
                activityPanel = ActivityPanelUiState(
                    streamHealthy = state.activityPanel.streamHealthy,
                ),
            )
        }
    }

    /**
     * Event bursts collapse into one request in flight plus at most one queued
     * re-run after a short debounce, mirroring the desktop panel. Live product
     * events drive this while the event channel is healthy; the 3s poll in
     * [setPanelStreamHealthy] is only the disconnected fallback.
     */
    private fun scheduleActivityPanelRefresh() {
        if (panelJob?.isActive == true && panelJobGeneration == sessionGeneration) {
            panelQueued = true
            return
        }
        panelJob?.cancel()
        val generation = sessionGeneration
        panelJobGeneration = generation
        panelJob = viewModelScope.launch {
            do {
                panelQueued = false
                loadActivityPanelNow(generation)
                if (panelQueued) delay(300)
            } while (panelQueued && isActive && generation == sessionGeneration)
        }
    }

    private suspend fun loadActivityPanelNow(generation: Long) {
        val botId = activePanelBotId() ?: return
        val api = activeGateway as? MobileFeatureApi
        if (api == null) {
            mutableState.update { state ->
                if (state.activityPanel.botId != null && state.activityPanel.botId != botId) state
                else state.copy(
                    activityPanel = state.activityPanel.copy(
                        botId = botId, loaded = true, loadError = true,
                    ),
                )
            }
            return
        }
        runCatching {
            api.request(HttpMethod.GET, "/api/activity/panel/bots/${panelPathSegment(botId)}")
        }.onSuccess { payload ->
            if (generation != sessionGeneration || activePanelBotId() != botId) return@onSuccess
            val data = parsePanelBotData(payload)
            mutableState.update { state ->
                if (state.activityPanel.botId != null && state.activityPanel.botId != botId) state
                else state.copy(
                    activityPanel = state.activityPanel.copy(
                        botId = botId,
                        data = data,
                        loaded = true,
                        loadError = false,
                        stale = false,
                    ),
                )
            }
        }.onFailure { error ->
            if (error is kotlinx.coroutines.CancellationException) return@onFailure
            if (generation != sessionGeneration || activePanelBotId() != botId) return@onFailure
            mutableState.update { state ->
                if (state.activityPanel.botId != null && state.activityPanel.botId != botId) state
                else state.copy(
                    activityPanel = state.activityPanel.copy(
                        botId = botId,
                        loaded = true,
                        loadError = true,
                        stale = state.activityPanel.data != null,
                    ),
                )
            }
        }
    }

    /** Full step log for one panel task; the caller keeps selection across refreshes. */
    suspend fun loadActivityTaskDetail(taskId: String): Result<PanelTaskDetail> {
        val api = activeGateway as? MobileFeatureApi
            ?: return Result.failure(IllegalStateException("Activity needs a connected server."))
        val generation = sessionGeneration
        return runCatching {
            val detail = parsePanelTaskDetail(
                api.request(HttpMethod.GET, "/api/activity/panel/tasks/${panelPathSegment(taskId)}"),
            )
            check(generation == sessionGeneration) { "Session changed while loading." }
            detail
        }
    }

    /**
     * Decides one approval object through the panel endpoint, keyed by the
     * same approval id the chat card uses, so every entry point converges on
     * one state. Repeat taps are dropped while a decision is in flight.
     * Returns true when the object is settled or gone (success or 409), so
     * the confirmation layer can close; false keeps it open for guidance.
     */
    suspend fun decideActivityApproval(approval: PanelApproval, approve: Boolean): Boolean {
        if (mutableState.value.activityPanel.busyApprovalId != null) return false
        val api = activeGateway as? MobileFeatureApi ?: return false
        val generation = sessionGeneration
        mutableState.update {
            it.copy(activityPanel = it.activityPanel.copy(busyApprovalId = approval.id))
        }
        try {
            val decision = if (approve) "approve" else "reject"
            val payload = api.request(
                HttpMethod.POST,
                "/api/activity/panel/approvals/${panelPathSegment(approval.id)}/$decision",
                JsonObject(emptyMap()),
            )
            val result = parsePanelApprovalDecision(payload, approval.id)
            if (generation == sessionGeneration) {
                mutableState.update { state ->
                    val panel = state.activityPanel
                    state.copy(
                        activityPanel = panel.copy(
                            // Drop it at once; the reload confirms, and a failed
                            // reload must not resurrect a decided approval. An
                            // object still pending afterwards (draft mid-send
                            // or reopened after a failed send) stays queued.
                            data = if (result.pending) panel.data else panel.data?.copy(
                                approvals = panel.data.approvals.filterNot { it.id == approval.id },
                            ),
                            notice = when {
                                result.pending -> PanelNotice.StillPending(
                                    ++panelNoticeSeq,
                                    sending = result.status == "sending",
                                )
                                approve -> PanelNotice.Approved(
                                    ++panelNoticeSeq,
                                    result.kind.ifEmpty { approval.kind },
                                )
                                else -> PanelNotice.Rejected(++panelNoticeSeq)
                            },
                        ),
                    )
                }
                scheduleActivityPanelRefresh()
                scheduleDirectoryRefresh()
            }
            return true
        } catch (error: OutcomeGoRequestException) {
            if (generation == sessionGeneration) {
                val guidance = panelApprovalGuidance(error.error.code)
                mutableState.update { state ->
                    state.copy(
                        activityPanel = state.activityPanel.copy(
                            notice = when {
                                guidance != null -> PanelNotice.Guidance(++panelNoticeSeq, guidance)
                                error.error.status >= 400 && error.error.message.isNotBlank() ->
                                    PanelNotice.ServerError(++panelNoticeSeq, error.error.message)
                                else -> PanelNotice.DecideFailed(++panelNoticeSeq, approve)
                            },
                        ),
                    )
                }
                if (error.error.status == 409) {
                    // The object moved on: resync the queue instead of blind-retrying.
                    scheduleActivityPanelRefresh()
                    return true
                }
            }
            return false
        } catch (error: kotlinx.coroutines.CancellationException) {
            throw error
        } catch (error: Exception) {
            if (generation == sessionGeneration) {
                mutableState.update { state ->
                    state.copy(
                        activityPanel = state.activityPanel.copy(
                            notice = PanelNotice.DecideFailed(++panelNoticeSeq, approve),
                        ),
                    )
                }
            }
            return false
        } finally {
            if (generation == sessionGeneration) {
                mutableState.update { state ->
                    if (state.activityPanel.busyApprovalId != approval.id) state
                    else state.copy(activityPanel = state.activityPanel.copy(busyApprovalId = null))
                }
            }
        }
    }

    /**
     * Removes a finished task from the panel. It leaves the list at once; when
     * the server refuses (still running, not yours) the row comes back with a
     * notice, and the next refresh settles whatever the server holds.
     */
    fun dismissActivityTask(task: PanelTask) {
        val api = activeGateway as? MobileFeatureApi ?: return
        val generation = sessionGeneration
        val before = mutableState.value.activityPanel.data
        mutableState.update { state ->
            val panel = state.activityPanel
            state.copy(
                activityPanel = panel.copy(
                    data = panel.data?.copy(
                        today = panel.data.today.filterNot { it.id == task.id },
                        earlier = panel.data.earlier.filterNot { it.id == task.id },
                    ),
                ),
            )
        }
        viewModelScope.launch {
            try {
                api.request(
                    HttpMethod.POST,
                    "/api/activity/panel/tasks/${panelPathSegment(task.id)}/dismiss",
                    JsonObject(emptyMap()),
                )
                if (generation == sessionGeneration) scheduleActivityPanelRefresh()
            } catch (error: kotlinx.coroutines.CancellationException) {
                throw error
            } catch (error: Exception) {
                if (generation != sessionGeneration) return@launch
                val message = (error as? OutcomeGoRequestException)?.error?.message.orEmpty()
                mutableState.update { state ->
                    state.copy(
                        activityPanel = state.activityPanel.copy(
                            data = before ?: state.activityPanel.data,
                            notice = if (message.isNotBlank()) {
                                PanelNotice.ServerError(++panelNoticeSeq, message)
                            } else {
                                PanelNotice.RemoveFailed(++panelNoticeSeq)
                            },
                        ),
                    )
                }
                scheduleActivityPanelRefresh()
            }
        }
    }

    fun clearActivityPanelNotice(id: Long) {
        mutableState.update { state ->
            if (state.activityPanel.notice?.id != id) state
            else state.copy(activityPanel = state.activityPanel.copy(notice = null))
        }
    }

    /**
     * Stops the generating reply in the open direct chat. In a group the
     * user chose: Current stops only the member generating now (the queue
     * behind it relays on), All ends the whole round. Queued runs are
     * left alone either way. Failure restores the button and says so; it
     * never claims a stop the server did not confirm.
     */
    fun stopGeneration(choice: GroupStopChoice = GroupStopChoice.All) {
        val current = mutableState.value
        val channelId = current.activeConversationId ?: return
        if (channelId in current.stoppingByChannel) return
        val conversation = current.conversations.firstOrNull { it.id == channelId }
            ?: current.hiddenConversations.firstOrNull { it.id == channelId }
            ?: return
        val target = stopTargetFor(
            channelId = channelId,
            isGroup = conversation.isGroup,
            isBotDm = conversation.isBot,
            runs = current.activeRuns,
            choice = choice,
        ) ?: return
        val targeted = target.targetedRunIds
        val generation = sessionGeneration
        val gatewayAtStart = activeFeatureGateway
        mutableState.update {
            it.copy(
                stoppingByChannel = withStopping(it.stoppingByChannel, channelId, targeted),
                stoppedNotices = it.stoppedNotices - channelId,
                stopWarning = null,
                error = null,
            )
        }
        // If the snapshot never drops the targeted runs, do not wedge the
        // button forever: the stop is idempotent, so re-enabling after a
        // wait is safe. The request itself times out well before this.
        stoppingTimeoutJobs.remove(channelId)?.cancel()
        stoppingTimeoutJobs[channelId] = viewModelScope.launch {
            delay(30_000)
            if (mutableState.value.stoppingByChannel[channelId] == targeted) {
                mutableState.update {
                    it.copy(
                        stoppingByChannel = withoutStopping(it.stoppingByChannel, channelId),
                        // Unlock either way, but warn only in the channel
                        // the stop belongs to, never in one switched to since.
                        stopWarning = it.stopWarning ?: if (
                            stopTimeoutWarningApplies(it.activeConversationId, channelId)
                        ) {
                            stopText(
                                "Stopping is taking longer than expected. You can try again.",
                                "停止耗时超出预期，可以重试。",
                            )
                        } else {
                            null
                        },
                    )
                }
            }
            stoppingTimeoutJobs.remove(channelId)
        }
        viewModelScope.launch {
            // A hung request must not wedge Stop: bound it, and let the
            // failure path below restore the button.
            val result = withTimeoutOrNull(15_000) { performStop(target, gatewayAtStart) }
            if (generation != sessionGeneration) return@launch
            val outcome = result?.getOrNull()
            if (outcome == null) {
                if (mutableState.value.stoppingByChannel[channelId] == targeted) {
                    stoppingTimeoutJobs.remove(channelId)?.cancel()
                    mutableState.update {
                        it.copy(
                            stoppingByChannel = withoutStopping(it.stoppingByChannel, channelId),
                            error = stopText(
                                "Couldn't stop the reply. It may still be running — try again.",
                                "未能停止回复，它可能仍在运行，请重试。",
                            ),
                        )
                    }
                }
                return@launch
            }
            val leavesTrace = stopLeavesTrace(target, outcome)
            mutableState.update { state ->
                state.copy(
                    stoppedNotices = if (leavesTrace) {
                        state.stoppedNotices + (channelId to StoppedNotice(
                            backgroundWorkPending = outcome.backgroundWorkPending,
                            atMillis = System.currentTimeMillis(),
                            targetedRunIds = targeted,
                        ))
                    } else {
                        state.stoppedNotices
                    },
                    // A stop that landed nothing (stale round, run already
                    // finished) re-enables at once so a fresh tap can target
                    // whatever is running now; a landed stop stays disabled
                    // until its runs leave the snapshot.
                    stoppingByChannel = if (leavesTrace) {
                        state.stoppingByChannel
                    } else {
                        withoutStopping(state.stoppingByChannel, channelId)
                    },
                    stopWarning = if (!leavesTrace && outcome.backgroundWorkPending) {
                        stopText(
                            "Background tasks may still be running.",
                            "后台任务可能仍在运行。",
                        )
                    } else {
                        state.stopWarning
                    },
                )
            }
            if (!leavesTrace) stoppingTimeoutJobs.remove(channelId)?.cancel()
            scheduleActivityRefresh()
            scheduleDirectoryRefresh()
        }
    }

    /**
     * Tracks the product-event channel for the panel: while it is down a 3s
     * poll keeps the panel fresh; the moment it recovers, polling stops and
     * one refresh catches up on anything missed.
     */
    private fun setPanelStreamHealthy(healthy: Boolean) {
        val wasHealthy = mutableState.value.activityPanel.streamHealthy
        val pollCurrent = panelPollJob?.isActive == true &&
            panelPollGeneration == sessionGeneration
        if (wasHealthy == healthy && (healthy || pollCurrent)) return
        mutableState.update {
            it.copy(activityPanel = it.activityPanel.copy(streamHealthy = healthy))
        }
        if (healthy) {
            panelPollJob?.cancel()
            panelPollJob = null
            scheduleActivityPanelRefresh()
        } else if (!pollCurrent) {
            panelPollJob?.cancel()
            val generation = sessionGeneration
            panelPollGeneration = generation
            panelPollJob = viewModelScope.launch {
                while (isActive && generation == sessionGeneration &&
                    !mutableState.value.activityPanel.streamHealthy
                ) {
                    delay(3_000)
                    if (mutableState.value.session != null) scheduleActivityPanelRefresh()
                }
            }
        }
    }

    private fun panelPathSegment(value: String): String =
        java.net.URLEncoder.encode(value, Charsets.UTF_8.name()).replace("+", "%20")

    /**
     * As run snapshots land: a stop unlocks once its targeted runs are
     * gone, even if queued or fresh work is already active, and any such
     * other run supersedes the stop's trace.
     */
    private fun reconcileStopping(channelId: String, activeRunIds: Set<String>) {
        val current = mutableState.value
        val targeted = current.stoppingByChannel[channelId]
        val notice = current.stoppedNotices[channelId]
        val settle = targeted != null && stopSettled(targeted, activeRunIds)
        val supersede = notice != null && stopNoticeSuperseded(notice.targetedRunIds, activeRunIds)
        if (!settle && !supersede) return
        if (settle) stoppingTimeoutJobs.remove(channelId)?.cancel()
        mutableState.update {
            it.copy(
                stoppingByChannel = if (settle) {
                    withoutStopping(it.stoppingByChannel, channelId)
                } else {
                    it.stoppingByChannel
                },
                stoppedNotices = if (supersede) it.stoppedNotices - channelId else it.stoppedNotices,
            )
        }
    }

    private fun stopText(english: String, chinese: String): String =
        if (mutableState.value.features.settings.language == AppSettings.Language.Chinese) {
            chinese
        } else {
            english
        }

    /** Called when the app returns to the foreground: catch up on anything missed while away. */
    fun onForeground() {
        if (mutableState.value.session == null) return
        if (mutableState.value.enterprisePausedOffline != null) return
        if (syncJob?.isActive != true) startLiveSync()
        scheduleDirectoryRefresh()
        scheduleActivityRefresh()
        scheduleActivityPanelRefresh()
        refreshServerUpdate()
        mutableState.value.activeConversationId?.let(::scheduleConversationRefresh)
    }

    private suspend fun loadDirectoryNow() {
        val generation = sessionGeneration
        val gatewayAtStart = activeGateway
        val sessionAtStart = mutableState.value.session
        run {
            runCatching { gatewayAtStart.conversations() }
                .onSuccess { rows ->
                    // A space switch superseded this load; its rows (and search index
                    // writes under the new account scope) must not land.
                    if (generation != sessionGeneration) return@onSuccess
                    mutableState.update { it.copy(conversations = rows) }
                    // A deep link can open a chat before the directory (and its
                    // bot id) arrives; load the panel once it is known.
                    if (activePanelBotId() != null &&
                        mutableState.value.activityPanel.botId != activePanelBotId()
                    ) {
                        scheduleActivityPanelRefresh()
                    }
                    if (routineOwnerId == null) loadRoutines()
                    val searchItems = rows.map { row ->
                        SearchableItem(row.id, row.title, row.subtitle, row.preview.orEmpty(), android.net.Uri.parse("outcomego://chat/${android.net.Uri.encode(row.id)}"))
                    }
                    sessionAtStart?.let { session ->
                        launchAppSearch { replace(accountScope(session), searchItems) }
                    }
                    runLocalIndexUpdate("launcher shortcuts") {
                        launcherShortcuts.publish(rows, currentRoutines())
                    }
                    sessionAtStart?.let { session ->
                        runLocalIndexUpdate("SQLite search") {
                            systemSearch.replace(accountScope(session), searchItems)
                        }
                    }
                }
                .onFailure { error ->
                    if (generation == sessionGeneration) {
                        mutableState.update { it.copy(error = error.message) }
                    }
                }
            if (generation != sessionGeneration) return
            // Load pins and grouping after the directory so both requests settle in order.
            runCatching { gatewayAtStart.sidebarPreferences() }
                .onSuccess { preferences ->
                    if (generation == sessionGeneration) adoptServerSidebar(preferences)
                }
            if (generation != sessionGeneration) return
            runCatching { gatewayAtStart.hiddenConversations() }
                .onSuccess { hidden ->
                    if (generation == sessionGeneration) {
                        mutableState.update { it.copy(hiddenConversations = hidden) }
                    }
                }
        }
    }

    fun search(query: String, category: String) {
        val normalized = query.trim()
        val generation = ++searchGeneration
        if (normalized.isBlank()) {
            mutableState.update { it.copy(searchResults = emptyList(), searchLoading = false, searchError = null) }
            return
        }
        mutableState.update { it.copy(searchLoading = true, searchError = null) }
        val sessionEpoch = sessionGeneration
        val gatewayAtStart = activeGateway
        viewModelScope.launch {
            runCatching { gatewayAtStart.search(normalized, category) }
                .onSuccess { results ->
                    if (generation != searchGeneration || sessionEpoch != sessionGeneration) return@onSuccess
                    mutableState.update {
                        it.copy(searchResults = results, searchLoading = false, searchError = null)
                    }
                    mutableState.value.session?.let { session ->
                        runLocalIndexUpdate("SQLite search") {
                            systemSearch.replace(
                                accountScope(session),
                                searchableItems(mutableState.value.conversations, mutableState.value.messages),
                            )
                        }
                    }
                }
                .onFailure { error ->
                    if (generation != searchGeneration || sessionEpoch != sessionGeneration) return@onFailure
                    mutableState.update {
                        it.copy(searchResults = emptyList(), searchLoading = false, searchError = error.message)
                    }
                }
        }
    }

    fun clearSearch() {
        searchGeneration += 1
        mutableState.update { it.copy(searchResults = emptyList(), searchLoading = false, searchError = null) }
    }

    /** Refreshes server-stored pins and section grouping for the conversation list. */
    fun loadSidebar() {
        val generation = sessionGeneration
        val gatewayAtStart = activeGateway
        viewModelScope.launch {
            runCatching { gatewayAtStart.sidebarPreferences() }
                .onSuccess { preferences ->
                    if (generation == sessionGeneration) adoptServerSidebar(preferences)
                }
        }
    }

    /** A pulled layout replaces ours only when its version is not behind the one already confirmed. */
    private fun adoptServerSidebar(preferences: SidebarPreferences) {
        if (!preferences.version.isAtLeast(confirmedSidebarVersion)) return
        confirmedSidebarVersion = preferences.version
        mutableState.update { it.copy(sidebar = preferences) }
    }

    fun togglePinned(conversationId: String) {
        saveSidebar(mutableState.value.sidebar.togglePin(conversationId))
    }

    fun moveToSection(conversationId: String, sectionId: String?) {
        saveSidebar(mutableState.value.sidebar.moveToSection(conversationId, sectionId))
    }

    fun toggleSection(sectionId: String?) {
        saveSidebar(mutableState.value.sidebar.toggleSection(sectionId))
    }

    fun renameSection(sectionId: String, name: String) {
        if (name.trim().isEmpty() || name.length > 120) return
        saveSidebar(mutableState.value.sidebar.renameSection(sectionId, name))
    }

    fun deleteSection(sectionId: String) {
        saveSidebar(mutableState.value.sidebar.deleteSection(sectionId))
    }

    fun loadHiddenConversations() {
        viewModelScope.launch {
            runCatching { activeGateway.hiddenConversations() }
                .onSuccess { hidden -> mutableState.update { it.copy(hiddenConversations = hidden) } }
                .onFailure { error -> mutableState.update { it.copy(error = error.message) } }
        }
    }

    /**
     * Applies a sidebar change optimistically, then persists it to the server against the newest
     * confirmed version. If another device saved first the server refuses the edit; its layout is
     * adopted and the edit is dropped, so a stale copy can never overwrite newer grouping.
     */
    private fun saveSidebar(next: SidebarPreferences) {
        val previous = mutableState.value.sidebar
        mutableState.update { it.copy(sidebar = next) }
        viewModelScope.launch {
            sidebarSaveLock.withLock {
                val request = next.copy(version = confirmedSidebarVersion)
                runCatching { activeGateway.saveSidebarPreferences(request) }
                    .onSuccess { saved ->
                        confirmedSidebarVersion = saved.version
                        // Keep any newer optimistic edit; only the confirmed version moves forward.
                        mutableState.update { it.copy(sidebar = it.sidebar.copy(version = saved.version)) }
                    }
                    .onFailure { error ->
                        if (error is SidebarLayoutConflictException) {
                            confirmedSidebarVersion = error.current.version
                            mutableState.update {
                                it.copy(
                                    sidebar = it.sidebar.withServerLayout(error.current),
                                    error = it.error ?: "分组已在其他设备上更新，已同步最新分组，请重新操作。",
                                )
                            }
                        } else {
                            mutableState.update { it.copy(sidebar = previous, error = it.error ?: "无法保存排序设置。") }
                        }
                    }
            }
        }
    }

    fun openConversation(id: String, messageId: String? = null) {
        val session = mutableState.value.session
        val ownerId = mutableState.value.conversations
            .firstOrNull { it.id == id && it.isBot }
            ?.botId
        mutableState.update {
            it.copy(
                activeConversationId = id,
                activeMessageId = messageId,
                draft = session?.let { drafts.get(accountScope(it), id) }.orEmpty(),
                replyingTo = null,
                messages = emptyList(),
                historyBeforeSequence = null,
                hasMoreHistory = false,
                historyLoading = false,
                activity = null,
                activityPanel = ActivityPanelUiState(
                    botId = ownerId?.takeIf(String::isNotBlank),
                    streamHealthy = it.activityPanel.streamHealthy,
                ),
                activeRuns = emptyList(),
                stopWarning = null,
                error = null,
            )
        }
        if (!ownerId.isNullOrBlank()) loadRoutines(ownerId)
        scheduleActivityRefresh()
        scheduleActivityPanelRefresh()
        val generation = sessionGeneration
        val gatewayAtStart = activeGateway
        viewModelScope.launch {
            runCatching { gatewayAtStart.historyPage(id) }
                .onSuccess { page ->
                    if (generation != sessionGeneration) return@onSuccess
                    if (mutableState.value.activeConversationId != id) return@onSuccess
                    mutableState.update {
                        it.copy(
                            messages = page.messages,
                            threadContext = page.threadContext,
                            threadContextTruncated = page.threadContextTruncated,
                            historyBeforeSequence = page.beforeSequence,
                            hasMoreHistory = page.hasMoreBefore,
                            historyLoading = false,
                        )
                    }
                    session?.let { activeSession ->
                        launchAppSearch {
                            upsert(
                                accountScope(activeSession),
                                searchableItems(emptyList(), page.messages),
                            )
                        }
                    }
                    markConversationRead(id, page.messages)
                }
                .onFailure { error ->
                    if (generation == sessionGeneration) {
                        mutableState.update { it.copy(error = error.message) }
                    }
                }
        }
    }

    fun loadOlderHistory() {
        val current = mutableState.value
        val conversationId = current.activeConversationId ?: return
        val before = current.historyBeforeSequence ?: return
        if (!current.hasMoreHistory || current.historyLoading) return
        mutableState.update { it.copy(historyLoading = true, error = null) }
        val generation = sessionGeneration
        val gatewayAtStart = activeGateway
        viewModelScope.launch {
            runCatching { gatewayAtStart.historyPage(conversationId, before, 60) }
                .onSuccess { page ->
                    if (generation != sessionGeneration) return@onSuccess
                    if (mutableState.value.activeConversationId != conversationId) return@onSuccess
                    mutableState.update { state ->
                        state.copy(
                            messages = ChatHistoryPage.merge(state.messages, page.messages),
                            historyBeforeSequence = page.beforeSequence,
                            hasMoreHistory = page.hasMoreBefore,
                            historyLoading = false,
                        )
                    }
                }
                .onFailure { error ->
                    if (generation == sessionGeneration) {
                        mutableState.update {
                            it.copy(historyLoading = false, error = error.message ?: "Could not load older messages.")
                        }
                    }
                }
        }
    }

    fun updateDraft(value: String) {
        val current = mutableState.value
        val id = current.activeConversationId ?: return
        val session = current.session ?: return
        drafts.put(accountScope(session), id, value)
        mutableState.update { it.copy(draft = value) }
    }

    fun startReply(messageId: String) {
        mutableState.update { state ->
            val target = state.messages.firstOrNull { it.id == messageId } ?: return@update state
            // Unsent rows have no server id yet, so the server could not resolve the reply target.
            if (target.delivery != Delivery.SENT) state else state.copy(replyingTo = target)
        }
    }

    fun cancelReply() {
        mutableState.update { it.copy(replyingTo = null) }
    }

    fun sendDraft() {
        val current = mutableState.value
        if (current.enterprisePausedOffline != null) {
            mutableState.update { it.copy(error = current.enterprisePausedOffline.message) }
            return
        }
        val conversationId = current.activeConversationId ?: return
        val text = current.draft.trim()
        val attachments = current.pendingAttachments
        if (text.isEmpty() && attachments.isEmpty()) return
        val id = newClientId()
        val replyToId = current.replyingTo?.id
        val optimistic = ChatMessage(
            id, "You", text, isMine = true, delivery = Delivery.SENDING,
            attachments = attachments, replyToMessageId = replyToId,
        )
        val pending = PendingSend(
            id = id,
            channelId = conversationId,
            content = text,
            attachments = attachments.map(Attachment::messageRef),
            replyToMessageId = replyToId,
        )
        mutableState.update {
            it.copy(
                messages = it.messages + optimistic,
                draft = "",
                replyingTo = null,
                pendingAttachments = emptyList(),
                outbox = it.outbox + pending,
                stoppedNotices = it.stoppedNotices - conversationId,
                stopWarning = null,
                error = null,
            )
        }
        current.session?.let { drafts.put(accountScope(it), conversationId, "") }
        persistOutbox()
        flushOutbox()
    }

    fun retryMessage(messageId: String) {
        val current = mutableState.value
        val conversationId = current.activeConversationId ?: return
        val message = current.messages.firstOrNull { it.id == messageId && it.delivery == Delivery.FAILED } ?: return
        val queued = current.outbox.firstOrNull { it.id == messageId }
        if (queued != null) {
            mutableState.update { state ->
                state.copy(
                    outbox = state.outbox.map { if (it.id == messageId) it.copy(failure = null) else it },
                    messages = state.messages.map {
                        if (it.id == messageId) it.copy(delivery = Delivery.SENDING) else it
                    },
                    error = null,
                )
            }
            persistOutbox()
            flushOutbox()
            return
        }
        mutableState.update { state ->
            state.copy(
                messages = state.messages.map { if (it.id == messageId) it.copy(delivery = Delivery.SENDING) else it },
                error = null,
            )
        }
        deliver(conversationId, message.copy(delivery = Delivery.SENDING))
    }

    /** Retries an outbox item from the outbox screen, even when its conversation is closed. */
    fun retryQueuedMessage(messageId: String) {
        if (mutableState.value.outbox.none { it.id == messageId }) return
        mutableState.update { state ->
            state.copy(
                outbox = state.outbox.map { if (it.id == messageId) it.copy(failure = null) else it },
                messages = state.messages.map {
                    if (it.id == messageId) it.copy(delivery = Delivery.SENDING) else it
                },
                error = null,
            )
        }
        persistOutbox()
        flushOutbox()
    }

    fun discardQueuedMessage(messageId: String) {
        mutableState.update { state ->
            state.copy(
                outbox = state.outbox.filterNot { it.id == messageId },
                messages = state.messages.filterNot { it.id == messageId },
            )
        }
        persistOutbox()
    }

    private fun deliver(
        conversationId: String,
        message: ChatMessage,
        text: String = message.body,
        attachments: List<MessageAttachment> = message.attachments.map { it.messageRef() },
    ) {
        viewModelScope.launch {
            activeGateway.send(conversationId, text, message.id, attachments, message.replyToMessageId).fold(
                onSuccess = { accepted ->
                    mutableState.update { state ->
                        state.copy(messages = state.messages.map { if (it.id == message.id) accepted.copy(delivery = Delivery.SENT) else it })
                    }
                },
                onFailure = { error ->
                    mutableState.update { state ->
                        state.copy(
                            messages = state.messages.map { if (it.id == message.id) it.copy(delivery = Delivery.FAILED) else it },
                            error = error.message ?: "Message could not be sent. Retry when connected.",
                        )
                    }
                },
            )
        }
    }

    private fun persistOutbox() {
        val session = mutableState.value.session ?: return
        outboxStore.write(accountScope(session), mutableState.value.outbox)
    }

    private fun flushOutbox() {
        if (mutableState.value.enterprisePausedOffline != null) return
        if (outboxJob?.isActive == true) return
        val generation = sessionGeneration
        val gatewayAtStart = activeGateway
        outboxJob = viewModelScope.launch {
            val live = gatewayAtStart as? LiveMessagingApi ?: return@launch
            while (isActive && generation == sessionGeneration) {
                val pending = mutableState.value.outbox.firstOrNull { it.failure == null } ?: return@launch
                val delivery = try {
                    live.deliveryStatus(pending.channelId, pending.id)
                } catch (expired: SessionExpiredException) {
                    if (generation == sessionGeneration) {
                        applyRestoreResult(
                            SessionRestoreResult.SessionExpired(
                                server = expired.server,
                                userId = expired.userId,
                                spaceKind = expired.spaceKind,
                                enterpriseName = expired.enterpriseName,
                                message = expired.message,
                            ),
                        )
                    }
                    break
                } catch (blocked: EnterpriseUpgradeBlockedException) {
                    mutableState.update { state ->
                        state.copy(
                            session = null,
                            enterpriseBlockedUpgrade = EnterpriseUpgradeBlock(
                                server = blocked.server,
                                enterpriseName = blocked.enterpriseName,
                                compatibility = blocked.compatibility,
                                message = blocked.message.orEmpty(),
                            ),
                        )
                    }
                    return@launch
                } catch (_: Throwable) {
                    return@launch
                }
                // The session changed while checking: this queue belongs to
                // the previous server and must not be persisted or sent here.
                if (generation != sessionGeneration) return@launch
                val delivered = delivery?.message
                when {
                    delivered != null -> acceptQueuedMessage(pending.id, live.toChatMessage(delivered))
                    delivery?.status?.lowercase() in setOf("pending", "processing") -> return@launch
                    delivery?.status?.lowercase() in setOf("rejected", "failed") -> {
                        failQueuedMessage(pending.id, delivery.messageText ?: "The server rejected this message.")
                        return@launch
                    }
                    else -> {
                        gatewayAtStart.send(
                            pending.channelId,
                            pending.content,
                            pending.id,
                            pending.attachments,
                            pending.replyToMessageId,
                        ).fold(
                            onSuccess = {
                                if (generation == sessionGeneration) acceptQueuedMessage(pending.id, it)
                            },
                            onFailure = {
                                if (generation == sessionGeneration) {
                                    failQueuedMessage(
                                        pending.id,
                                        it.message ?: "Message could not be sent. Retry when connected.",
                                    )
                                }
                                return@launch
                            },
                        )
                    }
                }
            }
        }
    }

    private fun acceptQueuedMessage(clientId: String, accepted: ChatMessage) {
        mutableState.update { state ->
            state.copy(
                outbox = state.outbox.filterNot { it.id == clientId },
                messages = state.messages.map { message ->
                    if (message.id == clientId || message.clientId == clientId) {
                        accepted.copy(delivery = Delivery.SENT)
                    } else {
                        message
                    }
                    // The optimistic row and the echoed server row share a client id. Both map to
                    // the accepted message, and LazyColumn crashes on duplicate keys.
                }.distinctBy(ChatMessage::id),
            )
        }
        persistOutbox()
    }

    private fun failQueuedMessage(clientId: String, failure: String) {
        mutableState.update { state ->
            state.copy(
                outbox = state.outbox.map { if (it.id == clientId) it.copy(failure = failure) else it },
                messages = state.messages.map {
                    if (it.id == clientId) it.copy(delivery = Delivery.FAILED) else it
                },
                error = failure,
            )
        }
        persistOutbox()
    }

    private fun startLiveSync() {
        syncJob?.cancel()
        val live = activeGateway as? LiveMessagingApi ?: return
        val generation = sessionGeneration
        syncJob = viewModelScope.launch {
            var failureDelay = 500L
            while (isActive && generation == sessionGeneration && mutableState.value.session != null) {
                try {
                    live.syncEvents { event ->
                        if (generation == sessionGeneration) handleProductEvent(event)
                    }
                    if (generation == sessionGeneration) setPanelStreamHealthy(true)
                    if (failureDelay > 500L) refreshMemoryAfterReconnect()
                    flushOutbox()
                    failureDelay = 500L
                } catch (expired: SessionExpiredException) {
                    if (generation == sessionGeneration) {
                        applyRestoreResult(
                            SessionRestoreResult.SessionExpired(
                                server = expired.server,
                                userId = expired.userId,
                                spaceKind = expired.spaceKind,
                                enterpriseName = expired.enterpriseName,
                                message = expired.message,
                            ),
                        )
                    }
                    break
                } catch (blocked: EnterpriseUpgradeBlockedException) {
                    mutableState.update { state ->
                        state.copy(
                            session = null,
                            enterpriseBlockedUpgrade = EnterpriseUpgradeBlock(
                                server = blocked.server,
                                enterpriseName = blocked.enterpriseName,
                                compatibility = blocked.compatibility,
                                message = blocked.message.orEmpty(),
                            ),
                        )
                    }
                    break
                } catch (_: Throwable) {
                    if (generation == sessionGeneration) setPanelStreamHealthy(false)
                    delay(failureDelay)
                    failureDelay = (failureDelay * 2).coerceAtMost(15_000L)
                }
            }
        }
    }

    fun acknowledgeMemoryChanges(botId: String) {
        mutableState.update { it.copy(unseenMemoryBots = it.unseenMemoryBots - botId) }
    }

    private fun refreshMemoryAfterReconnect() {
        mutableState.update { it.copy(memoryReconnect = it.memoryReconnect + 1) }
    }

    private fun handleProductEvent(event: ProductEvent) {
        // The activity panel rides the same event channel as the chat; token
        // deltas and streaming run items change no panel state.
        if (shouldRefreshPanelForTopic(event.topic) && shouldRefreshForEvent(event)) {
            scheduleActivityPanelRefresh()
        }
        if (event.topic == "memory.changed" || event.topic == "memory.curation.changed") {
            val botId = event.entityId ?: return
            mutableState.update { state ->
                state.copy(
                    memoryRefresh = state.memoryRefresh + (botId to ((state.memoryRefresh[botId] ?: 0) + 1)),
                    unseenMemoryBots = if (event.topic == "memory.changed") state.unseenMemoryBots + botId else state.unseenMemoryBots,
                )
            }
            return
        }
        if (!shouldRefreshForEvent(event)) return
        if (event.topic == "snapshot.required") {
            refreshMemoryAfterReconnect()
            // The server dropped events we had not seen; the cursor jumps to its latest, so
            // re-read everything the events would have told us.
            scheduleDirectoryRefresh()
            scheduleActivityRefresh()
            mutableState.value.activeConversationId?.let(::scheduleConversationRefresh)
            routineOwnerId?.let(::loadRoutines)
            return
        }
        if (event.topic.startsWith("routine.")) {
            routineOwnerId?.let(::loadRoutines)
        }
        if (!event.topic.startsWith("channel.")) {
            scheduleDirectoryRefresh()
            if (event.topic.startsWith("run.") || event.topic.startsWith("run_item.") || event.topic.startsWith("subagent.")) {
                scheduleActivityRefresh()
            }
            // A bot reply is announced as notification.created (entityId = channel id), not as
            // a channel.* event, so the open chat must be refreshed from it as well.
            val notified = eventChannelId(event)
            if (event.topic == "notification.created" && notified != null &&
                notified == mutableState.value.activeConversationId
            ) {
                scheduleConversationRefresh(notified)
            }
            // A finished run has posted its final message; its event carries no channel id.
            if (event.topic == "run.completed") {
                mutableState.value.activeConversationId?.let(::scheduleConversationRefresh)
            }
            return
        }
        val eventMessage = event.payload["message"]?.let { element ->
            runCatching { mobileJson.decodeFromJsonElement(MobileMessage.serializer(), element) }.getOrNull()
        }
        val channelId = event.payload["channelId"]?.jsonPrimitive?.contentOrNull
            ?.takeIf(String::isNotBlank)
            ?: eventMessage?.channelId?.takeIf(String::isNotBlank)
            ?: event.entityId?.takeIf { event.topic !in setOf("channel.message.created", "channel.message.accepted", "channel.message.updated", "channel.message.user_reaction") }
        scheduleDirectoryRefresh()
        if (channelId != null && channelId == mutableState.value.activeConversationId) {
            scheduleConversationRefresh(channelId)
            // A just-accepted message queues a run before any run event arrives.
            scheduleActivityRefresh()
        }
        if (event.topic == "channel.message.created" &&
            channelId != null &&
            mutableState.value.features.libraryByChannelId[channelId]?.hasLoaded == true
        ) {
            loadChannelLibrary(channelId, refresh = true)
        }
        if (event.topic == "channel.message.accepted") {
            val clientId = event.payload["clientId"]?.jsonPrimitive?.contentOrNull
                ?.takeIf(String::isNotBlank)
                ?: eventMessage?.clientId
            if (clientId != null && eventMessage != null) {
                acceptQueuedMessage(clientId, (activeGateway as? LiveMessagingApi)?.toChatMessage(eventMessage) ?: return)
            } else {
                flushOutbox()
            }
        }
    }

    private fun refreshConversation(conversationId: String) {
        viewModelScope.launch { refreshConversationNow(conversationId) }
    }

    private suspend fun refreshConversationNow(conversationId: String) {
        val generation = sessionGeneration
        val gatewayAtStart = activeGateway
        val sessionAtStart = mutableState.value.session
        run {
            runCatching { gatewayAtStart.historyPage(conversationId) }
                .onSuccess { page ->
                    // The user may have switched chats or spaces while this was in flight.
                    if (generation != sessionGeneration) return@onSuccess
                    if (mutableState.value.activeConversationId != conversationId) return@onSuccess
                    mutableState.update {
                        it.copy(
                            messages = page.messages,
                            threadContext = page.threadContext,
                            threadContextTruncated = page.threadContextTruncated,
                            historyBeforeSequence = page.beforeSequence,
                            hasMoreHistory = page.hasMoreBefore,
                            historyLoading = false,
                        )
                    }
                    sessionAtStart?.let { session ->
                        val items = searchableItems(emptyList(), page.messages)
                        launchAppSearch { upsert(accountScope(session), items) }
                    }
                    markConversationRead(conversationId, page.messages)
                }
        }
    }

    private fun markConversationRead(conversationId: String, messages: List<ChatMessage>) {
        val live = activeGateway as? LiveMessagingApi ?: return
        val through = messages.lastOrNull()?.sequence?.takeIf(String::isNotBlank) ?: return
        val generation = sessionGeneration
        viewModelScope.launch {
            runCatching { live.markRead(conversationId, through) }
                .onSuccess {
                    if (generation != sessionGeneration) return@onSuccess
                    mutableState.update { state ->
                        state.copy(
                            conversations = state.conversations.map {
                                if (it.id == conversationId) it.copy(unread = 0) else it
                            },
                            sidebar = state.sidebar.copy(unreadIds = state.sidebar.unreadIds - conversationId),
                        )
                    }
                }
        }
    }

    private fun searchableItems(conversations: List<Conversation>, messages: List<ChatMessage>): List<SearchableItem> =
        conversations.map { row ->
            SearchableItem(
                row.id,
                row.title,
                row.subtitle,
                row.preview.orEmpty(),
                android.net.Uri.parse("outcomego://chat/${android.net.Uri.encode(row.id)}"),
            )
        } + messages.map { message ->
            SearchableItem(
                "message:${message.id}",
                message.author,
                message.channelId,
                message.displayBody.orEmpty(),
                android.net.Uri.parse("outcomego://chat/${android.net.Uri.encode(message.channelId)}?message=${android.net.Uri.encode(message.id)}"),
            )
        }

    fun uploadChatAttachment(uri: String) {
        runFeatureOperation {
            activeFeatureGateway.uploadAttachment(uri)
                .onSuccess { attachment ->
                    mutableState.update { it.copy(pendingAttachments = it.pendingAttachments + attachment.copy(localUri = uri)) }
                }
                .onFailure(::reportFeatureFailure)
        }
    }

    fun removePendingAttachment(attachmentId: String) {
        mutableState.update { state ->
            val index = state.pendingAttachments.indexOfFirst { it.id == attachmentId }
            if (index < 0) state
            else state.copy(pendingAttachments = state.pendingAttachments.toMutableList().apply { removeAt(index) })
        }
    }

    fun downloadChatAttachment(messageId: String, attachment: Attachment) {
        if (messageId.isBlank() || attachment.id.isBlank()) return
        cachedAttachmentPath(attachment)?.let { cachedPath ->
            updateMessageAttachment(messageId, attachment.id) {
                it.copy(localUri = cachedPath, state = AttachmentState.Available)
            }
            return
        }
        val key = "$messageId:${attachment.id}"
        if (!inFlightChatDownloads.add(key)) return
        updateMessageAttachment(messageId, attachment.id) { it.copy(state = AttachmentState.Downloading) }
        viewModelScope.launch {
            try {
                activeFeatureGateway.downloadAttachment(attachment.id)
                    .onSuccess { uri ->
                        updateMessageAttachment(messageId, attachment.id) {
                            it.copy(localUri = uri, state = AttachmentState.Available)
                        }
                    }
                    .onFailure { error ->
                        updateMessageAttachment(messageId, attachment.id) {
                            it.copy(state = AttachmentState.Failed)
                        }
                        reportFeatureFailure(error)
                    }
            } finally {
                inFlightChatDownloads.remove(key)
            }
        }
    }

    fun saveChatAttachment(messageId: String, attachment: Attachment) {
        runFeatureOperation {
            activeFeatureGateway.saveAttachment(attachment.id)
                .onSuccess { uri -> updateMessageAttachment(messageId, attachment.id) { it.copy(localUri = uri) } }
                .onFailure(::reportFeatureFailure)
        }
    }

    fun shareChatAttachment(attachment: Attachment) {
        runFeatureOperation {
            val result = if (attachment.localUri.isNullOrBlank()) {
                activeFeatureGateway.downloadAttachment(attachment.id)
            } else {
                Result.success(attachment.localUri ?: error("Attachment URI is unavailable."))
            }
            result.onSuccess { uri ->
                mutableState.update {
                    it.copy(
                        pendingOutgoingShare = OutgoingShare(uri, attachment.mimeType, attachment.name),
                        features = it.features.copy(operation = FeatureOperationState.Succeeded("Ready to share")),
                    )
                }
            }.onFailure(::reportFeatureFailure)
        }
    }

    fun forwardChatAttachment(attachment: Attachment, destinationId: String) {
        runFeatureOperation {
            activeFeatureGateway.forwardAttachment(attachment.id, destinationId)
                .onSuccess {
                    mutableState.update {
                        it.copy(features = it.features.copy(operation = FeatureOperationState.Succeeded("Attachment forwarded")))
                    }
                }
                .onFailure(::reportFeatureFailure)
        }
    }

    fun consumeOutgoingShare() {
        mutableState.update { it.copy(pendingOutgoingShare = null) }
    }

    fun createBot(name: String, description: String, instructions: String, icon: String, color: String) {
        runConversationMutation {
            request(
                HttpMethod.POST,
                "/api/v0/bots",
                buildJsonObject {
                    put("clientRequestId", newClientId())
                    put("name", name.trim())
                    put("description", description)
                    put("instructions", instructions)
                    put("icon", icon)
                    put("color", color)
                },
            )
        }
    }

    fun createGroup(name: String, botIds: List<String>) {
        runConversationMutation {
            request(
                HttpMethod.POST,
                "/api/v0/channels",
                buildJsonObject {
                    put("name", name.trim())
                    put("botIds", kotlinx.serialization.json.buildJsonArray {
                        botIds.forEach { add(kotlinx.serialization.json.JsonPrimitive(it)) }
                    })
                },
            )
        }
    }

    fun updateBot(
        conversation: Conversation,
        name: String,
        title: String,
        description: String,
        instructions: String,
        voice: String,
        icon: String?,
        color: String?,
        resetAvatar: Boolean = false,
    ) {
        val botId = conversation.botId ?: return
        val payload = buildUpdateBotPayload(
            conversation = conversation,
            name = name,
            title = title,
            description = description,
            instructions = instructions,
            voice = voice,
            icon = icon,
            color = color,
            resetAvatar = resetAvatar,
        )
        runConversationMutation {
            val updated = request(
                HttpMethod.PATCH,
                "/api/v0/bots/${Uri.encode(botId)}",
                payload,
            )
            mutableState.update { state ->
                state.copy(
                    conversations = state.conversations.map { row ->
                        if (row.id == conversation.id) row.applyBotUpdate(updated, payload) else row
                    },
                )
            }
        }
    }

    fun updateGroup(conversation: Conversation, name: String, description: String, botIds: List<String>) {
        runConversationMutation {
            request(
                HttpMethod.PATCH,
                "/api/v0/channels/${Uri.encode(conversation.id)}/profile",
                buildJsonObject {
                    put("name", name.trim())
                    put("description", description)
                    put("clientId", newClientId())
                },
            )
            request(
                HttpMethod.PUT,
                "/api/v0/channels/${Uri.encode(conversation.id)}/members",
                buildJsonObject {
                    put("botIds", kotlinx.serialization.json.buildJsonArray {
                        botIds.forEach { add(kotlinx.serialization.json.JsonPrimitive(it)) }
                    })
                    put("clientId", newClientId())
                },
            )
        }
    }

    fun setGroupNotificationMute(conversation: Conversation, muted: Boolean) {
        runConversationMutation {
            request(
                HttpMethod.PATCH,
                "/api/v0/channels/${Uri.encode(conversation.id)}/notification-mute",
                buildJsonObject { put("muted", muted) },
            )
        }
    }

    fun setConversationHidden(conversation: Conversation, hidden: Boolean) {
        runConversationMutation(after = { loadHiddenConversations() }) {
            if (conversation.isBot && conversation.botId != null) {
                request(
                    HttpMethod.PATCH,
                    "/api/v0/bots/${Uri.encode(conversation.botId)}",
                    buildJsonObject { put("hiddenFromSidebar", hidden) },
                )
            } else {
                request(
                    HttpMethod.PATCH,
                    "/api/v0/channels/${Uri.encode(conversation.id)}/hidden",
                    buildJsonObject { put("hidden", hidden); put("clientId", newClientId()) },
                )
            }
        }
    }

    fun setBotNotifications(conversation: Conversation, enabled: Boolean) {
        val botId = conversation.botId ?: return
        runConversationMutation {
            request(
                HttpMethod.PATCH,
                "/api/v0/bots/${Uri.encode(botId)}",
                buildJsonObject { put("notificationsEnabled", enabled) },
            )
        }
    }

    fun setBotImageGeneration(conversation: Conversation, enabled: Boolean) {
        val botId = conversation.botId ?: return
        val payload = buildJsonObject { put("imageGenerationEnabled", enabled) }
        runConversationMutation {
            val updated = request(
                HttpMethod.PATCH,
                "/api/v0/bots/${Uri.encode(botId)}",
                payload,
            )
            applyLocalBotUpdate(conversation.id, updated, payload)
        }
    }

    suspend fun loadServerInferenceSettings(providerId: String? = null): Result<ServerInferenceCatalog> {
        if (isEnterpriseSession()) {
            return Result.failure(IllegalStateException(ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR))
        }
        return activeFeatureGateway.loadServerInferenceSettings(providerId)
    }

    suspend fun setBotModel(conversation: Conversation, model: InferenceModelSelection?): Result<Unit> {
        if (isEnterpriseSession()) {
            return Result.failure(IllegalStateException(ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR))
        }
        val botId = conversation.botId ?: return Result.failure(IllegalArgumentException("Bot is unavailable."))
        val payload = buildBotModelPayload(model)
        return runCatching {
            val updated = request(
                HttpMethod.PATCH,
                "/api/v0/bots/${Uri.encode(botId)}",
                payload,
            )
            applyLocalBotUpdate(conversation.id, updated, payload)
            loadDirectory()
        }
    }

    private fun applyLocalBotUpdate(conversationId: String, updated: JsonObject, payload: JsonObject) {
        mutableState.update { state ->
            state.copy(
                conversations = state.conversations.map { row ->
                    if (row.id == conversationId) row.applyBotUpdate(updated, payload) else row
                },
                hiddenConversations = state.hiddenConversations.map { row ->
                    if (row.id == conversationId) row.applyBotUpdate(updated, payload) else row
                },
            )
        }
    }

    suspend fun loadImageGeneration(catalog: Boolean): Result<ImageGenerationSettings?> {
        if (isEnterpriseSession()) {
            return Result.failure(IllegalStateException(ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR))
        }
        return activeFeatureGateway.loadImageGeneration(catalog)
    }

    suspend fun calendarSupported(): Boolean = activeFeatureGateway.loadCalendarSettings().getOrNull() != null
    suspend fun loadCalendarSettings() = activeFeatureGateway.loadCalendarSettings()
    suspend fun createCalendarSubscription(input: NewCalendarSubscription) = activeFeatureGateway.createCalendarSubscription(input)
    suspend fun rotateCalendarSubscription(id: String) = activeFeatureGateway.rotateCalendarSubscription(id)
    suspend fun revokeCalendarSubscription(id: String) = activeFeatureGateway.revokeCalendarSubscription(id)
    suspend fun createCalendarSyncAccount(input: NewCalendarSyncAccount) = activeFeatureGateway.createCalendarSyncAccount(input)
    suspend fun setCalendarSyncAccountWritable(id: String, writable: Boolean) = activeFeatureGateway.setCalendarSyncAccountWritable(id, writable)
    suspend fun rotateCalendarSyncAccount(id: String) = activeFeatureGateway.rotateCalendarSyncAccount(id)
    suspend fun revokeCalendarSyncAccount(id: String) = activeFeatureGateway.revokeCalendarSyncAccount(id)

    suspend fun saveImageGeneration(settings: ImageGenerationSettings): Result<ImageGenerationSettings> {
        if (isEnterpriseSession()) {
            return Result.failure(IllegalStateException(ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR))
        }
        return activeFeatureGateway.saveImageGeneration(settings)
    }

    suspend fun testImageGeneration(model: ImageModelRef, mode: ImageTestMode): Result<com.outcomego.features.ImageTestResult> {
        if (isEnterpriseSession()) {
            return Result.failure(IllegalStateException(ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR))
        }
        return activeFeatureGateway.testImageGeneration(model, mode)
    }

    fun deleteConversation(conversation: Conversation) {
        runConversationMutation {
            request(
                HttpMethod.DELETE,
                if (conversation.isBot && conversation.botId != null) "/api/v0/bots/${Uri.encode(conversation.botId)}"
                else "/api/v0/channels/${Uri.encode(conversation.id)}",
            )
        }
    }

    fun duplicateBot(conversation: Conversation) {
        val botId = conversation.botId ?: return
        runConversationMutation {
            request(
                HttpMethod.POST,
                "/api/v0/bots/${Uri.encode(botId)}/duplicate",
                buildJsonObject { put("clientRequestId", newClientId()) },
            )
        }
    }

    suspend fun streamBotReplies(enabled: Boolean?): Boolean? {
        return try {
            val path = "/api/v0/feature-settings"
            val result = if (enabled == null) request(HttpMethod.GET, path)
                else request(HttpMethod.PATCH, path, buildJsonObject { put("streamBotReplies", enabled) })
            result["streamBotReplies"]?.jsonPrimitive?.booleanOrNull
        } catch (error: OutcomeGoRequestException) {
            if (error.error.status == 404) null else throw error
        }
    }

    suspend fun pollReplyPreview(channelId: String, revision: String): ReplyPreviewSnapshot {
        val result = request(
            HttpMethod.GET,
            "/api/v0/channels/${Uri.encode(channelId)}/reply-preview?after=${Uri.encode(revision)}",
        )
        val preview = (result["preview"] as? JsonObject)?.let {
            ReplyPreview(
                runId = it.getValue("runId").jsonPrimitive.content,
                clientId = it.getValue("clientId").jsonPrimitive.content,
                content = it.getValue("content").jsonPrimitive.content,
            )
        }
        return ReplyPreviewSnapshot(result.getValue("revision").jsonPrimitive.content, preview)
    }

    private suspend fun request(method: HttpMethod, path: String, body: JsonObject? = null): JsonObject {
        val api = activeGateway as? MobileFeatureApi
            ?: error("This action requires a connected server.")
        return api.request(method, path, body)
    }

    private fun runConversationMutation(after: suspend () -> Unit = {}, operation: suspend () -> Unit) {
        runFeatureOperation {
            operation()
            loadDirectory()
            after()
        }
    }

    fun submitChatAction(messageId: String, actionId: String, values: Map<String, String> = emptyMap()) {
        runFeatureOperation {
            activeFeatureGateway.submitRichAction(messageId, actionId, values)
                .onSuccess {
                    if (values["_richType"] in setOf("secret", "secret-request") || actionId == "secret") {
                        mutableState.update { state ->
                            state.copy(
                                messages = state.messages.map { message ->
                                    val rich = message.richMessage
                                    if (message.id == messageId && rich != null) {
                                        message.copy(
                                            richMessage = rich.copy(metadata = rich.metadata + ("secretProvided" to "true")),
                                        )
                                    } else {
                                        message
                                    }
                                },
                            )
                        }
                    }
                }
                .onFailure(::reportFeatureFailure)
        }
    }

    fun reactToChatMessage(messageId: String, emoji: String) {
        runFeatureOperation {
            activeFeatureGateway.mutateReaction(messageId, emoji)
                .onSuccess { reactions -> mutableState.update { state -> state.copy(messages = state.messages.map { if (it.id == messageId) it.copy(reactions = reactions) else it }) } }
                .onFailure(::reportFeatureFailure)
        }
    }

    fun mutateChatMessage(messageId: String, action: com.outcomego.features.MessageAction) {
        runFeatureOperation { activeFeatureGateway.mutateMessageAction(messageId, action).onFailure(::reportFeatureFailure) }
    }

    fun loadMessageContext(messageId: String) {
        val generation = sessionGeneration
        val gatewayAtStart = activeGateway
        viewModelScope.launch {
            runCatching { gatewayAtStart.messageContext(messageId) }
                .onSuccess { page ->
                    if (generation != sessionGeneration) return@onSuccess
                    mutableState.update { state ->
                        val merged = (state.messages + page.messages + page.threadContext).distinctBy { it.id }.sortedWith(compareBy({ it.sequence.isBlank() }, { it.sequence }, { it.createdAt }))
                        state.copy(messages = merged, threadContext = page.threadContext, threadContextTruncated = page.threadContextTruncated, activeMessageId = messageId, error = null)
                    }
                }
                .onFailure { error ->
                    if (generation == sessionGeneration) {
                        mutableState.update { it.copy(error = error.message ?: "Could not load message context") }
                    }
                }
        }
    }

    private fun updateMessageAttachment(messageId: String, attachmentId: String, update: (Attachment) -> Attachment) {
        mutableState.update { state ->
            state.copy(messages = state.messages.map { message ->
                if (message.id != messageId) message else message.copy(attachments = message.attachments.map { attachment -> if (attachment.id == attachmentId) update(attachment) else attachment })
            })
        }
    }

    fun refreshSavedServers() {
        viewModelScope.launch {
            val servers = runCatching { gateway.savedServers() }.getOrDefault(emptyList())
            mutableState.update { it.copy(savedServers = servers) }
        }
    }

    fun switchServer(accountKey: String) {
        val generation = beginAuthTransition() ?: return
        authJob = viewModelScope.launch {
            gateway.switchServer(accountKey).fold(
                onSuccess = { session ->
                    if (generation == sessionGeneration) activateSession(gateway, session)
                },
                onFailure = { error -> failAuthTransition(generation, error) },
            )
        }
    }

    /**
     * Removes a saved entry and everything scoped to it on this device:
     * token and username (gateway), sync cursor (gateway), drafts, outbox,
     * library pins and both search indexes. Delivery records keyed by digest
     * cannot be enumerated by account and stay as inert rows.
     */
    fun removeSavedServer(accountKey: String) {
        if (authJob?.isActive == true) return
        val saved = mutableState.value.savedServers.firstOrNull { it.accountKey == accountKey }
        if (saved?.active == true) return
        viewModelScope.launch {
            runCatching { gateway.removeSavedServer(accountKey) }
            saved?.takeIf { it.userId.isNotBlank() }?.let {
                // Drafts/outbox/pins are partition-keyed now; older entries
                // used the canonical server|userId scope. Clear both.
                for (scope in listOf(accountKey, accountScopeKey(it.server, it.userId)).distinct()) {
                    drafts.clearAccount(scope)
                    outboxStore.clear(scope)
                    clearLibraryPinsForAccount(scope)
                    runLocalIndexUpdate("SQLite search") { systemSearch.clear(scope) }
                    launchAppSearch { clear(scope) }
                    if (indexedAccount == scope) indexedAccount = null
                }
            }
            refreshSavedServers()
        }
    }

    /**
     * Ends the live session only. The saved entry stays (token cleared,
     * marked expired) with its drafts and outbox, so signing in again picks
     * up where the user left off; removing the entry is what erases local
     * data. The system search index is cleared either way: it exposes
     * message content outside the app.
     */
    fun signOut() {
        // Sign-out wins over an in-flight connect/switch.
        val pendingAuth = authJob
        authJob?.cancel()
        authJob = null
        retireSessionGeneration()
        stopSessionJobs()
        AndroidLiveVoiceForeground.stop(getApplication())
        AndroidNetworkProvider.stop(getApplication())
        mutableState.value.session?.let {
            val scope = accountScope(it)
            if (it.isEnterprise) {
                drafts.clearAccount(scope)
                outboxStore.clear(scope)
                clearLibraryPinsForAccount(scope)
                AttachmentCache.clearPartition(getApplication<Application>().cacheDir, scope)
                serverUpdateCache.clear(scope)
            }
            runLocalIndexUpdate("SQLite search") { systemSearch.clear(scope) }
            launchAppSearch { clear(scope) }
            indexedAccount = null
        }
        inFlightLibraryDownloads.clear()
        inFlightChatDownloads.clear()
        runLocalIndexUpdate("launcher shortcuts") { launcherShortcuts.clear() }
        val gatewayToSignOut = activeGateway
        resetActivityPanelForNewSession()
        syncJob?.cancel()
        outboxJob?.cancel()
        val preservedSettings = mutableState.value.features.settings
        val preservedVoiceInputMode = mutableState.value.features.voiceInputModePreference
        viewModelScope.launch {
            // Let a cancelled connect/switch settle first, so it cannot
            // re-activate a session after sign-out cleared it.
            pendingAuth?.join()
            runCatching { gatewayToSignOut.signOut() }
            // A connect that landed after sign-out started may have written
            // a fresh session into the real gateway; expire that too. With
            // no auth in flight, signing out of the preview must not touch
            // the saved real session.
            if (pendingAuth != null && gatewayToSignOut !== gateway) {
                runCatching { gateway.signOut() }
            }
            refreshSavedServers()
            refreshSavedSpaces()
        }
        activeGateway = gateway
        activeFeatureGateway = featureGateway
            ?: (gateway as? MobileFeatureApi)?.let(::LiveFeatureGateway)
            ?: UnsupportedFeatureGateway
        routineOwnerId = null
        confirmedSidebarVersion = SidebarVersion()
        serverUpdateController.reset()
        val previous = mutableState.value
        mutableState.value = AppState(
            restoringSession = false,
            savedServers = previous.savedServers.map {
                if (it.active) it.copy(active = false, expired = true) else it
            },
            savedSpaces = previous.savedSpaces,
            features = FeatureState(
                settings = preservedSettings,
                voiceInputModePreference = preservedVoiceInputMode,
            ),
        )
    }

    fun startVoice() {
        if (activeGateway !is VoiceTranscriptionApi) {
            mutableState.update { it.copy(error = "Voice transcription requires a connected server with transcription configured.") }
            return
        }
        voiceController.start()
    }

    fun stopVoice() {
        voiceController.stopAndTranscribe(mutableState.value.draft, ::updateDraft)
    }

    fun retryVoice() {
        voiceController.retry(mutableState.value.draft, ::updateDraft)
    }

    fun cancelVoice() {
        voiceController.cancel()
    }

    /**
     * Starts a realtime call. A direct chat talks to its bot. A group chat takes the members chosen
     * for the call ([participantBotIds]) and the one who answers when nobody is named ([defaultSpeakerId]).
     */
    fun startLiveVoice(
        conversationId: String,
        participantBotIds: List<String> = emptyList(),
        defaultSpeakerId: String? = null,
    ) {
        val api = activeGateway as? MobileFeatureApi
        val conversation = mutableState.value.conversations.firstOrNull { it.id == conversationId }
        val participants = if (conversation?.isGroup == true) participantBotIds.distinct() else emptyList()
        val botId = if (conversation?.isGroup == true) {
            defaultSpeakerId?.takeIf { it in participants } ?: participants.firstOrNull()
        } else {
            conversation?.botId
        }
        if (api == null || botId.isNullOrBlank()) {
            mutableState.update {
                it.copy(
                    liveVoice = AndroidLiveVoiceSnapshot(
                        state = AndroidLiveVoiceState.Error,
                        error = "Realtime voice needs a Bot conversation, or a group with at least one member selected.",
                    ),
                )
            }
            return
        }
        mutableState.update {
            it.copy(
                liveVoiceConversationId = conversationId,
                liveVoiceDefaultSpeakerId = botId.takeIf { participants.isNotEmpty() },
            )
        }
        val voiceSettingsValue = (mutableState.value.features.voiceSettings as? FeatureLoadState.Ready)?.value
        val advertiseCapabilities = voiceSettingsValue?.capabilities != null
        val preferredInputMode = mutableState.value.features.voiceInputModePreference
        AndroidLiveVoiceForeground.start(
            getApplication(),
            botId,
            conversationId,
            participants,
            initialInputMode = preferredInputMode,
            advertiseCapabilities = advertiseCapabilities,
        )
    }

    fun stopLiveVoice() {
        AndroidLiveVoiceForeground.stop(getApplication())
        mutableState.update {
            it.copy(
                liveVoice = AndroidLiveVoiceSnapshot(),
                liveVoiceConversationId = null,
                liveVoiceDefaultSpeakerId = null,
            )
        }
    }

    fun setLiveVoiceMicrophoneMuted(muted: Boolean) {
        AndroidLiveVoiceForeground.setMicrophoneMuted(getApplication(), muted)
    }

    fun setLiveVoiceSpeakerMuted(muted: Boolean) {
        AndroidLiveVoiceForeground.setSpeakerMuted(getApplication(), muted)
    }

    fun setLiveVoiceInputMode(mode: String) {
        val normalized = if (mode == VOICE_INPUT_MODE_HOLD) VOICE_INPUT_MODE_HOLD else VOICE_INPUT_MODE_OPEN
        setVoiceInputModePreference(normalized)
        AndroidLiveVoiceForeground.setInputMode(getApplication(), normalized)
    }

    fun pttStartLiveVoice() {
        AndroidLiveVoiceForeground.pttStart(getApplication())
    }

    fun pttEndLiveVoice() {
        AndroidLiveVoiceForeground.pttEnd(getApplication())
    }

    fun pttCancelLiveVoice() {
        AndroidLiveVoiceForeground.pttCancel(getApplication())
    }

    fun cancelLiveVoiceTurn() {
        AndroidLiveVoiceForeground.cancelTurn(getApplication())
    }

    fun setVoiceInputModePreference(mode: String) {
        val normalized = if (mode == VOICE_INPUT_MODE_HOLD) VOICE_INPUT_MODE_HOLD else VOICE_INPUT_MODE_OPEN
        settingsPreferences.edit().putString("voice_input_mode", normalized).apply()
        mutableState.update { it.copy(features = it.features.copy(voiceInputModePreference = normalized)) }
    }

    override fun onCleared() {
        syncJob?.cancel()
        outboxJob?.cancel()
        voiceLocalModelsPollJob?.cancel()
        stopVoicePreview()
        voiceController.close()
        androidUpdateManager.close()
        super.onCleared()
    }

    fun loadFeatureData() {
        loadRoutines()
        loadAccountMemory()
        loadSettings()
        if (isEnterpriseSession()) {
            loadEnterpriseTokenUsage()
        } else {
            loadProviders()
            loadPersonalTokenUsageDetails()
        }
        loadWebProviders()
        loadVoiceSettings()
        loadPlugins()
    }

    fun loadEnterpriseTokenUsage() {
        val currentSession = mutableState.value.session ?: return
        if (!currentSession.isEnterprise) return
        val fallbackSpaceId = currentSession.enterpriseId.orEmpty()
        viewModelScope.launch {
            mutableState.update { it.copy(features = it.features.copy(enterpriseTokenUsage = FeatureLoadState.Loading)) }
            activeFeatureGateway.loadEnterpriseTokenUsage(fallbackSpaceId)
                .onSuccess { usage ->
                    mutableState.update { it.copy(features = it.features.copy(enterpriseTokenUsage = FeatureLoadState.Ready(usage))) }
                }
                .onFailure { error ->
                    mutableState.update {
                        it.copy(
                            features = it.features.copy(
                                enterpriseTokenUsage = FeatureLoadState.Failure(
                                    error.message ?: "Could not load token usage",
                                ),
                            ),
                        )
                    }
                }
        }
    }

    fun loadPersonalTokenUsageDetails(
        period: PersonalUsagePeriod = mutableState.value.features.personalTokenUsagePeriod,
    ) {
        val currentSession = mutableState.value.session ?: return
        if (currentSession.isEnterprise) return
        val tzOffsetMinutes = -(java.util.TimeZone.getDefault().getOffset(System.currentTimeMillis()) / 60_000)
        viewModelScope.launch {
            mutableState.update {
                it.copy(
                    features = it.features.copy(
                        personalTokenUsagePeriod = period,
                        personalTokenUsageDetails = FeatureLoadState.Loading,
                        personalTokenUsageUnsupported = false,
                    ),
                )
            }
            activeFeatureGateway.loadPersonalTokenUsageDetails(period, tzOffsetMinutes)
                .onSuccess { details ->
                    mutableState.update {
                        it.copy(
                            features = it.features.copy(
                                personalTokenUsagePeriod = period,
                                personalTokenUsageDetails = FeatureLoadState.Ready(details),
                                personalTokenUsageUnsupported = false,
                            ),
                        )
                    }
                }
                .onFailure { error ->
                    val isNotFound = error.message?.contains("404") == true ||
                        error.message?.contains("not_found", ignoreCase = true) == true
                    mutableState.update {
                        it.copy(
                            features = it.features.copy(
                                personalTokenUsagePeriod = period,
                                personalTokenUsageUnsupported = isNotFound,
                                personalTokenUsageDetails = FeatureLoadState.Failure(
                                    error.message ?: "Could not load token usage statistics",
                                ),
                            ),
                        )
                    }
                }
        }
    }

    suspend fun requestComputerGrant(botId: String): Result<ComputerVncGrant> = runCatching {
        val api = activeGateway as? MobileFeatureApi
            ?: error("Cloud computer viewing requires a connected server.")
        val path = "/api/v0/bots/${Uri.encode(botId)}/screen/vnc"
        ComputerVncGrant.fromJson(
            api.requestWithHeaders(
                HttpMethod.POST,
                path,
                headers = mapOf("Origin" to "http://outcomego-vnc.invalid"),
            ),
        )
    }

    suspend fun computerStatus(botId: String): Result<JsonObject> = runCatching {
        computerRequest(HttpMethod.GET, "/api/v0/bots/${Uri.encode(botId)}/screen")
    }

    /** `renew` is a heartbeat: it extends a held lease and never acquires one. */
    suspend fun setComputerTakeover(botId: String, active: Boolean, renew: Boolean = false): Result<JsonObject> = runCatching {
        computerRequest(
            HttpMethod.POST,
            "/api/v0/bots/${Uri.encode(botId)}/screen/takeover",
            buildJsonObject {
                put("active", active)
                if (renew) put("renew", true)
            },
        )
    }

    suspend fun setComputerPaused(botId: String, paused: Boolean): Result<JsonObject> = runCatching {
        computerRequest(
            HttpMethod.POST,
            "/api/v0/bots/${Uri.encode(botId)}/screen/pause",
            buildJsonObject { put("paused", paused) },
        )
    }

    suspend fun sendComputerAction(botId: String, action: JsonObject): Result<JsonObject> = runCatching {
        computerRequest(HttpMethod.POST, "/api/v0/bots/${Uri.encode(botId)}/screen/actions", action)
    }

    suspend fun sendComputerClipboard(botId: String, text: String): Result<JsonObject> = runCatching {
        computerRequest(
            HttpMethod.POST,
            "/api/v0/bots/${Uri.encode(botId)}/screen/clipboard",
            buildJsonObject { put("action", "paste"); put("text", text) },
        )
    }

    private suspend fun computerRequest(method: HttpMethod, path: String, body: JsonObject? = null): JsonObject {
        val api = activeGateway as? MobileFeatureApi
            ?: error("Cloud computer control requires a connected server.")
        return api.request(method, path, body)
    }

    fun startRoutineEditor(routine: Routine? = null) {
        mutableState.update { it.copy(features = it.features.copy(routineDraft = routine ?: emptyRoutine())) }
    }

    fun updateRoutineDraft(routine: Routine) {
        mutableState.update { it.copy(features = it.features.copy(routineDraft = routine)) }
    }

    fun saveRoutine() {
        val routine = mutableState.value.features.routineDraft ?: return
        runFeatureOperation {
            val owner = routineOwnerId()
            if (owner.isNullOrBlank()) {
                reportFeatureFailure(IllegalStateException("Select a bot before creating a routine."))
                return@runFeatureOperation
            }
            activeFeatureGateway.saveRoutine(owner, routine).onSuccess {
                mutableState.update { it.copy(features = it.features.copy(routineDraft = null)) }
                loadRoutines()
            }.onFailure(::reportFeatureFailure)
        }
    }

    fun deleteRoutine() {
        val routine = mutableState.value.features.routineDraft ?: return
        runFeatureOperation {
            activeFeatureGateway.deleteRoutine(routine.id, routine.revision).onSuccess {
                mutableState.update { it.copy(features = it.features.copy(routineDraft = null)) }
                loadRoutines()
            }.onFailure(::reportFeatureFailure)
        }
    }

    fun toggleRoutine(routine: Routine) {
        runFeatureOperation {
            activeFeatureGateway.setRoutineEnabled(routine.id, !routine.enabled, routine.revision)
                .onSuccess { loadRoutines() }.onFailure(::reportFeatureFailure)
        }
    }

    fun runRoutine(routine: Routine) {
        runFeatureOperation {
            activeFeatureGateway.runRoutine(routine.id).onSuccess { loadRoutines() }.onFailure(::reportFeatureFailure)
        }
    }

    fun runRoutineById(routineId: String) {
        if (routineId.isBlank()) return
        runFeatureOperation {
            activeFeatureGateway.runRoutine(routineId).onSuccess { loadRoutines() }.onFailure(::reportFeatureFailure)
        }
    }

    fun clearMemory() {
        runFeatureOperation {
            activeFeatureGateway.clearMemory().onSuccess { loadAccountMemory() }.onFailure(::reportFeatureFailure)
        }
    }

    fun resetLocalData() {
        val session = mutableState.value.session
        if (session == null) {
            mutableState.update { it.copy(error = "Sign in before resetting local data.") }
            return
        }
        val scope = accountScope(session)
        drafts.clearAccount(scope)
        outboxStore.clear(scope)
        clearLibraryPinsForAccount(scope)
        AttachmentCache.clearPartition(getApplication<Application>().cacheDir, scope)
        serverUpdateCache.clear(scope)
        mutableState.update {
            it.copy(
                outbox = emptyList(),
                draft = "",
                pendingAttachments = emptyList(),
                error = null,
                features = it.features.copy(libraryByChannelId = emptyMap()),
            )
        }
        runFeatureOperation { activeFeatureGateway.resetLocalData().onFailure(::reportFeatureFailure) }
    }

    fun saveSettings(settings: AppSettings) {
        settingsPreferences.edit().apply {
            putString("appearance", settings.appearance.name)
            putString("accent", settings.accent.name)
            putString("language", settings.language.name)
            putString("timeZone", settings.timeZone)
            if (settings.overrideTimeZone != null) {
                putString("overrideTimeZone", settings.overrideTimeZone)
            } else {
                remove("overrideTimeZone")
            }
            putBoolean("haptics", settings.haptics)
            putBoolean("notifications.messages", settings.notifications.messages)
            putBoolean("notifications.mentions", settings.notifications.mentions)
            putBoolean("notifications.routineRuns", settings.notifications.routineRuns)
        }.apply()
        mutableState.update { it.copy(features = it.features.copy(settings = settings)) }
        runFeatureOperation {
            activeFeatureGateway.saveSettings(settings).onSuccess { saved ->
                settingsPreferences.edit().apply {
                    putString("timeZone", saved.timeZone)
                    if (saved.overrideTimeZone != null) {
                        putString("overrideTimeZone", saved.overrideTimeZone)
                    } else {
                        remove("overrideTimeZone")
                    }
                }.apply()
                mutableState.update { it.copy(features = it.features.copy(settings = saved)) }
            }.onFailure(::reportFeatureFailure)
        }
    }

    fun connectProvider(provider: ProviderConnection, apiKey: String? = null) {
        if (isEnterpriseSession()) {
            reportFeatureFailure(IllegalStateException(ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR))
            return
        }
        runFeatureOperation {
            activeFeatureGateway.saveProvider(provider, apiKey).onSuccess { saved ->
                saved.authorizationUrl?.takeIf(String::isNotBlank)?.let { url -> mutableState.update { it.copy(pendingExternalUrl = url) } }
                loadProviders()
            }.onFailure(::reportFeatureFailure)
        }
    }

    fun disconnectProvider(provider: ProviderConnection) {
        if (isEnterpriseSession()) {
            reportFeatureFailure(IllegalStateException(ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR))
            return
        }
        runFeatureOperation { activeFeatureGateway.disconnectProvider(provider.id).onSuccess { loadProviders() }.onFailure(::reportFeatureFailure) }
    }

    suspend fun loadProviderPresets(): Result<List<ProviderPreset>> {
        if (isEnterpriseSession()) {
            return Result.failure(IllegalStateException(ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR))
        }
        return activeFeatureGateway.loadProviderPresets()
    }

    /** The new provider's models load on the next provider refresh, which this triggers on success. */
    suspend fun addProvider(preset: ProviderPreset?, name: String, baseUrl: String, protocol: ProviderProtocol, apiKey: String?): Result<String> {
        if (isEnterpriseSession()) {
            return Result.failure(IllegalStateException(ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR))
        }
        return activeFeatureGateway.addProvider(preset, name, baseUrl, protocol, apiKey).onSuccess { loadProviders() }
    }

    fun removeProvider(provider: ProviderConnection) {
        if (isEnterpriseSession()) {
            reportFeatureFailure(IllegalStateException(ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR))
            return
        }
        runFeatureOperation { activeFeatureGateway.removeProvider(provider.id).onSuccess { loadProviders() }.onFailure(::reportFeatureFailure) }
    }

    suspend fun loadServerInferenceCatalog(providerId: String? = null): Result<com.outcomego.features.ServerInferenceCatalog> {
        if (isEnterpriseSession()) {
            return Result.failure(IllegalStateException(ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR))
        }
        return activeFeatureGateway.loadServerInferenceSettings(providerId)
    }

    suspend fun connectProviderDirect(provider: ProviderConnection, apiKey: String? = null): Result<ProviderConnection> {
        if (isEnterpriseSession()) {
            return Result.failure(IllegalStateException(ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR))
        }
        return activeFeatureGateway.saveProvider(provider, apiKey).onSuccess { saved ->
            saved.authorizationUrl?.takeIf(String::isNotBlank)?.let { url ->
                mutableState.update { it.copy(pendingExternalUrl = url) }
            }
            loadProviders()
        }
    }

    suspend fun applyInferenceSelection(
        provider: ProviderConnection,
        modelId: String,
        reasoning: String?,
    ): Result<Unit> {
        if (isEnterpriseSession()) {
            return Result.failure(IllegalStateException(ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR))
        }
        return activeFeatureGateway.saveProvider(
            provider.copy(selectedModel = modelId, selectedReasoning = reasoning),
            null,
        ).map { Unit }.onSuccess { loadProviders() }
    }

    suspend fun disconnectProviderDirect(providerId: String): Result<Unit> {
        if (isEnterpriseSession()) {
            return Result.failure(IllegalStateException(ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR))
        }
        return activeFeatureGateway.disconnectProvider(providerId).onSuccess { loadProviders() }
    }

    suspend fun removeProviderDirect(providerId: String): Result<Unit> {
        if (isEnterpriseSession()) {
            return Result.failure(IllegalStateException(ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR))
        }
        return activeFeatureGateway.removeProvider(providerId).onSuccess { loadProviders() }
    }

    suspend fun testInferenceModel(): Result<com.outcomego.features.InferenceTestResult> {
        if (isEnterpriseSession()) {
            return Result.failure(IllegalStateException(ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR))
        }
        return activeFeatureGateway.testInferenceModel()
    }

    fun saveWebProvider(tool: String, provider: WebProvider, apiKey: String? = null) {
        runFeatureOperation {
            activeFeatureGateway.saveWebProvider(tool, provider.id, apiKey, provider.selected).onSuccess { value ->
                mutableState.update { it.copy(features = it.features.copy(webProviders = FeatureLoadState.Ready(value))) }
            }.onFailure(::reportFeatureFailure)
        }
    }

    fun selectWebProvider(tool: String, provider: WebProvider) = saveWebProvider(tool, provider.copy(selected = true))

    fun checkWebProvider(tool: String, provider: WebProvider) {
        runFeatureOperation { activeFeatureGateway.checkWebProvider(tool, provider.id).onSuccess { loadWebProviders() }.onFailure(::reportFeatureFailure) }
    }

    fun saveVoiceSettings(
        settings: VoiceSettings,
        volcengineApiKey: String? = null,
        deepgramApiKey: String? = null,
        removeVolcengineKey: Boolean = false,
        removeDeepgramKey: Boolean = false,
        compatibleSttApiKey: String? = null,
        compatibleTtsApiKey: String? = null,
        removeCompatibleSttKey: Boolean = false,
        removeCompatibleTtsKey: Boolean = false,
        clearRouting: Boolean = false,
        geminiApiKey: String? = null,
        removeGeminiKey: Boolean = false,
    ) {
        if (isEnterpriseSession()) {
            reportFeatureFailure(IllegalStateException(ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR))
            return
        }
        runFeatureOperation {
            activeFeatureGateway.saveVoiceSettings(
                settings = settings,
                volcengineApiKey = volcengineApiKey,
                deepgramApiKey = deepgramApiKey,
                removeVolcengineKey = removeVolcengineKey,
                removeDeepgramKey = removeDeepgramKey,
                compatibleSttApiKey = compatibleSttApiKey,
                compatibleTtsApiKey = compatibleTtsApiKey,
                removeCompatibleSttKey = removeCompatibleSttKey,
                removeCompatibleTtsKey = removeCompatibleTtsKey,
                clearRouting = clearRouting,
                geminiApiKey = geminiApiKey,
                removeGeminiKey = removeGeminiKey,
            )
                .onSuccess { value ->
                    mutableState.update {
                        it.copy(
                            features = it.features.copy(
                                voiceSettings = FeatureLoadState.Ready(value),
                                voiceSttCheck = null,
                                voiceTtsCheck = null,
                                voicePreviewError = null,
                            ),
                        )
                    }
                    if (value.capabilities?.managedModels == true && !isEnterpriseSession() && value.workspaceScope != "enterprise") {
                        loadVoiceLocalModels()
                    }
                }
                .onFailure(::reportFeatureFailure)
        }
    }

    fun clearVoiceCheckResults() {
        mutableState.update {
            it.copy(
                features = it.features.copy(
                    voiceSttCheck = null,
                    voiceTtsCheck = null,
                    voicePreviewError = null,
                ),
            )
        }
    }

    fun checkVoice(stage: String, preview: Boolean = false) {
        val busyKey = if (preview) "preview" else stage
        if (mutableState.value.features.voiceCheckBusy != null) return
        stopVoicePreview()
        mutableState.update {
            it.copy(
                features = it.features.copy(
                    voiceCheckBusy = busyKey,
                    voicePreviewError = null,
                    voiceSttCheck = if (stage == "stt") null else it.features.voiceSttCheck,
                    voiceTtsCheck = if (stage == "tts") null else it.features.voiceTtsCheck,
                ),
            )
        }
        viewModelScope.launch {
            activeFeatureGateway.checkVoice(stage, preview)
                .onSuccess { outcome ->
                    when (outcome) {
                        is VoiceCheckOutcome.Status -> {
                            mutableState.update {
                                it.copy(
                                    features = it.features.copy(
                                        voiceCheckBusy = null,
                                        voiceSttCheck = if (stage == "stt") outcome.result else it.features.voiceSttCheck,
                                        voiceTtsCheck = if (stage == "tts") outcome.result else it.features.voiceTtsCheck,
                                        voicePreviewError = if (preview && !outcome.result.ok) {
                                            outcome.result.message ?: outcome.result.code
                                        } else null,
                                    ),
                                )
                            }
                        }
                        is VoiceCheckOutcome.PreviewAudio -> {
                            mutableState.update {
                                it.copy(
                                    features = it.features.copy(
                                        voiceCheckBusy = null,
                                        voiceTtsCheck = outcome.result,
                                        voicePreviewError = null,
                                    ),
                                )
                            }
                            playVoicePreviewWav(outcome.wavBytes)
                        }
                    }
                }
                .onFailure { error ->
                    val failed = VoiceCheckResult(
                        stage = stage,
                        ok = false,
                        code = "request_failed",
                        message = error.message ?: "Voice check failed",
                    )
                    mutableState.update {
                        it.copy(
                            features = it.features.copy(
                                voiceCheckBusy = null,
                                voiceSttCheck = if (stage == "stt") failed else it.features.voiceSttCheck,
                                voiceTtsCheck = if (stage == "tts" && !preview) failed else it.features.voiceTtsCheck,
                                voicePreviewError = if (preview) (error.message ?: "Voice preview failed") else null,
                            ),
                        )
                    }
                }
        }
    }

    fun stopVoicePreview() {
        runCatching { voicePreviewPlayer?.stop() }
        runCatching { voicePreviewPlayer?.release() }
        voicePreviewPlayer = null
        runCatching { voicePreviewFile?.delete() }
        voicePreviewFile = null
        mutableState.update { it.copy(features = it.features.copy(voicePreviewPlaying = false)) }
    }

    private fun playVoicePreviewWav(bytes: ByteArray) {
        stopVoicePreview()
        viewModelScope.launch {
            runCatching {
                val file = withContext(Dispatchers.IO) {
                    File.createTempFile("voice-preview-", ".wav", getApplication<Application>().cacheDir).also {
                        it.writeBytes(bytes)
                    }
                }
                voicePreviewFile = file
                val player = MediaPlayer().apply {
                    setDataSource(file.absolutePath)
                    setOnCompletionListener { stopVoicePreview() }
                    setOnErrorListener { _, _, _ ->
                        stopVoicePreview()
                        mutableState.update {
                            it.copy(features = it.features.copy(voicePreviewError = "Could not play preview audio"))
                        }
                        true
                    }
                    prepare()
                    start()
                }
                voicePreviewPlayer = player
                mutableState.update { it.copy(features = it.features.copy(voicePreviewPlaying = true)) }
            }.onFailure { error ->
                stopVoicePreview()
                mutableState.update {
                    it.copy(features = it.features.copy(voicePreviewError = error.message ?: "Could not play preview audio"))
                }
            }
        }
    }

    fun loadVoiceLocalModels(showLoading: Boolean = false) {
        viewModelScope.launch {
            if (showLoading) {
                mutableState.update { it.copy(features = it.features.copy(voiceLocalModels = FeatureLoadState.Loading)) }
            }
            activeFeatureGateway.getVoiceLocalModels()
                .onSuccess { view ->
                    mutableState.update {
                        it.copy(
                            features = it.features.copy(
                                voiceLocalModels = FeatureLoadState.Ready(view),
                                voiceLocalModelError = null,
                            ),
                        )
                    }
                    scheduleLocalModelsPollIfActive(view)
                }
                .onFailure { error ->
                    mutableState.update {
                        it.copy(
                            features = it.features.copy(
                                voiceLocalModels = FeatureLoadState.Failure(error.message ?: "Could not load local voice models"),
                            ),
                        )
                    }
                }
        }
    }

    fun runVoiceLocalModelAction(modelId: String, action: String) {
        if (mutableState.value.features.voiceLocalModelBusyId != null) return
        mutableState.update {
            it.copy(
                features = it.features.copy(
                    voiceLocalModelBusyId = modelId,
                    voiceLocalModelError = null,
                ),
            )
        }
        viewModelScope.launch {
            activeFeatureGateway.voiceLocalModelAction(modelId, action)
                .onSuccess {
                    mutableState.update { it.copy(features = it.features.copy(voiceLocalModelBusyId = null)) }
                    loadVoiceLocalModels()
                }
                .onFailure { error ->
                    mutableState.update {
                        it.copy(
                            features = it.features.copy(
                                voiceLocalModelBusyId = null,
                                voiceLocalModelError = error.message ?: "Local model action failed",
                            ),
                        )
                    }
                }
        }
    }

    private fun scheduleLocalModelsPollIfActive(view: VoiceLocalModelsView?) {
        voiceLocalModelsPollJob?.cancel()
        val hasTransient = view?.models?.any {
            it.diskStatus == "downloading" || it.diskStatus == "verifying" || it.memoryStatus == "loading"
        } == true
        if (!hasTransient) return
        voiceLocalModelsPollJob = viewModelScope.launch {
            delay(2_000)
            loadVoiceLocalModels()
        }
    }

    fun installPlugin(plugin: Plugin) {
        pluginOperation({ activeFeatureGateway.installPlugin(plugin.id) })
    }

    fun updatePlugin(plugin: Plugin) {
        pluginOperation({ activeFeatureGateway.updatePlugin(plugin.id) })
    }

    fun rollbackPlugin(plugin: Plugin) {
        pluginOperation({ activeFeatureGateway.rollbackPlugin(plugin.id) })
    }
    fun authorizePlugin(plugin: Plugin) = pluginOperation(
        { activeFeatureGateway.authorizePlugin(plugin.connectionId ?: plugin.id) },
        onSuccess = { authorized ->
            authorized.authorizationUrl?.takeIf(String::isNotBlank)?.let { url ->
                mutableState.update { it.copy(pendingExternalUrl = url) }
            }
        },
    )
    fun cancelPluginAuthorization(plugin: Plugin) {
        val state = plugin.authorizationState ?: return
        runFeatureOperation {
            activeFeatureGateway.cancelPluginAuthorization(plugin.connectionId ?: plugin.id, state, plugin.authorizationRedirectUrl)
                .onSuccess { loadPlugins() }
                .onFailure(::reportFeatureFailure)
        }
    }

    fun acceptPluginCallbackUrl(rawUrl: String?) {
        val callbackUrl = rawUrl?.takeIf(String::isNotBlank) ?: return
        val state = runCatching {
            URI(callbackUrl).rawQuery.orEmpty().split('&').map { it.split('=', limit = 2) }
                .firstOrNull { it.firstOrNull() == "state" }
                ?.getOrNull(1)?.let { URLDecoder.decode(it, "UTF-8") }
        }.getOrNull().orEmpty()
        val plugin = (mutableState.value.features.plugins as? FeatureLoadState.Ready<*>)?.value
            .let { value -> (value as? List<Plugin>)?.firstOrNull { it.authorizationState == state } }
        if (plugin == null) {
            mutableState.update { it.copy(error = "This plugin authorization link is expired or belongs to another session.") }
            return
        }
        runFeatureOperation {
            activeFeatureGateway.completePluginAuthorization(plugin.connectionId ?: plugin.id, callbackUrl)
                .onSuccess { loadPlugins() }
                .onFailure(::reportFeatureFailure)
        }
    }
    fun testPluginTool(plugin: Plugin) {
        pluginOperation({ activeFeatureGateway.testPluginTool(plugin.connectionId ?: plugin.id, "", "{}") })
    }

    fun configurePlugin(plugin: Plugin, configuration: JsonObject) {
        pluginOperation({ activeFeatureGateway.configurePlugin(plugin.connectionId ?: plugin.id, configuration) })
    }

    fun loadRoutinesForBot(botId: String) {
        if (botId.isBlank()) return
        loadRoutines(botId)
    }

    fun loadChannelLibrary(channelId: String, refresh: Boolean = true) {
        if (channelId.isBlank()) return
        val existing = mutableState.value.features.libraryByChannelId[channelId] ?: ChannelLibraryState()
        val pins = if (existing.pinnedItems.isEmpty()) readPinnedLibraryItems(channelId).map(::hydrateLibraryItemCache) else existing.pinnedItems
        if (activeFeatureGateway === UnsupportedFeatureGateway) {
            updateChannelLibraryState(channelId) {
                it.copy(pinnedItems = pins, loading = false, hasLoaded = true, error = null)
            }
            return
        }
        if (existing.loading && refresh) return
        if (!refresh && existing.hasLoaded) {
            if (existing.pinnedItems != pins) {
                updateChannelLibraryState(channelId) { it.copy(pinnedItems = pins) }
            }
            return
        }
        fetchChannelLibraryPage(channelId, cursor = null, pinnedItems = pins, reset = true)
    }

    fun loadMoreChannelLibrary(channelId: String) {
        if (channelId.isBlank()) return
        val existing = mutableState.value.features.libraryByChannelId[channelId] ?: return
        val cursor = existing.nextCursor ?: return
        if (existing.loading || activeFeatureGateway === UnsupportedFeatureGateway) return
        fetchChannelLibraryPage(channelId, cursor = cursor, pinnedItems = existing.pinnedItems, reset = false)
    }

    fun toggleLibraryPin(channelId: String, item: ChannelLibraryItem) {
        if (channelId.isBlank()) return
        val current = mutableState.value.features.libraryByChannelId[channelId] ?: ChannelLibraryState()
        val basePins = if (current.pinnedItems.isEmpty()) readPinnedLibraryItems(channelId) else current.pinnedItems
        val updatedPins = togglePinnedLibraryItem(basePins, hydrateLibraryItemCache(item))
        writePinnedLibraryItems(channelId, updatedPins)
        updateChannelLibraryState(channelId) { it.copy(pinnedItems = updatedPins) }
    }

    fun downloadLibraryAttachment(channelId: String, attachment: Attachment) {
        if (channelId.isBlank() || attachment.id.isBlank()) return
        cachedAttachmentPath(attachment)?.let { cachedPath ->
            updateLibraryAttachment(channelId, attachment.id) {
                it.copy(localUri = cachedPath, state = AttachmentState.Available)
            }
            return
        }
        if (!inFlightLibraryDownloads.add(attachment.id)) return
        updateLibraryAttachment(channelId, attachment.id) { it.copy(state = AttachmentState.Downloading) }
        viewModelScope.launch {
            try {
                activeFeatureGateway.downloadAttachment(attachment.id)
                    .onSuccess { uri ->
                        updateLibraryAttachment(channelId, attachment.id) {
                            it.copy(localUri = uri, state = AttachmentState.Available)
                        }
                    }
                    .onFailure { error ->
                        updateLibraryAttachment(channelId, attachment.id) { it.copy(state = AttachmentState.Failed) }
                        reportFeatureFailure(error)
                    }
            } finally {
                inFlightLibraryDownloads.remove(attachment.id)
            }
        }
    }

    fun saveLibraryAttachmentToUri(attachment: Attachment, destinationUri: Uri) {
        val localUri = attachment.localUri ?: cachedAttachmentPath(attachment) ?: return
        runFeatureOperation {
            runCatching {
                withContext(Dispatchers.IO) {
                    val resolver = getApplication<Application>().contentResolver
                    val input = if (localUri.startsWith("content://") || localUri.startsWith("file://")) {
                        resolver.openInputStream(Uri.parse(localUri))
                    } else {
                        File(localUri).inputStream()
                    } ?: error("Attachment file is unavailable")
                    input.use { src ->
                        resolver.openOutputStream(destinationUri)?.use { dst ->
                            src.copyTo(dst)
                        } ?: error("Destination could not be opened")
                    }
                }
            }.onFailure(::reportFeatureFailure)
        }
    }

    private fun fetchChannelLibraryPage(
        channelId: String,
        cursor: String?,
        pinnedItems: List<ChannelLibraryItem>,
        reset: Boolean,
    ) {
        updateChannelLibraryState(channelId) { current ->
            val resolvedPins = if (current.pinnedItems.isNotEmpty()) current.pinnedItems else pinnedItems
            current.copy(pinnedItems = resolvedPins, loading = true, error = null)
        }
        val generation = sessionGeneration
        val featureGatewayAtStart = activeFeatureGateway
        viewModelScope.launch {
            featureGatewayAtStart.loadChannelLibrary(channelId, before = cursor)
                .onSuccess { page ->
                    if (generation != sessionGeneration) return@onSuccess
                    val hydratedPage = page.items.map(::hydrateLibraryItemCache)
                    updateChannelLibraryState(channelId) { current ->
                        val resolvedPins = if (current.pinnedItems.isNotEmpty()) current.pinnedItems else pinnedItems
                        current.copy(
                            items = mergeChannelLibraryItems(current.items, hydratedPage, reset = reset),
                            pinnedItems = resolvedPins.map(::hydrateLibraryItemCache),
                            nextCursor = page.nextCursor,
                            loading = false,
                            hasLoaded = true,
                            error = null,
                        )
                    }
                }
                .onFailure { error ->
                    if (generation != sessionGeneration) return@onFailure
                    updateChannelLibraryState(channelId) { current ->
                        current.copy(
                            loading = false,
                            error = error.message ?: "Couldn’t load Library",
                        )
                    }
                }
        }
    }

    private fun updateChannelLibraryState(
        channelId: String,
        transform: (ChannelLibraryState) -> ChannelLibraryState,
    ) {
        mutableState.update { state ->
            val current = state.features.libraryByChannelId[channelId] ?: ChannelLibraryState()
            val next = transform(current)
            state.copy(
                features = state.features.copy(
                    libraryByChannelId = state.features.libraryByChannelId + (channelId to next),
                ),
            )
        }
    }

    private fun updateLibraryAttachment(
        channelId: String,
        attachmentId: String,
        transform: (Attachment) -> Attachment,
    ) {
        updateChannelLibraryState(channelId) { current ->
            val target = current.items.firstOrNull { it.attachment.id == attachmentId }?.attachment
                ?: current.pinnedItems.firstOrNull { it.attachment.id == attachmentId }?.attachment
                ?: return@updateChannelLibraryState current
            val updatedAttachment = transform(target)
            val nextItems = updateLibraryItemAttachment(current.items, updatedAttachment)
            val nextPinned = updateLibraryItemAttachment(current.pinnedItems, updatedAttachment)
            if (nextPinned !== current.pinnedItems) {
                writePinnedLibraryItems(channelId, nextPinned)
            }
            current.copy(items = nextItems, pinnedItems = nextPinned)
        }
    }

    private fun hydrateLibraryItemCache(item: ChannelLibraryItem): ChannelLibraryItem {
        val cachedPath = cachedAttachmentPath(item.attachment) ?: return item
        if (item.attachment.localUri == cachedPath && item.attachment.state == AttachmentState.Available) return item
        return item.copy(
            attachment = item.attachment.copy(
                localUri = cachedPath,
                state = AttachmentState.Available,
            ),
        )
    }

    private fun cachedAttachmentPath(attachment: Attachment): String? {
        attachment.localUri?.takeIf { it.isNotBlank() }?.let { existing ->
            if (existing.startsWith("content://") || existing.startsWith("file://")) return existing
            val file = File(existing)
            if (file.isFile && file.length() > 0L) return existing
        }
        val safeName = attachment.id.substringAfterLast('/').takeIf { it.isNotBlank() } ?: return null
        val cacheDir = getApplication<Application>().cacheDir
        val session = mutableState.value.session
        if (session != null) {
            AttachmentCache.find(cacheDir, session.partitionHash, safeName)?.let { return it.absolutePath }
            if (session.isEnterprise) return null
        }
        return AttachmentCache.find(cacheDir, safeName)?.absolutePath
    }

    private fun libraryPinKey(channelId: String): String {
        val scope = mutableState.value.session?.let(::accountScope) ?: "default"
        return "$scope|$channelId"
    }

    private fun readPinnedLibraryItems(channelId: String): List<ChannelLibraryItem> {
        val raw = libraryPinPreferences.getString(libraryPinKey(channelId), null) ?: return emptyList()
        return runCatching {
            val array = mobileJson.parseToJsonElement(raw).jsonArray
            array.mapNotNull { element ->
                val obj = element.jsonObject
                val id = obj["id"]?.jsonPrimitive?.contentOrNull?.takeIf(String::isNotBlank) ?: return@mapNotNull null
                val attObj = obj["attachment"]?.jsonObject ?: return@mapNotNull null
                val attachmentId = attObj["id"]?.jsonPrimitive?.contentOrNull?.takeIf(String::isNotBlank) ?: return@mapNotNull null
                ChannelLibraryItem(
                    id = id,
                    messageId = obj["messageId"]?.jsonPrimitive?.contentOrNull.orEmpty(),
                    createdAt = obj["createdAt"]?.jsonPrimitive?.contentOrNull.orEmpty(),
                    attachment = Attachment(
                        id = attachmentId,
                        name = attObj["name"]?.jsonPrimitive?.contentOrNull.orEmpty(),
                        mimeType = attObj["mimeType"]?.jsonPrimitive?.contentOrNull.orEmpty(),
                        sizeBytes = attObj["sizeBytes"]?.jsonPrimitive?.longOrNull ?: 0L,
                        kind = attObj["kind"]?.jsonPrimitive?.contentOrNull ?: "file",
                        width = attObj["width"]?.jsonPrimitive?.intOrNull,
                        height = attObj["height"]?.jsonPrimitive?.intOrNull,
                        alt = attObj["alt"]?.jsonPrimitive?.contentOrNull,
                    ),
                )
            }.take(CHANNEL_LIBRARY_PIN_LIMIT)
        }.getOrDefault(emptyList())
    }

    private fun writePinnedLibraryItems(channelId: String, items: List<ChannelLibraryItem>) {
        val key = libraryPinKey(channelId)
        if (items.isEmpty()) {
            libraryPinPreferences.edit().remove(key).apply()
            return
        }
        val array: JsonArray = buildJsonArray {
            for (item in items.take(CHANNEL_LIBRARY_PIN_LIMIT)) {
                add(
                    buildJsonObject {
                        put("id", item.id)
                        put("messageId", item.messageId)
                        put("createdAt", item.createdAt)
                        put(
                            "attachment",
                            buildJsonObject {
                                put("id", item.attachment.id)
                                put("name", item.attachment.name)
                                put("mimeType", item.attachment.mimeType)
                                put("sizeBytes", item.attachment.sizeBytes)
                                put("kind", item.attachment.kind)
                                item.attachment.width?.let { put("width", it) }
                                item.attachment.height?.let { put("height", it) }
                                item.attachment.alt?.let { put("alt", it) }
                            },
                        )
                    },
                )
            }
        }
        libraryPinPreferences.edit().putString(key, array.toString()).apply()
    }

    private fun clearLibraryPinsForAccount(scope: String) {
        val prefix = "$scope|"
        val keys = libraryPinPreferences.all.keys.filter { it.startsWith(prefix) }
        if (keys.isEmpty()) return
        libraryPinPreferences.edit().apply {
            keys.forEach(::remove)
        }.apply()
    }

    private fun routineOwnerId(): String? {
        val current = mutableState.value
        val activeOwner = current.conversations
            .firstOrNull { it.id == current.activeConversationId && it.isBot }
            ?.botId
        return routineOwnerId
            ?: activeOwner
            ?: current.conversations.firstOrNull { it.isBot }?.botId
    }

    private fun loadRoutines(ownerId: String? = null) {
        val owner = ownerId?.takeIf { it.isNotBlank() } ?: routineOwnerId()
        if (owner.isNullOrBlank()) return
        routineOwnerId = owner
        val generation = sessionGeneration
        val featureGatewayAtStart = activeFeatureGateway
        viewModelScope.launch {
            if (generation != sessionGeneration) return@launch
            mutableState.update { current ->
                val cached = current.features.routinesByBotId[owner]
                val keepCached = cached is FeatureLoadState.Ready || cached is FeatureLoadState.Empty
                val displayState = if (keepCached) cached else FeatureLoadState.Loading
                current.copy(
                    features = current.features.copy(
                        routines = displayState,
                        routinesByBotId = if (keepCached) {
                            current.features.routinesByBotId
                        } else {
                            current.features.routinesByBotId + (owner to FeatureLoadState.Loading)
                        },
                    ),
                )
            }
            featureGatewayAtStart.listRoutines(owner).onSuccess { value ->
                if (generation != sessionGeneration) return@onSuccess
                val loaded = if (value.isEmpty()) {
                    FeatureLoadState.Empty("No routines yet")
                } else {
                    FeatureLoadState.Ready(value)
                }
                mutableState.update { current ->
                    current.copy(
                        features = current.features.copy(
                            routines = if (routineOwnerId == owner) loaded else current.features.routines,
                            routinesByBotId = current.features.routinesByBotId + (owner to loaded),
                        ),
                    )
                }
                if (routineOwnerId == owner) {
                    runLocalIndexUpdate("launcher shortcuts") {
                        launcherShortcuts.publish(mutableState.value.conversations, value)
                    }
                }
            }.onFailure { error ->
                if (generation != sessionGeneration) return@onFailure
                val failure = FeatureLoadState.Failure<List<Routine>>(error.message ?: "Could not load routines")
                mutableState.update { current ->
                    val existing = current.features.routinesByBotId[owner]
                    val keepExisting = existing is FeatureLoadState.Ready || existing is FeatureLoadState.Empty
                    val nextForOwner = if (keepExisting) existing else failure
                    current.copy(
                        features = current.features.copy(
                            routines = if (routineOwnerId == owner) nextForOwner else current.features.routines,
                            routinesByBotId = current.features.routinesByBotId + (owner to nextForOwner),
                        ),
                    )
                }
            }
        }
    }

    private fun currentRoutines(): List<Routine> =
        (mutableState.value.features.routines as? FeatureLoadState.Ready<List<Routine>>)?.value.orEmpty()

    private fun launchAppSearch(operation: suspend AndroidAppSearchIndex.() -> Unit) {
        viewModelScope.launch {
            runCatching { appSearch.operation() }
                .onFailure {
                    Log.w(TAG, "Android AppSearch is unavailable; keeping SQLite search fallback active.", it)
                }
        }
    }

    // SQLite and ShortcutManager calls block, and loadDirectory runs on every live sync event.
    // A single-thread IO lane keeps them off the main thread while preserving their order.
    private fun runLocalIndexUpdate(name: String, operation: () -> Unit) {
        viewModelScope.launch(localIndexDispatcher) {
            runCatching(operation)
                .onFailure { Log.w(TAG, "Unable to update $name.", it) }
        }
    }

    private fun loadAccountMemory() {
        val generation = sessionGeneration
        val featureGatewayAtStart = activeFeatureGateway
        viewModelScope.launch {
            mutableState.update { it.copy(features = it.features.copy(account = FeatureLoadState.Loading)) }
            featureGatewayAtStart.loadAccountMemory()
                .onSuccess { value ->
                    if (generation == sessionGeneration) {
                        mutableState.update { it.copy(features = it.features.copy(account = FeatureLoadState.Ready(value))) }
                    }
                }
                .onFailure { error ->
                    if (generation == sessionGeneration) {
                        mutableState.update { it.copy(features = it.features.copy(account = FeatureLoadState.Failure(error.message ?: "Could not load account"))) }
                    }
                }
        }
    }

    private fun readLocalSettings(base: AppSettings = AppSettings()): AppSettings {
        val appearance = when (settingsPreferences.getString("appearance", null)) {
            AppSettings.Appearance.Light.name -> AppSettings.Appearance.Light
            AppSettings.Appearance.Dark.name -> AppSettings.Appearance.Dark
            else -> AppSettings.Appearance.System
        }
        val accent = runCatching {
            AppSettings.Accent.valueOf(settingsPreferences.getString("accent", null).orEmpty())
        }.getOrDefault(base.accent)
        val language = when (settingsPreferences.getString("language", null)) {
            AppSettings.Language.Chinese.name -> AppSettings.Language.Chinese
            AppSettings.Language.English.name -> AppSettings.Language.English
            // No explicit choice yet: follow the system language so localizedText() agrees
            // with the system-locale string resources.
            else -> if (java.util.Locale.getDefault().language == "zh") {
                AppSettings.Language.Chinese
            } else {
                AppSettings.Language.English
            }
        }
        val notifications = base.notifications.copy(
            messages = settingsPreferences.getBoolean("notifications.messages", base.notifications.messages),
            mentions = settingsPreferences.getBoolean("notifications.mentions", base.notifications.mentions),
            routineRuns = settingsPreferences.getBoolean("notifications.routineRuns", base.notifications.routineRuns),
        )
        return base.copy(
            appearance = appearance,
            accent = accent,
            language = language,
            timeZone = base.timeZone.ifBlank { settingsPreferences.getString("timeZone", null) ?: "UTC" },
            haptics = settingsPreferences.getBoolean("haptics", base.haptics),
            notifications = notifications,
        )
    }

    private fun loadSettings() {
        val generation = sessionGeneration
        val featureGatewayAtStart = activeFeatureGateway
        viewModelScope.launch {
            featureGatewayAtStart.loadSettings().onSuccess { value ->
                if (generation != sessionGeneration) return@onSuccess
                val merged = readLocalSettings(value)
                mutableState.update {
                    it.copy(features = it.features.copy(settings = merged))
                }
            }
        }
    }

    private companion object {
        const val TAG = "OutcomeGoApp"
    }

    private fun loadProviders() {
        val generation = sessionGeneration
        val featureGatewayAtStart = activeFeatureGateway
        viewModelScope.launch {
            mutableState.update { it.copy(features = it.features.copy(providers = FeatureLoadState.Loading)) }
            featureGatewayAtStart.listProviderConnections()
                .onSuccess { value ->
                    if (generation == sessionGeneration) {
                        mutableState.update { it.copy(features = it.features.copy(providers = if (value.isEmpty()) FeatureLoadState.Empty("No providers configured") else FeatureLoadState.Ready(value))) }
                    }
                }
                .onFailure { error ->
                    if (generation == sessionGeneration) {
                        mutableState.update { it.copy(features = it.features.copy(providers = FeatureLoadState.Failure(error.message ?: "Could not load providers"))) }
                    }
                }
        }
    }

    private fun loadWebProviders() {
        val generation = sessionGeneration
        val featureGatewayAtStart = activeFeatureGateway
        viewModelScope.launch {
            mutableState.update { it.copy(features = it.features.copy(webProviders = FeatureLoadState.Loading)) }
            featureGatewayAtStart.loadWebProviders()
                .onSuccess { value ->
                    if (generation == sessionGeneration) {
                        mutableState.update { it.copy(features = it.features.copy(webProviders = FeatureLoadState.Ready(value))) }
                    }
                }
                .onFailure { error ->
                    if (generation == sessionGeneration) {
                        mutableState.update { it.copy(features = it.features.copy(webProviders = FeatureLoadState.Failure(error.message ?: "Could not load web providers"))) }
                    }
                }
        }
    }

    private fun loadVoiceSettings() {
        val generation = sessionGeneration
        val featureGatewayAtStart = activeFeatureGateway
        viewModelScope.launch {
            mutableState.update { it.copy(features = it.features.copy(voiceSettings = FeatureLoadState.Loading)) }
            featureGatewayAtStart.loadVoiceSettings()
                .onSuccess { value ->
                    if (generation != sessionGeneration) return@onSuccess
                    mutableState.update { it.copy(features = it.features.copy(voiceSettings = FeatureLoadState.Ready(value))) }
                    if (value.capabilities?.managedModels == true && !isEnterpriseSession() && value.workspaceScope != "enterprise") {
                        loadVoiceLocalModels()
                    }
                }
                .onFailure { error ->
                    if (generation == sessionGeneration) {
                        mutableState.update { it.copy(features = it.features.copy(voiceSettings = FeatureLoadState.Failure(error.message ?: "Could not load realtime voice settings"))) }
                    }
                }
        }
    }

    private fun loadPlugins() {
        val generation = sessionGeneration
        val featureGatewayAtStart = activeFeatureGateway
        viewModelScope.launch {
            mutableState.update { it.copy(features = it.features.copy(plugins = FeatureLoadState.Loading)) }
            featureGatewayAtStart.listPlugins()
                .onSuccess { value ->
                    if (generation == sessionGeneration) {
                        mutableState.update { it.copy(features = it.features.copy(plugins = if (value.isEmpty()) FeatureLoadState.Empty("No plugins available") else FeatureLoadState.Ready(value))) }
                    }
                }
                .onFailure { error ->
                    if (generation == sessionGeneration) {
                        mutableState.update { it.copy(features = it.features.copy(plugins = FeatureLoadState.Failure(error.message ?: "Could not load plugins"))) }
                    }
                }
        }
    }

    private fun runFeatureOperation(operation: suspend () -> Unit) {
        val generation = sessionGeneration
        mutableState.update { it.copy(features = it.features.copy(operation = FeatureOperationState.Pending)) }
        viewModelScope.launch {
            // An operation queued for the previous server must not run (or
            // report) against the new one.
            if (generation != sessionGeneration) return@launch
            runCatching { operation() }
                .onSuccess {
                    if (generation == sessionGeneration &&
                        mutableState.value.features.operation == FeatureOperationState.Pending
                    ) {
                        mutableState.update { it.copy(features = it.features.copy(operation = FeatureOperationState.Succeeded())) }
                    }
                }
                .onFailure { error ->
                    if (generation == sessionGeneration) reportFeatureFailure(error)
                }
        }
    }

    private fun reportFeatureFailure(error: Throwable) {
        mutableState.update { it.copy(features = it.features.copy(operation = FeatureOperationState.Failed(error.message ?: "Operation failed"))) }
    }

    private fun <T> pluginOperation(operation: suspend () -> Result<T>, onSuccess: (T) -> Unit = {}) {
        runFeatureOperation {
            operation().onSuccess { value -> onSuccess(value); loadPlugins() }.onFailure(::reportFeatureFailure)
        }
    }

    private fun emptyRoutine() = Routine("", "", "", RoutineSchedule(timeZone = java.util.TimeZone.getDefault().id))

    private fun isEnterpriseSession(): Boolean = mutableState.value.session?.isEnterprise == true

    private fun accountScope(session: MobileSession): String = session.partitionHash

    /** Smoothly migrates legacy `server|accountName` and `server|userId` buckets into the personal partition only. */
    private fun migrateLegacyPersonalData(session: MobileSession) {
        if (session.isEnterprise) return
        val targetPartition = session.partitionHash
        val normalizedServer = session.server.trimEnd('/')
        val legacyScopes = listOf(
            "${normalizedServer.lowercase()}|${session.accountName.lowercase()}",
            "$normalizedServer|${session.userId}",
            accountScopeKey(session.server, session.userId),
            "${normalizedServer.lowercase()}|${session.userId.lowercase()}",
        ).distinct()
        drafts.migrateLegacyPersonalAccount(legacyScopes, targetPartition)
        outboxStore.migrateLegacyPersonalAccount(legacyScopes, targetPartition)
        migrateLegacyLibraryPins(legacyScopes, targetPartition)
    }

    private fun migrateLegacyLibraryPins(legacyScopes: List<String>, targetPartition: String) {
        val allEntries = libraryPinPreferences.all
        val edit = libraryPinPreferences.edit()
        var changed = false
        for (legacy in legacyScopes) {
            if (legacy.isBlank() || legacy == targetPartition) continue
            val prefix = "$legacy|"
            for ((existingKey, rawValue) in allEntries) {
                if (!existingKey.startsWith(prefix) || rawValue !is String) continue
                val channelId = existingKey.removePrefix(prefix)
                val targetKey = "$targetPartition|$channelId"
                if (!libraryPinPreferences.contains(targetKey)) {
                    edit.putString(targetKey, rawValue)
                }
                edit.remove(existingKey)
                changed = true
            }
        }
        if (changed) edit.apply()
    }
}

private fun URI.getQueryParameterCompat(name: String): String? = rawQuery.orEmpty().split('&')
    .map { it.split('=', limit = 2) }
    .firstOrNull { it.firstOrNull() == name }
    ?.getOrNull(1)
    ?.let { runCatching { URLDecoder.decode(it, "UTF-8") }.getOrNull() }

private fun Attachment.messageRef() = MessageAttachment(
    assetId = id,
    fileName = name,
    mimeType = mimeType,
    byteSize = sizeBytes,
    kind = kind,
)

private val STREAMING_ITEM_TYPES = setOf("agentMessage", "reasoning", "plan")

/**
 * Mirrors the desktop client: streaming deltas, attach notices and the high-frequency
 * model-output run items do not change list or run state, so they must not each trigger
 * a bootstrap read. Run start/finish and every other topic do.
 */
internal fun shouldRefreshForEvent(event: ProductEvent): Boolean {
    if (event.topic == "message.delta" || event.topic == "conversation.attached") return false
    if (event.topic == "run_item.started" || event.topic == "run_item.completed") {
        val type = (event.payload["item"] as? JsonObject)?.get("type")?.jsonPrimitive?.contentOrNull
        return type.isNullOrEmpty() || type !in STREAMING_ITEM_TYPES
    }
    return true
}

/** The channel an event is about: an explicit payload field wins, then the entity id for channel-scoped topics. */
internal fun eventChannelId(event: ProductEvent): String? =
    event.payload["channelId"]?.jsonPrimitive?.contentOrNull?.takeIf(String::isNotBlank)
        ?: event.entityId?.takeIf { event.topic == "notification.created" && it.isNotBlank() }

/**
 * Builds the `PATCH /api/v0/bots/:id` payload.
 *
 * The server clears any custom uploaded avatar (`avatarPath = null`) whenever `icon` or `color`
 * is present in the PATCH body, so avatar fields are only included when the user explicitly
 * modified the robot shape/color or chose to reset the custom avatar.
 */
internal fun buildUpdateBotPayload(
    conversation: Conversation,
    name: String,
    title: String,
    description: String,
    instructions: String,
    voice: String,
    icon: String?,
    color: String?,
    resetAvatar: Boolean = false,
): JsonObject = buildJsonObject {
    put("name", name.trim())
    put("title", title.trim())
    put("description", description)
    if (instructions != conversation.botInstructions) put("identityRecognition", instructions)
    put("voice", voice.trim())
    val initialIcon = conversation.botIcon.ifBlank { "chip" }.trim()
    val initialColor = conversation.avatarColor.ifBlank { "#A47952" }.trim()
    val nextIcon = icon?.trim()
    val nextColor = color?.trim()
    val avatarChanged = resetAvatar ||
        (nextIcon != null && !nextIcon.equals(initialIcon, ignoreCase = true)) ||
        (nextColor != null && !nextColor.equals(initialColor, ignoreCase = true))
    if (avatarChanged) {
        put("icon", nextIcon ?: initialIcon)
        put("color", nextColor ?: initialColor)
    }
}

internal fun buildBotModelPayload(model: InferenceModelSelection?): JsonObject = buildJsonObject {
    if (model == null) {
        put("model", JsonNull)
    } else {
        put("model", buildJsonObject {
            put("providerId", model.providerId.trim())
            put("modelId", model.modelId.trim())
            model.reasoning?.trim()?.takeIf { it.isNotBlank() }?.let { put("reasoning", it) }
        })
    }
}

internal fun Conversation.applyBotUpdate(updated: JsonObject, payload: JsonObject): Conversation {
    fun field(name: String): String? = updated[name]?.jsonPrimitive?.contentOrNull
    val nextName = field("name")?.takeIf(String::isNotBlank)
        ?: field("title")?.takeIf(String::isNotBlank)
        ?: payload["name"]?.jsonPrimitive?.contentOrNull?.takeIf(String::isNotBlank)
        ?: title
    val nextHasAvatar = updated["hasAvatar"]?.jsonPrimitive?.content?.toBooleanStrictOrNull()
        ?: if ("icon" in payload || "color" in payload) false else hasAvatar
    val nextImageGenerationEnabled = updated.imageGenerationEnabled()
        ?: payload.imageGenerationEnabled()
        ?: imageGenerationEnabled
    val nextBotModel = when {
        "model" in updated -> updated.botModelSelection("model")
        "model" in payload -> payload.botModelSelection("model")
        else -> botModel
    }
    val nextBotEffectiveModel = when {
        "effectiveModel" in updated -> updated.botModelSelection("effectiveModel")
        else -> botEffectiveModel
    }
    val nextBotInferenceFallback = when {
        "inferenceFallback" in updated -> updated.botInferenceFallback()
        "model" in updated || "model" in payload -> null
        else -> botInferenceFallback
    }
    return copy(
        title = nextName,
        botTitle = field("title") ?: payload["title"]?.jsonPrimitive?.contentOrNull ?: botTitle,
        subtitle = field("description") ?: payload["description"]?.jsonPrimitive?.contentOrNull ?: subtitle,
        botInstructions = field("instructions") ?: botInstructions,
        botVoice = field("voice") ?: payload["voice"]?.jsonPrimitive?.contentOrNull ?: botVoice,
        botIcon = field("icon") ?: payload["icon"]?.jsonPrimitive?.contentOrNull ?: botIcon,
        avatarColor = field("color") ?: payload["color"]?.jsonPrimitive?.contentOrNull ?: avatarColor,
        hasAvatar = nextHasAvatar,
        avatarPath = if (nextHasAvatar) avatarPath else null,
        imageGenerationEnabled = nextImageGenerationEnabled,
        botModel = nextBotModel,
        botEffectiveModel = nextBotEffectiveModel,
        botInferenceFallback = nextBotInferenceFallback,
    )
}
