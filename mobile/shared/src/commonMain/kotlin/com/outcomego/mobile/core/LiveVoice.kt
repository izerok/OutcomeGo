package com.outcomego.mobile.core

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put

@Serializable
data class VoiceAudioConfig(
    val codec: String = "opus",
    val sampleRate: Int,
    val channels: Int = 1,
    val frameMs: Int = 20,
    val maxFrameBytes: Int = 1500,
)

const val VOICE_PROTOCOL_VERSION: Int = 1
const val VOICE_FRAME_HEADER_BYTES: Int = 18
const val VOICE_MAX_OPUS_PACKET_BYTES: Int = 1_275
const val VOICE_MAX_FRAME_BYTES: Int = 1_500
const val VOICE_DEFAULT_END_SILENCE_MS: Int = 650
const val VOICE_MIN_END_SILENCE_MS: Int = 300
const val VOICE_MAX_END_SILENCE_MS: Int = 5_000
val VOICE_END_SILENCE_PRESETS: List<Int> = listOf(500, 900, 1_500, 2_500)
const val VOICE_INPUT_MODE_OPEN: String = "open"
const val VOICE_INPUT_MODE_HOLD: String = "hold"
const val VOICE_FEATURE_SPLIT_SPEECH: String = "splitSpeech"
const val VOICE_FEATURE_PAUSE_OUTPUT: String = "pauseOutput"
const val VOICE_FEATURE_PUSH_TO_TALK: String = "pushToTalk"
const val VOICE_FEATURE_MANAGED_MODELS: String = "managedModels"
val VOICE_CLIENT_FEATURES: List<String> = listOf(
    VOICE_FEATURE_SPLIT_SPEECH,
    VOICE_FEATURE_PAUSE_OUTPUT,
    VOICE_FEATURE_PUSH_TO_TALK,
    VOICE_FEATURE_MANAGED_MODELS,
)

val RECOVERABLE_VOICE_ERROR_CODES: Set<String> = setOf(
    "voice_stop_required",
    "voice_turn_busy",
    "voice_turn_limit",
    "voice_stt_failed",
    "voice_tts_failed",
    "voice_format_unsupported",
)

val PTT_CLEAR_VOICE_ERROR_CODES: Set<String> = setOf(
    "voice_stop_required",
    "voice_turn_busy",
    "voice_turn_limit",
)

fun isRecoverableVoiceError(code: String, retryable: Boolean): Boolean =
    retryable || code in RECOVERABLE_VOICE_ERROR_CODES

fun isGenerationStopped(stoppedGeneration: UInt?, generation: UInt): Boolean =
    stoppedGeneration != null && generation <= stoppedGeneration

data class VoiceSessionTicket(
    val id: String,
    val path: String,
    val protocols: List<String>,
    val input: VoiceAudioConfig,
    val output: VoiceAudioConfig,
)

data class VoiceFrame(
    val kind: Kind,
    val generation: UInt,
    val sequence: UInt,
    val timestampMs: UInt,
    val payload: ByteArray,
) {
    enum class Kind { Input, Output }
}

fun encodeVoiceFrame(frame: VoiceFrame): ByteArray {
    require(frame.payload.size <= VOICE_MAX_OPUS_PACKET_BYTES) { "Opus packet is too large" }
    val result = ByteArray(VOICE_FRAME_HEADER_BYTES + frame.payload.size)
    result[0] = 0x4f
    result[1] = 0x56
    result[2] = VOICE_PROTOCOL_VERSION.toByte()
    result[3] = if (frame.kind == VoiceFrame.Kind.Input) 1 else 2
    putUInt(result, 4, frame.generation)
    putUInt(result, 8, frame.sequence)
    putUInt(result, 12, frame.timestampMs)
    putUShort(result, 16, frame.payload.size)
    frame.payload.copyInto(result, VOICE_FRAME_HEADER_BYTES)
    return result
}

fun decodeVoiceFrame(bytes: ByteArray, expected: VoiceFrame.Kind? = null): VoiceFrame {
    require(bytes.size in VOICE_FRAME_HEADER_BYTES..VOICE_MAX_FRAME_BYTES) { "Voice frame length is invalid" }
    require(bytes[0].toInt() and 0xff == 0x4f && bytes[1].toInt() and 0xff == 0x56) { "Voice frame header is invalid" }
    require(bytes[2].toInt() and 0xff == VOICE_PROTOCOL_VERSION) { "Voice frame version is unsupported" }
    val kind = when (bytes[3].toInt() and 0xff) {
        1 -> VoiceFrame.Kind.Input
        2 -> VoiceFrame.Kind.Output
        else -> error("Voice frame direction is invalid")
    }
    require(expected == null || kind == expected) { "Voice frame direction is invalid" }
    val payloadSize = readUShort(bytes, 16)
    require(payloadSize <= VOICE_MAX_OPUS_PACKET_BYTES && payloadSize + VOICE_FRAME_HEADER_BYTES == bytes.size) { "Voice frame payload length is invalid" }
    return VoiceFrame(kind, readUInt(bytes, 4), readUInt(bytes, 8), readUInt(bytes, 12), bytes.copyOfRange(VOICE_FRAME_HEADER_BYTES, bytes.size))
}

fun voiceControl(type: String, sessionId: String, sequence: UInt, fields: JsonObject = JsonObject(emptyMap())): JsonObject = buildJsonObject {
    put("type", type)
    put("version", VOICE_PROTOCOL_VERSION)
    put("sessionId", sessionId)
    put("sequence", sequence.toLong())
    fields.forEach { (key, value) -> put(key, value) }
}

sealed interface LiveVoiceControlMessage {
    data class Hello(
        val echoCancellation: Boolean,
        val features: List<String>? = null,
        val inputMode: String? = null,
    ) : LiveVoiceControlMessage

    data object ClientReady : LiveVoiceControlMessage
    data object Stop : LiveVoiceControlMessage
    data class CancelTurn(val turnId: String? = null) : LiveVoiceControlMessage
    data class PlaybackAck(val generation: UInt, val frameSequence: UInt) : LiveVoiceControlMessage
    data class InputMode(val mode: String) : LiveVoiceControlMessage
    data class PttStart(val pressId: String) : LiveVoiceControlMessage
    data class PttEnd(val pressId: String) : LiveVoiceControlMessage
    data class PttCancel(val pressId: String) : LiveVoiceControlMessage
    data object Ping : LiveVoiceControlMessage
}

fun LiveVoiceControlMessage.toJson(sessionId: String, sequence: UInt): JsonObject = when (this) {
    is LiveVoiceControlMessage.Hello -> voiceControl(
        "hello",
        sessionId,
        sequence,
        buildJsonObject {
            put("echoCancellation", echoCancellation)
            if (!features.isNullOrEmpty()) {
                put("features", JsonArray(features.map(::JsonPrimitive)))
            }
            if (!inputMode.isNullOrBlank()) {
                put("inputMode", inputMode)
            }
        },
    )
    LiveVoiceControlMessage.ClientReady -> voiceControl("client_ready", sessionId, sequence)
    LiveVoiceControlMessage.Stop -> voiceControl("stop", sessionId, sequence)
    is LiveVoiceControlMessage.CancelTurn -> voiceControl(
        "cancel_turn",
        sessionId,
        sequence,
        buildJsonObject {
            turnId?.takeIf(String::isNotBlank)?.let { put("turnId", it) }
        },
    )
    is LiveVoiceControlMessage.PlaybackAck -> voiceControl(
        "playback.ack",
        sessionId,
        sequence,
        buildJsonObject {
            put("generation", generation.toLong())
            put("frameSequence", frameSequence.toLong())
        },
    )
    is LiveVoiceControlMessage.InputMode -> voiceControl(
        "input.mode",
        sessionId,
        sequence,
        buildJsonObject { put("mode", mode) },
    )
    is LiveVoiceControlMessage.PttStart -> voiceControl(
        "ptt.start",
        sessionId,
        sequence,
        buildJsonObject { put("pressId", pressId) },
    )
    is LiveVoiceControlMessage.PttEnd -> voiceControl(
        "ptt.end",
        sessionId,
        sequence,
        buildJsonObject { put("pressId", pressId) },
    )
    is LiveVoiceControlMessage.PttCancel -> voiceControl(
        "ptt.cancel",
        sessionId,
        sequence,
        buildJsonObject { put("pressId", pressId) },
    )
    LiveVoiceControlMessage.Ping -> voiceControl("ping", sessionId, sequence)
}

@Serializable
data class VoiceModelLoadingStatus(
    val stage: String,
    val status: String,
    val modelId: String? = null,
    val message: String? = null,
)

sealed interface LiveVoiceServerMessage {
    data class Ready(
        val input: VoiceAudioConfig? = null,
        val output: VoiceAudioConfig? = null,
        val echoCancellation: Boolean = false,
        val features: List<String> = emptyList(),
        val inputMode: String? = null,
        val vadMode: String? = null,
        val vadFallbackReason: String? = null,
    ) : LiveVoiceServerMessage

    data class SessionState(val state: String) : LiveVoiceServerMessage
    data class InputModeAck(val mode: String, val accepted: Boolean, val reason: String? = null) : LiveVoiceServerMessage
    data class TurnStarted(val turnId: String) : LiveVoiceServerMessage
    data class TranscriptPartial(val turnId: String, val text: String) : LiveVoiceServerMessage
    data class TranscriptFinal(val turnId: String, val text: String) : LiveVoiceServerMessage
    data class ReplyMessage(
        val turnId: String,
        val messageId: String,
        val text: String,
        val generation: UInt,
        val speakerBotId: String? = null,
        val replaces: String? = null,
    ) : LiveVoiceServerMessage

    data class AudioStarted(val turnId: String, val generation: UInt, val speakerBotId: String? = null) : LiveVoiceServerMessage
    data class AudioStopped(val generation: UInt, val reason: String) : LiveVoiceServerMessage
    data class OutputHold(val generation: UInt, val turnId: String) : LiveVoiceServerMessage
    data class OutputResume(val generation: UInt, val turnId: String) : LiveVoiceServerMessage
    data class BargeIn(val turnId: String, val generation: UInt) : LiveVoiceServerMessage
    data class ModelStatus(
        val stage: String,
        val status: String,
        val modelId: String? = null,
        val message: String? = null,
    ) : LiveVoiceServerMessage

    data class TurnCompleted(val turnId: String, val status: String) : LiveVoiceServerMessage
    data class Error(val code: String, val message: String, val retryable: Boolean = false) : LiveVoiceServerMessage
    data class Ended(val reason: String) : LiveVoiceServerMessage
    data object Pong : LiveVoiceServerMessage
    data class Unknown(val type: String) : LiveVoiceServerMessage
}

fun parseVoiceServerMessage(message: JsonObject): LiveVoiceServerMessage {
    val type = message.optString("type")
    return when (type) {
        "ready" -> LiveVoiceServerMessage.Ready(
            input = message["input"]?.let { runCatching { mobileJson.decodeFromJsonElement(VoiceAudioConfig.serializer(), it) }.getOrNull() },
            output = message["output"]?.let { runCatching { mobileJson.decodeFromJsonElement(VoiceAudioConfig.serializer(), it) }.getOrNull() },
            echoCancellation = message.optBoolean("echoCancellation", false),
            features = message.optStringList("features"),
            inputMode = message.optNullableString("inputMode"),
            vadMode = message.optNullableString("vadMode"),
            vadFallbackReason = message.optNullableString("vadFallbackReason"),
        )
        "session.state" -> LiveVoiceServerMessage.SessionState(message.optString("state"))
        "input.mode_ack" -> LiveVoiceServerMessage.InputModeAck(
            mode = message.optString("mode").ifBlank { VOICE_INPUT_MODE_OPEN },
            accepted = message.optBoolean("accepted", false),
            reason = message.optNullableString("reason"),
        )
        "turn.started" -> LiveVoiceServerMessage.TurnStarted(message.optString("turnId"))
        "transcript.partial" -> LiveVoiceServerMessage.TranscriptPartial(
            turnId = message.optString("turnId"),
            text = message.optString("text"),
        )
        "transcript.final" -> LiveVoiceServerMessage.TranscriptFinal(
            turnId = message.optString("turnId"),
            text = message.optString("text"),
        )
        "reply.message" -> LiveVoiceServerMessage.ReplyMessage(
            turnId = message.optString("turnId"),
            messageId = message.optString("messageId"),
            text = message.optString("text"),
            generation = message.optUInt("generation") ?: 0u,
            speakerBotId = message.optNullableString("speakerBotId"),
            replaces = message.optNullableString("replaces"),
        )
        "audio.started" -> LiveVoiceServerMessage.AudioStarted(
            turnId = message.optString("turnId"),
            generation = message.optUInt("generation") ?: 0u,
            speakerBotId = message.optNullableString("speakerBotId"),
        )
        "audio.stopped" -> LiveVoiceServerMessage.AudioStopped(
            generation = message.optUInt("generation") ?: 0u,
            reason = message.optString("reason"),
        )
        "output.hold" -> LiveVoiceServerMessage.OutputHold(
            generation = message.optUInt("generation") ?: 0u,
            turnId = message.optString("turnId"),
        )
        "output.resume" -> LiveVoiceServerMessage.OutputResume(
            generation = message.optUInt("generation") ?: 0u,
            turnId = message.optString("turnId"),
        )
        "barge_in" -> LiveVoiceServerMessage.BargeIn(
            turnId = message.optString("turnId"),
            generation = message.optUInt("generation") ?: 0u,
        )
        "model.status" -> LiveVoiceServerMessage.ModelStatus(
            stage = message.optString("stage"),
            status = message.optString("status"),
            modelId = message.optNullableString("modelId"),
            message = message.optNullableString("message"),
        )
        "turn.completed" -> LiveVoiceServerMessage.TurnCompleted(
            turnId = message.optString("turnId"),
            status = message.optString("status"),
        )
        "error" -> LiveVoiceServerMessage.Error(
            code = message.optString("code"),
            message = message.optString("message"),
            retryable = message.optBoolean("retryable", false),
        )
        "ended" -> LiveVoiceServerMessage.Ended(message.optString("reason"))
        "pong" -> LiveVoiceServerMessage.Pong
        else -> LiveVoiceServerMessage.Unknown(type)
    }
}

private fun JsonObject.optString(key: String): String =
    this[key]?.let { runCatching { it.jsonPrimitive.contentOrNull }.getOrNull() }.orEmpty()

private fun JsonObject.optNullableString(key: String): String? =
    this[key]?.let { runCatching { it.jsonPrimitive.contentOrNull }.getOrNull() }?.takeIf(String::isNotBlank)

private fun JsonObject.optBoolean(key: String, default: Boolean): Boolean =
    this[key]?.let { runCatching { it.jsonPrimitive.booleanOrNull }.getOrNull() } ?: default

private fun JsonObject.optUInt(key: String): UInt? =
    this[key]?.let { runCatching { it.jsonPrimitive.contentOrNull?.toULongOrNull()?.toUInt() }.getOrNull() }

private fun JsonObject.optStringList(key: String): List<String> =
    this[key]?.let { element ->
        runCatching {
            element.jsonArray.mapNotNull { item -> runCatching { item.jsonPrimitive.contentOrNull }.getOrNull() }
        }.getOrNull()
    }.orEmpty()

private fun putUShort(target: ByteArray, offset: Int, value: Int) {
    target[offset] = (value ushr 8).toByte()
    target[offset + 1] = value.toByte()
}

private fun putUInt(target: ByteArray, offset: Int, value: UInt) {
    target[offset] = (value shr 24).toByte()
    target[offset + 1] = (value shr 16).toByte()
    target[offset + 2] = (value shr 8).toByte()
    target[offset + 3] = value.toByte()
}

private fun readUShort(bytes: ByteArray, offset: Int): Int =
    ((bytes[offset].toInt() and 0xff) shl 8) or (bytes[offset + 1].toInt() and 0xff)

private fun readUInt(bytes: ByteArray, offset: Int): UInt =
    (((bytes[offset].toUInt() and 0xffu) shl 24) or
        ((bytes[offset + 1].toUInt() and 0xffu) shl 16) or
        ((bytes[offset + 2].toUInt() and 0xffu) shl 8) or
        (bytes[offset + 3].toUInt() and 0xffu))

@Serializable
data class VoiceSessionSnapshot(
    val sessionId: String,
    val state: VoiceState = VoiceState.Disconnected,
    val generation: UInt = 0u,
    val partialTranscript: String = "",
    val echoCancellation: Boolean = false,
    val input: VoiceAudioConfig? = null,
    val output: VoiceAudioConfig? = null,
    val negotiatedFeatures: Set<String> = emptySet(),
    val inputMode: String = VOICE_INPUT_MODE_OPEN,
    val pendingInputMode: String? = null,
    val inputModeRejectedReason: String? = null,
    val activePttPressId: String? = null,
    val outputHeldGeneration: UInt? = null,
    val stoppedGeneration: UInt? = null,
    val vadMode: String? = null,
    val vadFallbackReason: String? = null,
    val modelLoadingStatus: VoiceModelLoadingStatus? = null,
) {
    val supportsPauseOutput: Boolean get() = VOICE_FEATURE_PAUSE_OUTPUT in negotiatedFeatures
    val supportsPushToTalk: Boolean get() = VOICE_FEATURE_PUSH_TO_TALK in negotiatedFeatures
    val isOutputHeld: Boolean get() = outputHeldGeneration != null
}

@Serializable
enum class VoiceState { Disconnected, Connecting, Listening, Processing, Speaking, Interrupted, Reconnecting, Error, Ended }

sealed interface VoiceCommand {
    data class Hello(
        val sessionId: String,
        val echoCancellation: Boolean,
        val features: List<String> = emptyList(),
        val inputMode: String = VOICE_INPUT_MODE_OPEN,
    ) : VoiceCommand

    data object Ready : VoiceCommand
    data class ReadyNegotiated(
        val input: VoiceAudioConfig? = null,
        val output: VoiceAudioConfig? = null,
        val echoCancellation: Boolean? = null,
        val features: List<String> = emptyList(),
        val inputMode: String? = null,
        val vadMode: String? = null,
        val vadFallbackReason: String? = null,
    ) : VoiceCommand

    data class InputModeRequested(val mode: String) : VoiceCommand
    data class InputModeAck(val mode: String, val accepted: Boolean, val reason: String? = null) : VoiceCommand
    data class PttStart(val pressId: String) : VoiceCommand
    data class PttEnd(val pressId: String) : VoiceCommand
    data class PttCancel(val pressId: String) : VoiceCommand
    data class TranscriptPartial(val text: String) : VoiceCommand
    data class TranscriptFinal(val text: String) : VoiceCommand
    data class ReplyMessage(val generation: UInt, val messageId: String, val text: String) : VoiceCommand
    data class AudioStarted(val generation: UInt) : VoiceCommand
    data class OutputHold(val generation: UInt, val turnId: String = "") : VoiceCommand
    data class OutputResume(val generation: UInt, val turnId: String = "") : VoiceCommand
    data class AudioStopped(val generation: UInt) : VoiceCommand
    data class BargeIn(val generation: UInt) : VoiceCommand
    data class ModelStatus(
        val stage: String,
        val status: String,
        val modelId: String? = null,
        val message: String? = null,
    ) : VoiceCommand

    data object UnknownEvent : VoiceCommand
    data object Ended : VoiceCommand
    data class Failure(val message: String) : VoiceCommand
}

fun reduceVoice(snapshot: VoiceSessionSnapshot, command: VoiceCommand): VoiceSessionSnapshot = when (command) {
    is VoiceCommand.Hello -> snapshot.copy(
        sessionId = command.sessionId,
        state = VoiceState.Connecting,
        echoCancellation = command.echoCancellation,
        negotiatedFeatures = emptySet(),
        inputMode = VOICE_INPUT_MODE_OPEN,
        pendingInputMode = null,
        inputModeRejectedReason = null,
        activePttPressId = null,
        outputHeldGeneration = null,
        stoppedGeneration = null,
        vadMode = null,
        vadFallbackReason = null,
        modelLoadingStatus = null,
    )
    VoiceCommand.Ready -> snapshot.copy(state = VoiceState.Listening)
    is VoiceCommand.ReadyNegotiated -> {
        val features = command.features.toSet()
        val negotiatedMode = if (VOICE_FEATURE_PUSH_TO_TALK in features && command.inputMode == VOICE_INPUT_MODE_HOLD) {
            VOICE_INPUT_MODE_HOLD
        } else {
            VOICE_INPUT_MODE_OPEN
        }
        snapshot.copy(
            state = VoiceState.Listening,
            input = command.input ?: snapshot.input,
            output = command.output ?: snapshot.output,
            echoCancellation = command.echoCancellation ?: snapshot.echoCancellation,
            negotiatedFeatures = features,
            inputMode = negotiatedMode,
            pendingInputMode = null,
            inputModeRejectedReason = null,
            activePttPressId = null,
            vadMode = command.vadMode,
            vadFallbackReason = command.vadFallbackReason,
        )
    }
    is VoiceCommand.InputModeRequested -> {
        if (!snapshot.supportsPushToTalk) {
            snapshot.copy(inputModeRejectedReason = "unsupported")
        } else if (command.mode == snapshot.inputMode && snapshot.pendingInputMode == null) {
            snapshot.copy(inputModeRejectedReason = null)
        } else {
            snapshot.copy(pendingInputMode = command.mode, inputModeRejectedReason = null)
        }
    }
    is VoiceCommand.InputModeAck -> {
        if (command.accepted) {
            val resolvedMode = if (command.mode == VOICE_INPUT_MODE_HOLD) VOICE_INPUT_MODE_HOLD else VOICE_INPUT_MODE_OPEN
            snapshot.copy(
                inputMode = resolvedMode,
                pendingInputMode = null,
                inputModeRejectedReason = null,
                activePttPressId = if (resolvedMode == VOICE_INPUT_MODE_OPEN) null else snapshot.activePttPressId,
            )
        } else {
            snapshot.copy(
                pendingInputMode = null,
                inputModeRejectedReason = command.reason ?: "busy",
            )
        }
    }
    is VoiceCommand.PttStart -> {
        if (!snapshot.supportsPushToTalk || snapshot.inputMode != VOICE_INPUT_MODE_HOLD || command.pressId.isBlank()) {
            snapshot
        } else if (snapshot.activePttPressId != null) {
            // Deduplicate overlapping press events while an active press is already in flight.
            snapshot
        } else {
            snapshot.copy(activePttPressId = command.pressId)
        }
    }
    is VoiceCommand.PttEnd -> {
        if (snapshot.activePttPressId != null && snapshot.activePttPressId == command.pressId) {
            snapshot.copy(activePttPressId = null)
        } else {
            snapshot
        }
    }
    is VoiceCommand.PttCancel -> {
        if (snapshot.activePttPressId != null && snapshot.activePttPressId == command.pressId) {
            snapshot.copy(activePttPressId = null, partialTranscript = "")
        } else {
            snapshot
        }
    }
    is VoiceCommand.TranscriptPartial -> snapshot.copy(state = VoiceState.Listening, partialTranscript = command.text.take(8_000))
    is VoiceCommand.TranscriptFinal -> snapshot.copy(state = VoiceState.Processing, partialTranscript = command.text.take(20_000))
    is VoiceCommand.ReplyMessage -> {
        if (isGenerationStopped(snapshot.stoppedGeneration, command.generation)) {
            snapshot
        } else {
            snapshot.copy(
                state = VoiceState.Speaking,
                generation = maxOf(snapshot.generation, command.generation),
            )
        }
    }
    is VoiceCommand.AudioStarted -> {
        if (isGenerationStopped(snapshot.stoppedGeneration, command.generation)) {
            snapshot
        } else {
            val clearHold = snapshot.outputHeldGeneration?.let { command.generation > it } == true
            snapshot.copy(
                state = VoiceState.Speaking,
                generation = maxOf(snapshot.generation, command.generation),
                outputHeldGeneration = if (clearHold) null else snapshot.outputHeldGeneration,
            )
        }
    }
    is VoiceCommand.OutputHold -> {
        if (snapshot.stoppedGeneration?.let { command.generation <= it } == true) {
            snapshot
        } else {
            snapshot.copy(
                generation = maxOf(snapshot.generation, command.generation),
                outputHeldGeneration = command.generation,
            )
        }
    }
    is VoiceCommand.OutputResume -> {
        val isStopped = snapshot.stoppedGeneration?.let { command.generation <= it } == true
        if (isStopped || snapshot.outputHeldGeneration != command.generation) {
            snapshot
        } else {
            snapshot.copy(
                state = VoiceState.Speaking,
                outputHeldGeneration = null,
            )
        }
    }
    is VoiceCommand.AudioStopped -> {
        val nextStopped = maxOf(snapshot.stoppedGeneration ?: 0u, command.generation)
        val clearHold = snapshot.outputHeldGeneration?.let { it <= nextStopped } == true
        snapshot.copy(
            state = VoiceState.Interrupted,
            generation = maxOf(snapshot.generation, command.generation),
            stoppedGeneration = nextStopped,
            outputHeldGeneration = if (clearHold) null else snapshot.outputHeldGeneration,
        )
    }
    is VoiceCommand.BargeIn -> {
        val nextStopped = maxOf(snapshot.stoppedGeneration ?: 0u, command.generation)
        val clearHold = snapshot.outputHeldGeneration?.let { it <= nextStopped } == true
        snapshot.copy(
            state = VoiceState.Interrupted,
            generation = maxOf(snapshot.generation, command.generation),
            stoppedGeneration = nextStopped,
            outputHeldGeneration = if (clearHold) null else snapshot.outputHeldGeneration,
            partialTranscript = "",
        )
    }
    is VoiceCommand.ModelStatus -> snapshot.copy(
        modelLoadingStatus = VoiceModelLoadingStatus(
            stage = command.stage,
            status = command.status,
            modelId = command.modelId,
            message = command.message,
        ),
    )
    VoiceCommand.UnknownEvent -> snapshot
    VoiceCommand.Ended -> snapshot.copy(
        state = VoiceState.Ended,
        activePttPressId = null,
        outputHeldGeneration = null,
    )
    is VoiceCommand.Failure -> snapshot.copy(
        state = VoiceState.Error,
        partialTranscript = command.message.take(500),
        activePttPressId = null,
        outputHeldGeneration = null,
    )
}

fun reduceVoiceServerMessage(snapshot: VoiceSessionSnapshot, message: LiveVoiceServerMessage): VoiceSessionSnapshot =
    when (message) {
        is LiveVoiceServerMessage.Ready -> reduceVoice(
            snapshot,
            VoiceCommand.ReadyNegotiated(
                input = message.input,
                output = message.output,
                echoCancellation = message.echoCancellation,
                features = message.features,
                inputMode = message.inputMode,
                vadMode = message.vadMode,
                vadFallbackReason = message.vadFallbackReason,
            ),
        )
        is LiveVoiceServerMessage.InputModeAck -> reduceVoice(
            snapshot,
            VoiceCommand.InputModeAck(message.mode, message.accepted, message.reason),
        )
        is LiveVoiceServerMessage.TranscriptPartial -> reduceVoice(
            snapshot,
            VoiceCommand.TranscriptPartial(message.text),
        )
        is LiveVoiceServerMessage.TranscriptFinal -> reduceVoice(
            snapshot,
            VoiceCommand.TranscriptFinal(message.text),
        )
        is LiveVoiceServerMessage.ReplyMessage -> reduceVoice(
            snapshot,
            VoiceCommand.ReplyMessage(message.generation, message.messageId, message.text),
        )
        is LiveVoiceServerMessage.AudioStarted -> reduceVoice(
            snapshot,
            VoiceCommand.AudioStarted(message.generation),
        )
        is LiveVoiceServerMessage.OutputHold -> reduceVoice(
            snapshot,
            VoiceCommand.OutputHold(message.generation, message.turnId),
        )
        is LiveVoiceServerMessage.OutputResume -> reduceVoice(
            snapshot,
            VoiceCommand.OutputResume(message.generation, message.turnId),
        )
        is LiveVoiceServerMessage.AudioStopped -> reduceVoice(
            snapshot,
            VoiceCommand.AudioStopped(message.generation),
        )
        is LiveVoiceServerMessage.BargeIn -> reduceVoice(
            snapshot,
            VoiceCommand.BargeIn(message.generation),
        )
        is LiveVoiceServerMessage.ModelStatus -> reduceVoice(
            snapshot,
            VoiceCommand.ModelStatus(message.stage, message.status, message.modelId, message.message),
        )
        is LiveVoiceServerMessage.Error -> reduceVoice(
            snapshot,
            VoiceCommand.Failure(message.message),
        )
        is LiveVoiceServerMessage.Ended -> reduceVoice(snapshot, VoiceCommand.Ended)
        is LiveVoiceServerMessage.SessionState,
        is LiveVoiceServerMessage.TurnStarted,
        is LiveVoiceServerMessage.TurnCompleted,
        LiveVoiceServerMessage.Pong,
        is LiveVoiceServerMessage.Unknown,
        -> reduceVoice(snapshot, VoiceCommand.UnknownEvent)
    }

interface LiveVoicePlatform {
    suspend fun openCapture(config: VoiceAudioConfig): VoiceCaptureStream
    suspend fun openPlayback(config: VoiceAudioConfig): VoicePlaybackSink
    suspend fun requestMicrophone(): Boolean
    suspend fun closeAudio()
}

interface VoiceCaptureStream { suspend fun nextFrame(): ByteArray?; suspend fun close() }
interface VoicePlaybackSink { suspend fun play(frame: ByteArray); suspend fun stop(); suspend fun close() }
