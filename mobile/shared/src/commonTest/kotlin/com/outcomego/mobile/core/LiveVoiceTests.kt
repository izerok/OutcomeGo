package com.outcomego.mobile.core

import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put

class LiveVoiceTests {
    @Test
    fun voiceFramesRoundTripWithBigEndianHeader() {
        val frame = VoiceFrame(VoiceFrame.Kind.Output, 7u, 11u, 1234u, byteArrayOf(1, 2, 3))
        val decoded = decodeVoiceFrame(encodeVoiceFrame(frame), VoiceFrame.Kind.Output)
        assertEquals(frame.kind, decoded.kind)
        assertEquals(frame.generation, decoded.generation)
        assertEquals(frame.sequence, decoded.sequence)
        assertEquals(frame.timestampMs, decoded.timestampMs)
        assertContentEquals(frame.payload, decoded.payload)
    }

    @Test
    fun voiceFramesRejectTrailingBytes() {
        val frame = VoiceFrame(VoiceFrame.Kind.Input, 0u, 0u, 0u, byteArrayOf(1))
        assertFailsWith<IllegalArgumentException> {
            decodeVoiceFrame(encodeVoiceFrame(frame) + byteArrayOf(0))
        }
    }

    @Test
    fun bargeInStopsTheCurrentGenerationWithoutCancellingTheSession() {
        val initial = VoiceSessionSnapshot("session", VoiceState.Speaking, 3u)
        val next = reduceVoice(initial, VoiceCommand.BargeIn(4u))
        assertEquals(VoiceState.Interrupted, next.state)
        assertEquals(4u, next.generation)
    }

    @Test
    fun finalTranscriptMovesToProcessing() {
        val next = reduceVoice(VoiceSessionSnapshot("session"), VoiceCommand.TranscriptFinal("hello"))
        assertEquals(VoiceState.Processing, next.state)
        assertEquals("hello", next.partialTranscript)
    }

    @Test
    fun controlMessagesKeepProtocolVersionAndSequence() {
        val message = voiceControl("playback.ack", "session", 12u)
        assertEquals("playback.ack", message["type"]?.jsonPrimitive?.content)
        assertEquals("1", message["version"]?.jsonPrimitive?.content)
        assertEquals("session", message["sessionId"]?.jsonPrimitive?.content)
        assertEquals("12", message["sequence"]?.jsonPrimitive?.content)
    }

    @Test
    fun stoppedOutputGenerationIsIgnoredByTheReducerGenerationBoundary() {
        val next = reduceVoice(
            VoiceSessionSnapshot("session", VoiceState.Speaking, 8u),
            VoiceCommand.AudioStopped(6u),
        )
        assertEquals(8u, next.generation)
        assertEquals(VoiceState.Interrupted, next.state)
    }

    @Test
    fun legacyHelloOmitsFeaturesAndInputModeWhenNotNegotiated() {
        val json = LiveVoiceControlMessage.Hello(echoCancellation = true).toJson("s-1", 1u)
        assertEquals("hello", json["type"]?.jsonPrimitive?.content)
        assertEquals("true", json["echoCancellation"]?.jsonPrimitive?.content)
        assertNull(json["features"])
        assertNull(json["inputMode"])
    }

    @Test
    fun extendedHelloAndPttControlMessagesSerializeCorrectWireFields() {
        val hello = LiveVoiceControlMessage.Hello(
            echoCancellation = true,
            features = listOf(VOICE_FEATURE_PAUSE_OUTPUT, VOICE_FEATURE_PUSH_TO_TALK),
            inputMode = VOICE_INPUT_MODE_HOLD,
        ).toJson("s-1", 2u)
        assertEquals(
            listOf("pauseOutput", "pushToTalk"),
            hello["features"]?.jsonArray?.map { it.jsonPrimitive.content },
        )
        assertEquals("hold", hello["inputMode"]?.jsonPrimitive?.content)

        val modeMsg = LiveVoiceControlMessage.InputMode("hold").toJson("s-1", 3u)
        assertEquals("input.mode", modeMsg["type"]?.jsonPrimitive?.content)
        assertEquals("hold", modeMsg["mode"]?.jsonPrimitive?.content)

        val pttStart = LiveVoiceControlMessage.PttStart("press-1").toJson("s-1", 4u)
        assertEquals("ptt.start", pttStart["type"]?.jsonPrimitive?.content)
        assertEquals("press-1", pttStart["pressId"]?.jsonPrimitive?.content)

        val pttEnd = LiveVoiceControlMessage.PttEnd("press-1").toJson("s-1", 5u)
        assertEquals("ptt.end", pttEnd["type"]?.jsonPrimitive?.content)
        assertEquals("press-1", pttEnd["pressId"]?.jsonPrimitive?.content)

        val pttCancel = LiveVoiceControlMessage.PttCancel("press-1").toJson("s-1", 6u)
        assertEquals("ptt.cancel", pttCancel["type"]?.jsonPrimitive?.content)
        assertEquals("press-1", pttCancel["pressId"]?.jsonPrimitive?.content)
    }

    @Test
    fun capabilityNegotiationAndVadFallbackAreTrackedFromReady() {
        val readyJson = buildJsonObject {
            put("type", "ready")
            put("version", 1)
            put("sessionId", "s-1")
            put("sequence", 1)
            put("echoCancellation", true)
            put("features", JsonArray(listOf(JsonPrimitive("pauseOutput"), JsonPrimitive("pushToTalk"))))
            put("inputMode", "hold")
            put("vadMode", "energy")
            put("vadFallbackReason", "silero_model_missing")
        }
        val parsed = parseVoiceServerMessage(readyJson)
        val next = reduceVoiceServerMessage(VoiceSessionSnapshot("s-1"), parsed)
        assertEquals(VoiceState.Listening, next.state)
        assertTrue(next.supportsPauseOutput)
        assertTrue(next.supportsPushToTalk)
        assertEquals("hold", next.inputMode)
        assertEquals("energy", next.vadMode)
        assertEquals("silero_model_missing", next.vadFallbackReason)
    }

    @Test
    fun legacyServerReadyWithoutFeaturesStaysOpenMicAndIgnoresUnknownEvents() {
        val readyJson = buildJsonObject {
            put("type", "ready")
            put("version", 1)
            put("sessionId", "s-legacy")
            put("sequence", 1)
            put("echoCancellation", false)
        }
        val ready = reduceVoiceServerMessage(VoiceSessionSnapshot("s-legacy"), parseVoiceServerMessage(readyJson))
        assertEquals(VoiceState.Listening, ready.state)
        assertFalse(ready.supportsPushToTalk)
        assertFalse(ready.supportsPauseOutput)
        assertEquals("open", ready.inputMode)
        assertNull(ready.vadMode)

        val unknownJson = buildJsonObject {
            put("type", "future.telemetry_event")
            put("version", 1)
            put("sessionId", "s-legacy")
            put("sequence", 2)
            put("extra", "value")
        }
        val afterUnknown = reduceVoiceServerMessage(ready, parseVoiceServerMessage(unknownJson))
        assertEquals(ready, afterUnknown)
    }

    @Test
    fun outputHoldResumeAndBargeInRespectGenerationBoundaries() {
        var state = VoiceSessionSnapshot(
            sessionId = "s-1",
            state = VoiceState.Speaking,
            generation = 5u,
            negotiatedFeatures = setOf(VOICE_FEATURE_PAUSE_OUTPUT),
        )
        // Hold current generation 5
        state = reduceVoice(state, VoiceCommand.OutputHold(5u, "turn-1"))
        assertEquals(5u, state.outputHeldGeneration)
        assertTrue(state.isOutputHeld)

        // Stale resume for generation 4 is ignored
        val afterStaleResume = reduceVoice(state, VoiceCommand.OutputResume(4u, "turn-0"))
        assertEquals(5u, afterStaleResume.outputHeldGeneration)

        // Matching resume clears hold and returns to Speaking
        state = reduceVoice(state, VoiceCommand.OutputResume(5u, "turn-1"))
        assertNull(state.outputHeldGeneration)
        assertEquals(VoiceState.Speaking, state.state)

        // Hold again then confirm barge_in on generation 5
        state = reduceVoice(state, VoiceCommand.OutputHold(5u, "turn-2"))
        assertEquals(5u, state.outputHeldGeneration)
        state = reduceVoice(state, VoiceCommand.BargeIn(5u))
        assertNull(state.outputHeldGeneration)
        assertEquals(5u, state.stoppedGeneration)
        assertEquals(VoiceState.Interrupted, state.state)

        // Late hold or resume for stopped generation 5 is ignored
        val lateHold = reduceVoice(state, VoiceCommand.OutputHold(5u, "turn-2"))
        assertNull(lateHold.outputHeldGeneration)
        val lateResume = reduceVoice(state, VoiceCommand.OutputResume(5u, "turn-2"))
        assertEquals(VoiceState.Interrupted, lateResume.state)
    }

    @Test
    fun pttPressEndCancelDeduplicateAndIgnoreStalePressIds() {
        var state = VoiceSessionSnapshot(
            sessionId = "s-1",
            state = VoiceState.Listening,
            negotiatedFeatures = setOf(VOICE_FEATURE_PUSH_TO_TALK),
            inputMode = VOICE_INPUT_MODE_HOLD,
        )
        state = reduceVoice(state, VoiceCommand.PttStart("press-1"))
        assertEquals("press-1", state.activePttPressId)

        // Overlapping press while press-1 is active is deduplicated
        state = reduceVoice(state, VoiceCommand.PttStart("press-2"))
        assertEquals("press-1", state.activePttPressId)

        // Stale end for wrong pressId is ignored
        state = reduceVoice(state, VoiceCommand.PttEnd("press-old"))
        assertEquals("press-1", state.activePttPressId)

        // Matching end clears active press
        state = reduceVoice(state, VoiceCommand.PttEnd("press-1"))
        assertNull(state.activePttPressId)

        // Start a second press and cancel it
        state = reduceVoice(state, VoiceCommand.PttStart("press-3"))
        state = reduceVoice(state, VoiceCommand.TranscriptPartial("partial"))
        state = reduceVoice(state, VoiceCommand.PttCancel("press-3"))
        assertNull(state.activePttPressId)
        assertEquals("", state.partialTranscript)
    }

    @Test
    fun inputModeSwitchWaitsForAckAndRetainsOldModeOnBusyRejection() {
        var state = VoiceSessionSnapshot(
            sessionId = "s-1",
            state = VoiceState.Listening,
            negotiatedFeatures = setOf(VOICE_FEATURE_PUSH_TO_TALK),
            inputMode = VOICE_INPUT_MODE_OPEN,
        )
        state = reduceVoice(state, VoiceCommand.InputModeRequested(VOICE_INPUT_MODE_HOLD))
        assertEquals("open", state.inputMode)
        assertEquals("hold", state.pendingInputMode)

        // Server rejects as busy -> keeps open mode and records reason
        state = reduceVoice(state, VoiceCommand.InputModeAck("hold", accepted = false, reason = "turn_in_progress"))
        assertEquals("open", state.inputMode)
        assertNull(state.pendingInputMode)
        assertEquals("turn_in_progress", state.inputModeRejectedReason)

        // Retry succeeds -> transitions to hold
        state = reduceVoice(state, VoiceCommand.InputModeRequested(VOICE_INPUT_MODE_HOLD))
        state = reduceVoice(state, VoiceCommand.InputModeAck("hold", accepted = true))
        assertEquals("hold", state.inputMode)
        assertNull(state.pendingInputMode)
        assertNull(state.inputModeRejectedReason)
    }

    @Test
    fun modelStatusEventUpdatesSnapshotAndDecodesVoiceSettingsView() {
        val statusJson = buildJsonObject {
            put("type", "model.status")
            put("version", 1)
            put("sessionId", "s-1")
            put("sequence", 7)
            put("stage", "tts")
            put("status", "loading")
            put("modelId", "kokoro-multi-lang-v1_1")
        }
        val state = reduceVoiceServerMessage(VoiceSessionSnapshot("s-1"), parseVoiceServerMessage(statusJson))
        assertEquals("tts", state.modelLoadingStatus?.stage)
        assertEquals("loading", state.modelLoadingStatus?.status)
        assertEquals("kokoro-multi-lang-v1_1", state.modelLoadingStatus?.modelId)

        val legacySettingsJson = """{"enabled":true,"defaultProvider":"volcengine","sttModel":"bigmodel","ttsModel":"","voice":"v1","language":"zh-CN","narrationModel":""}"""
        val decoded = mobileJson.decodeFromString(VoiceSettingsView.serializer(), legacySettingsJson)
        assertTrue(decoded.enabled)
        assertNull(decoded.capabilities)
        assertNull(decoded.routing)
        assertNull(decoded.workspaceScope)
    }

    @Test
    fun clientFeaturesIncludeSplitSpeechAndManagedModels() {
        assertTrue(VOICE_FEATURE_SPLIT_SPEECH in VOICE_CLIENT_FEATURES)
        assertTrue(VOICE_FEATURE_PAUSE_OUTPUT in VOICE_CLIENT_FEATURES)
        assertTrue(VOICE_FEATURE_PUSH_TO_TALK in VOICE_CLIENT_FEATURES)
        assertTrue(VOICE_FEATURE_MANAGED_MODELS in VOICE_CLIENT_FEATURES)
    }

    @Test
    fun staleReplyMessageAfterBargeInIsDroppedByStoppedGeneration() {
        var state = VoiceSessionSnapshot("s-1", VoiceState.Speaking, 5u)
        state = reduceVoice(state, VoiceCommand.BargeIn(5u))
        assertEquals(VoiceState.Interrupted, state.state)
        assertEquals(5u, state.stoppedGeneration)

        val staleReply = LiveVoiceServerMessage.ReplyMessage(
            turnId = "t-1",
            messageId = "m-stale",
            text = "stale caption",
            generation = 5u,
        )
        val afterStale = reduceVoiceServerMessage(state, staleReply)
        assertEquals(VoiceState.Interrupted, afterStale.state)
        assertEquals(5u, afterStale.generation)

        val freshReply = LiveVoiceServerMessage.ReplyMessage(
            turnId = "t-2",
            messageId = "m-fresh",
            text = "fresh caption",
            generation = 6u,
        )
        val afterFresh = reduceVoiceServerMessage(afterStale, freshReply)
        assertEquals(VoiceState.Speaking, afterFresh.state)
        assertEquals(6u, afterFresh.generation)
    }

    @Test
    fun recoverableErrorClassificationMatchesSpecCodes() {
        assertTrue(isRecoverableVoiceError("voice_stop_required", retryable = false))
        assertTrue(isRecoverableVoiceError("voice_turn_busy", retryable = false))
        assertTrue(isRecoverableVoiceError("voice_turn_limit", retryable = false))
        assertTrue(isRecoverableVoiceError("voice_stt_failed", retryable = false))
        assertTrue(isRecoverableVoiceError("voice_tts_failed", retryable = false))
        assertTrue(isRecoverableVoiceError("voice_format_unsupported", retryable = false))
        assertTrue(isRecoverableVoiceError("transient_network", retryable = true))
        assertFalse(isRecoverableVoiceError("voice_codec_unavailable", retryable = false))
    }
}
