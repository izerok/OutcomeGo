package com.outcomego.features

import com.outcomego.mobile.core.OutcomeInboxItem
import com.outcomego.mobile.core.OutcomeSummary
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.serialization.Serializable
import java.time.Instant
import java.time.OffsetDateTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

/** Rows one overview section shows; the full lists stay one tap away in their own tabs. */
const val OVERVIEW_ROW_LIMIT = 5

/** Goal pages read for the overview; a longer list is counted as "99+" and left to the All tab. */
private const val OVERVIEW_GOAL_PAGES = 5

/** A to-do that needs the owner now, as `GET /api/needs-me` lists it. `attention` is decided by the server. */
@Serializable
data class TodoAttentionItem(
    val key: String,
    /** `overdue`, `today`, `follow_up` or `suggested`. */
    val attention: String,
    val urgency: String = "normal",
    val since: String,
    val outcome: MobileTodo,
)

/** A to-do that is about to need the owner, or a bot's one-off scheduled task (`auto_run`) in the same window. */
@Serializable
data class TodoUpcomingItem(
    val key: String,
    /** `prepare_now`, `due_soon`, `follow_up_soon`, `scheduled_soon` or `auto_run`. */
    val reason: String,
    /** The time that drives the notice: prepare, due, follow-up or scheduled time. */
    val targetAt: String,
    val urgency: String = "normal",
    val outcome: MobileTodo,
)

/**
 * A bot request waiting on the owner, from `GET /api/needs-me` `items`. [reason] was written by the bot, so it is
 * shown as plain text and labelled as the bot's.
 */
@Serializable
data class NeedsMeRequest(
    /** `request:<run id>`; the key the queue is deduplicated by. */
    val key: String,
    val botId: String = "",
    val title: String = "",
    /** `needs_owner`, `no_follow_up` or `check_not_fired`. Open-ended: a newer server's state still shows. */
    val state: String = "needs_owner",
    /** `exception` (nobody follows it up) or `blocked` (the owner's answer is what it waits for). */
    val zone: String = "blocked",
    val reason: String? = null,
    /** When the wait began. */
    val since: String = "",
    /** Where to read the conversation: `channel` or `conversation`. */
    val link: ActivityLink = ActivityLink(),
)

/**
 * A plugin session (DSH-WEB) that waits on the owner, from `GET /api/needs-me` `pluginWork`. The title and [reason]
 * come from the plugin, so they are shown as plain text and labelled with the plugin's name.
 */
@Serializable
data class PluginSessionAsk(
    /** `plugin_work:<id>`. */
    val key: String,
    /** `blocked`, `exception`, or `review` for a finished session the owner has not looked at. */
    val zone: String = "blocked",
    /** `waiting_owner`, `failed`, `interrupted` or `completed`. */
    val state: String = "waiting_owner",
    /** `question`, `permission` or `error`. */
    val attention: String? = null,
    val title: String = "",
    val agentType: String? = null,
    val digest: ActivityCardText? = null,
    val reason: String? = null,
    val since: String = "",
    val plugin: String = "",
    val account: String = "",
    val workspaceId: String = "",
    val workspaceName: String? = null,
    /** `bot` when a bot started the session, `external` when it was started outside OutcomeGo. */
    val origin: String = "external",
    val botId: String? = null,
    /** Sent back with the acknowledgement, so a session that changed meanwhile is not confirmed by mistake. */
    val revision: Int = 0,
)

/** Whether the plugin's session list is current, per plugin account. */
@Serializable
data class PluginSyncStatus(
    val plugin: String = "",
    val account: String = "",
    val syncedAt: String? = null,
    val stale: Boolean = false,
    /** False when the plugin only polls, so finished sessions and some changes are not seen. */
    val webhook: Boolean = true,
)

/** How many sessions a request or goal started, by state; the sessions themselves load when the owner opens them. */
@Serializable
data class FoldedSessions(
    val total: Int = 0,
    val working: Int = 0,
    val waitingOwner: Int = 0,
    val failed: Int = 0,
    val completed: Int = 0,
)

/** One plugin session in the activity lists, from `GET /api/activity` `pluginWork` or the folded-session call. */
@Serializable
data class PluginSession(
    val id: String,
    val plugin: String = "",
    val account: String = "",
    val workspaceId: String = "",
    val workspaceName: String? = null,
    val title: String = "",
    val agentType: String? = null,
    val digest: ActivityCardText? = null,
    val summary: String? = null,
    /** `working`, `waiting_owner`, `failed`, `interrupted`, `completed`, `ended`, `unknown` or `idle`. */
    val display: String = "unknown",
    val attention: String? = null,
    val origin: String = "external",
    val botId: String? = null,
    val lastActivityAt: String = "",
    val syncedAt: String? = null,
    /** True when the session is already on the owner's "needs me" list, so the activity lists do not repeat it. */
    val needsOwner: Boolean = false,
)

@Serializable
data class NeedsMeOverview(
    val todos: List<TodoAttentionItem> = emptyList(),
    val upcomingTodos: List<TodoUpcomingItem> = emptyList(),
    /** Bot requests waiting on the owner. */
    val items: List<NeedsMeRequest> = emptyList(),
    val pluginWork: List<PluginSessionAsk> = emptyList(),
    /** Null when the server did not send it, so the activity call's statuses can stand in. */
    val pluginWorkSync: List<PluginSyncStatus>? = null,
)

/** The sessions behind one folded-sessions line. */
@Serializable
data class FoldedSessionList(val items: List<PluginSession> = emptyList())

/** Which request or goal a folded-sessions line belongs to; the server takes exactly one of them. */
sealed interface FoldTarget {
    data class Request(val runId: String) : FoldTarget
    data class Goal(val outcomeId: String) : FoldTarget
}

/** Short wording of an unfinished goal, written by the inference model; bot-derived, so shown as plain text. */
@Serializable
data class ActivityCardText(val title: String = "", val brief: String = "")

@Serializable
data class ActivityLink(val type: String = "", val id: String = "")

/**
 * One piece of bot work from `GET /api/activity`: a request, routine, goal task, one-off task or group task. Only what
 * the overview shows is read. Its text was written by a bot, so it is shown as plain text.
 */
@Serializable
data class ActivityEntry(
    val id: String,
    val type: String = "",
    val botId: String = "",
    val title: String = "",
    /** Open-ended on purpose: a newer server's state still shows, as itself. */
    val state: String = "unknown",
    val reason: String? = null,
    val doing: String? = null,
    val lastActivityAt: String = "",
    /** True when the item is already on the owner's "needs me" list, so the activity lists do not repeat it. */
    val needsOwner: Boolean = false,
    val link: ActivityLink = ActivityLink(),
    val digest: ActivityCardText? = null,
    /** Plugin sessions a request started, when it started any. */
    val foldedWork: FoldedSessions? = null,
)

@Serializable
data class ActivityOverview(
    val items: List<ActivityEntry> = emptyList(),
    val outcomeDigests: Map<String, ActivityCardText> = emptyMap(),
    /** Plugin sessions no request or goal claims; the others are folded under their request or goal. */
    val pluginWork: List<PluginSession> = emptyList(),
    val pluginWorkSync: List<PluginSyncStatus>? = null,
    /** Sessions folded under a goal, keyed by goal id. */
    val outcomeFoldedWork: Map<String, FoldedSessions> = emptyMap(),
)

/** Everything the overview tab draws, read in one pass. */
data class OutcomeOverview(
    val goals: List<OutcomeSummary>,
    /** More goals exist than were read, so counts are lower bounds. */
    val goalsTruncated: Boolean,
    val steps: List<OutcomeInboxItem>,
    val todos: List<TodoAttentionItem>,
    val upcoming: List<TodoUpcomingItem>,
    /** Null when this server has no activity call: the bot-work lists are then left out, goals still show. */
    val activity: List<ActivityEntry>?,
    val digests: Map<String, ActivityCardText>,
    /** Bot requests waiting on the owner. */
    val requests: List<NeedsMeRequest> = emptyList(),
    /** Plugin sessions waiting on the owner. */
    val sessionAsks: List<PluginSessionAsk> = emptyList(),
    /** Plugin sessions for the in-progress and completed lists. Empty when [activity] is null. */
    val sessions: List<PluginSession> = emptyList(),
    /** Sync status for the notices above the owner's list. */
    val queueSync: List<PluginSyncStatus> = emptyList(),
    /** Sync status for the in-progress groups. */
    val activitySync: List<PluginSyncStatus> = emptyList(),
    val outcomeFolded: Map<String, FoldedSessions> = emptyMap(),
)

/**
 * Reads the overview. Goals are required: a failure there is the overview's failure. The pending steps, the to-do
 * queue and the bot activity each come from a call an older server may lack, so a miss only leaves that area empty.
 * [includeHistory] asks the activity call for finished work older than the recent window. Null means the server has
 * no Outcome API at all.
 */
suspend fun loadOutcomeOverview(gateway: FeatureGateway, includeHistory: Boolean = false): Result<OutcomeOverview?> = coroutineScope {
    val steps = async { gateway.pendingOutcomeSteps().getOrNull()?.items.orEmpty() }
    val needsMe = async { gateway.needsMeOverview().getOrNull() }
    val activity = async { gateway.outcomeActivity(includeHistory).getOrNull() }

    val goals = mutableListOf<OutcomeSummary>()
    var cursor: String? = null
    var truncated = false
    for (page in 1..OVERVIEW_GOAL_PAGES) {
        val result = gateway.listOutcomes(cursor = cursor)
        val next = result.getOrElse { return@coroutineScope Result.failure(it) }
            ?: return@coroutineScope Result.success(null)
        goals += next.items
        cursor = next.nextCursor
        if (cursor == null) break
        if (page == OVERVIEW_GOAL_PAGES) truncated = true
    }
    val asked = needsMe.await()
    val active = activity.await()
    Result.success(
        OutcomeOverview(
            goals = goals.distinctBy { it.id },
            goalsTruncated = truncated,
            steps = steps.await(),
            todos = asked?.todos.orEmpty(),
            upcoming = asked?.upcomingTodos.orEmpty(),
            activity = active?.items,
            digests = active?.outcomeDigests.orEmpty(),
            requests = asked?.items.orEmpty(),
            sessionAsks = asked?.pluginWork.orEmpty(),
            sessions = active?.pluginWork.orEmpty(),
            queueSync = asked?.pluginWorkSync ?: active?.pluginWorkSync.orEmpty(),
            activitySync = active?.pluginWorkSync.orEmpty(),
            outcomeFolded = active?.outcomeFoldedWork.orEmpty(),
        ),
    )
}

/** The owner's turn: something to approve, decide, do or accept. */
val OWNER_TURN_STATUSES: Set<String> =
    setOf("pending_approval", "decision_pending", "human_action_pending", "review_pending")

/** A goal a bot is planning or running. */
private val WORKING_GOAL_STATUSES: Set<String> = setOf("planning", "approved", "running")

/** A goal nobody moves forward until the owner looks. It always shows, even when no activity item covers it. */
private val STUCK_GOAL_STATUSES: Set<String> = setOf("paused", "failed")

/** What an owner-turn goal is, in the Inbox's own terms, so a goal with no Inbox step still reads the same. */
private val categoryForStatus: Map<String, String> = mapOf(
    "pending_approval" to "decision_pending",
    "decision_pending" to "decision_pending",
    "human_action_pending" to "human_action_pending",
    "review_pending" to "acceptance_pending",
)

/** One thing waiting on the owner. A goal appears once: a goal with an Inbox step is not repeated as a bare goal. */
sealed interface AttentionEntry {
    val key: String

    data class Step(val item: OutcomeInboxItem) : AttentionEntry {
        override val key: String get() = "step:${item.id}"
    }

    /** A goal waiting on the owner for which the server has no Inbox step. */
    data class Goal(val outcome: OutcomeSummary) : AttentionEntry {
        override val key: String get() = "goal:${outcome.id}"
        val category: String get() = categoryForStatus.getValue(outcome.status)
    }

    data class Todo(val item: TodoAttentionItem) : AttentionEntry {
        override val key: String get() = "todo:${item.outcome.id}"
    }

    /** A bot request that waits for the owner, or that nobody is following up. */
    data class Request(val item: NeedsMeRequest) : AttentionEntry {
        override val key: String get() = item.key
    }

    /** A plugin session (DSH-WEB) that asks something of the owner, or finished and awaits a look. */
    data class Session(val item: PluginSessionAsk) : AttentionEntry {
        override val key: String get() = item.key
    }
}

/**
 * The sentences the server writes itself for acceptance, human-action and completed Inbox items. They are fixed
 * English; the desktop translates them from its catalog, so the phone does the same. Decision items carry text
 * written for that decision and are never in this list.
 */
private val INBOX_FACTS_ZH: Map<String, String> = mapOf(
    "Results are ready for review." to "成果已可验收。",
    "Acceptance needs your review." to "需要你完成验收。",
    "Review the criteria on Desktop." to "请在桌面端核对验收条款。",
    "The next action requires a person." to "下一步需要人工处理。",
    "A manual action is pending." to "有一项人工操作待完成。",
    "Open the action card on Desktop." to "请在桌面端打开操作卡片。",
    "All required criteria have been accepted." to "所有必需验收条款已通过。",
    "No unresolved issue." to "无未解决的问题。",
    "View the accepted results." to "查看已验收的成果。",
)

/** Fixed server sentences read in Chinese on a Chinese UI; any other text is shown as the server wrote it. */
fun inboxFactText(text: String, chinese: Boolean): String = if (chinese) INBOX_FACTS_ZH[text] ?: text else text

/** True for the fixed sentences, which only restate the item's category and are not a problem worth a warning. */
fun isTemplateInboxFact(text: String): Boolean = text in INBOX_FACTS_ZH

private val ATTENTION_RANK = mapOf("overdue" to 0, "today" to 1, "follow_up" to 1, "suggested" to 2)
private val URGENCY_RANK = mapOf("high" to 0, "normal" to 1, "low" to 2)

private val todoAttentionOrder: Comparator<TodoAttentionItem> =
    compareBy<TodoAttentionItem>({ ATTENTION_RANK[it.attention] ?: 3 }, { URGENCY_RANK[it.urgency] ?: 1 }, { it.since }, { it.key })

private val ZONE_RANK = mapOf("exception" to 0, "blocked" to 1, "review" to 2)

/** A zone a newer server adds is read as "blocked": the owner still sees it, among the things that wait on them. */
private fun zoneOf(zone: String): String = if (zone in ZONE_RANK) zone else "blocked"

/** A request or session on the owner's list, with what decides its place. */
private data class Asked(val entry: AttentionEntry, val zone: String, val since: String)

/**
 * The owner's list, in the order the desktop dashboard uses (`needsMeQueue`), so both clients agree on "first":
 * overdue to-dos; requests and sessions nobody is following up (the exception zone); then the Inbox steps, the goals
 * waiting without a step, and the requests and sessions that wait for an answer, merged by how long each has waited;
 * then the other to-dos; and last the finished sessions to look at. Goals and steps keep the server's order unless a
 * session joins the merge, because then every entry is ordered by its wait.
 */
fun buildAttentionQueue(
    steps: List<OutcomeInboxItem>,
    goals: List<OutcomeSummary>,
    todos: List<TodoAttentionItem>,
    requests: List<NeedsMeRequest> = emptyList(),
    sessions: List<PluginSessionAsk> = emptyList(),
): List<AttentionEntry> {
    val covered = steps.mapTo(HashSet()) { it.outcomeId }
    val stepEntries = steps.distinctBy { it.id }.map(AttentionEntry::Step)
    val goalEntries = goals
        .filter { it.id !in covered && it.status in OWNER_TURN_STATUSES }
        .sortedBy { it.updatedAt }
        .map(AttentionEntry::Goal)
    val todoEntries = todos.distinctBy { it.outcome.id }.sortedWith(todoAttentionOrder).map(AttentionEntry::Todo)

    val asked = (
        requests.map { Asked(AttentionEntry.Request(it), zoneOf(it.zone), it.since) } +
            sessions.map { Asked(AttentionEntry.Session(it), zoneOf(it.zone), it.since) }
        )
        .distinctBy { it.entry.key }
        .sortedWith(compareBy<Asked>({ ZONE_RANK.getValue(it.zone) }, { it.since }, { it.entry.key }))
    val exceptions = asked.filter { it.zone == "exception" }.map { it.entry }
    val blocked = asked.filter { it.zone == "blocked" }
    // Only a finished session is ever in the review zone; a request there has nowhere to show.
    val reviews = asked.filter { it.zone == "review" && it.entry is AttentionEntry.Session }.map { it.entry }

    fun since(entry: AttentionEntry): String = when (entry) {
        is AttentionEntry.Step -> entry.item.availableAt
        is AttentionEntry.Goal -> entry.outcome.updatedAt
        else -> ""
    }
    val owned = (stepEntries + goalEntries).let { list ->
        if (blocked.any { it.entry is AttentionEntry.Session }) list.sortedBy(::since) else list
    }
    val merged = ArrayList<AttentionEntry>(owned.size + blocked.size)
    var a = 0
    var b = 0
    while (a < owned.size || b < blocked.size) {
        if (b >= blocked.size || (a < owned.size && since(owned[a]) <= blocked[b].since)) merged += owned[a++]
        else merged += blocked[b++].entry
    }
    return buildList {
        addAll(todoEntries.filter { it.item.attention == "overdue" })
        addAll(exceptions)
        addAll(merged)
        addAll(todoEntries.filter { it.item.attention != "overdue" })
        addAll(reviews)
    }
}

/** Goals already on the owner's list; they never repeat in the bot lanes or the in-progress count. */
private fun listedGoalIds(queue: List<AttentionEntry>): Set<String> = queue.mapNotNullTo(HashSet()) { entry ->
    when (entry) {
        is AttentionEntry.Step -> entry.item.outcomeId
        is AttentionEntry.Goal -> entry.outcome.id
        is AttentionEntry.Todo, is AttentionEntry.Request, is AttentionEntry.Session -> null
    }
}

/**
 * The sections of the overview, in tab order. They are equal in rank: the owner's own list sits beside the bots'
 * work, not above it.
 */
enum class OverviewSection { NeedsMe, InProgress, Upcoming, Completed }

/** "Completed" comes from the activity call; "NeedsMe" is hidden when its count is 0. */
fun overviewSections(hasActivity: Boolean, hasNeedsMe: Boolean = true): List<OverviewSection> =
    buildList {
        if (hasNeedsMe) add(OverviewSection.NeedsMe)
        add(OverviewSection.InProgress)
        add(OverviewSection.Upcoming)
        if (hasActivity) add(OverviewSection.Completed)
    }

/** Keeps the selected section when it is visible, otherwise falls back to the first visible section. */
fun resolveOverviewSection(
    selected: OverviewSection,
    sections: List<OverviewSection>,
): OverviewSection = if (selected in sections) selected else sections.first()

/**
 * One line of bot work in the in-progress and recently-completed lists, whether it came from an activity item or
 * from a goal. [outcomeId] is set when the row can open a goal; other work (requests, routines) is shown as text.
 */
data class ActivityRow(
    val key: String,
    val botId: String?,
    val title: String,
    val state: String,
    val brief: String,
    val lastActivityAt: String,
    val outcomeId: String?,
    /** The conversation a request, routine or group task is read in; null when the work has none. */
    val conversationId: String? = null,
    /** The plugin sessions this row started, shown as a line the owner can open. */
    val fold: SessionFold? = null,
)

/** The sessions folded under one row: who they belong to and how many are in each state. */
data class SessionFold(val target: FoldTarget, val summary: FoldedSessions)

private val COMPLETED_STATES = setOf("completed", "accepted")

private fun isCompletedActivity(entry: ActivityEntry): Boolean = entry.state in COMPLETED_STATES

/** Link types that point at a conversation the app can open. */
private val CONVERSATION_LINK_TYPES = setOf("channel", "conversation")

private const val REQUEST_ID_PREFIX = "request:"

/** The conversation a link opens: a channel, or a conversation. Other links (goal, routine) have none. */
fun conversationOfLink(link: ActivityLink): String? = link.id.takeIf { link.type in CONVERSATION_LINK_TYPES && it.isNotBlank() }

/** The condensed wording when the server has it, otherwise the item's own text. */
private fun ActivityEntry.toRow() = ActivityRow(
    key = id,
    botId = botId.ifBlank { null },
    title = digest?.title?.takeIf { it.isNotBlank() } ?: title,
    state = state,
    brief = digest?.brief?.takeIf { it.isNotBlank() } ?: reason ?: doing ?: "",
    lastActivityAt = lastActivityAt,
    outcomeId = link.id.takeIf { link.type == "outcome" && it.isNotBlank() },
    conversationId = conversationOfLink(link),
    fold = foldedWork
        ?.takeIf { type == "request" && it.total > 0 && id.startsWith(REQUEST_ID_PREFIX) && id.length > REQUEST_ID_PREFIX.length }
        ?.let { SessionFold(FoldTarget.Request(id.removePrefix(REQUEST_ID_PREFIX)), it) },
)

/**
 * Puts the sessions a goal started under the first row that stands for that goal, once. A request already carries
 * its own; a goal's come from the activity call's per-goal summary.
 */
private fun attachGoalFolds(rows: List<ActivityRow>, folded: Map<String, FoldedSessions>): List<ActivityRow> {
    if (folded.isEmpty()) return rows
    val shown = HashSet<String>()
    return rows.map { row ->
        val id = row.outcomeId
        val summary = id?.let { folded[it] }
        if (row.fold != null || id == null || id in shown || summary == null || summary.total <= 0) row
        else {
            shown += id
            row.copy(fold = SessionFold(FoldTarget.Goal(id), summary))
        }
    }
}

/** Most recent first; ties broken by key so the order never flips between reads. */
private val byRecency: Comparator<ActivityRow> = compareByDescending<ActivityRow> { it.lastActivityAt }.thenBy { it.key }

/**
 * Bot work that is not finished, as one deduplicated list:
 * - activity items already on the owner's "needs me" list stay out, and so do finished ones;
 * - a goal a bot is planning or running is skipped when a live activity item already stands for it;
 * - a paused or failed goal always shows, so stalled work is never hidden;
 * - a goal already on the owner's list never repeats.
 */
fun mergeInProgress(
    activity: List<ActivityEntry>?,
    goals: List<OutcomeSummary>,
    queue: List<AttentionEntry>,
    digests: Map<String, ActivityCardText>,
    goalFolds: Map<String, FoldedSessions> = emptyMap(),
): List<ActivityRow> {
    val live = activity.orEmpty().filter { !it.needsOwner && !isCompletedActivity(it) }
    val listed = listedGoalIds(queue)
    val covered = live
        .filter { (it.type == "goal_task" || it.type == "scheduled_once") && it.link.type == "outcome" }
        .mapTo(HashSet()) { it.link.id }
    val fromGoals = goals
        .filter { goal ->
            goal.id !in listed && when (goal.status) {
                in WORKING_GOAL_STATUSES -> goal.id !in covered
                in STUCK_GOAL_STATUSES -> true
                else -> false
            }
        }
        .map { goal ->
            ActivityRow(
                key = "outcome:${goal.id}",
                botId = goal.botId,
                title = goal.title,
                state = goal.status,
                brief = digests[goal.id]?.brief.orEmpty(),
                lastActivityAt = goal.updatedAt,
                outcomeId = goal.id,
            )
        }
    return attachGoalFolds((live.map { it.toRow() } + fromGoals).sortedWith(byRecency), goalFolds)
}

/** Finished bot work for "Recently completed", most recent first. */
fun completedActivity(activity: List<ActivityEntry>?, goalFolds: Map<String, FoldedSessions> = emptyMap()): List<ActivityRow> =
    attachGoalFolds(
        activity.orEmpty().filter { !it.needsOwner && isCompletedActivity(it) }.map { it.toRow() }.sortedWith(byRecency),
        goalFolds,
    )

// ---------------------------------------------------------------------------
// Plugin sessions (DSH-WEB)
// ---------------------------------------------------------------------------

/** What the owner calls a plugin: its own name, upper-cased where the desktop does. */
fun pluginSourceName(plugin: String): String = if (plugin == "dsh-web") "DSH-WEB" else plugin

/** The workspace a session ran in, by name, or by id when the plugin sent no name. */
fun sessionWorkspace(workspaceName: String?, workspaceId: String): String =
    workspaceName?.trim().orEmpty().ifBlank { workspaceId }

private val FINISHED_SESSION_DISPLAYS = setOf("completed", "interrupted", "ended")

/** A session that is over, for "Recently completed"; every other display state is still in progress. */
fun isFinishedSession(session: PluginSession): Boolean = session.display in FINISHED_SESSION_DISPLAYS

/** Sessions for "In progress": not over, and not already on the owner's list. */
fun activeSessions(sessions: List<PluginSession>): List<PluginSession> =
    sessions.filter { !it.needsOwner && !isFinishedSession(it) }

/** Sessions for "Recently completed": over, and not already on the owner's list. */
fun finishedSessions(sessions: List<PluginSession>): List<PluginSession> =
    sessions.filter { !it.needsOwner && isFinishedSession(it) }

/**
 * The sessions of one plugin workspace. [stale] is set when the plugin's list is out of date, so the sessions' states
 * cannot be trusted; a stale account with no session still gets a group, to say so.
 */
data class SessionGroup(
    val key: String,
    val plugin: String,
    val account: String,
    val workspace: String?,
    val sessions: List<PluginSession>,
    val stale: PluginSyncStatus?,
)

/** One group per plugin workspace, in the order the sessions arrive (the server sends the latest first). */
fun sessionGroups(sessions: List<PluginSession>, statuses: List<PluginSyncStatus>): List<SessionGroup> {
    val stale = statuses.filter { it.stale }.associateBy { it.plugin to it.account }
    val grouped = sessions.filter { !it.needsOwner }.groupBy { Triple(it.plugin, it.account, it.workspaceId) }
    val groups = grouped.map { (id, list) ->
        SessionGroup(
            key = "${id.first}|${id.second}|${id.third}",
            plugin = id.first,
            account = id.second,
            workspace = sessionWorkspace(list.first().workspaceName, id.third),
            sessions = list,
            stale = stale[id.first to id.second],
        )
    }
    val represented = grouped.keys.mapTo(HashSet()) { it.first to it.second }
    val quiet = stale.filterKeys { it !in represented }.map { (id, status) ->
        SessionGroup("${id.first}|${id.second}", id.first, id.second, null, emptyList(), status)
    }
    return groups + quiet
}

/**
 * Keeps the first [limit] sessions across the groups, in order. A group left with none is dropped, but a group that
 * had none to begin with (a stale account) stays: it has nothing to cut and still has something to say.
 */
fun limitSessionGroups(groups: List<SessionGroup>, limit: Int): List<SessionGroup> {
    var left = limit
    return groups.mapNotNull { group ->
        when {
            group.sessions.isEmpty() -> group
            left <= 0 -> null
            else -> {
                val kept = group.sessions.take(left)
                left -= kept.size
                group.copy(sessions = kept)
            }
        }
    }
}

/** "Includes 3 DSH-WEB sessions: 1 working · 2 completed": what the folded-sessions line says before it is opened. */
fun foldedSummaryText(summary: FoldedSessions, chinese: Boolean): String {
    val parts = listOfNotNull(
        summary.working.takeIf { it > 0 }?.let { if (chinese) "$it 个进行中" else "$it working" },
        summary.waitingOwner.takeIf { it > 0 }?.let { if (chinese) "$it 个等待回答" else "$it waiting for an answer" },
        summary.failed.takeIf { it > 0 }?.let { if (chinese) "$it 个出错" else "$it failed" },
        summary.completed.takeIf { it > 0 }?.let { if (chinese) "$it 项已完成" else "$it completed" },
    )
    val head = if (chinese) "含 ${summary.total} 个 DSH-WEB 会话" else "Includes ${summary.total} DSH-WEB sessions"
    return if (parts.isEmpty()) head else head + (if (chinese) "：" else ": ") + parts.joinToString(" · ")
}

/** Plugins whose list is out of date, each name once. */
data class SessionNotices(val interrupted: List<String>)

fun sessionNotices(statuses: List<PluginSyncStatus>): SessionNotices = SessionNotices(
    interrupted = statuses.filter { it.stale }.map { pluginSourceName(it.plugin) }.distinct(),
)

private const val SESSION_KEY_PREFIX = "plugin_work:"

/** The id the acknowledge call takes, from a queue key; null when the key is not a session's. */
fun sessionIdOfKey(key: String): String? =
    key.takeIf { it.startsWith(SESSION_KEY_PREFIX) }?.removePrefix(SESSION_KEY_PREFIX)?.takeIf { it.isNotBlank() }

private val BLOCKED_STATES = setOf("blocked", "failed", "check_not_fired", "no_follow_up", "needs_owner")

/** Work held up by something other than time: it needs someone to act. */
fun isBlockedState(state: String): Boolean = state in BLOCKED_STATES

/** The rows of one bot. [blocked] counts every held-up row of the bot, including ones past the display limit. */
data class ActivityLane(val botId: String?, val rows: List<ActivityRow>, val blocked: Int)

/**
 * Groups rows by bot, the bot with the most recent row first. At most [limit] rows are kept across all lanes (the
 * most recent ones); a lane left with none is dropped.
 */
fun activityLanes(rows: List<ActivityRow>, limit: Int = Int.MAX_VALUE): List<ActivityLane> {
    val shown = rows.take(limit).mapTo(HashSet()) { it.key }
    return rows.groupBy { it.botId }
        .map { (botId, all) -> ActivityLane(botId, all.filter { it.key in shown }, all.count { isBlockedState(it.state) }) }
        .filter { it.rows.isNotEmpty() }
}

private val UPCOMING_RANK = mapOf("prepare_now" to 0, "due_soon" to 1, "follow_up_soon" to 2, "scheduled_soon" to 3, "auto_run" to 4)

/** Preparation that is due now first, then by the time that drives the notice. */
fun sortUpcoming(items: List<TodoUpcomingItem>): List<TodoUpcomingItem> =
    items.distinctBy { it.outcome.id }.sortedWith(
        compareBy<TodoUpcomingItem>(
            { if (it.reason == "prepare_now") 0 else 1 },
            { it.targetAt },
            { UPCOMING_RANK[it.reason] ?: 5 },
            { URGENCY_RANK[it.urgency] ?: 1 },
            { it.key },
        ),
    )

// ---------------------------------------------------------------------------
// Time wording
// ---------------------------------------------------------------------------

internal fun parseOverviewInstant(value: String?): Instant? {
    if (value.isNullOrBlank()) return null
    return runCatching { Instant.parse(value) }.recoverCatching { OffsetDateTime.parse(value).toInstant() }.getOrNull()
}

private val timeOfDay = DateTimeFormatter.ofPattern("HH:mm")

/**
 * A point in time as people say it: "Today 09:00", "Tomorrow 10:30", "12月09日 17:00", and with the year when it
 * is not this year. Judged by the device's clock and zone, like the to-do attention in [MobileTodo].
 */
fun overviewTimeLabel(value: String?, now: Instant, zone: ZoneId, chinese: Boolean): String? {
    val instant = parseOverviewInstant(value) ?: return null
    val at = instant.atZone(zone)
    val today = now.atZone(zone).toLocalDate()
    val clock = timeOfDay.format(at)
    return when (at.toLocalDate()) {
        today -> (if (chinese) "今天 " else "Today ") + clock
        today.plusDays(1) -> (if (chinese) "明天 " else "Tomorrow ") + clock
        else -> {
            val date = if (chinese) {
                // Locale.ROOT keeps the digits Latin whatever the phone's default locale is.
                if (at.year == today.year) "%d月%02d日".format(Locale.ROOT, at.monthValue, at.dayOfMonth)
                else "%d年%d月%02d日".format(Locale.ROOT, at.year, at.monthValue, at.dayOfMonth)
            } else {
                at.format(DateTimeFormatter.ofPattern(if (at.year == today.year) "MMM d" else "MMM d, yyyy", Locale.ENGLISH))
            }
            "$date $clock"
        }
    }
}

/** How long something has waited: "Just arrived", "5m", "3h" or "7d". Null when the time cannot be read. */
fun overviewWaiting(since: String?, now: Instant): OverviewWaiting? {
    val start = parseOverviewInstant(since) ?: return null
    val minutes = ((now.toEpochMilli() - start.toEpochMilli()) / 60_000).coerceAtLeast(0)
    return OverviewWaiting(minutes)
}

/** Waiting longer than a day is worth a colored hint. */
const val OVERVIEW_STALE_AFTER_MINUTES = 24 * 60L

@JvmInline
value class OverviewWaiting(val minutes: Long) {
    val stale: Boolean get() = minutes >= OVERVIEW_STALE_AFTER_MINUTES

    fun label(chinese: Boolean): String = when {
        minutes < 1 -> if (chinese) "刚刚到达" else "Just arrived"
        minutes < 60 -> if (chinese) "已等待 ${minutes} 分钟" else "Waiting ${minutes}m"
        minutes < 24 * 60 -> if (chinese) "已等待 ${minutes / 60} 小时" else "Waiting ${minutes / 60}h"
        else -> if (chinese) "已等待 ${minutes / (24 * 60)} 天" else "Waiting ${minutes / (24 * 60)}d"
    }
}

/**
 * Counts above 99 read "99+". When [lowerBound] is set the overview read only part of the goals, so the number is
 * a floor and says so ("12+").
 */
fun overviewCount(count: Int, lowerBound: Boolean = false): String = when {
    count > 99 -> "99+"
    lowerBound -> "$count+"
    else -> count.toString()
}
