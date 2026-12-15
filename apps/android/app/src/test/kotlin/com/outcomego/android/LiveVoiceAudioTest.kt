package com.outcomego.android

import com.outcomego.mobile.core.VOICE_INPUT_MODE_HOLD
import com.outcomego.mobile.core.VOICE_INPUT_MODE_OPEN
import com.outcomego.mobile.core.VoiceCommand
import com.outcomego.mobile.core.VoiceSessionSnapshot
import com.outcomego.mobile.core.VoiceState
import com.outcomego.mobile.core.reduceVoice
import com.outcomego.platform.LiveVoicePlaybackGate
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class LiveVoiceAudioTest {
    @Test
    fun generationChangesOnBargeIn() {
        val next = reduceVoice(VoiceSessionSnapshot("s", VoiceState.Speaking, 2u), VoiceCommand.BargeIn(3u))
        assertEquals(3u, next.generation)
    }

    @Test
    fun holdFreezesAckAdvancementAndResumeContinuesFromSameCursor() {
        val gate = LiveVoicePlaybackGate()
        val acked = mutableListOf<Pair<UInt, UInt>>()
        val epoch = gate.recordWritten(480, 3u, 1u) { g, s -> acked += g to s }
        gate.recordWritten(480, 3u, 2u) { g, s -> acked += g to s }

        assertTrue(gate.hold(3u))
        assertTrue(gate.isHeld)

        // Even if playbackHeadPosition is queried while held, no acks advance and none are dropped.
        val (heldAcks, _) = gate.drainPlayed(epoch, 960L)
        assertTrue(heldAcks.isEmpty())
        assertEquals(2, gate.pendingAckCount)

        // Incoming frames for the held generation are deferred rather than played or dropped.
        assertEquals(LiveVoicePlaybackGate.PacketAction.Defer, gate.classifyPacket(3u))
        gate.enqueueDeferred(byteArrayOf(7, 8), 3u, 3u) { g, s -> acked += g to s }
        assertEquals(1, gate.deferredCount)

        // Mismatched resume generation is ignored.
        assertNull(gate.resume(2u))
        assertTrue(gate.isHeld)

        // Matching resume restores playback and returns deferred packets.
        val resumed = gate.resume(3u)
        assertNotNull(resumed)
        assertFalse(gate.isHeld)
        assertEquals(1, resumed!!.second.size)
        assertEquals(3u, resumed.second.single().sequence)

        // Now acks drain cleanly from the preserved targetFrame cursor.
        val (drained, hasMore) = gate.drainPlayed(epoch, 480L)
        drained.forEach { it.callback(it.generation, it.sequence) }
        assertEquals(listOf(3u to 1u), acked)
        assertTrue(hasMore)
    }

    @Test
    fun stopFlushesPendingAcksAndDropsStoppedGenerations() {
        val gate = LiveVoicePlaybackGate()
        val epoch = gate.recordWritten(480, 4u, 1u) { _, _ -> }
        assertTrue(gate.hold(4u))
        gate.enqueueDeferred(byteArrayOf(1), 4u, 2u) { _, _ -> }

        gate.stop(4u)
        assertFalse(gate.isHeld)
        assertEquals(0, gate.pendingAckCount)
        assertEquals(0, gate.deferredCount)
        assertEquals(4u, gate.currentStoppedGeneration)

        // Packets at or below stopped generation are dropped; newer generations play.
        assertEquals(LiveVoicePlaybackGate.PacketAction.Drop, gate.classifyPacket(3u))
        assertEquals(LiveVoicePlaybackGate.PacketAction.Drop, gate.classifyPacket(4u))
        assertEquals(LiveVoicePlaybackGate.PacketAction.Play, gate.classifyPacket(5u))

        // Late hold/resume for stopped generation is rejected.
        assertFalse(gate.hold(4u))
        assertNull(gate.resume(4u))
        assertTrue(gate.drainPlayed(epoch, 1_000L).first.isEmpty())
    }

    @Test
    fun pttUplinkGateOnlyTransmitsWhilePressedInHoldMode() {
        assertTrue(LiveVoicePlaybackGate.shouldTransmitInput(false, VOICE_INPUT_MODE_OPEN, null))
        assertFalse(LiveVoicePlaybackGate.shouldTransmitInput(true, VOICE_INPUT_MODE_OPEN, null))
        assertFalse(LiveVoicePlaybackGate.shouldTransmitInput(false, VOICE_INPUT_MODE_HOLD, null))
        assertFalse(LiveVoicePlaybackGate.shouldTransmitInput(false, VOICE_INPUT_MODE_HOLD, ""))
        assertTrue(LiveVoicePlaybackGate.shouldTransmitInput(false, VOICE_INPUT_MODE_HOLD, "press-1"))
        assertFalse(LiveVoicePlaybackGate.shouldTransmitInput(true, VOICE_INPUT_MODE_HOLD, "press-1"))
    }

    @Test
    fun sessionKeepsCallAliveOnRecoverableErrorsAndFiltersStaleReplyMessages() {
        val snapshots = mutableListOf<com.outcomego.platform.AndroidLiveVoiceSnapshot>()
        val dummyApi = object : com.outcomego.android.data.MobileFeatureApi {
            override suspend fun request(
                method: com.outcomego.mobile.core.HttpMethod,
                path: String,
                body: kotlinx.serialization.json.JsonObject?,
            ) = kotlinx.serialization.json.JsonObject(emptyMap())

            override suspend fun upload(path: String, uri: String) = kotlinx.serialization.json.JsonObject(emptyMap())
        }
        val session = com.outcomego.platform.AndroidLiveVoiceSession(
            api = dummyApi,
            audio = com.outcomego.platform.LiveVoiceAudio(null),
            scope = kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.Dispatchers.Unconfined),
            onSnapshot = { snapshots += it },
        )

        // Ready negotiates pushToTalk in hold mode with echoCancellation=false
        session.handleControl(
            """{"type":"ready","version":1,"sessionId":"s-1","sequence":1,"echoCancellation":false,"features":["splitSpeech","pauseOutput","pushToTalk","managedModels"],"inputMode":"hold"}""",
        )
        assertEquals(com.outcomego.platform.AndroidLiveVoiceState.Listening, snapshots.last().state)
        assertFalse(snapshots.last().echoCancellation)
        assertEquals(VOICE_INPUT_MODE_HOLD, snapshots.last().inputMode)

        // Start a PTT press then receive voice_stop_required -> keeps call open & clears PTT press
        session.pttStart()
        assertTrue(snapshots.last().pttPressed)
        session.handleControl(
            """{"type":"error","version":1,"sessionId":"s-1","sequence":2,"code":"voice_stop_required","message":"Stop playback before talking","retryable":false}""",
        )
        assertEquals(com.outcomego.platform.AndroidLiveVoiceState.Listening, snapshots.last().state)
        assertEquals("Stop playback before talking", snapshots.last().notice)
        assertFalse(snapshots.last().pttPressed)

        // Receive barge_in for generation 5, then stale reply.message for generation 5 -> must be dropped
        session.handleControl(
            """{"type":"barge_in","version":1,"sessionId":"s-1","sequence":3,"turnId":"t-1","generation":5}""",
        )
        assertEquals(com.outcomego.platform.AndroidLiveVoiceState.Interrupted, snapshots.last().state)
        session.handleControl(
            """{"type":"reply.message","version":1,"sessionId":"s-1","sequence":4,"turnId":"t-1","messageId":"m-stale","text":"Stale reply","generation":5}""",
        )
        assertTrue(snapshots.last().transcript.isEmpty())
        assertEquals(com.outcomego.platform.AndroidLiveVoiceState.Interrupted, snapshots.last().state)

        // Fresh reply.message for generation 6 is accepted
        session.handleControl(
            """{"type":"reply.message","version":1,"sessionId":"s-1","sequence":5,"turnId":"t-2","messageId":"m-new","text":"Fresh reply","generation":6}""",
        )
        assertEquals(1, snapshots.last().transcript.size)
        assertEquals("Fresh reply", snapshots.last().transcript.single().text)
        assertEquals(com.outcomego.platform.AndroidLiveVoiceState.Speaking, snapshots.last().state)

        // Recoverable retryable error keeps Speaking/active call alive
        session.handleControl(
            """{"type":"error","version":1,"sessionId":"s-1","sequence":6,"code":"voice_tts_failed","message":"TTS timed out","retryable":true}""",
        )
        assertEquals(com.outcomego.platform.AndroidLiveVoiceState.Speaking, snapshots.last().state)
        assertEquals("TTS timed out", snapshots.last().notice)

        // Non-recoverable fatal error transitions to Error
        session.handleControl(
            """{"type":"error","version":1,"sessionId":"s-1","sequence":7,"code":"voice_codec_unavailable","message":"Codec failed","retryable":false}""",
        )
        assertEquals(com.outcomego.platform.AndroidLiveVoiceState.Error, snapshots.last().state)
        assertEquals("Codec failed", snapshots.last().error)
    }
}
