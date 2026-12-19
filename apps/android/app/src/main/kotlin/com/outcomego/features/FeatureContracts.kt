package com.outcomego.features

import com.outcomego.mobile.core.OutcomeDetail
import com.outcomego.mobile.core.OutcomeListPage
import kotlinx.serialization.json.JsonObject

/** Shared UI state used by feature screens while live operations are in flight. */
sealed interface FeatureLoadState<out T> {
    data object Loading : FeatureLoadState<Nothing>
    data class Ready<T>(val value: T) : FeatureLoadState<T>
    data class Empty<T>(val message: String) : FeatureLoadState<T>
    data class Failure<T>(val message: String, val retryable: Boolean = true) : FeatureLoadState<T>
}

sealed interface FeatureOperationState {
    data object Idle : FeatureOperationState
    data object Pending : FeatureOperationState
    data class Succeeded(val message: String? = null) : FeatureOperationState
    data class Failed(val message: String, val retryable: Boolean = true) : FeatureOperationState
}

data class RichMessage(
    val id: String,
    val blocks: List<RichMessageBlock>,
    val actions: List<RichMessageAction> = emptyList(),
    val metadata: Map<String, String> = emptyMap(),
)

/** A message that is only a question card. Its prompt is the whole content, with no extra body or actions. */
val RichMessage.isQuestion: Boolean
    get() = blocks.isNotEmpty() && actions.isEmpty() && blocks.all { it is RichMessageBlock.Widget }

/** A message that is only a secret-request card. Its fallback body is replaced by the interactive card. */
val RichMessage.isSecretRequest: Boolean
    get() = blocks.isNotEmpty() && actions.isEmpty() && blocks.all { it is RichMessageBlock.Secret }

sealed interface RichMessageBlock {
    data class Markdown(val text: String) : RichMessageBlock
    data class Code(val language: String?, val code: String) : RichMessageBlock
    data class Table(val headers: List<String>, val rows: List<List<String>>) : RichMessageBlock
    data class Math(val expression: String) : RichMessageBlock
    data class Mermaid(val source: String) : RichMessageBlock
    data class Card(val title: String, val body: String, val action: RichMessageAction? = null) : RichMessageBlock
    data class Form(val title: String, val fields: List<RichFormField>, val submit: RichMessageAction) : RichMessageBlock
    data class Secret(
        val prompt: String,
        val submit: RichMessageAction = RichMessageAction("submit", "Save securely", route = "secret"),
        val description: String? = null,
        val name: String? = null,
        val scope: String? = null,
        val connector: String? = null,
        val field: String? = null,
    ) : RichMessageBlock
    data class Approval(val title: String, val detail: String, val approve: RichMessageAction, val reject: RichMessageAction) : RichMessageBlock
    data class Widget(
        val prompt: String,
        val options: List<RichWidgetOption>,
        val multiSelect: Boolean = false,
        val allowCustom: Boolean = false,
        val dismissOnMoveOn: Boolean = false,
        val helpText: String? = null,
    ) : RichMessageBlock
}

data class RichMessageAction(
    val id: String,
    val label: String,
    val kind: Kind = Kind.Primary,
    val enabled: Boolean = true,
    val route: String? = null,
) {
    enum class Kind { Primary, Secondary, Destructive }
}

data class RichFormField(
    val id: String,
    val label: String,
    val value: String = "",
    val secret: Boolean = false,
    val required: Boolean = false,
    val options: List<String> = emptyList(),
)

data class RichWidgetOption(
    val label: String,
    val value: String = label,
    val description: String? = null,
    val style: String? = null,
)

data class Attachment(
    val id: String,
    val name: String,
    val mimeType: String,
    val sizeBytes: Long,
    val localUri: String? = null,
    val state: AttachmentState = AttachmentState.Available,
    val kind: String = "file",
    val width: Int? = null,
    val height: Int? = null,
    val alt: String? = null,
) {
    val isImage: Boolean
        get() = mimeType.startsWith("image/", ignoreCase = true)
}

enum class AttachmentState { Queued, Uploading, Available, Downloading, Failed }

const val CHANNEL_LIBRARY_PIN_LIMIT = 100

enum class ChannelLibrarySection { Pinned, Today, Yesterday, Last7Days, Older }

data class ChannelLibraryItem(
    val id: String,
    val messageId: String,
    val attachment: Attachment,
    val createdAt: String,
)

data class ChannelLibraryPage(
    val items: List<ChannelLibraryItem>,
    val nextCursor: String? = null,
)

data class ChannelLibraryState(
    val items: List<ChannelLibraryItem> = emptyList(),
    val pinnedItems: List<ChannelLibraryItem> = emptyList(),
    val nextCursor: String? = null,
    val loading: Boolean = false,
    val hasLoaded: Boolean = false,
    val error: String? = null,
)

fun mergeChannelLibraryItems(
    existing: List<ChannelLibraryItem>,
    incoming: List<ChannelLibraryItem>,
    reset: Boolean,
): List<ChannelLibraryItem> {
    if (reset) return incoming.distinctBy { it.id }
    val seen = existing.mapTo(HashSet()) { it.id }
    val appended = incoming.filter { seen.add(it.id) }
    return if (appended.isEmpty()) existing else existing + appended
}

fun togglePinnedLibraryItem(
    pinned: List<ChannelLibraryItem>,
    item: ChannelLibraryItem,
): List<ChannelLibraryItem> =
    if (pinned.any { it.id == item.id }) {
        pinned.filterNot { it.id == item.id }
    } else {
        (listOf(item) + pinned.filterNot { it.id == item.id }).take(CHANNEL_LIBRARY_PIN_LIMIT)
    }

fun updateLibraryItemAttachment(
    items: List<ChannelLibraryItem>,
    attachment: Attachment,
): List<ChannelLibraryItem> {
    var changed = false
    val updated = items.map { item ->
        if (item.attachment.id == attachment.id && item.attachment != attachment) {
            changed = true
            item.copy(attachment = attachment)
        } else {
            item
        }
    }
    return if (changed) updated else items
}

fun groupChannelLibraryItems(
    state: ChannelLibraryState,
    nowMillis: Long = System.currentTimeMillis(),
    zoneId: java.time.ZoneId = java.time.ZoneId.systemDefault(),
): Map<ChannelLibrarySection, List<ChannelLibraryItem>> {
    val latestById = state.items.associateBy { it.id }
    val pinned = state.pinnedItems.map { latestById[it.id] ?: it }
    val pinnedIds = pinned.mapTo(HashSet()) { it.id }
    val todayStartMillis = java.time.Instant.ofEpochMilli(nowMillis)
        .atZone(zoneId)
        .toLocalDate()
        .atStartOfDay(zoneId)
        .toInstant()
        .toEpochMilli()

    val grouped = linkedMapOf<ChannelLibrarySection, MutableList<ChannelLibraryItem>>()
    if (pinned.isNotEmpty()) {
        grouped[ChannelLibrarySection.Pinned] = pinned.toMutableList()
    }
    for (item in state.items) {
        if (item.id in pinnedIds) continue
        val createdMillis = runCatching { java.time.Instant.parse(item.createdAt).toEpochMilli() }.getOrElse { 0L }
        val age = todayStartMillis - createdMillis
        val section = when {
            age <= 0L -> ChannelLibrarySection.Today
            age <= 86_400_000L -> ChannelLibrarySection.Yesterday
            age <= 7L * 86_400_000L -> ChannelLibrarySection.Last7Days
            else -> ChannelLibrarySection.Older
        }
        grouped.getOrPut(section) { mutableListOf() }.add(item)
    }
    return grouped
}

data class Reaction(val emoji: String, val count: Int, val selected: Boolean = false)

data class ReactionState(
    val reactions: List<Reaction> = emptyList(),
    val operation: FeatureOperationState = FeatureOperationState.Idle,
)

enum class MessageAction(val label: String) { Fork("Fork"), Stop("Stop"), Dismiss("Dismiss"), Approve("Approve") }

data class Routine(
    val id: String,
    val name: String,
    val prompt: String,
    val schedule: RoutineSchedule,
    val enabled: Boolean = true,
    val revision: Int = 0,
    val nextRunAt: String? = null,
    val executions: List<RoutineExecution> = emptyList(),
    /** Every cron/interval schedule of the routine; [schedule] is the first one, the only one the editor changes. */
    val schedules: List<RoutineSchedule> = emptyList(),
    /** Event triggers (email, Slack, GitHub, webhook, ...). They are authored by the agent and read-only here. */
    val eventTriggers: List<RoutineEventTrigger> = emptyList(),
    /** False for event-only or composite triggers: the editor must not send [schedule] back, or it would flatten them. */
    val scheduleEditable: Boolean = true,
)

/** One non-cron listener of a routine trigger. [detail] and [extra] depend on [type]; see [summary]. */
data class RoutineEventTrigger(val type: String, val detail: String = "", val extra: String = "") {
    /** English description, e.g. "When email arrives at a@b.com". */
    fun summary(): String = when (type) {
        "webhook" -> "When a webhook is called"
        "email" -> when {
            detail.isBlank() -> "When an email arrives"
            extra.isBlank() -> "When email arrives at $detail"
            else -> "When email arrives at $detail from $extra"
        }
        "slack" -> when (detail) {
            "mention" -> "When mentioned on Slack"
            "keyword" -> "When \"$extra\" is mentioned on Slack"
            "reaction" -> "On a Slack reaction"
            else -> "On a Slack message"
        }
        "github", "origin" -> if (detail.isBlank()) "On GitHub activity" else "On GitHub activity in $detail"
        "microsoftTeams" -> "On a Microsoft Teams message"
        "linear" -> "On a Linear event"
        "sentry" -> "On a Sentry event"
        "pagerduty" -> "On a PagerDuty event"
        else -> "On an event"
    }

    /** Chinese description matching [summary]. */
    fun summaryZh(): String = when (type) {
        "webhook" -> "Webhook 被调用时"
        "email" -> when {
            detail.isBlank() -> "收到邮件时"
            extra.isBlank() -> "收到发往 $detail 的邮件时"
            else -> "收到发往 $detail、来自 $extra 的邮件时"
        }
        "slack" -> when (detail) {
            "mention" -> "在 Slack 被 @ 时"
            "keyword" -> "Slack 中提到「$extra」时"
            "reaction" -> "Slack 出现表情回应时"
            else -> "收到 Slack 消息时"
        }
        "github", "origin" -> if (detail.isBlank()) "有 GitHub 动态时" else "$detail 有 GitHub 动态时"
        "microsoftTeams" -> "收到 Microsoft Teams 消息时"
        "linear" -> "Linear 有事件时"
        "sentry" -> "Sentry 有事件时"
        "pagerduty" -> "PagerDuty 有事件时"
        else -> "有事件发生时"
    }
}

data class RoutineExecution(val id: String, val status: String, val createdAt: String)

data class RoutineSchedule(
    val frequency: Frequency = Frequency.Daily,
    val timeMinutes: Int = 9 * 60,
    val timeZone: String = "UTC",
    val dayOfWeek: Int = 1,
    val dayOfMonth: Int = 1,
    val intervalAmount: Int = 1,
    val intervalUnit: IntervalUnit = IntervalUnit.Days,
) {
    enum class Frequency(val label: String) { Hourly("Hourly"), Daily("Daily"), Weekdays("Weekdays"), Weekly("Weekly"), Monthly("Monthly"), Interval("Interval") }
    enum class IntervalUnit(val label: String) { Minutes("minutes"), Hours("hours"), Days("days"), Weeks("weeks") }

    fun summary(): String {
        val safeMinutes = timeMinutes.coerceIn(0, 23 * 60 + 59)
        val hour = safeMinutes / 60
        val minute = safeMinutes % 60
        val time = "%02d:%02d".format(hour, minute)
        return when (frequency) {
            Frequency.Hourly -> "Every hour at :%02d".format(minute)
            Frequency.Daily -> "Daily at $time"
            Frequency.Weekdays -> "Weekdays at $time"
            Frequency.Weekly -> "Weekly on ${weekdayName(dayOfWeek)} at $time"
            Frequency.Monthly -> "Monthly on the ${ordinal(dayOfMonth)} at $time"
            Frequency.Interval -> "Every $intervalAmount ${intervalUnit.label}"
        } + " ($timeZone)"
    }

    companion object {
        private fun weekdayName(day: Int) = listOf("Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday")[(day - 1).coerceIn(0, 6)]
        private fun ordinal(value: Int): String {
            val suffix = if (value % 100 in 11..13) "th" else when (value % 10) { 1 -> "st"; 2 -> "nd"; 3 -> "rd"; else -> "th" }
            return "$value$suffix"
        }
    }
}

data class AccountProfile(
    val displayName: String,
    val server: String,
    val connected: Boolean,
    val version: String,
)

data class MemoryItem(val id: String, val title: String, val content: String, val updatedAt: String)

data class AccountMemoryState(val profile: AccountProfile, val memories: List<MemoryItem> = emptyList())

data class AppSettings(
    val appearance: Appearance = Appearance.System,
    val accent: Accent = Accent.Black,
    val language: Language = Language.English,
    val timeZone: String = "UTC",
    val haptics: Boolean = true,
    val notifications: NotificationPreferences = NotificationPreferences(),
    val detectedTimeZone: String? = null,
    val overrideTimeZone: String? = null,
) {
    enum class Appearance { System, Light, Dark }
    enum class Accent { Black, Blue, Purple, Green }
    enum class Language(val localeTag: String) {
        English("en-US"),
        Chinese("zh-CN");

        companion object {
            fun fromLocaleTag(value: String?): Language = when (value?.lowercase()) {
                "zh", "zh-cn", "zh-hans", "zh-hans-cn", Chinese.localeTag.lowercase() -> Chinese
                else -> English
            }
        }
    }
}

data class NotificationPreferences(
    val messages: Boolean = true,
    val mentions: Boolean = true,
    val routineRuns: Boolean = true,
)

internal const val SERVER_SETTINGS_PATH = "/api/v0/server-settings"

val PI_REASONING_LEVELS: List<String> = listOf("off", "minimal", "low", "medium", "high", "xhigh", "max")

data class InferenceModelSelection(
    val providerId: String,
    val modelId: String,
    val reasoning: String? = null,
)

data class InferenceFallbackInfo(
    val fromLevel: String,
    val toLevel: String,
    val requestedProviderId: String,
    val requestedModelId: String,
    val reason: String,
)

data class InferenceModelOption(
    val providerId: String,
    val modelId: String,
    val name: String,
    val reasoning: Boolean = false,
    val reasoningLevels: List<String> = emptyList(),
    val defaultReasoningLevel: String = "off",
    val recommended: Boolean = false,
)

data class ServerInferenceCatalog(
    val inference: InferenceModelSelection,
    val providers: List<ProviderConnection>,
    val models: List<InferenceModelOption>,
    val modelProviderId: String,
) {
    val recommendedModel: InferenceModelOption?
        get() = models.firstOrNull { it.recommended } ?: models.firstOrNull()
}

data class ProviderAuthLink(
    val label: String,
    val url: String,
)

data class ProviderAuthNotice(
    val message: String,
    val links: List<ProviderAuthLink> = emptyList(),
)

data class ProviderConnection(
    val id: String,
    val name: String,
    val connected: Boolean,
    val authMode: AuthMode = AuthMode.None,
    val apiKeySaved: Boolean = false,
    val models: List<String> = emptyList(),
    val selectedModel: String? = null,
    val reasoningLevels: List<String> = emptyList(),
    val selectedReasoning: String? = null,
    val error: String? = null,
    val authorizationUrl: String? = null,
    /** Added by hand (not built in), so it can be removed along with its key. */
    val custom: Boolean = false,
    /** The mark to show: a name in the provider icon set, chosen by the server. */
    val icon: String? = null,
    /** External runtime supplying this provider (e.g. "pi"), not OutcomeGo itself. */
    val poweredBy: String? = null,
    val authNotices: List<ProviderAuthNotice> = emptyList(),
    val authSource: String? = null,
    val modelStatus: String? = null,
    val modelMessage: String? = null,
) {
    val isPoweredByPi: Boolean
        get() = poweredBy == "pi" || id == "google-ai-ultra"
}

sealed interface InferenceTestResult {
    data class Passed(val latencyMs: Double) : InferenceTestResult
    data class Failed(val error: String) : InferenceTestResult
}

enum class AuthMode { None, OAuth, ApiKey }

/** The three standard wire protocols a provider can be added over. */
enum class ProviderProtocol(val wire: String, val label: String, val genericIcon: String) {
    OpenAiChat("openai-completions", "OpenAI Chat", "generic-openai-chat"),
    OpenAiResponses("openai-responses", "OpenAI Responses", "generic-openai-responses"),
    AnthropicMessages("anthropic-messages", "Anthropic Messages", "generic-anthropic-messages"),
}

/** A vendor whose endpoints the server already knows. The server owns this catalog. */
data class ProviderPreset(
    val id: String,
    val name: String,
    val group: String,
    val endpoints: Map<String, String>,
    val keysUrl: String? = null,
    val noKey: Boolean = false,
    /** The key may stay empty: a local server that only asks other computers for one. */
    val keyOptional: Boolean = false,
    val note: String? = null,
    val icon: String? = null,
) {
    val protocols: List<ProviderProtocol> get() = ProviderProtocol.values().filter { endpoints.containsKey(it.wire) }
    val defaultProtocol: ProviderProtocol get() = protocols.firstOrNull() ?: ProviderProtocol.OpenAiChat
    fun baseUrl(protocol: ProviderProtocol): String = endpoints[protocol.wire].orEmpty()
}

data class WebProvider(
    val id: String,
    val name: String,
    val description: String,
    val requiresApiKey: Boolean,
    val secretSaved: Boolean = false,
    val ready: Boolean = false,
    val selected: Boolean = false,
    val check: WebProviderCheck? = null,
)

data class WebProviderCheck(val passed: Boolean, val message: String, val checkedAt: String? = null)

internal const val IMAGE_GENERATION_SETTINGS_PATH = "/api/v0/server-settings/image-generation"

data class ImageModelRef(val providerId: String, val modelId: String)

data class ImageModel(
    val modelId: String,
    val name: String,
    val textToImage: Boolean?,
    val editing: Boolean?,
    val maxInputImages: Int?,
)

data class ImageProvider(
    val providerId: String,
    val name: String,
    val models: List<ImageModel>,
    val message: String?,
)

data class ImageGenerationSettings(
    val model: ImageModelRef? = null,
    val editModel: ImageModelRef? = null,
    val effectiveEditModel: ImageModelRef? = null,
    val maxCallsPerTurn: Int? = null,
    val providers: List<ImageProvider> = emptyList(),
    val catalogError: String? = null,
)

enum class ImageTestMode(val wireValue: String) { Generate("generate"), Edit("edit") }

data class ImageTestResult(val ok: Boolean, val message: String, val durationMs: Int)

data class WebProvidersState(
    val search: List<WebProvider> = emptyList(),
    val fetch: List<WebProvider> = emptyList(),
)

/** A read-only ICS subscription (`/api/calendar/feeds`). The address itself is only returned when one is created or rotated. */
data class CalendarSubscription(
    val id: String,
    val name: String,
    val kinds: List<String>,
    val includeLinks: Boolean,
    val lastUsedAt: String?,
)

/** A CalDAV sync account (`/api/calendar/sync-accounts`, specs/004.13). */
data class CalendarSyncAccount(
    val id: String,
    val name: String,
    val kinds: List<String>,
    val includeTasks: Boolean,
    val writable: Boolean,
    val includeLinks: Boolean,
    val lastUsedAt: String?,
)

/** What a server offers for external calendars. [syncAccounts] is null on a server that has no CalDAV support. */
data class CalendarSettingsState(
    val subscriptions: List<CalendarSubscription>,
    val syncAccounts: List<CalendarSyncAccount>?,
)

/** Returned once. Keep it in memory only: the address and password are never shown again. */
data class CreatedCalendarSubscription(val subscription: CalendarSubscription, val url: String)

data class CreatedCalendarSyncAccount(
    val account: CalendarSyncAccount,
    val serverUrl: String,
    val username: String,
    val password: String,
    /** Plain http to a public address: the password would cross the network readable. */
    val insecureTransport: Boolean,
)

data class NewCalendarSubscription(val name: String, val kinds: List<String>, val includeLinks: Boolean)

data class NewCalendarSyncAccount(val name: String, val kinds: List<String>, val includeTasks: Boolean, val writable: Boolean, val includeLinks: Boolean)

data class VoiceProviderSettings(
    val configured: Boolean = false,
    val stt: Boolean = false,
    val tts: Boolean = false,
    val baseUrl: String? = null,
    val sttUrl: String? = null,
    val ttsUrl: String? = null,
    val sttResourceId: String? = null,
    val ttsResourceId: String? = null,
    val apiKeySuffix: String? = null,
)

data class VoiceSettings(
    val enabled: Boolean = false,
    val defaultProvider: String = "volcengine",
    val volcengine: VoiceProviderSettings = VoiceProviderSettings(),
    val deepgram: VoiceProviderSettings = VoiceProviderSettings(),
    val sttModel: String = "nova-3",
    val ttsModel: String = "aura-2-thalia-en",
    val voice: String = "alloy",
    val language: String = "en-US",
    val narrationModel: String = "",
    val capabilities: com.outcomego.mobile.core.VoiceCapabilitiesView? = null,
    val interaction: com.outcomego.mobile.core.VoiceInteractionSettings? = null,
    val routing: com.outcomego.mobile.core.VoiceRoutingView? = null,
    val effectiveRoute: com.outcomego.mobile.core.VoiceEffectiveRouteView? = null,
    val gemini: VoiceProviderSettings? = null,
    val workspaceScope: String? = null,
)

sealed interface VoiceCheckOutcome {
    data class Status(val result: com.outcomego.mobile.core.VoiceCheckResult) : VoiceCheckOutcome
    data class PreviewAudio(
        val wavBytes: ByteArray,
        val result: com.outcomego.mobile.core.VoiceCheckResult,
    ) : VoiceCheckOutcome
}

data class Plugin(
    val id: String,
    val name: String,
    val description: String,
    val installedVersion: String? = null,
    val latestVersion: String? = null,
    val requiresOAuth: Boolean = false,
    val configured: Boolean = false,
    val busy: Boolean = false,
    val error: String? = null,
    val pluginKey: String = id,
    val connectionId: String? = null,
    val authorizationUrl: String? = null,
    val authorizationState: String? = null,
    val authorizationRedirectUrl: String? = null,
    val oauthCallbackMode: String? = null,
    val setupPhase: String? = null,
)

interface FeatureGateway {
    suspend fun needsMeTodos(cursor: String? = null): Result<MobileTodoPage?> = Result.success(null)
    suspend fun actOnTodo(item: MobileTodo, action: MobileTodoAction, snoozeUntil: java.time.Instant? = null): Result<Unit> =
        Result.failure(UnsupportedOperationException("To-do actions are not available for this session."))

    /**
     * What the goals overview adds to the lists above. Each is null when the server lacks the call, so the overview
     * leaves that area out instead of failing: the to-do queue with its upcoming notices, the Inbox steps still
     * waiting on the owner, and the bots' activity with the short card wording of unfinished goals.
     * [outcomeActivity] reads the recent window by default; [includeHistory] adds finished work older than that.
     */
    suspend fun needsMeOverview(): Result<NeedsMeOverview?> = Result.success(null)
    suspend fun pendingOutcomeSteps(): Result<com.outcomego.mobile.core.OutcomeInboxPage?> = Result.success(null)
    suspend fun outcomeActivity(includeHistory: Boolean = false): Result<ActivityOverview?> = Result.success(null)

    /**
     * Confirms a plugin session on the owner's list as handled. [revision] is the one the list showed: the server
     * answers 409 when the session changed since, and nothing is confirmed.
     */
    suspend fun acknowledgePluginWork(id: String, revision: Int): Result<Unit> =
        Result.failure(UnsupportedOperationException("Plugin sessions are not available for this session."))

    /** The plugin sessions a request or goal started. Empty when the server has no such call. */
    suspend fun foldedPluginWork(target: FoldTarget, includeHistory: Boolean = false): Result<List<PluginSession>> =
        Result.success(emptyList())

    /** Document Library API (`/api/library/…`). Null means the server lacks the library routes (404). */
    suspend fun listLibraryEntries(
        scope: LibraryScope = LibraryScope.All,
        query: String? = null,
        tags: List<String> = emptyList(),
        botId: String? = null,
        sort: LibrarySort = LibrarySort.Recent,
        cursor: String? = null,
        limit: Int = 40,
    ): Result<LibraryListPage?> = Result.success(null)

    suspend fun recentLibraryEntries(limit: Int = 15): Result<LibraryRecentPage?> = Result.success(null)

    suspend fun getLibraryPreferences(): Result<LibraryPreferences?> = Result.success(null)

    suspend fun updateLibraryPreferences(hiddenBotIds: List<String>): Result<LibraryPreferences> =
        Result.failure(UnsupportedOperationException("Document Library is not available for this session."))

    suspend fun materializeLibraryEntry(entryId: String): Result<LibraryEntry> =
        Result.failure(UnsupportedOperationException("Document Library is not available for this session."))

    suspend fun markLibraryEntryOpened(entryId: String): Result<Unit> = Result.success(Unit)

    suspend fun setLibraryEntryPinned(entryId: String, pinned: Boolean): Result<LibraryEntry> =
        Result.failure(UnsupportedOperationException("Document Library is not available for this session."))

    suspend fun updateLibraryEntryTags(entryId: String, tags: List<String>, expectedRevision: Int? = null): Result<LibraryEntry> =
        Result.failure(UnsupportedOperationException("Document Library is not available for this session."))

    suspend fun trashLibraryEntry(entryId: String, expectedRevision: Int? = null): Result<LibraryEntry> =
        Result.failure(UnsupportedOperationException("Document Library is not available for this session."))

    suspend fun restoreLibraryEntry(entryId: String, expectedRevision: Int? = null): Result<LibraryEntry> =
        Result.failure(UnsupportedOperationException("Document Library is not available for this session."))

    suspend fun deleteLibraryEntryPermanently(entryId: String): Result<Unit> =
        Result.failure(UnsupportedOperationException("Document Library is not available for this session."))

    suspend fun addLibraryEntryLink(entryId: String, outcomeId: String): Result<LibraryEntry> =
        Result.failure(UnsupportedOperationException("Document Library is not available for this session."))

    suspend fun removeLibraryEntryLink(entryId: String, outcomeId: String): Result<LibraryRemoveLinkResult> =
        Result.failure(UnsupportedOperationException("Document Library is not available for this session."))

    /** Downloads an authenticated server file path (e.g. a library outputFileUrl) to local cache and returns its path. */
    suspend fun downloadServerFile(path: String): Result<String> =
        Result.failure(UnsupportedOperationException("File download is not available for this session."))

    /** Schedule / Calendar API (`GET /api/schedule`). Null means the server lacks the schedule route (404). */
    suspend fun listSchedule(
        from: java.time.Instant,
        to: java.time.Instant,
        kinds: List<String> = DEFAULT_CALENDAR_KINDS,
        botId: String? = null,
        mine: Boolean = false,
    ): Result<ScheduleResponse?> = Result.success(null)

    suspend fun outcomeInbox(category: String? = null, cursor: String? = null): Result<com.outcomego.mobile.core.OutcomeInboxPage?> =
        Result.failure(UnsupportedOperationException("Outcome Inbox is not available for this session."))
    suspend fun hasPendingOutcomes(): Result<Boolean> =
        Result.failure(UnsupportedOperationException("Outcome Inbox is not available for this session."))
    suspend fun outcomeDecision(id: String): Result<com.outcomego.mobile.core.OutcomeDecision> =
        Result.failure(UnsupportedOperationException("Outcome Inbox is not available for this session."))
    suspend fun resolveOutcomeDecision(id: String, input: com.outcomego.mobile.core.ResolveOutcomeDecision): Result<com.outcomego.mobile.core.OutcomeDecisionResolution> =
        Result.failure(UnsupportedOperationException("Outcome Inbox is not available for this session."))
    suspend fun outcomeHumanWorkItem(id: String): Result<com.outcomego.mobile.core.OutcomeHumanWorkItem> =
        Result.failure(UnsupportedOperationException("Human actions are not available for this session."))

    /**
     * Whether the owner switched goal management on in Settings. Null means the server predates the
     * switch, so the caller falls back to probing the Outcome API itself.
     */
    suspend fun outcomesEnabled(): Result<Boolean?> =
        Result.failure(UnsupportedOperationException("Feature settings are not available for this session."))

    suspend fun listOutcomes(
        cursor: String? = null,
        status: String? = null,
        query: String? = null,
        kinds: List<String> = com.outcomego.mobile.core.OUTCOME_GOAL_KINDS,
    ): Result<OutcomeListPage?> =
        Result.failure(UnsupportedOperationException("Outcome API is not available for this session."))
    suspend fun outcomeDetail(id: String): Result<OutcomeDetail> =
        Result.failure(UnsupportedOperationException("Outcome API is not available for this session."))
    /** Null denotes a server without the read-only brief route; the detail page then falls back to saved records. */
    suspend fun outcomeBrief(id: String): Result<com.outcomego.mobile.core.OutcomeBrief?> =
        Result.failure(UnsupportedOperationException("Outcome brief is not available for this session."))
    /** Create a goal or an idea; a goal returns at once while the chosen bot plans it. */
    suspend fun createOutcome(input: com.outcomego.mobile.core.CreateOutcomeRequest): Result<com.outcomego.mobile.core.OutcomeMutationResult> =
        Result.failure(UnsupportedOperationException("Outcome creation is not available for this session."))
    suspend fun convertOutcome(id: String, input: com.outcomego.mobile.core.ConvertOutcomeRequest): Result<com.outcomego.mobile.core.OutcomeMutationResult> =
        Result.failure(UnsupportedOperationException("Outcome conversion is not available for this session."))
    suspend fun actOnOutcome(id: String, input: com.outcomego.mobile.core.OutcomeActionRequest): Result<OutcomeDetail> =
        Result.failure(UnsupportedOperationException("Outcome actions are not available for this session."))
    suspend fun outcomeThread(id: String): Result<com.outcomego.mobile.core.OutcomeThreadView> =
        Result.failure(UnsupportedOperationException("Outcome threads are not available for this session."))
    /** Send the owner's words to the goal's bot unchanged. */
    suspend fun sendOutcomeThreadMessage(id: String, input: com.outcomego.mobile.core.SendOutcomeThreadMessageRequest): Result<com.outcomego.mobile.core.OutcomeThreadTurn> =
        Result.failure(UnsupportedOperationException("Outcome threads are not available for this session."))
    suspend fun reviseOutcome(id: String, input: com.outcomego.mobile.core.CreateContractRevisionRequest): Result<OutcomeDetail> =
        Result.failure(UnsupportedOperationException("Outcome revision is not available for this session."))
    suspend fun approveOutcomeRevision(id: String, revision: Int, input: com.outcomego.mobile.core.ApproveContractRevisionRequest): Result<OutcomeDetail> =
        Result.failure(UnsupportedOperationException("Outcome approval is not available for this session."))
    suspend fun startOutcomeRun(id: String, input: com.outcomego.mobile.core.StartOutcomeRunRequest): Result<OutcomeDetail> =
        Result.failure(UnsupportedOperationException("Outcome run control is not available for this session."))
    suspend fun cancelOutcome(id: String, input: com.outcomego.mobile.core.CancelOutcomeRequest): Result<OutcomeDetail> =
        Result.failure(UnsupportedOperationException("Outcome cancellation is not available for this session."))
    suspend fun submitOutcomeReview(id: String, input: com.outcomego.mobile.core.SubmitOutcomeReviewRequest): Result<OutcomeDetail> =
        Result.failure(UnsupportedOperationException("Outcome review is not available for this session."))
    suspend fun adoptOutcomePrereview(id: String, input: com.outcomego.mobile.core.AdoptPrereviewRequest): Result<OutcomeDetail> =
        Result.failure(UnsupportedOperationException("Outcome prereview adoption is not available for this session."))
    suspend fun reworkOutcome(id: String, input: com.outcomego.mobile.core.OutcomeReworkRequest): Result<OutcomeDetail> =
        Result.failure(UnsupportedOperationException("Outcome rework is not available for this session."))
    suspend fun outcomeWorkItemTranscript(outcomeId: String, workItemId: String, before: Int? = null): Result<kotlinx.serialization.json.JsonElement> =
        Result.failure(UnsupportedOperationException("Outcome transcript is not available for this session."))
    suspend fun startHumanWorkItem(id: String, input: com.outcomego.mobile.core.HumanWorkMutationRequest): Result<com.outcomego.mobile.core.OutcomeHumanWorkItem> =
        Result.failure(UnsupportedOperationException("Human actions are not available for this session."))
    suspend fun pauseHumanWorkItem(id: String, input: com.outcomego.mobile.core.HumanWorkPauseRequest): Result<com.outcomego.mobile.core.OutcomeHumanWorkItem> =
        Result.failure(UnsupportedOperationException("Human actions are not available for this session."))
    suspend fun submitHumanReceipt(id: String, input: com.outcomego.mobile.core.HumanReceiptRequest): Result<com.outcomego.mobile.core.OutcomeHumanReceipt> =
        Result.failure(UnsupportedOperationException("Human receipts are not available for this session."))
    suspend fun searchOutcomeKnowledge(outcomeId: String, text: String): Result<List<com.outcomego.mobile.core.OutcomeKnowledgeReference>> =
        Result.failure(UnsupportedOperationException("Knowledge search is not available for this session."))
    suspend fun readOutcomeKnowledge(outcomeId: String, reference: com.outcomego.mobile.core.OutcomeKnowledgeReference): Result<com.outcomego.mobile.core.OutcomeKnowledgeDocument> =
        Result.failure(UnsupportedOperationException("Knowledge read is not available for this session."))
    suspend fun submitRichAction(messageId: String, actionId: String, values: Map<String, String> = emptyMap()): Result<Unit>
    suspend fun uploadAttachment(uri: String): Result<Attachment>
    suspend fun downloadAttachment(attachmentId: String): Result<String>
    suspend fun saveAttachment(attachmentId: String): Result<String>
    suspend fun forwardAttachment(attachmentId: String, destinationId: String): Result<Unit>
    suspend fun mutateReaction(messageId: String, emoji: String): Result<List<Reaction>>
    suspend fun mutateMessageAction(messageId: String, action: MessageAction): Result<Unit>
    suspend fun listRoutines(ownerId: String): Result<List<Routine>>
    suspend fun saveRoutine(ownerId: String, routine: Routine): Result<Routine>
    suspend fun setRoutineEnabled(routineId: String, enabled: Boolean, expectedRevision: Int): Result<Routine>
    suspend fun runRoutine(routineId: String): Result<Unit>
    suspend fun deleteRoutine(routineId: String, expectedRevision: Int): Result<Unit>
    suspend fun loadAccountMemory(): Result<AccountMemoryState>
    suspend fun loadSettings(): Result<AppSettings>
    suspend fun clearMemory(): Result<Unit>
    suspend fun resetLocalData(): Result<Unit>
    suspend fun signOut(): Result<Unit>
    suspend fun saveSettings(settings: AppSettings): Result<AppSettings>
    suspend fun listProviderConnections(): Result<List<ProviderConnection>>
    suspend fun loadServerInferenceSettings(providerId: String? = null): Result<ServerInferenceCatalog>
    suspend fun saveProvider(provider: ProviderConnection, apiKey: String? = null): Result<ProviderConnection>
    suspend fun disconnectProvider(providerId: String): Result<Unit>
    suspend fun loadProviderPresets(): Result<List<ProviderPreset>>
    /** Adds an endpoint and proves its key; a key the provider turns down leaves nothing behind. Resolves to the new provider's id. */
    suspend fun addProvider(preset: ProviderPreset?, name: String, baseUrl: String, protocol: ProviderProtocol, apiKey: String?): Result<String>
    suspend fun removeProvider(providerId: String): Result<Unit>
    suspend fun testInferenceModel(): Result<InferenceTestResult> =
        Result.failure(UnsupportedOperationException("Model test is not available for this session."))
    suspend fun loadWebProviders(): Result<WebProvidersState>
    suspend fun saveWebProvider(tool: String, providerId: String, apiKey: String?, selected: Boolean): Result<WebProvidersState>
    suspend fun checkWebProvider(tool: String, providerId: String): Result<WebProviderCheck>
    suspend fun loadImageGeneration(catalog: Boolean = true): Result<ImageGenerationSettings?>
    suspend fun saveImageGeneration(settings: ImageGenerationSettings): Result<ImageGenerationSettings>
    suspend fun testImageGeneration(model: ImageModelRef, mode: ImageTestMode): Result<ImageTestResult>
    suspend fun loadVoiceSettings(): Result<VoiceSettings>
    suspend fun saveVoiceSettings(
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
    ): Result<VoiceSettings>
    suspend fun checkVoice(stage: String, preview: Boolean = false): Result<VoiceCheckOutcome> =
        Result.failure(UnsupportedOperationException("Voice endpoint check is not available for this session."))
    suspend fun getVoiceLocalModels(): Result<com.outcomego.mobile.core.VoiceLocalModelsView?> =
        Result.success(null)
    suspend fun voiceLocalModelAction(modelId: String, action: String): Result<JsonObject> =
        Result.failure(UnsupportedOperationException("Local voice model actions are not available for this session."))
    suspend fun listPlugins(): Result<List<Plugin>>
    suspend fun installPlugin(pluginId: String): Result<Plugin>
    suspend fun updatePlugin(pluginId: String): Result<Plugin>
    suspend fun rollbackPlugin(pluginId: String): Result<Plugin>
    suspend fun authorizePlugin(pluginId: String): Result<Plugin>
    suspend fun cancelPluginAuthorization(pluginId: String, state: String, redirectUrl: String? = null): Result<Unit>
    suspend fun completePluginAuthorization(pluginId: String, callbackUrl: String): Result<Unit>
    suspend fun testPluginTool(pluginId: String, toolName: String, input: String): Result<String>
    suspend fun configurePlugin(pluginId: String, configuration: JsonObject): Result<Plugin>
    suspend fun loadChannelLibrary(channelId: String, before: String? = null): Result<ChannelLibraryPage>
    /** Null when the server has no calendar subscriptions at all (older server): the settings entry stays hidden. */
    suspend fun loadCalendarSettings(): Result<CalendarSettingsState?> =
        Result.failure(UnsupportedOperationException("Calendar settings are not available for this session."))
    suspend fun createCalendarSubscription(input: NewCalendarSubscription): Result<CreatedCalendarSubscription> =
        Result.failure(UnsupportedOperationException("Calendar settings are not available for this session."))
    suspend fun rotateCalendarSubscription(id: String): Result<CreatedCalendarSubscription> =
        Result.failure(UnsupportedOperationException("Calendar settings are not available for this session."))
    suspend fun revokeCalendarSubscription(id: String): Result<Unit> =
        Result.failure(UnsupportedOperationException("Calendar settings are not available for this session."))
    suspend fun createCalendarSyncAccount(input: NewCalendarSyncAccount): Result<CreatedCalendarSyncAccount> =
        Result.failure(UnsupportedOperationException("Calendar sync accounts are not available for this session."))
    suspend fun setCalendarSyncAccountWritable(id: String, writable: Boolean): Result<CalendarSyncAccount> =
        Result.failure(UnsupportedOperationException("Calendar sync accounts are not available for this session."))
    suspend fun rotateCalendarSyncAccount(id: String): Result<CreatedCalendarSyncAccount> =
        Result.failure(UnsupportedOperationException("Calendar sync accounts are not available for this session."))
    suspend fun revokeCalendarSyncAccount(id: String): Result<Unit> =
        Result.failure(UnsupportedOperationException("Calendar sync accounts are not available for this session."))
    suspend fun loadServerRelease(): Result<com.outcomego.platform.ServerRelease> =
        Result.failure(UnsupportedOperationException("Server version check is not available for this session."))
    suspend fun loadServerUpdateStatus(): Result<com.outcomego.platform.ServerUpdateStatus> =
        Result.failure(UnsupportedOperationException("Server updates are not available for this session."))
    suspend fun loadBusyBots(): Result<List<com.outcomego.platform.BusyBot>> =
        Result.failure(UnsupportedOperationException("Busy bot checks are not available for this session."))
    suspend fun startServerUpdate(targetVersion: String): Result<com.outcomego.platform.ServerUpdateStatus> =
        Result.failure(UnsupportedOperationException("Server updates are not available for this session."))
    suspend fun setServerUpdateChannel(channel: String): Result<String> =
        Result.failure(UnsupportedOperationException("Server update channel changes are not available for this session."))
    suspend fun stopBot(botId: String): Result<Unit> =
        Result.failure(UnsupportedOperationException("Stopping bots is not available for this session."))
    /** Stops one generating run (and its subagents); queued runs behind it survive. */
    suspend fun cancelRun(runId: String): Result<StopOutcome> =
        Result.failure(UnsupportedOperationException("Stopping replies is not available for this session."))
    /**
     * Stops a group channel's current round. [expectedRunIds] are the runs
     * active when Stop was tapped; when none of them is in the current
     * round the server reports the request stale instead of stopping a
     * newer round.
     */
    suspend fun stopChannelRound(channelId: String, expectedRunIds: List<String>): Result<StopOutcome> =
        Result.failure(UnsupportedOperationException("Stopping replies is not available for this session."))
    suspend fun loadEnterpriseTokenUsage(fallbackSpaceId: String = ""): Result<com.outcomego.mobile.core.PersonalEnterpriseTokenUsageView> =
        Result.failure(UnsupportedOperationException("Enterprise token usage is not available for this session."))
    suspend fun loadPersonalTokenUsageDetails(
        period: com.outcomego.mobile.core.PersonalUsagePeriod = com.outcomego.mobile.core.PersonalUsagePeriod.LAST_30_DAYS,
        tzOffsetMinutes: Int = 0,
    ): Result<com.outcomego.mobile.core.PersonalTokenUsageDetailsView> =
        Result.failure(UnsupportedOperationException("Personal token usage details are not available for this session."))
    suspend fun loadEnterpriseDirectory(query: String? = null): Result<List<com.outcomego.mobile.core.EnterpriseDirectoryEntry>> =
        Result.failure(UnsupportedOperationException("Enterprise directory is not available for this session."))
    suspend fun loadEnterpriseDelegations(): Result<List<com.outcomego.mobile.core.EnterpriseDelegationSummary>> =
        Result.failure(UnsupportedOperationException("Enterprise delegations are not available for this session."))
    suspend fun decideEnterpriseDelegation(
        delegationId: String,
        decision: com.outcomego.mobile.core.EnterpriseDelegationDecisionKind,
        narrowedResources: List<String> = emptyList(),
        reason: String = "",
    ): Result<com.outcomego.mobile.core.EnterpriseDelegationSummary> =
        Result.failure(UnsupportedOperationException("Enterprise delegation decisions are not available for this session."))
    suspend fun forwardEnterpriseDelegation(
        parent: com.outcomego.mobile.core.EnterpriseDelegationSummary,
        assigneeUserId: String,
        purpose: String,
        resources: List<String>,
    ): Result<com.outcomego.mobile.core.EnterpriseDelegationSummary> =
        Result.failure(UnsupportedOperationException("Enterprise delegation forwarding is not available for this session."))
    suspend fun decideEnterpriseDelegationAcceptance(
        delegationId: String,
        decision: String,
        expectedAcceptanceLockVersion: Int,
        reworkInstructions: String = "",
    ): Result<com.outcomego.mobile.core.EnterpriseDelegationSummary> =
        Result.failure(UnsupportedOperationException("Enterprise delegation acceptance is not available for this session."))
    suspend fun loadEnterpriseTemplateCatalog(): Result<List<com.outcomego.mobile.core.EnterpriseTemplateCatalogItem>> =
        Result.failure(UnsupportedOperationException("Enterprise templates are not available for this session."))
    suspend fun importEnterpriseBotTemplate(
        templateId: String,
        templateVersion: String,
    ): Result<String> =
        Result.failure(UnsupportedOperationException("Enterprise Bot template import is not available for this session."))
    suspend fun instantiateEnterpriseOutcomeTemplate(
        templateId: String,
        templateVersion: String,
        draft: com.outcomego.mobile.core.EnterpriseWorkflowReauthDraft,
    ): Result<String> =
        Result.failure(UnsupportedOperationException("Enterprise workflow instantiation is not available for this session."))
    suspend fun previewEnterpriseTemplateExport(
        sourceType: String,
        sourceId: String,
    ): Result<EnterpriseTemplateExportPreviewSummary> =
        Result.failure(UnsupportedOperationException("Enterprise template export is not available for this session."))
    /** Stops one generating run (and its subagents); queued runs behind it survive. */
    suspend fun cancelRun(runId: String): Result<StopOutcome> =
        Result.failure(UnsupportedOperationException("Stopping replies is not available for this session."))
    /**
     * Stops a group channel's current round. [expectedRunIds] are the runs
     * active when Stop was tapped; when none of them is in the current
     * round the server reports the request stale instead of stopping a
     * newer round.
     */
    suspend fun stopChannelRound(channelId: String, expectedRunIds: List<String>): Result<StopOutcome> =
        Result.failure(UnsupportedOperationException("Stopping replies is not available for this session."))
}

data class EnterpriseTemplateExportPreviewSummary(
    val canSubmit: Boolean,
    val strippedFields: List<String> = emptyList(),
    val blockers: List<String> = emptyList(),
    val warnings: List<String> = emptyList(),
)
