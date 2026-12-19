package com.outcomego.android.data

import com.outcomego.features.Attachment
import com.outcomego.features.InferenceFallbackInfo
import com.outcomego.features.InferenceModelSelection
import com.outcomego.features.Reaction
import com.outcomego.features.RichMessage
import com.outcomego.mobile.core.EnterpriseCompatibilityRequirement
import com.outcomego.mobile.core.EnterpriseCompatibilityResult
import com.outcomego.mobile.core.EnterpriseConnectionState
import com.outcomego.mobile.core.EnterprisePolicyState
import com.outcomego.mobile.core.ServerKind
import com.outcomego.mobile.core.SpaceDescriptor
import com.outcomego.mobile.core.SpaceKind
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.Serializable
import java.time.Duration
import java.time.Instant
import java.util.UUID

data class Conversation(
    val id: String,
    val title: String,
    val subtitle: String,
    val unread: Int = 0,
    val avatarColor: String = "",
    /** Kept for source compatibility with older directory fixtures. */
    val avatarUrl: String? = null,
    val botId: String? = null,
    val isBot: Boolean = false,
    val isGroup: Boolean = false,
    val memberBotIds: List<String> = emptyList(),
    val notificationsEnabled: Boolean = true,
    val botIcon: String = "",
    val botInstructions: String = "",
    val botVoice: String = "",
    val botTitle: String = "",
    val hasAvatar: Boolean = false,
    val updatedLabel: String? = null,
    /** One-line preview of the newest message, shown in the conversation list. */
    val latestPreview: String? = null,
    /** ISO timestamp of the channel's newest activity, used for ordering and labels. */
    val updatedAt: String? = null,
    /** Local cache path for the server-provided avatar image, when configured. */
    val avatarPath: String? = null,
    /** True while a run or async task is executing in this channel (the desktop's green dot). */
    val working: Boolean = false,
    val notificationsMuted: Boolean = false,
    val imageGenerationEnabled: Boolean? = null,
    val botModel: InferenceModelSelection? = null,
    val botEffectiveModel: InferenceModelSelection? = null,
    val botInferenceFallback: InferenceFallbackInfo? = null,
    val notificationState: ConversationNotificationState? = null,
) {
    /** Text shown under the title: the latest message, else the bot/channel description. */
    val preview: String?
        get() = latestPreview?.takeIf { it.isNotBlank() } ?: subtitle.takeIf { it.isNotBlank() }

    /** True when the server or local cache indicates a custom uploaded/installed avatar image. */
    val hasCustomAvatar: Boolean
        get() = hasAvatar || !avatarPath.isNullOrBlank()
}

data class ConversationNotificationState(
    val cursor: Long,
    val latestAlert: ConversationAlert?,
)

data class ConversationAlert(
    val sequence: Long,
    val title: String,
    val body: String,
)

/** What a bot is doing in a channel right now; drives the "typing" indicator in the chat. */
enum class ChannelActivity {
    Thinking, Typing, ReadingFile, SearchingWeb, ReadingWeb, DraftingFile, RunningCommands,
    WaitingOnCommand, OnComputer, MessagingAssistant, WaitingOnBot, GeneratingImage,
    OrganizingContext, Working, Background,
}

/** The open channel's activity plus its queued/running runs, from one client-state read. */
data class ChannelRunState(
    val activity: ChannelActivity? = null,
    val activeRuns: List<com.outcomego.features.ChannelRun> = emptyList(),
)

data class SearchResult(
    val id: String,
    val kind: String,
    val title: String,
    val subtitle: String,
    val channelId: String? = null,
    val messageId: String? = null,
    val botId: String? = null,
    val url: String? = null,
    val createdAt: String? = null,
)

/** A user-created sidebar group ("section") that conversations can be filed into. */
data class SidebarSection(
    val id: String,
    val name: String,
    val collapsed: Boolean = false,
)

/**
 * Mirrors the cross-client sidebar preferences: which conversations are pinned to the
 * top, which are manually unread, and how the rest are grouped and ordered.
 */
/** Server-assigned version of the pins and sections; the server only accepts edits based on its latest. */
data class SidebarVersion(
    val revision: Long = 0L,
    /** UTC ISO-8601 with fixed millisecond precision, so plain string comparison orders it. */
    val updatedAt: String = INITIAL_SIDEBAR_UPDATED_AT,
) {
    /** True when this version is not behind [other] in either revision or timestamp. */
    fun isAtLeast(other: SidebarVersion): Boolean =
        revision >= other.revision && updatedAt >= other.updatedAt
}

const val INITIAL_SIDEBAR_UPDATED_AT = "1970-01-01T00:00:00.000Z"

/** The server rejected a sidebar edit because another client saved first; [current] is its layout. */
class SidebarLayoutConflictException(val current: SidebarPreferences) :
    Exception("The sidebar layout changed on another device.")

data class SidebarPreferences(
    val pinnedIds: List<String> = emptyList(),
    val unreadIds: List<String> = emptyList(),
    val unassignedCollapsed: Boolean = false,
    val sections: List<SidebarSection> = emptyList(),
    val sectionByChannel: Map<String, String> = emptyMap(),
    val channelOrderByGroup: Map<String, List<String>> = emptyMap(),
    /** The server version this copy was last confirmed against. */
    val version: SidebarVersion = SidebarVersion(),
) {
    fun isPinned(conversationId: String): Boolean = pinnedIds.contains(conversationId)

    fun isUnread(conversationId: String): Boolean = unreadIds.contains(conversationId)

    fun sectionIdFor(conversationId: String): String? = sectionByChannel[conversationId]

    fun togglePin(conversationId: String): SidebarPreferences =
        if (pinnedIds.contains(conversationId)) {
            copy(pinnedIds = pinnedIds - conversationId)
        } else {
            copy(pinnedIds = pinnedIds + conversationId)
        }

    fun moveToSection(conversationId: String, sectionId: String?): SidebarPreferences =
        copy(
            sectionByChannel = if (sectionId.isNullOrBlank()) {
                sectionByChannel - conversationId
            } else {
                sectionByChannel + (conversationId to sectionId)
            },
        )

    fun toggleSection(sectionId: String?): SidebarPreferences =
        if (sectionId.isNullOrBlank()) {
            copy(unassignedCollapsed = !unassignedCollapsed)
        } else {
            copy(
                sections = sections.map {
                    if (it.id == sectionId) it.copy(collapsed = !it.collapsed) else it
                },
            )
        }

    fun renameSection(sectionId: String, name: String): SidebarPreferences =
        copy(sections = sections.map { if (it.id == sectionId) it.copy(name = name.trim()) else it })

    /** Takes the server-persisted layout and version from [remote]; unread and ordering stay local. */
    fun withServerLayout(remote: SidebarPreferences): SidebarPreferences = copy(
        pinnedIds = remote.pinnedIds,
        sections = remote.sections,
        sectionByChannel = remote.sectionByChannel,
        version = remote.version,
    )

    fun deleteSection(sectionId: String): SidebarPreferences =
        copy(
            sections = sections.filterNot { it.id == sectionId },
            sectionByChannel = sectionByChannel.filterValues { it != sectionId },
            channelOrderByGroup = channelOrderByGroup - sectionId,
            unassignedCollapsed = false,
        )
}

data class ReplyPreview(val runId: String, val clientId: String, val content: String)

data class ReplyPreviewSnapshot(val revision: String, val preview: ReplyPreview?)

data class ChatMessage(
    val id: String,
    val author: String,
    val body: String,
    val isMine: Boolean = false,
    val delivery: Delivery = Delivery.SENT,
    val clientId: String? = null,
    val sequence: String = "",
    val channelId: String = "",
    val sender: String = "",
    val senderBotId: String? = null,
    val sourceRunId: String? = null,
    val createdAt: String = "",
    /** The untouched server metadata is retained for forward-compatible renderers. */
    val metadata: JsonObject = JsonObject(emptyMap()),
    val richMessage: RichMessage? = null,
    val attachments: List<Attachment> = emptyList(),
    val reactions: List<Reaction> = emptyList(),
    val replyToMessageId: String? = null,
    val threadId: String? = null,
    val contextMessageId: String? = null,
) {
    /** Set for server timeline events that report a routine being created, changed or deleted. */
    val routineEvent: RoutineEvent?
        get() {
            if (metadata["type"].text() != "event") return null
            val event = metadata["event"] as? JsonObject ?: return null
            if (event["type"].text() != "automation-changed") return null
            val action = event["action"].text().orEmpty()
            val id = event["automationId"].text().orEmpty()
            val name = event["automationName"].text().orEmpty()
            if (action !in RoutineEvent.ACTIONS || id.isEmpty() || name.isEmpty()) return null
            return RoutineEvent(id, name, action)
        }

    /**
     * A goal notice the platform posted into a Bot conversation. It is not a Bot message: the Bot is
     * not woken and only sees it when the user quotes it in the main thread.
     */
    val outcomeUpdateCard: OutcomeUpdateCard?
        get() {
            if (sender != "system" || metadata["type"].text() != "outcome-card" || metadata["source"].text() != "outcome-update") return null
            val card = metadata["outcomeCard"] as? JsonObject ?: return null
            val outcomeId = card["outcomeId"].text().orEmpty()
            if (!OutcomeUpdateCard.UUID.matches(outcomeId)) return null
            return OutcomeUpdateCard(outcomeId, card["title"].text().orEmpty(), card["stage"].text().orEmpty())
        }

    /**
     * The card a Bot's goal tool saves while it works. Its body is an internal fallback label rather
     * than something the Bot said, so the conversation leaves it out.
     */
    val isGoalToolCard: Boolean
        get() = sender == "agent" && metadata["type"].text() == "outcome-card"

    val repeatsAttachmentFileNames: Boolean
        get() {
            if (attachments.isEmpty()) return false
            if (metadata["type"].text() == "attachment") return true
            val trimmed = body.trim()
            if (trimmed.isEmpty()) return true
            val names = attachments.map { it.name.trim() }.filter { it.isNotEmpty() }
            return trimmed in names || (names.size > 1 && (
                trimmed == names.joinToString(", ") ||
                trimmed == names.joinToString(",") ||
                trimmed == names.joinToString("\n")
            ))
        }

    /** A safe label for malformed or metadata-only messages. */
    val displayBody: String?
        get() = if (repeatsAttachmentFileNames) {
            null
        } else {
            body.ifBlank {
                routineEvent?.label
                    ?: (if (sender == "system" && (metadata["event"] as? JsonObject)?.get("type").text() == "identity-changed") "Identity updated" else null)
                    ?: if (richMessage == null && attachments.isEmpty() && metadata.isNotEmpty()) "Unsupported message content" else null
            }
        }
}

data class AgentExchange(
    val incoming: Boolean,
    val peerId: String?,
    val peerName: String?,
) {
    val peerKey: String?
        get() = peerId ?: peerName
}

/** A bot-to-bot message's direction and peer, projected from its mirrored metadata. */
val ChatMessage.agentExchange: AgentExchange?
    get() {
        val incoming = metadata["fromAgent"] as? JsonObject
        val outgoing = metadata["toAgent"] as? JsonObject
        val peer = incoming ?: outgoing ?: return null
        return AgentExchange(
            incoming = incoming != null,
            peerId = (peer["id"] as? JsonPrimitive)?.contentOrNull,
            peerName = (peer["name"] as? JsonPrimitive)?.contentOrNull,
        )
    }

/** One list row: an ordinary message, a bot exchange, or a run of realtime voice messages. */
sealed interface ChatRow {
    val key: String
    fun contains(messageId: String): Boolean

    data class Single(val message: ChatMessage) : ChatRow {
        override val key get() = message.id
        override fun contains(messageId: String) = message.id == messageId
    }

    data class Voice(val sessionId: String, val messages: List<ChatMessage>) : ChatRow {
        override val key get() = "voice:${messages.first().id}"
        override fun contains(messageId: String) = messages.any { it.id == messageId }
    }

    data class AgentExchange(
        val peerId: String?,
        val peerName: String?,
        val incoming: Boolean,
        val messages: List<ChatMessage>,
    ) : ChatRow {
        override val key get() = "agent-exchange:${messages.first().id}"
        override fun contains(messageId: String) = messages.any { it.id == messageId }
    }
}

/** The realtime voice session that produced this message, or null for ordinary messages. */
val ChatMessage.voiceSessionId: String?
    get() = (metadata["voice"] as? JsonObject)?.let { (it["sessionId"] as? JsonPrimitive)?.contentOrNull.orEmpty() }

private const val AGENT_EXCHANGE_IDLE_GAP_MS = 30 * 60 * 1_000L

private fun hasAgentExchangeIdleGap(previousCreatedAt: String, createdAt: String): Boolean {
    val previous = runCatching { Instant.parse(previousCreatedAt) }.getOrNull() ?: return false
    val current = runCatching { Instant.parse(createdAt) }.getOrNull() ?: return false
    return Duration.between(previous, current).toMillis() >= AGENT_EXCHANGE_IDLE_GAP_MS
}

/** Folds bot exchanges and realtime voice runs into compact list rows when requested. */
fun List<ChatMessage>.toChatRows(collapseAgentExchanges: Boolean = false): List<ChatRow> {
    val rows = mutableListOf<ChatRow>()
    for (message in this) {
        if (message.isGoalToolCard) continue
        val exchange = if (collapseAgentExchanges) message.agentExchange else null
        val sessionId = message.voiceSessionId
        val last = rows.lastOrNull()
        when {
            exchange != null -> {
                if (
                    last is ChatRow.AgentExchange &&
                    exchange.peerKey != null &&
                    (last.peerId ?: last.peerName) == exchange.peerKey &&
                    !hasAgentExchangeIdleGap(
                        last.messages.lastOrNull()?.createdAt.orEmpty(),
                        message.createdAt,
                    )
                ) {
                    rows[rows.lastIndex] = last.copy(messages = last.messages + message)
                } else {
                    rows += ChatRow.AgentExchange(
                        peerId = exchange.peerId,
                        peerName = exchange.peerName,
                        incoming = exchange.incoming,
                        messages = listOf(message),
                    )
                }
            }
            sessionId == null -> rows += ChatRow.Single(message)
            last is ChatRow.Voice && last.sessionId == sessionId ->
                rows[rows.lastIndex] = last.copy(messages = last.messages + message)
            else -> rows += ChatRow.Voice(sessionId, listOf(message))
        }
    }
    return rows
}

/** The saved [stage] is what was true when the notice was posted; the live Outcome status supersedes it. */
data class OutcomeUpdateCard(val outcomeId: String, val title: String, val stage: String) {
    companion object {
        val UUID = Regex("^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")

        /** Mirrors `outcomeCardStage` in the shared contracts. */
        fun stageForStatus(status: String): String = when (status) {
            "accepted", "cancelled", "failed" -> status
            "review_pending" -> "review"
            "approved" -> "ready"
            "planning" -> "generating"
            "decision_pending", "human_action_pending", "blocked", "paused" -> "attention"
            "draft", "pending_approval" -> "draft"
            "running" -> "running"
            else -> "attention"
        }
    }
}

/** A routine change reported inline in the conversation, shown as a single tappable line. */
data class RoutineEvent(val id: String, val name: String, val action: String) {
    val canOpen: Boolean get() = action != "deleted"
    val label: String
        get() = "${if (action == "created") "New" else action.replaceFirstChar(Char::uppercase)} routine “$name”"

    companion object {
        val ACTIONS = setOf("created", "updated", "enabled", "disabled", "deleted")
    }
}

private fun JsonElement?.text(): String? = (this as? JsonPrimitive)?.contentOrNull

enum class Delivery { SENDING, SENT, FAILED }

/**
 * The live sign-in. [accountName] is only a display label; [userId] is the
 * stable identity every account-scoped store keys on, so sign-in, restore and
 * switch must all fill it the same way. [username] is the login name, kept
 * for display and for prefilling re-authentication.
 */
data class MobileSession(
    val server: String,
    val accountName: String,
    val userId: String = accountName,
    val username: String = "",
    val spaceKind: String = SpaceKind.PERSONAL.wireValue,
    val enterpriseId: String? = null,
    val enterpriseName: String? = null,
    val ownershipId: String? = null,
    val policyState: String = EnterprisePolicyState.ACTIVE.wireValue,
    val grantedCapabilities: List<String> = emptyList(),
    val partitionHash: String = computeSessionPartitionHash(spaceKind, server, enterpriseId, userId),
    val connectionState: EnterpriseConnectionState = if (spaceKind == SpaceKind.ENTERPRISE.wireValue) {
        EnterpriseConnectionState.ENTERPRISE_ONLINE
    } else {
        EnterpriseConnectionState.SIGNED_OUT
    },
) {
    val isEnterprise: Boolean get() = spaceKind == SpaceKind.ENTERPRISE.wireValue
}

data class SavedSpacePartition(
    val partitionHash: String,
    val server: String,
    val userId: String,
    val spaceKind: String = SpaceKind.PERSONAL.wireValue,
    val enterpriseId: String? = null,
    val enterpriseName: String? = null,
    /** True when the saved sign-in expired: the entry is kept for prefilled re-login, without a token. */
    val needsSignIn: Boolean = false,
) {
    val isEnterprise: Boolean get() = spaceKind == SpaceKind.ENTERPRISE.wireValue
}


/** A saved server for one-tap switching; never carries the token. */
data class SavedServer(
    val accountKey: String,
    val server: String,
    /** Display label: the login username when known, otherwise empty (UI falls back to the host). */
    val accountName: String,
    val active: Boolean,
    val username: String = "",
    val userId: String = "",
    /** True when the entry is kept for re-login but its token was cleared (sign-out or 401). */
    val expired: Boolean = false,
)

/**
 * Canonical form of a server address for identity purposes: lowercase scheme
 * and host, default port dropped, no trailing slash, no userinfo/query/fragment.
 * The same server typed two ways must land on one saved entry and one scope.
 * Unparseable input is returned trimmed so validation can report it as-is.
 */
fun canonicalServerUrl(raw: String): String {
    val value = raw.trim()
    if (value.isEmpty()) return value
    val uri = runCatching { java.net.URI(value) }.getOrNull() ?: return value.trimEnd('/')
    val scheme = uri.scheme?.lowercase() ?: return value.trimEnd('/')
    val host = uri.host?.lowercase() ?: return value.trimEnd('/')
    val defaultPort = when (scheme) {
        "http" -> 80
        "https" -> 443
        else -> -1
    }
    val port = uri.port.takeIf { it > 0 && it != defaultPort }
    val path = uri.rawPath.orEmpty().trimEnd('/')
    return buildString {
        append(scheme).append("://")
        // IPv6 hosts come back from URI without brackets.
        if (':' in host) append('[').append(host).append(']') else append(host)
        port?.let { append(':').append(it) }
        append(path)
    }
}

/** Host part of a server address for display; falls back to the whole address. */
fun serverHostLabel(server: String): String =
    runCatching { java.net.URI(canonicalServerUrl(server)).host }.getOrNull()
        ?.takeIf(String::isNotBlank) ?: server

/**
 * The one account-scope format shared by drafts, outbox, search index, sync
 * cursor and the saved-session store: canonical server + stable user id.
 */
fun accountScopeKey(server: String, userId: String): String =
    "${canonicalServerUrl(server)}|$userId"

data class ServerValidation(
    val server: String,
    val authenticationRequired: Boolean,
    val serverKind: ServerKind = ServerKind.PERSONAL,
    val space: SpaceDescriptor? = null,
    val compatibility: EnterpriseCompatibilityRequirement? = null,
    val compatibilityResult: EnterpriseCompatibilityResult? = null,
    val connectToEnterprise: Boolean = false,
)

class EnterpriseSpaceMismatchException(
    val errorCode: String,
    override val message: String,
) : Exception(message)

class EnterpriseUpgradeBlockedException(
    val server: String,
    val enterpriseName: String?,
    val compatibility: EnterpriseCompatibilityResult,
    override val message: String,
) : Exception(message)

class EnterprisePausedOfflineException(
    val errorCode: String = "enterprise_policy_unverified",
    override val message: String,
) : Exception(message)

class EnterpriseSessionRevokedException(
    val server: String,
    val enterpriseName: String?,
    val errorCode: String = "enterprise_session_revoked",
    override val message: String,
) : Exception(message)

/**
 * The active saved sign-in is no longer accepted (or was already expired). The saved
 * entry is retained without its token so sign-in can be prefilled for the same space.
 */
class SessionExpiredException(
    val server: String,
    val userId: String,
    val spaceKind: String,
    val enterpriseName: String?,
    override val message: String,
) : Exception(message)

/** Outcome of verifying a saved space before switching to it. */
sealed interface SpaceSwitchValidation {
    data object Allowed : SpaceSwitchValidation
    data class Rejected(
        val message: String,
        /** True when the target entry was expired and kept for prefilled re-login. */
        val needsSignIn: Boolean = false,
    ) : SpaceSwitchValidation
}

sealed interface SessionRestoreResult {
    data object NoSession : SessionRestoreResult
    data class Restored(val session: MobileSession) : SessionRestoreResult
    /** Active entry kept for prefilled re-login after its sign-in expired. */
    data class SessionExpired(
        val server: String,
        val userId: String,
        val spaceKind: String,
        val enterpriseName: String?,
        val message: String,
    ) : SessionRestoreResult {
        val isEnterprise: Boolean get() = spaceKind == SpaceKind.ENTERPRISE.wireValue
    }
    /** A switch target failed pre-validation; the previous session was left untouched. */
    data class SwitchRejected(
        val server: String,
        val userId: String,
        val spaceKind: String,
        val enterpriseName: String?,
        val message: String,
        val needsSignIn: Boolean = false,
    ) : SessionRestoreResult
    data class EnterpriseRevoked(
        val server: String,
        val enterpriseName: String?,
        val message: String,
        val errorCode: String = "enterprise_session_revoked",
        val userId: String = "",
    ) : SessionRestoreResult
    data class EnterprisePausedOffline(
        val session: MobileSession,
        val message: String,
        val errorCode: String = "enterprise_policy_unverified",
    ) : SessionRestoreResult
    data class EnterpriseBlockedUpgrade(
        val server: String,
        val enterpriseName: String?,
        val compatibility: EnterpriseCompatibilityResult,
        val message: String,
    ) : SessionRestoreResult
}

interface ServerValidationApi {
    suspend fun validateServer(server: String): Result<ServerValidation>
    suspend fun validateServer(server: String, connectToEnterprise: Boolean): Result<ServerValidation> =
        validateServer(server)
}

data class OutgoingShare(val uri: String, val mimeType: String, val fileName: String)

@Serializable
data class MessageAttachment(
    val assetId: String,
    val fileName: String,
    val mimeType: String,
    val byteSize: Long,
    val kind: String,
)

@Serializable
data class PendingSend(
    val id: String,
    val channelId: String,
    val content: String,
    val attachments: List<MessageAttachment> = emptyList(),
    val failure: String? = null,
    /** Message this send replies to. Older persisted outbox entries decode with null. */
    val replyToMessageId: String? = null,
)

data class ChatHistoryPage(
    val messages: List<ChatMessage> = emptyList(),
    val threadContext: List<ChatMessage> = emptyList(),
    val threadContextTruncated: Boolean = false,
    val beforeSequence: String? = null,
    val afterSequence: String? = null,
    val hasMoreBefore: Boolean = false,
    val hasMoreAfter: Boolean = false,
    val revision: String = "",
) {
    fun boundedThreadContext(limit: Int = DEFAULT_CONTEXT_LIMIT): List<ChatMessage> =
        threadContext.take(limit.coerceAtLeast(0))

    fun mergeAroundAnchor(existing: List<ChatMessage>, limit: Int = DEFAULT_HISTORY_LIMIT): List<ChatMessage> =
        (existing + messages + threadContext)
            .distinctBy(ChatMessage::id)
            .sortedWith(messageSequenceComparator)
            .takeLast(limit.coerceAtLeast(1))

    companion object {
        const val DEFAULT_CONTEXT_LIMIT = 20
        const val DEFAULT_HISTORY_LIMIT = 200

        fun merge(existing: List<ChatMessage>, incoming: List<ChatMessage>): List<ChatMessage> =
            buildMap {
                existing.forEach { put(it.id, it) }
                incoming.forEach { put(it.id, it) }
            }.values
                .sortedWith(messageSequenceComparator)
                .takeLast(DEFAULT_HISTORY_LIMIT)
    }
}

private val messageSequenceComparator = Comparator<ChatMessage> { left, right ->
    val leftSequence = left.sequence.toBigIntegerOrNullCompat()
    val rightSequence = right.sequence.toBigIntegerOrNullCompat()
    when {
        leftSequence != null && rightSequence != null -> leftSequence.compareTo(rightSequence)
        leftSequence != null -> -1
        rightSequence != null -> 1
        else -> left.createdAt.compareTo(right.createdAt)
    }
}

private fun String.toBigIntegerOrNullCompat() =
    takeIf(String::isNotBlank)?.let { runCatching { java.math.BigInteger(it) }.getOrNull() }

interface MobileGateway {
    suspend fun restoreSession(): MobileSession? = null
    suspend fun restoreSessionState(): SessionRestoreResult =
        restoreSession()?.let(SessionRestoreResult::Restored) ?: SessionRestoreResult.NoSession
    suspend fun retryEnterpriseSession(): SessionRestoreResult = restoreSessionState()
    suspend fun signOut() = Unit
    suspend fun savedServers(): List<SavedServer> = emptyList()
    suspend fun switchServer(accountKey: String): Result<MobileSession> =
        Result.failure(UnsupportedOperationException("Server switching is unavailable"))
    suspend fun removeSavedServer(accountKey: String) = Unit
    suspend fun switchSpaceToSignIn() = Unit
    suspend fun listSavedSpaces(): List<SavedSpacePartition> = emptyList()
    /** Verifies the target space's saved sign-in without disturbing the current session. */
    suspend fun validatePartition(partitionHash: String): SpaceSwitchValidation =
        SpaceSwitchValidation.Allowed
    suspend fun switchToPartition(partitionHash: String): SessionRestoreResult = SessionRestoreResult.NoSession
    suspend fun signIn(server: String, username: String, credential: String): Result<MobileSession>
    suspend fun signIn(
        server: String,
        username: String,
        credential: String,
        connectToEnterprise: Boolean,
        inviteToken: String? = null,
    ): Result<MobileSession> = signIn(server, username, credential)
    suspend fun conversations(): List<Conversation>
    suspend fun hiddenConversations(): List<Conversation> = emptyList()
    suspend fun search(query: String, category: String = "all"): List<SearchResult> = emptyList()
    suspend fun history(conversationId: String): List<ChatMessage>
    suspend fun historyPage(conversationId: String): ChatHistoryPage = ChatHistoryPage(history(conversationId))
    suspend fun historyPage(
        conversationId: String,
        beforeSequence: String?,
        limit: Int = 60,
    ): ChatHistoryPage = historyPage(conversationId)
    suspend fun messageContext(messageId: String, before: Int = 20, after: Int = 20): ChatHistoryPage =
        throw UnsupportedOperationException("Message context is unavailable")
    suspend fun send(
        conversationId: String,
        text: String,
        clientId: String,
        attachments: List<MessageAttachment> = emptyList(),
        replyToMessageId: String? = null,
    ): Result<ChatMessage>
    suspend fun sendWithAttachments(
        conversationId: String,
        text: String,
        clientId: String,
        attachments: List<Attachment>,
    ): Result<ChatMessage> = send(conversationId, text, clientId)

    /** Server-stored pins, groups, and ordering used by the conversation list. */
    suspend fun sidebarPreferences(): SidebarPreferences = SidebarPreferences()

    /** Persists the sidebar preferences and returns the server's stored view. */
    suspend fun saveSidebarPreferences(preferences: SidebarPreferences): SidebarPreferences = preferences
}

/** UI adapter seam; replace with the shared mobile-core repository when available. */
class PreviewMobileGateway : MobileGateway {
    private val people = listOf(
        Conversation("bot-1", "Orbit", "Your planning partner", 2),
        Conversation("bot-2", "Moss", "Research and writing"),
        Conversation("channel-1", "Studio", "# product-design", 1),
    )

    override suspend fun signIn(server: String, username: String, credential: String): Result<MobileSession> {
        if (server.isBlank() || username.isBlank() || credential.isBlank()) {
            return Result.failure(IllegalArgumentException("Enter a server, username, and credential."))
        }
        return Result.success(
            MobileSession(server.trim(), username.trim(), userId = username.trim(), username = username.trim()),
        )
    }

    override suspend fun conversations() = people

    override suspend fun history(conversationId: String): List<ChatMessage> = listOf(
        ChatMessage("welcome", "Orbit", "Good morning. What are we making progress on today?"),
        ChatMessage("mine-1", "You", "Let's shape the first release plan.", isMine = true),
        ChatMessage("reply-1", "Orbit", "Great. I can help turn the goals into a clear sequence."),
    )

    override suspend fun send(
        conversationId: String,
        text: String,
        clientId: String,
        attachments: List<MessageAttachment>,
        replyToMessageId: String?,
    ) = Result.success(ChatMessage(clientId, "You", text, isMine = true, replyToMessageId = replyToMessageId))

    override suspend fun sidebarPreferences(): SidebarPreferences = SidebarPreferences()

    override suspend fun saveSidebarPreferences(preferences: SidebarPreferences): SidebarPreferences = preferences
}

fun newClientId(): String = UUID.randomUUID().toString()
