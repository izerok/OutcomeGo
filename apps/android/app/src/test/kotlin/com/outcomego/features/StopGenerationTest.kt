package com.outcomego.features

import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class StopGenerationTest {
    private fun run(
        id: String,
        status: String = "running",
        origin: String = "user",
        channelId: String = "c1",
        createdAt: String = "2026-12-15T00:00:00Z",
        routine: Boolean = false,
    ) = ChannelRun(id, channelId, status, origin, createdAt, routine)

    @Test
    fun composerTrailingActionKeepsSendWithPayload() {
        assertEquals(
            ComposerTrailingAction.Send,
            composerTrailingAction(hasPayload = true, stopAvailable = true, stopping = false),
        )
        assertEquals(
            ComposerTrailingAction.Send,
            composerTrailingAction(hasPayload = true, stopAvailable = true, stopping = true),
        )
        assertEquals(
            ComposerTrailingAction.Stop,
            composerTrailingAction(hasPayload = false, stopAvailable = true, stopping = false),
        )
        assertEquals(
            ComposerTrailingAction.Stopping,
            composerTrailingAction(hasPayload = false, stopAvailable = true, stopping = true),
        )
        assertEquals(
            ComposerTrailingAction.Voice,
            composerTrailingAction(hasPayload = false, stopAvailable = false, stopping = false),
        )
    }

    @Test
    fun directTargetIsNewestRunningNonRoutineRun() {
        val runs = listOf(
            run("queued", status = "queued", createdAt = "2026-12-15T00:03:00Z"),
            run("routine", origin = "routine", createdAt = "2026-12-15T00:02:00Z"),
            run("older", createdAt = "2026-12-15T00:00:00Z"),
            run("newer", createdAt = "2026-12-15T00:01:00Z"),
        )
        assertEquals("newer", selectDirectStopRun(runs)?.id)
        assertEquals(
            StopTarget.Run("newer"),
            stopTargetFor("c1", isGroup = false, isBotDm = true, runs = runs),
        )
    }

    @Test
    fun directChatOffersNoStopWhenOnlyQueuedOrRoutineRuns() {
        assertNull(
            stopTargetFor(
                "c1", isGroup = false, isBotDm = true,
                runs = listOf(run("q", status = "queued")),
            ),
        )
        assertNull(
            stopTargetFor(
                "c1", isGroup = false, isBotDm = true,
                runs = listOf(run("r", origin = "routine")),
            ),
        )
        // Bot-to-bot and external chats never offer Stop.
        assertNull(
            stopTargetFor("c1", isGroup = false, isBotDm = false, runs = listOf(run("r"))),
        )
    }

    @Test
    fun groupTargetStopsWholeRoundWithExpectedActiveIds() {
        val runs = listOf(
            run("a"),
            run("b", status = "queued"),
            run("other-channel", channelId = "c2"),
            run("done", status = "completed"),
        )
        val target = stopTargetFor("c1", isGroup = true, isBotDm = false, runs = runs)
        assertEquals(
            StopTarget.ChannelRound(
                channelId = "c1",
                expectedRunIds = listOf("a", "b"),
                runningRunIds = setOf("a"),
            ),
            target,
        )
        // Queued-only round has no running chain to stop.
        assertNull(
            stopTargetFor(
                "c1", isGroup = true, isBotDm = false,
                runs = listOf(run("q", status = "queued")),
            ),
        )
    }

    @Test
    fun groupStopCurrentCancelsOnlyTheGeneratingMember() {
        val runs = listOf(
            run("a"),
            run("b", status = "queued", createdAt = "2026-12-15T00:02:00Z"),
            run("routine", origin = "routine", createdAt = "2026-12-15T00:03:00Z"),
        )
        // Only the generating member is targeted; the queue behind it is
        // untouched and relays on, and a running routine is not the target.
        assertEquals(
            StopTarget.Run("a"),
            stopTargetFor(
                "c1", isGroup = true, isBotDm = false, runs = runs,
                choice = GroupStopChoice.Current,
            ),
        )
        // Stop all ends the whole round but neither names nor waits for
        // the routine running alongside it.
        assertEquals(
            StopTarget.ChannelRound(
                channelId = "c1",
                expectedRunIds = listOf("a", "b"),
                runningRunIds = setOf("a"),
            ),
            stopTargetFor(
                "c1", isGroup = true, isBotDm = false, runs = runs,
                choice = GroupStopChoice.All,
            ),
        )
    }

    @Test
    fun groupStopCurrentWithNobodyGeneratingNeverEscalatesToStopAll() {
        assertNull(
            stopTargetFor(
                "c1", isGroup = true, isBotDm = false,
                runs = listOf(run("q", status = "queued")),
                choice = GroupStopChoice.Current,
            ),
        )
        // A running routine alone is not a current bot to stop.
        assertNull(
            stopTargetFor(
                "c1", isGroup = true, isBotDm = false,
                runs = listOf(run("r", origin = "routine")),
                choice = GroupStopChoice.Current,
            ),
        )
    }

    @Test
    fun groupWhereOnlyARoutineIsGeneratingOffersNoStop() {
        // A group routine's member runs carry origin "group"; the server
        // marks the chain, and that mark alone keeps Stop dark.
        val routineMember = run("r", origin = "group", routine = true)
        assertNull(
            stopTargetFor("c1", isGroup = true, isBotDm = false, runs = listOf(routineMember)),
        )
        assertNull(
            stopTargetFor(
                "c1", isGroup = true, isBotDm = false, runs = listOf(routineMember),
                choice = GroupStopChoice.Current,
            ),
        )
        // The reply generating alongside it is still stoppable, and stop-all
        // neither names nor waits for the routine member.
        val reply = run("a", origin = "group", createdAt = "2026-12-15T00:01:00Z")
        assertEquals(
            StopTarget.ChannelRound(
                channelId = "c1",
                expectedRunIds = listOf("a"),
                runningRunIds = setOf("a"),
            ),
            stopTargetFor(
                "c1", isGroup = true, isBotDm = false,
                runs = listOf(routineMember, reply),
                choice = GroupStopChoice.All,
            ),
        )
    }

    @Test
    fun stopTimeoutWarningOnlyAppliesToItsOwnChannel() {
        assertTrue(stopTimeoutWarningApplies("c1", "c1"))
        assertFalse(stopTimeoutWarningApplies("c2", "c1"))
        assertFalse(stopTimeoutWarningApplies(null, "c1"))
    }

    @Test
    fun stopRoundBodyDedupesAndDropsBlanks() {
        val body = stopRoundBody(listOf("a", "", "a", "b"))
        assertEquals(
            listOf("a", "b"),
            body.getValue("expectedRunIds").jsonArray.map { it.jsonPrimitive.content },
        )
    }

    @Test
    fun outcomeParsesServerFieldsAndDefaults() {
        val outcome = stopOutcomeFrom(
            Json.parseToJsonElement(
                """{"status":"cancelled","stoppedRunIds":["a",""],"stale":false,"backgroundWorkPending":true}""",
            ).jsonObject,
        )
        assertEquals(
            StopOutcome("cancelled", listOf("a"), stale = false, backgroundWorkPending = true),
            outcome,
        )
        assertEquals(StopOutcome(), stopOutcomeFrom(Json.parseToJsonElement("{}").jsonObject))
    }

    @Test
    fun traceOnlyWhenServerConfirmsStop() {
        val direct = StopTarget.Run("a")
        assertTrue(stopLeavesTrace(direct, StopOutcome(status = "cancelled")))
        assertFalse(stopLeavesTrace(direct, StopOutcome(status = "completed")))
        assertFalse(stopLeavesTrace(direct, StopOutcome(status = "failed")))
        assertFalse(stopLeavesTrace(direct, StopOutcome()))

        val round = StopTarget.ChannelRound("c1", listOf("a"), setOf("a"))
        assertTrue(stopLeavesTrace(round, StopOutcome(stoppedRunIds = listOf("a"))))
        assertFalse(stopLeavesTrace(round, StopOutcome(stoppedRunIds = emptyList())))
        // Stale: the round the user saw had already been replaced.
        assertFalse(
            stopLeavesTrace(round, StopOutcome(stoppedRunIds = listOf("a"), stale = true)),
        )
    }

    @Test
    fun settledAndSupersededFollowTargetedRuns() {
        assertTrue(stopSettled(setOf("a"), setOf("b")))
        assertFalse(stopSettled(setOf("a"), setOf("a", "b")))
        assertFalse(stopNoticeSuperseded(setOf("a"), setOf("a")))
        assertFalse(stopNoticeSuperseded(setOf("a"), emptySet()))
        assertTrue(stopNoticeSuperseded(setOf("a"), setOf("b")))
    }

    @Test
    fun stoppingStateIsIsolatedByChannel() {
        val stopping = withStopping(emptyMap(), "c1", setOf("a"))
        val both = withStopping(stopping, "c2", setOf("b"))
        assertEquals(mapOf("c2" to setOf("b")), withoutStopping(both, "c1"))
        assertEquals(both, withoutStopping(both, "missing"))
    }

    @Test
    fun performStopDispatchesDirectAndGroup() = runBlocking {
        val gateway = RecordingStopGateway()
        performStop(StopTarget.Run("run-1"), gateway).getOrThrow()
        assertEquals(listOf("cancel:run-1"), gateway.calls)

        performStop(
            StopTarget.ChannelRound("c1", listOf("a", "b"), setOf("a")),
            gateway,
        ).getOrThrow()
        assertEquals(listOf("cancel:run-1", "round:c1:a,b"), gateway.calls)
    }

    private class RecordingStopGateway : FeatureGateway by UnsupportedFeatureGateway {
        val calls = mutableListOf<String>()

        override suspend fun cancelRun(runId: String): Result<StopOutcome> {
            calls += "cancel:$runId"
            return Result.success(StopOutcome(status = "cancelled"))
        }

        override suspend fun stopChannelRound(
            channelId: String,
            expectedRunIds: List<String>,
        ): Result<StopOutcome> {
            calls += "round:$channelId:${expectedRunIds.joinToString(",")}"
            return Result.success(StopOutcome(stoppedRunIds = expectedRunIds))
        }
    }
}
