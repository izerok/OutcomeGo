package com.outcomego.features

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put

/**
 * Stop-after-send decisions for the chat composer, kept pure so the state
 * machine can be unit-tested without a server or a rendered composer.
 *
 * A direct chat stops its one generating run. A group offers a choice:
 * stop the current bot only (its turn ends, the queued members behind it
 * are untouched and the round relays on), or stop all (the whole round
 * ends and nobody relays).
 */

/** The two stops a group composer offers. */
enum class GroupStopChoice { Current, All }

/** One queued or running run in a channel, as the client-state read reports it. */
data class ChannelRun(
    val id: String,
    val channelId: String,
    val status: String,
    val origin: String = "",
    val createdAt: String = "",
    /** Server-marked routine chain member; group routine runs carry origin "group". */
    val routine: Boolean = false,
) {
    val isActive: Boolean get() = status == "queued" || status == "running"
    val isRunning: Boolean get() = status == "running"

    /** Scheduled work, never a stop target. */
    val isRoutine: Boolean get() = routine || origin == "routine"
}

/** What a stop tap should stop, resolved from the runs visible at tap time. */
sealed interface StopTarget {
    /** Runs whose departure from the active set settles the stop. */
    val targetedRunIds: Set<String>

    data class Run(val runId: String) : StopTarget {
        override val targetedRunIds: Set<String> get() = setOf(runId)
    }

    data class ChannelRound(
        val channelId: String,
        /** Active runs at tap time, so the server can tell this round from a newer one. */
        val expectedRunIds: List<String>,
        /** Running members at tap time; queued work the server preserves must not wedge the button. */
        val runningRunIds: Set<String>,
    ) : StopTarget {
        override val targetedRunIds: Set<String> get() = runningRunIds
    }
}

/** What the server confirmed a stop did. */
data class StopOutcome(
    /** Server-reported terminal status of a cancelled run, when carried. */
    val status: String? = null,
    /** Runs the server actually stopped; empty when nothing was stopped. */
    val stoppedRunIds: List<String> = emptyList(),
    /** The round named at tap time had already ended or been replaced. */
    val stale: Boolean = false,
    /** Detached background work may still be running after the stop. */
    val backgroundWorkPending: Boolean = false,
)

/** Local "Stopped by you" trace for one channel. */
data class StoppedNotice(
    val backgroundWorkPending: Boolean,
    val atMillis: Long,
    val targetedRunIds: Set<String>,
)

/**
 * The direct-chat run a stop should target: the newest running one.
 * Queued runs are messages (or routines) that have not started generating,
 * so they are never the target and survive the stop; a routine running
 * alongside the reply is scheduled work, not the reply being watched.
 */
fun selectDirectStopRun(runs: List<ChannelRun>): ChannelRun? =
    runs
        .filter { it.isRunning && !it.isRoutine }
        .maxWithOrNull(compareBy({ it.createdAt }, { it.id }))

/**
 * Which stop, if any, the composer should offer for this channel right now.
 * Only a bot direct chat with a generating run and a group with a running
 * round can be stopped; a queued-only round has no running chain to stop.
 * In a group, [choice] resolves the picked option: Current cancels only
 * the generating member (never the queue behind it, and never escalates
 * to the whole round when nobody is generating any more); All ends the
 * whole round.
 */
fun stopTargetFor(
    channelId: String,
    isGroup: Boolean,
    isBotDm: Boolean,
    runs: List<ChannelRun>,
    choice: GroupStopChoice = GroupStopChoice.All,
): StopTarget? {
    val channelRuns = runs.filter { it.channelId == channelId && it.isActive }
    if (isGroup) {
        // A routine is scheduled work, never a stop target: a group where
        // only a routine is generating offers no stop, and stop-all neither
        // names nor waits for routine runs.
        val stoppable = channelRuns.filter { !it.isRoutine }
        val running = stoppable.filter { it.isRunning }
        if (running.isEmpty()) return null
        if (choice == GroupStopChoice.Current) {
            return selectDirectStopRun(channelRuns)?.let { StopTarget.Run(it.id) }
        }
        return StopTarget.ChannelRound(
            channelId = channelId,
            expectedRunIds = stoppable.map { it.id }.filter(String::isNotBlank).distinct(),
            runningRunIds = running.map { it.id }.filter(String::isNotBlank).toSet(),
        )
    }
    if (!isBotDm) return null
    return selectDirectStopRun(channelRuns)?.let { StopTarget.Run(it.id) }
}

enum class ComposerTrailingAction { Send, Stop, Stopping, Voice }

/**
 * The composer's trailing button. A draft or attachment always keeps the
 * send button, so steering a running bot by sending stays possible; the
 * stop button only replaces the microphone on an empty composer.
 */
fun composerTrailingAction(
    hasPayload: Boolean,
    stopAvailable: Boolean,
    stopping: Boolean,
): ComposerTrailingAction = when {
    hasPayload -> ComposerTrailingAction.Send
    stopping -> ComposerTrailingAction.Stopping
    stopAvailable -> ComposerTrailingAction.Stop
    else -> ComposerTrailingAction.Voice
}

/** Body of a group round stop: the runs active when Stop was tapped. */
fun stopRoundBody(expectedRunIds: List<String>): JsonObject = buildJsonObject {
    put(
        "expectedRunIds",
        buildJsonArray {
            expectedRunIds.filter(String::isNotBlank).distinct().forEach { add(JsonPrimitive(it)) }
        },
    )
}

/** Parses a cancel / round-stop response; older servers omit fields, which read as empty. */
fun stopOutcomeFrom(response: JsonObject): StopOutcome {
    fun text(name: String) = response[name]?.jsonPrimitive?.contentOrNull.orEmpty()
    fun flag(name: String) = response[name]?.jsonPrimitive?.contentOrNull == "true"
    val stopped = runCatching {
        response["stoppedRunIds"]?.jsonArray
            ?.mapNotNull { it.jsonPrimitive.contentOrNull }
            ?.filter(String::isNotBlank)
    }.getOrNull().orEmpty()
    return StopOutcome(
        status = text("status").ifBlank { null },
        stoppedRunIds = stopped,
        stale = flag("stale"),
        backgroundWorkPending = flag("backgroundWorkPending"),
    )
}

/**
 * Whether a settled stop leaves a "Stopped by you" trace. Only work the
 * server confirms it stopped counts: a stale request, an empty group stop,
 * or a direct run that ended some other way (completed, failed) was not
 * stopped by the user and must not claim otherwise.
 */
fun stopLeavesTrace(target: StopTarget, outcome: StopOutcome): Boolean {
    if (outcome.stale) return false
    return when (target) {
        is StopTarget.ChannelRound -> outcome.stoppedRunIds.isNotEmpty()
        is StopTarget.Run -> outcome.status == "cancelled"
    }
}

/** Whether a stop has settled: every run it targeted has left the active set. */
fun stopSettled(targetedRunIds: Set<String>, activeRunIds: Set<String>): Boolean =
    targetedRunIds.none { it in activeRunIds }

/**
 * Whether a recorded stop trace has been superseded: a run other than the
 * ones the stop targeted is active, so the conversation has moved on and
 * the trace must not resurface after that run ends.
 */
fun stopNoticeSuperseded(targetedRunIds: Set<String>, activeRunIds: Set<String>): Boolean =
    activeRunIds.any { it !in targetedRunIds }

/**
 * In-flight stops keyed by channel, so stopping one channel never
 * overwrites (or is cleared by) another channel's stop when the user
 * switches chats mid-stop.
 */
fun withStopping(
    stopping: Map<String, Set<String>>,
    channelId: String,
    targetedRunIds: Set<String>,
): Map<String, Set<String>> = stopping + (channelId to targetedRunIds)

fun withoutStopping(
    stopping: Map<String, Set<String>>,
    channelId: String,
): Map<String, Set<String>> = if (channelId in stopping) stopping - channelId else stopping

/** Runs one stop against the gateway: one run in a direct chat, the round in a group. */
suspend fun performStop(target: StopTarget, gateway: FeatureGateway): Result<StopOutcome> =
    when (target) {
        is StopTarget.Run -> gateway.cancelRun(target.runId)
        is StopTarget.ChannelRound -> gateway.stopChannelRound(target.channelId, target.expectedRunIds)
    }

/**
 * Whether a stop's 30-second timeout warning may be shown: only while the
 * channel it belongs to is still open, so the warning never lands in a
 * different conversation the user switched to meanwhile. The stop itself
 * still unlocks either way.
 */
fun stopTimeoutWarningApplies(activeChannelId: String?, stoppingChannelId: String): Boolean =
    activeChannelId == stoppingChannelId
