package com.outcomego.android.data

import java.time.Instant
import java.time.OffsetDateTime
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

/**
 * Bot activity panel projection, mirroring the server contract in
 * `packages/contracts/src/activity-panel.ts`. The server derives every status
 * and masks every text field before it leaves; this layer only parses
 * defensively and maps the explicit codes to presentation. Nothing here
 * infers state from titles, colours or row position, and no legacy state is
 * ever surfaced as a state of its own.
 */

enum class PanelStatus {
    WaitingApproval, Failed, Running, Verifying, Submitted, Idle, Done, Queued, Stopped,
}

/**
 * A task waits for one of two reasons: an approval object is anchored to it (the owner can approve it), or the
 * bot is blocked on the owner's input with nothing to approve. Only the first is an approval.
 */
internal fun panelTaskWaitsOnApproval(task: PanelTask): Boolean =
    task.status == PanelStatus.WaitingApproval && task.approvalId != null

/** A live task is stopped, not removed; every finished or waiting state can be removed from the panel. */
internal fun panelTaskDismissable(status: PanelStatus): Boolean = when (status) {
    PanelStatus.Running, PanelStatus.Verifying, PanelStatus.Queued -> false
    else -> true
}

internal fun panelStatusOf(value: String?, fallback: PanelStatus): PanelStatus = when (value) {
    "waiting_approval" -> PanelStatus.WaitingApproval
    "failed" -> PanelStatus.Failed
    "running" -> PanelStatus.Running
    "verifying" -> PanelStatus.Verifying
    "submitted" -> PanelStatus.Submitted
    "idle" -> PanelStatus.Idle
    "done" -> PanelStatus.Done
    "queued" -> PanelStatus.Queued
    "stopped" -> PanelStatus.Stopped
    // Unknown or legacy values fold into the caller's real-state fallback.
    else -> fallback
}

internal fun panelStatusPriority(status: PanelStatus): Int = when (status) {
    PanelStatus.WaitingApproval -> 0
    PanelStatus.Failed -> 1
    PanelStatus.Running, PanelStatus.Verifying -> 2
    PanelStatus.Queued, PanelStatus.Submitted -> 3
    else -> 4
}

data class PanelHeadlineParams(
    val pendingApprovals: Int,
    val waitingTasks: Int,
    val running: Int,
)

data class PanelBotSummary(
    val botId: String,
    val name: String,
    val headlineStatus: PanelStatus,
    val headlineText: String,
    val headlineParams: PanelHeadlineParams?,
    val sinceAt: String?,
    val pendingApprovals: Int,
    /** Null on older payloads that do not report it separately. */
    val waitingTasks: Int?,
    val runningCount: Int,
)

data class PanelScheduledTask(
    val id: String,
    val title: String,
    val scheduleText: String?,
    val nextRunAt: String?,
    val paused: Boolean,
    val lastResult: String?,
    val lastRunAt: String?,
    val lastDetail: String?,
)

data class PanelTask(
    val id: String,
    val botId: String,
    val title: String,
    val status: PanelStatus,
    val startedAt: String,
    val updatedAt: String,
    val detailLine: String?,
    val approvalId: String?,
    val outcomeId: String?,
    val waitingSince: String?,
)

data class PanelApproval(
    val id: String,
    val botId: String?,
    val kind: String,
    val title: String,
    val detail: String?,
    val createdAt: String,
    val expiresAt: String?,
    val taskId: String?,
    val instanceName: String?,
    val candidateCount: Int?,
    val networkMode: String?,
    val rulesSummary: String?,
    val contractSummary: String?,
    val recipient: String?,
    val subject: String?,
    /** Masked draft body preview; the full masked text the owner reviews. */
    val body: String?,
)

data class PanelGoal(
    val id: String,
    val title: String,
    val status: String?,
    val detailLine: String?,
    val updatedAt: String?,
    val shared: Boolean,
    val nextStep: String?,
)

data class PanelBotData(
    val summary: PanelBotSummary?,
    val scheduled: List<PanelScheduledTask>,
    val today: List<PanelTask>,
    val earlier: List<PanelTask>,
    val approvals: List<PanelApproval>,
    val goals: List<PanelGoal>,
    val waitingTasks: Int?,
    val generatedAt: String?,
    val truncated: Boolean,
)

data class PanelOp(
    val id: String,
    val kind: String,
    /** Server-templated action name; never command text. */
    val title: String,
    val detail: String?,
    val command: String?,
    val commandTruncated: Boolean,
    val output: String?,
    val outputTruncated: Boolean,
    val exitCode: Int?,
    val status: PanelStatus,
    /** Original internal tool name; detail area only, never the list row. */
    val toolName: String?,
    val repeatCount: Int?,
    val startedAt: String,
    val endedAt: String?,
    val approvalId: String?,
)

data class PanelTaskDetail(
    val task: PanelTask?,
    val ops: List<PanelOp>,
    val generatedAt: String?,
    val truncated: Boolean,
)

data class PanelApprovalDecision(
    val id: String,
    val kind: String,
    val status: String,
    val pending: Boolean,
    val idempotent: Boolean,
)

/* ------------------------------------------------------------------ */
/* Defensive parsing: a partial or older payload renders as an empty  */
/* state instead of crashing the panel.                               */
/* ------------------------------------------------------------------ */

private fun JsonObject.panelText(name: String): String? =
    this[name]?.let { runCatching { it.jsonPrimitive.contentOrNull }.getOrNull() }
        ?.takeIf(String::isNotEmpty)

private fun JsonObject.panelCount(name: String): Int =
    (this[name]?.let { runCatching { it.jsonPrimitive.intOrNull }.getOrNull() } ?: 0)
        .coerceAtLeast(0)

private fun JsonObject.panelCountOrNull(name: String): Int? {
    val element = this[name] ?: return null
    val number = runCatching { element.jsonPrimitive.intOrNull }.getOrNull()
    if (number != null) return number.coerceAtLeast(0)
    val array = element as? JsonArray
    return array?.size
}

private fun JsonObject.panelFlag(name: String): Boolean =
    this[name]?.let { runCatching { it.jsonPrimitive.contentOrNull }.getOrNull() } == "true"

private fun JsonObject.panelObject(name: String): JsonObject? =
    this[name]?.let { runCatching { it.jsonObject }.getOrNull() }

private fun <T> JsonObject.panelList(name: String, map: (JsonObject) -> T?): List<T> {
    val array = this[name] as? JsonArray ?: return emptyList()
    return array.mapNotNull { element ->
        runCatching { element.jsonObject }.getOrNull()?.let(map)
    }
}

private fun panelSummaryOf(entry: JsonObject?): PanelBotSummary? {
    entry ?: return null
    val botId = entry.panelText("botId") ?: return null
    val pendingApprovals = entry.panelCount("pendingApprovals")
    val waitingTasks = entry.panelCountOrNull("waitingTasks")
    val runningCount = entry.panelCount("runningCount")
    val params = entry.panelObject("headlineParams")?.let {
        PanelHeadlineParams(
            pendingApprovals = it.panelCount("pendingApprovals"),
            waitingTasks = it.panelCount("waitingTasks"),
            running = it.panelCount("running"),
        )
    }
    return PanelBotSummary(
        botId = botId,
        name = entry.panelText("name").orEmpty(),
        headlineStatus = panelStatusOf(
            entry.panelText("headlineStatus"),
            when {
                pendingApprovals > 0 || (waitingTasks ?: 0) > 0 -> PanelStatus.WaitingApproval
                runningCount > 0 -> PanelStatus.Running
                else -> PanelStatus.Idle
            },
        ),
        headlineText = entry.panelText("headlineText").orEmpty(),
        headlineParams = params,
        sinceAt = entry.panelText("sinceAt"),
        pendingApprovals = pendingApprovals,
        waitingTasks = waitingTasks,
        runningCount = runningCount,
    )
}

private fun panelTaskOf(entry: JsonObject): PanelTask? {
    val id = entry.panelText("id") ?: return null
    val approvalId = entry.panelText("approvalId")
    val rawStatus = entry.panelText("status")
    return PanelTask(
        id = id,
        botId = entry.panelText("botId").orEmpty(),
        title = entry.panelText("title").orEmpty(),
        status = panelStatusOf(
            rawStatus,
            when {
                approvalId != null -> PanelStatus.WaitingApproval
                rawStatus == "stuck" -> PanelStatus.Running
                else -> PanelStatus.Idle
            },
        ),
        startedAt = entry.panelText("startedAt").orEmpty(),
        updatedAt = entry.panelText("updatedAt") ?: entry.panelText("startedAt").orEmpty(),
        detailLine = entry.panelText("detailLine"),
        approvalId = approvalId,
        outcomeId = entry.panelText("outcomeId"),
        waitingSince = entry.panelText("waitingSince")
            ?: entry.panelText("sinceAt")
            ?: entry.panelText("waitingSinceAt")
            ?: entry.panelText("waitingStartedAt")
            ?: entry.panelText("blockedSince"),
    )
}

internal fun parsePanelBotData(payload: JsonObject): PanelBotData {
    val summary = panelSummaryOf(payload.panelObject("summary"))
    return PanelBotData(
        summary = summary,
        scheduled = payload.panelList("scheduled") { entry ->
            val id = entry.panelText("id") ?: return@panelList null
            PanelScheduledTask(
                id = id,
                title = entry.panelText("title") ?: entry.panelText("name").orEmpty(),
                scheduleText = entry.panelText("scheduleText"),
                nextRunAt = entry.panelText("nextRunAt"),
                paused = entry.panelFlag("paused"),
                lastResult = entry.panelText("lastResult") ?: entry.panelText("lastStatus"),
                lastRunAt = entry.panelText("lastRunAt"),
                lastDetail = entry.panelText("lastDetail"),
            )
        },
        today = payload.panelList("today", ::panelTaskOf),
        earlier = payload.panelList("earlier", ::panelTaskOf),
        approvals = payload.panelList("approvals") { entry ->
            val id = entry.panelText("id") ?: return@panelList null
            PanelApproval(
                id = id,
                botId = entry.panelText("botId"),
                kind = entry.panelText("kind").orEmpty(),
                title = entry.panelText("title").orEmpty(),
                detail = entry.panelText("detail"),
                createdAt = entry.panelText("createdAt").orEmpty(),
                expiresAt = entry.panelText("expiresAt"),
                taskId = entry.panelText("taskId"),
                instanceName = entry.panelText("instanceName"),
                candidateCount = entry.panelCountOrNull("candidateCount"),
                networkMode = entry.panelText("networkMode"),
                rulesSummary = entry.panelText("rulesSummary"),
                contractSummary = entry.panelText("contractSummary"),
                recipient = entry.panelText("recipient"),
                subject = entry.panelText("subject"),
                body = entry.panelText("body") ?: entry.panelText("bodyPreview"),
            )
        },
        goals = payload.panelList("goals") { entry ->
            val id = entry.panelText("id") ?: return@panelList null
            PanelGoal(
                id = id,
                title = entry.panelText("title").orEmpty(),
                status = entry.panelText("status"),
                detailLine = entry.panelText("detailLine"),
                updatedAt = entry.panelText("updatedAt"),
                shared = entry.panelFlag("shared"),
                nextStep = entry.panelText("nextStep"),
            )
        },
        waitingTasks = payload.panelCountOrNull("waitingTasks") ?: summary?.waitingTasks,
        generatedAt = payload.panelText("generatedAt"),
        truncated = payload.panelFlag("truncated"),
    )
}

internal fun parsePanelTaskDetail(payload: JsonObject): PanelTaskDetail = PanelTaskDetail(
    task = payload.panelObject("task")?.let(::panelTaskOf),
    ops = payload.panelList("ops") { entry ->
        val id = entry.panelText("id") ?: return@panelList null
        val rawStatus = entry.panelText("status")
        PanelOp(
            id = id,
            kind = entry.panelText("kind").orEmpty(),
            title = entry.panelText("title").orEmpty(),
            detail = entry.panelText("detail"),
            command = entry.panelText("command"),
            commandTruncated = entry.panelFlag("commandTruncated"),
            output = entry.panelText("output"),
            outputTruncated = entry.panelFlag("outputTruncated"),
            exitCode = entry["exitCode"]?.let {
                runCatching { it.jsonPrimitive.intOrNull }.getOrNull()
            },
            status = panelStatusOf(
                rawStatus,
                if (rawStatus == "stuck") PanelStatus.Failed else PanelStatus.Idle,
            ),
            toolName = entry.panelText("toolName"),
            repeatCount = entry.panelCountOrNull("repeatCount"),
            startedAt = entry.panelText("startedAt").orEmpty(),
            endedAt = entry.panelText("endedAt"),
            approvalId = entry.panelText("approvalId"),
        )
    },
    generatedAt = payload.panelText("generatedAt"),
    truncated = payload.panelFlag("truncated"),
)

internal fun parsePanelApprovalDecision(
    payload: JsonObject,
    approvalId: String,
): PanelApprovalDecision = PanelApprovalDecision(
    id = payload.panelText("id") ?: approvalId,
    kind = payload.panelText("kind").orEmpty(),
    status = payload.panelText("status").orEmpty(),
    pending = payload.panelFlag("pending"),
    idempotent = payload.panelFlag("idempotent"),
)

/* ------------------------------------------------------------------ */
/* Pure presentation logic                                            */
/* ------------------------------------------------------------------ */

/** Exceptions first, then live work, newest first inside each band. */
internal fun sortPanelTasks(tasks: List<PanelTask>): List<PanelTask> =
    tasks.sortedWith(
        compareBy<PanelTask> { panelStatusPriority(it.status) }
            .thenByDescending { panelEpochMillis(it.updatedAt.ifEmpty { it.startedAt }) ?: Long.MIN_VALUE },
    )

/**
 * The op a task detail should open on: waiting, then failed, then running,
 * then the last op that is not merely queued. -1 for an empty log.
 */
internal fun panelDefaultOpIndex(ops: List<PanelOp>): Int {
    if (ops.isEmpty()) return -1
    val bands = listOf(
        setOf(PanelStatus.WaitingApproval),
        setOf(PanelStatus.Failed),
        setOf(PanelStatus.Running, PanelStatus.Verifying),
    )
    for (band in bands) {
        val index = ops.indexOfFirst { it.status in band }
        if (index >= 0) return index
    }
    for (index in ops.indices.reversed()) {
        if (ops[index].status != PanelStatus.Queued) return index
    }
    return ops.lastIndex
}

internal fun panelEpochMillis(iso: String?): Long? {
    if (iso.isNullOrEmpty()) return null
    runCatching { Instant.parse(iso).toEpochMilli() }.getOrNull()?.let { return it }
    return runCatching { OffsetDateTime.parse(iso).toInstant().toEpochMilli() }.getOrNull()
}

/** Seconds between an ISO timestamp and [nowMs], clamped at zero. */
internal fun panelElapsedSeconds(sinceIso: String?, nowMs: Long): Long? {
    val since = panelEpochMillis(sinceIso) ?: return null
    return ((nowMs - since) / 1000).coerceAtLeast(0)
}

/** `26:04` under an hour, `1:02:03` beyond it. */
internal fun formatPanelElapsedClock(totalSeconds: Long): String {
    val seconds = totalSeconds.coerceAtLeast(0)
    val hours = seconds / 3600
    val minutes = (seconds % 3600) / 60
    val rest = seconds % 60
    fun pad(value: Long) = value.toString().padStart(2, '0')
    return if (hours > 0) "$hours:${pad(minutes)}:${pad(rest)}" else "$minutes:${pad(rest)}"
}

/** Coarse duration for list rows: `40m`, `2h 5m`, `3d`. */
internal fun formatPanelElapsedCoarse(totalSeconds: Long): String {
    val seconds = totalSeconds.coerceAtLeast(0)
    if (seconds < 60) return "${seconds}s"
    val minutes = seconds / 60
    if (minutes < 60) return "${minutes}m"
    val hours = minutes / 60
    if (hours < 24) return if (minutes % 60 != 0L) "${hours}h ${minutes % 60}m" else "${hours}h"
    return "${hours / 24}d"
}

/**
 * Tasks waiting on the owner with no approval object to decide. The server
 * reports them beside the actionable approvals; older payloads fold them
 * into the approval count, so fall back to the gap, then to the list itself.
 */
internal fun resolvePanelWaitingTasks(
    explicit: Int?,
    pendingApprovals: Int?,
    approvalCount: Int?,
    waitingTaskCount: Int,
): Int {
    if (explicit != null) return explicit.coerceAtLeast(0)
    val fromTasks = waitingTaskCount.coerceAtLeast(0)
    if (pendingApprovals != null && approvalCount != null) {
        return maxOf(0, pendingApprovals - approvalCount, fromTasks)
    }
    return fromTasks
}

/** Where a tap on the floating card lands: the queue only when it has entries. */
internal fun panelLandingIsApprovals(actionableApprovals: Int): Boolean = actionableApprovals > 0

/* Headline copy ---------------------------------------------------- */

enum class PanelHeadlineRest { None, FreeText, ToApprove, WaitingOnYou, TaskCount }

data class PanelHeadline(
    /** Waiting with nothing to approve reads "waiting for you", not "approve". */
    val waitingForYou: Boolean,
    val restKind: PanelHeadlineRest,
    val restText: String,
    val restCount: Int,
)

private val PANEL_HEADLINE_STATUS_WORDS = setOf(
    "等你批准", "卡住", "失败", "运行中", "排队中", "已提交", "已提交 · 等 review", "空闲",
    "Waiting for your approval", "Stuck", "Failed", "Running", "Queued", "Submitted",
    "Submitted · awaiting review", "Idle",
)

/**
 * The server headline already starts with its own status word; strip leading
 * segments that merely restate it (in either language, including the legacy
 * word an older server may still prefix) and collapse consecutive repeats.
 */
internal fun panelHeadlineRest(headlineText: String, label: String): String {
    val parts = headlineText.split("·").map(String::trim).filter(String::isNotEmpty)
        .toMutableList()
    while (parts.isNotEmpty() && (parts[0] == label || parts[0] in PANEL_HEADLINE_STATUS_WORDS)) {
        parts.removeAt(0)
    }
    return parts.filterIndexed { index, part -> index == 0 || part != parts[index - 1] }
        .joinToString(" · ")
}

internal fun panelHeadline(summary: PanelBotSummary, label: String): PanelHeadline {
    val params = summary.headlineParams
    val waitingForYou = summary.headlineStatus == PanelStatus.WaitingApproval &&
        params != null && params.pendingApprovals == 0 && params.waitingTasks > 0
    if (params != null) {
        when {
            summary.headlineStatus == PanelStatus.WaitingApproval && params.pendingApprovals > 0 ->
                return PanelHeadline(waitingForYou, PanelHeadlineRest.ToApprove, "", params.pendingApprovals)
            summary.headlineStatus == PanelStatus.WaitingApproval && params.waitingTasks > 0 ->
                return PanelHeadline(waitingForYou, PanelHeadlineRest.WaitingOnYou, "", params.waitingTasks)
            summary.headlineStatus == PanelStatus.Running && params.running > 1 ->
                return PanelHeadline(waitingForYou, PanelHeadlineRest.TaskCount, "", params.running)
            summary.headlineStatus == PanelStatus.WaitingApproval ->
                return PanelHeadline(waitingForYou, PanelHeadlineRest.None, "", 0)
        }
    }
    val rest = panelHeadlineRest(summary.headlineText, label)
    return PanelHeadline(
        waitingForYou = waitingForYou,
        restKind = if (rest.isEmpty()) PanelHeadlineRest.None else PanelHeadlineRest.FreeText,
        restText = rest,
        restCount = 0,
    )
}

/* Approval kinds --------------------------------------------------- */

private val PANEL_EXTERNAL_APPROVAL_KINDS = setOf(
    "external_send", "external_message", "external_draft", "imessage_send",
    "message_send", "send_message", "draft_send",
)

internal fun isPanelExternalApprovalKind(kind: String): Boolean =
    kind in PANEL_EXTERNAL_APPROVAL_KINDS

enum class PanelApprovalActionLabel {
    ApproveAndSend, ApproveReading, ApproveRules, ApproveGoal, ApproveDecision, Approve,
}

internal fun panelApproveActionLabel(kind: String): PanelApprovalActionLabel = when {
    isPanelExternalApprovalKind(kind) -> PanelApprovalActionLabel.ApproveAndSend
    kind == "credential_read" -> PanelApprovalActionLabel.ApproveReading
    kind == "network_policy" -> PanelApprovalActionLabel.ApproveRules
    kind == "outcome_approval" -> PanelApprovalActionLabel.ApproveGoal
    kind == "outcome_decision" -> PanelApprovalActionLabel.ApproveDecision
    else -> PanelApprovalActionLabel.Approve
}

enum class PanelApprovedLabel {
    ApprovedAndSent, ApprovedReading, ApprovedRules, ApprovedGoal, ApprovedDecision, Approved,
}

internal fun panelApprovedLabel(kind: String): PanelApprovedLabel = when {
    isPanelExternalApprovalKind(kind) -> PanelApprovedLabel.ApprovedAndSent
    kind == "credential_read" -> PanelApprovedLabel.ApprovedReading
    kind == "network_policy" -> PanelApprovedLabel.ApprovedRules
    kind == "outcome_approval" -> PanelApprovedLabel.ApprovedGoal
    kind == "outcome_decision" -> PanelApprovedLabel.ApprovedDecision
    else -> PanelApprovedLabel.Approved
}

enum class PanelApprovalKindLabel {
    ExternalSend, CredentialRead, NetworkPolicy, GoalApproval, GoalDecision, GoalReview,
    NeedsYou, NeedsChoice, SecretNeeded, FormToFill, ComputerHandoff, Request,
}

internal fun panelApprovalKindLabel(kind: String): PanelApprovalKindLabel = when {
    isPanelExternalApprovalKind(kind) -> PanelApprovalKindLabel.ExternalSend
    kind == "credential_read" -> PanelApprovalKindLabel.CredentialRead
    kind == "network_policy" -> PanelApprovalKindLabel.NetworkPolicy
    kind == "outcome_approval" -> PanelApprovalKindLabel.GoalApproval
    kind == "outcome_decision" -> PanelApprovalKindLabel.GoalDecision
    kind == "outcome_review" -> PanelApprovalKindLabel.GoalReview
    kind == "human_action" -> PanelApprovalKindLabel.NeedsYou
    kind == "user_question" -> PanelApprovalKindLabel.NeedsChoice
    kind == "secret_request" -> PanelApprovalKindLabel.SecretNeeded
    kind == "user_form" -> PanelApprovalKindLabel.FormToFill
    kind == "computer_handoff" -> PanelApprovalKindLabel.ComputerHandoff
    else -> PanelApprovalKindLabel.Request
}

/**
 * Guidance for a refused decision. The server answers 409 with a stable code
 * when the panel cannot safely decide; each code maps to the next step
 * instead of a generic failure, and never to a blind retry of the approval.
 */
enum class PanelApprovalGuidance {
    NeedsSelection, NeedsVerification, RejectUnsupported, NeedsChoice, NeedsReview,
    NeedsHumanAction, NeedsChatChoice, NeedsChatAction, Expired, AlreadyDecided,
    NotPending, NotSettled, CardMissing, Unsupported, NotFound, DecisionUnavailable,
}

internal fun panelApprovalGuidance(code: String?): PanelApprovalGuidance? =
    when (code?.removePrefix("approval_")) {
        "needs_selection" -> PanelApprovalGuidance.NeedsSelection
        "needs_verification" -> PanelApprovalGuidance.NeedsVerification
        "reject_unsupported" -> PanelApprovalGuidance.RejectUnsupported
        "needs_choice" -> PanelApprovalGuidance.NeedsChoice
        "needs_review" -> PanelApprovalGuidance.NeedsReview
        "needs_human_action" -> PanelApprovalGuidance.NeedsHumanAction
        "needs_chat_choice" -> PanelApprovalGuidance.NeedsChatChoice
        "needs_chat_action" -> PanelApprovalGuidance.NeedsChatAction
        "expired" -> PanelApprovalGuidance.Expired
        "already_decided" -> PanelApprovalGuidance.AlreadyDecided
        "not_pending" -> PanelApprovalGuidance.NotPending
        "not_settled" -> PanelApprovalGuidance.NotSettled
        "card_missing" -> PanelApprovalGuidance.CardMissing
        "unsupported" -> PanelApprovalGuidance.Unsupported
        "not_found" -> PanelApprovalGuidance.NotFound
        "decision_unavailable" -> PanelApprovalGuidance.DecisionUnavailable
        else -> null
    }

/* Enum labels ------------------------------------------------------ */

enum class PanelOpKindLabel {
    Command, ToolCall, FileChange, Message, Thinking, Compaction, Error, Approval,
    Waiting, Browser, Search, Step,
}

internal fun panelOpKindLabel(kind: String): PanelOpKindLabel = when (kind) {
    "command", "shell" -> PanelOpKindLabel.Command
    "tool" -> PanelOpKindLabel.ToolCall
    "file_change", "file" -> PanelOpKindLabel.FileChange
    "agent_message", "message" -> PanelOpKindLabel.Message
    "reasoning" -> PanelOpKindLabel.Thinking
    "compaction" -> PanelOpKindLabel.Compaction
    "error" -> PanelOpKindLabel.Error
    "approval" -> PanelOpKindLabel.Approval
    "wait" -> PanelOpKindLabel.Waiting
    "browser" -> PanelOpKindLabel.Browser
    "search" -> PanelOpKindLabel.Search
    else -> PanelOpKindLabel.Step
}

enum class PanelGoalStatusLabel {
    Planning, WaitingApproval, Approved, Running, Submitted, WaitingDecision,
    WaitingAction, Paused, Failed, Done, Stopped,
}

internal fun panelGoalStatusLabel(status: String?): PanelGoalStatusLabel? = when (status) {
    "planning" -> PanelGoalStatusLabel.Planning
    "pending_approval" -> PanelGoalStatusLabel.WaitingApproval
    "approved" -> PanelGoalStatusLabel.Approved
    "running" -> PanelGoalStatusLabel.Running
    "review_pending" -> PanelGoalStatusLabel.Submitted
    "decision_pending" -> PanelGoalStatusLabel.WaitingDecision
    "human_action_pending" -> PanelGoalStatusLabel.WaitingAction
    "paused" -> PanelGoalStatusLabel.Paused
    "failed" -> PanelGoalStatusLabel.Failed
    "completed", "done" -> PanelGoalStatusLabel.Done
    "cancelled" -> PanelGoalStatusLabel.Stopped
    else -> null
}

/** Last-result label for a scheduled task; null when the enum is unknown. */
internal fun panelLastResultStatus(result: String?): PanelStatus? = when (result) {
    "completed", "success", "succeeded" -> PanelStatus.Done
    // Legacy stored result only; shown as the failure it was.
    "stuck" -> PanelStatus.Failed
    else -> result?.let {
        val parsed = panelStatusOf(it, PanelStatus.Idle)
        if (it == "idle" || parsed != PanelStatus.Idle) parsed else null
    }
}

internal fun panelLastResultIsSkipped(result: String?): Boolean = result == "skipped"

enum class PanelNetworkModeLabel { LocalOnly, AllowlistOnly, OpenAccess, NoAccess }

internal fun panelNetworkModeLabel(mode: String?): PanelNetworkModeLabel? = when (mode) {
    "lan" -> PanelNetworkModeLabel.LocalOnly
    "allowlist" -> PanelNetworkModeLabel.AllowlistOnly
    "open" -> PanelNetworkModeLabel.OpenAccess
    "off", "none" -> PanelNetworkModeLabel.NoAccess
    else -> null
}

/**
 * List-row subtitle pieces for one op: the kind label, unless it merely
 * repeats the title; merged thinking shows its count and span instead.
 * The row joins the non-null pieces with "·"; the command never appears here.
 */
data class PanelOpSubtitle(
    val kindLabel: PanelOpKindLabel?,
    val repeatCount: Int?,
    val durationSeconds: Long?,
)

internal fun panelOpSubtitle(op: PanelOp): PanelOpSubtitle {
    val started = panelEpochMillis(op.startedAt)
    val ended = panelEpochMillis(op.endedAt)
    val duration = if (started != null && ended != null) {
        ((ended - started) / 1000).coerceAtLeast(0).takeIf { it > 0 }
    } else {
        null
    }
    if (op.kind == "reasoning") {
        return PanelOpSubtitle(
            kindLabel = null,
            repeatCount = op.repeatCount?.takeIf { it > 1 },
            durationSeconds = duration,
        )
    }
    val kindLabel = panelOpKindLabel(op.kind)
    val kindWord = when (kindLabel) {
        PanelOpKindLabel.Command -> "command"
        PanelOpKindLabel.ToolCall -> "tool call"
        PanelOpKindLabel.FileChange -> "file change"
        PanelOpKindLabel.Message -> "message"
        PanelOpKindLabel.Thinking -> "thinking"
        PanelOpKindLabel.Compaction -> "context compaction"
        PanelOpKindLabel.Error -> "error"
        PanelOpKindLabel.Approval -> "approval"
        PanelOpKindLabel.Waiting -> "waiting"
        PanelOpKindLabel.Browser -> "browser"
        PanelOpKindLabel.Search -> "search"
        PanelOpKindLabel.Step -> "step"
    }
    val redundant = op.kind == "tool" || op.title.lowercase().contains(kindWord)
    return PanelOpSubtitle(
        kindLabel = if (redundant) null else kindLabel,
        repeatCount = null,
        durationSeconds = if (redundant) duration else null,
    )
}

/* Server template copy --------------------------------------------- */

/**
 * Exact known server template strings and their Chinese rendering, aligned
 * with the desktop catalog. Free text (task titles, error text) is not in
 * this map and passes through untouched. The English source is the key, so
 * the English UI renders the server string as-is.
 */
private val PANEL_TEMPLATE_ZH: Map<String, String> = mapOf(
    "Queued" to "排队中",
    "Running" to "运行中",
    "Waiting for your approval" to "等你批准",
    "Failed" to "失败",
    "Submitted · waiting for review" to "已提交 · 等 review",
    "Done" to "完成",
    "Stopped" to "已停止",
    "Task failed" to "任务失败",
    "Chat task" to "聊天任务",
    "Background task" to "后台任务",
    "Group task" to "群聊任务",
    "Scheduled run" to "计划运行",
    "Event task" to "事件任务",
    "Connector task" to "连接器任务",
    "Resumed task" to "恢复的任务",
    "Broadcast task" to "广播任务",
    "Goal task" to "目标任务",
    "Goal discussion" to "目标讨论",
    "Task" to "任务",
    "Add an MCP server" to "添加 MCP 服务",
    "Ask for computer help" to "请求电脑协助",
    "Ask you to fill a form" to "请你填写表单",
    "Check MCP status" to "查看 MCP 状态",
    "Check a subagent" to "查看子任务",
    "Check credential status" to "查看凭据状态",
    "Check message activity" to "查看消息动态",
    "Check message permissions" to "查看消息权限",
    "Choose an option" to "选择选项",
    "Click on a page" to "点击页面",
    "Copy a file from the computer" to "从电脑复制文件",
    "Copy a file to the computer" to "复制文件到电脑",
    "Create a channel" to "创建频道",
    "Create a teammate" to "创建队友",
    "Delegate a task" to "派发任务",
    "Disconnect a channel" to "断开频道",
    "Download a file" to "下载文件",
    "Draft a message" to "起草消息",
    "Drag on a page" to "拖动页面元素",
    "Fetch a message attachment" to "获取消息附件",
    "Fetch a web page" to "读取网页",
    "Fill a form" to "填写表单",
    "Find contacts" to "查找联系人",
    "Find message chats" to "查找消息会话",
    "Find on the page" to "在页面查找",
    "Find tools" to "查找工具",
    "Go back a page" to "返回上一页",
    "Handle a dialog" to "处理弹窗",
    "Hover on a page" to "悬停页面",
    "Install a plugin" to "安装插件",
    "List computers" to "查看电脑",
    "List credentials" to "查看凭据",
    "List sections" to "查看分组",
    "Manage browser tabs" to "管理浏览器标签",
    "Message a subagent" to "给子任务发消息",
    "Message a teammate" to "给队友发消息",
    "Open a web page" to "打开网页",
    "Prepare context" to "准备上下文",
    "Press a key" to "按键",
    "React to a message" to "给消息加表情",
    "Read a file" to "读取文件",
    "Read a transcript" to "读取对话记录",
    "Read agent activity" to "查看活动记录",
    "Read browser logs" to "读取浏览器日志",
    "Read chat items" to "读取聊天记录",
    "Read the page" to "读取页面内容",
    "Recall memory" to "回忆记忆",
    "Remove an MCP account" to "移除 MCP 账号",
    "Rename an MCP account" to "重命名 MCP 账号",
    "Report progress" to "汇报进度",
    "Report to the main task" to "向主任务汇报",
    "Request credential approval" to "请求凭据批准",
    "Restart MCP servers" to "重启 MCP 服务",
    "Run command" to "执行命令",
    "Run page code" to "在页面运行代码",
    "Search messages" to "搜索消息",
    "Search plugins" to "搜索插件",
    "Search the web" to "搜索网络",
    "Send an iMessage" to "发送 iMessage",
    "Send message" to "发送消息",
    "Set MCP instructions" to "设置 MCP 说明",
    "Share a bot" to "分享机器人",
    "Sign in to an MCP server" to "登录 MCP 服务",
    "Stop a subagent" to "停止子任务",
    "Take a screenshot" to "截取屏幕",
    "Type on a page" to "在页面输入",
    "Uninstall a plugin" to "卸载插件",
    "Update a channel" to "更新频道",
    "Update a routine" to "更新定时任务",
    "Update a skill" to "更新技能",
    "Update a teammate" to "更新队友",
    "Update avatar" to "更新头像",
    "Update form targets" to "更新表单目标",
    "Update memory" to "更新记忆",
    "Update network policy" to "更新网络策略",
    "Update profile" to "更新资料",
    "Update the task list" to "更新任务清单",
    "Upload a file" to "上传文件",
    "Use a connector tool" to "使用连接器工具",
    "Use the computer" to "操作电脑",
    "View a plugin" to "查看插件",
    "Wait for a command" to "等待命令完成",
    "Wait for the page" to "等待页面",
    "Edit files" to "修改文件",
    "Thinking" to "思考",
    "Compact context" to "压缩上下文",
    "Run error" to "运行出错",
    "Waiting for approval" to "等待批准",
    "Call tool" to "调用工具",
    "Run step" to "执行步骤",
)

/** Chinese rendering of a known server template, or null for free text. */
internal fun panelTemplateChinese(text: String): String? = when (text) {
    // Legacy detail line from an older server; shown as the failure it was.
    "Stuck, needs attention" -> "失败"
    else -> PANEL_TEMPLATE_ZH[text]
}

internal fun isPanelTemplateText(text: String): Boolean =
    text == "Stuck, needs attention" || text in PANEL_TEMPLATE_ZH

private val PANEL_APPROVAL_TITLE_PREFIX_ZH: Map<String, String> = mapOf(
    "Approve credential read" to "批准读取凭据",
    "Approve network policy change" to "批准网络策略变更",
    "Approve goal" to "批准目标",
    "Goal needs a decision" to "目标需要你决定",
    "Goal needs your review" to "目标待你验收",
    "Goal needs your action" to "目标需要你处理",
    "Review message draft" to "审阅消息草稿",
    "Review text message" to "审阅短信草稿",
    "Choose an option" to "请你选择",
    "Provide secret" to "提供密钥",
    "Fill out form" to "填写表单",
    "Take over computer" to "接管电脑",
)

/**
 * Split a templated approval title ("Approve goal · <masked name>") into the
 * translatable prefix and the masked remainder. Returns the Chinese prefix
 * (or null when the title is free text) to the remainder.
 */
internal fun panelApprovalTitleParts(title: String): Pair<String?, String> {
    val parts = title.split(" · ")
    val head = parts.firstOrNull().orEmpty()
    val chinese = PANEL_APPROVAL_TITLE_PREFIX_ZH[head] ?: return null to title
    return chinese to parts.drop(1).joinToString(" · ")
}

/* Live refresh ----------------------------------------------------- */

private val PANEL_REFRESH_PREFIXES = listOf(
    "run.", "run_item.", "approval.", "outcome.", "goal.", "routine.", "automation.",
    "bot.", "channel.message.", "channel.group_tasks.", "plugin_work.",
)

/**
 * Whether one product event (from the same event channel the chat consumes)
 * can change a task, an approval, a goal or a scheduled run the panel shows.
 */
internal fun shouldRefreshPanelForTopic(topic: String): Boolean =
    topic == "snapshot.required" || PANEL_REFRESH_PREFIXES.any(topic::startsWith)
