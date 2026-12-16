package com.outcomego.platform

import com.outcomego.android.data.MobileFeatureApi
import com.outcomego.mobile.core.HttpMethod
import com.outcomego.mobile.core.LiveVoiceControlMessage
import com.outcomego.mobile.core.LiveVoiceServerMessage
import com.outcomego.mobile.core.PTT_CLEAR_VOICE_ERROR_CODES
import com.outcomego.mobile.core.VOICE_CLIENT_FEATURES
import com.outcomego.mobile.core.VOICE_FEATURE_PUSH_TO_TALK
import com.outcomego.mobile.core.VOICE_INPUT_MODE_HOLD
import com.outcomego.mobile.core.VOICE_INPUT_MODE_OPEN
import com.outcomego.mobile.core.VoiceFrame
import com.outcomego.mobile.core.VoiceModelLoadingStatus
import com.outcomego.mobile.core.decodeVoiceFrame
import com.outcomego.mobile.core.encodeVoiceFrame
import com.outcomego.mobile.core.isGenerationStopped
import com.outcomego.mobile.core.isRecoverableVoiceError
import com.outcomego.mobile.core.parseVoiceServerMessage
import com.outcomego.mobile.core.toJson
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import java.util.UUID
import java.util.concurrent.TimeUnit

enum class AndroidLiveVoiceState { Idle, Connecting, Listening, Processing, Speaking, Interrupted, Reconnecting, Error }

data class AndroidLiveVoiceTranscript(
    val id: String,
    val role: Role,
    val text: String,
    /** The bot that spoke this line in a group call; null in a one-bot call or for the user. */
    val speakerBotId: String? = null,
) {
    enum class Role { User, Assistant }
}

data class AndroidLiveVoiceSnapshot(
    val state: AndroidLiveVoiceState = AndroidLiveVoiceState.Idle,
    val partialTranscript: String = "",
    val error: String? = null,
    val transcript: List<AndroidLiveVoiceTranscript> = emptyList(),
    /** The bot whose voice is playing now, so a group call can light up the right face. */
    val speakerBotId: String? = null,
    /** True while the user is mid-utterance. */
    val userSpeaking: Boolean = false,
    val negotiatedFeatures: Set<String> = emptySet(),
    val inputMode: String = VOICE_INPUT_MODE_OPEN,
    val pendingInputMode: String? = null,
    val inputModeNotice: String? = null,
    /** Non-fatal recoverable notice that keeps the live call open. */
    val notice: String? = null,
    val activePttPressId: String? = null,
    val outputHeld: Boolean = false,
    val echoCancellation: Boolean = false,
    val vadMode: String? = null,
    val vadFallbackReason: String? = null,
    val modelLoadingStatus: VoiceModelLoadingStatus? = null,
    val microphoneMuted: Boolean = false,
) {
    val supportsPushToTalk: Boolean get() = VOICE_FEATURE_PUSH_TO_TALK in negotiatedFeatures
    val pttPressed: Boolean get() = activePttPressId != null
}

/** Native Android client for the authenticated realtime voice protocol. */
class AndroidLiveVoiceSession(
    private val api: MobileFeatureApi,
    private val audio: LiveVoiceAudio,
    private val scope: CoroutineScope,
    private val onSnapshot: (AndroidLiveVoiceSnapshot) -> Unit,
    private val onTranscript: (String, Boolean, String?) -> Unit = { _, _, _ -> },
) {
    private val http = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .build()
    private val sendLock = Any()
    private val transcriptLock = Any()
    @Volatile private var socket: WebSocket? = null
    private var captureJob: Job? = null
    @Volatile private var sessionId: String? = null
    private var sequence = 0u
    private var inputSequence = 0u
    @Volatile private var stoppedGeneration: UInt? = null
    @Volatile private var currentOutputGeneration: UInt? = null
    @Volatile private var microphoneMuted = false
    @Volatile private var speakerMuted = false
    @Volatile private var serverReady = false
    @Volatile private var inputMode = VOICE_INPUT_MODE_OPEN
    @Volatile private var activePttPressId: String? = null
    @Volatile private var outputHeld = false
    @Volatile private var echoCancellation = false
    private var pendingInputMode: String? = null
    private var inputModeNotice: String? = null
    private var notice: String? = null
    private var negotiatedFeatures: Set<String> = emptySet()
    private var vadMode: String? = null
    private var vadFallbackReason: String? = null
    private var modelLoadingStatus: VoiceModelLoadingStatus? = null
    private var requestedInputMode: String = VOICE_INPUT_MODE_OPEN
    private var advertiseCapabilities: Boolean = true
    private var lastState: AndroidLiveVoiceState = AndroidLiveVoiceState.Idle
    private var lastPartialTranscript: String = ""
    private var speakerBotId: String? = null
    private var userSpeaking = false
    private val transcript = mutableListOf<AndroidLiveVoiceTranscript>()

    /** [participantBotIds] is set for a group call: the bots that may answer, the default speaker being [botId]. */
    fun start(
        botId: String,
        channelId: String,
        participantBotIds: List<String> = emptyList(),
        initialInputMode: String = VOICE_INPUT_MODE_OPEN,
        advertiseCapabilities: Boolean = true,
    ) {
        if (sessionId != null) return
        synchronized(transcriptLock) { transcript.clear() }
        synchronized(sendLock) { sequence = 0u }
        inputSequence = 0u
        microphoneMuted = false
        speakerMuted = false
        serverReady = false
        stoppedGeneration = null
        currentOutputGeneration = null
        speakerBotId = null
        userSpeaking = false
        negotiatedFeatures = emptySet()
        inputMode = VOICE_INPUT_MODE_OPEN
        pendingInputMode = null
        inputModeNotice = null
        notice = null
        activePttPressId = null
        outputHeld = false
        echoCancellation = false
        vadMode = null
        vadFallbackReason = null
        modelLoadingStatus = null
        lastPartialTranscript = ""
        this.requestedInputMode = if (initialInputMode == VOICE_INPUT_MODE_HOLD) VOICE_INPUT_MODE_HOLD else VOICE_INPUT_MODE_OPEN
        this.advertiseCapabilities = advertiseCapabilities
        emit(AndroidLiveVoiceState.Connecting)
        scope.launch {
            runCatching {
                val ticket = api.request(
                    HttpMethod.POST,
                    "/api/voice/sessions",
                    buildJsonObject {
                        put("botId", botId)
                        put("channelId", channelId)
                        put("clientPlatform", "android")
                        put("clientInstanceId", "android:${UUID.randomUUID()}")
                        if (participantBotIds.isNotEmpty()) {
                            put("participantBotIds", kotlinx.serialization.json.JsonArray(participantBotIds.map(::JsonPrimitive)))
                        }
                    },
                )
                val id = ticket.string("id")
                val path = ticket.string("path")
                val protocols = ticket["protocols"]?.jsonArray?.mapNotNull { it.jsonPrimitive.contentOrNull }.orEmpty()
                require(id.isNotBlank() && path.isNotBlank() && protocols.size == 2) {
                    "The server returned an invalid voice ticket"
                }
                sessionId = id
                val capabilities = audio.start()
                echoCancellation = capabilities.echoCancellation
                openSocket(path, protocols, capabilities)
            }.onFailure { error -> fail(error.message ?: "Realtime voice is unavailable") }
        }
    }

    fun stop() {
        val id = sessionId
        captureJob?.cancel()
        captureJob = null
        activePttPressId?.let { pressId ->
            sendControl(LiveVoiceControlMessage.PttCancel(pressId))
        }
        sendControl(LiveVoiceControlMessage.Stop)
        sessionId = null
        serverReady = false
        stoppedGeneration = null
        currentOutputGeneration = null
        speakerBotId = null
        userSpeaking = false
        activePttPressId = null
        outputHeld = false
        echoCancellation = false
        pendingInputMode = null
        inputModeNotice = null
        notice = null
        negotiatedFeatures = emptySet()
        vadMode = null
        vadFallbackReason = null
        modelLoadingStatus = null
        lastPartialTranscript = ""
        synchronized(sendLock) {
            socket?.close(1000, "Voice session stopped")
            socket = null
        }
        audio.close()
        if (id != null) scope.launch { runCatching { api.request(HttpMethod.DELETE, "/api/voice/sessions/$id") } }
        emit(AndroidLiveVoiceState.Idle)
    }

    fun setMicrophoneMuted(muted: Boolean) {
        microphoneMuted = muted
        if (muted && activePttPressId != null) {
            pttCancel()
            return
        }
        emitCurrent()
    }

    fun setSpeakerMuted(muted: Boolean) {
        speakerMuted = muted
        emitCurrent()
    }

    fun cancelTurn() {
        if (sessionId == null) return
        val generationToStop = currentOutputGeneration
        if (generationToStop != null) {
            stoppedGeneration = maxOf(stoppedGeneration ?: 0u, generationToStop)
        }
        audio.stopPlayback(generationToStop)
        outputHeld = false
        speakerBotId = null
        notice = null
        sendControl(LiveVoiceControlMessage.CancelTurn())
        emit(AndroidLiveVoiceState.Interrupted)
    }

    fun setInputMode(mode: String) {
        val normalized = if (mode == VOICE_INPUT_MODE_HOLD) VOICE_INPUT_MODE_HOLD else VOICE_INPUT_MODE_OPEN
        if (VOICE_FEATURE_PUSH_TO_TALK !in negotiatedFeatures) {
            inputModeNotice = "ptt_unsupported"
            emitCurrent()
            return
        }
        if (normalized == inputMode && pendingInputMode == null) return
        if (activePttPressId != null) {
            inputModeNotice = "busy"
            emitCurrent()
            return
        }
        pendingInputMode = normalized
        inputModeNotice = null
        sendControl(LiveVoiceControlMessage.InputMode(normalized))
        emitCurrent()
    }

    fun pttStart() {
        if (VOICE_FEATURE_PUSH_TO_TALK !in negotiatedFeatures || inputMode != VOICE_INPUT_MODE_HOLD) return
        if (microphoneMuted || activePttPressId != null || !serverReady) return
        val pressId = UUID.randomUUID().toString()
        activePttPressId = pressId
        inputModeNotice = null
        notice = null
        sendControl(LiveVoiceControlMessage.PttStart(pressId))
        emitCurrent()
    }

    fun pttEnd() {
        val pressId = activePttPressId ?: return
        activePttPressId = null
        sendControl(LiveVoiceControlMessage.PttEnd(pressId))
        emitCurrent()
    }

    fun pttCancel() {
        val pressId = activePttPressId ?: return
        activePttPressId = null
        userSpeaking = false
        lastPartialTranscript = ""
        sendControl(LiveVoiceControlMessage.PttCancel(pressId))
        emitCurrent()
    }

    private fun openSocket(path: String, protocols: List<String>, capabilities: LiveVoiceAudioCapabilities) {
        val server = requireNotNull(api.serverAddress) { "Sign in to a server first" }
        val socketUrl = server.trimEnd('/')
            .replaceFirst("https://", "wss://")
            .replaceFirst("http://", "ws://") + path
        val request = Request.Builder()
            .url(socketUrl)
            .header("Sec-WebSocket-Protocol", protocols.joinToString(", "))
            .build()
        val created = http.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                val hello = if (advertiseCapabilities) {
                    LiveVoiceControlMessage.Hello(
                        echoCancellation = capabilities.echoCancellation,
                        features = VOICE_CLIENT_FEATURES,
                        inputMode = requestedInputMode,
                    )
                } else {
                    LiveVoiceControlMessage.Hello(echoCancellation = capabilities.echoCancellation)
                }
                sendControl(hello, webSocket)
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                handleControl(text)
            }

            override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
                runCatching { handleOutput(bytes.toByteArray()) }
                    .onFailure { fail(it.message ?: "Invalid voice audio frame") }
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                if (sessionId != null) fail(t.message ?: "Voice connection failed")
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                if (sessionId != null && code != 1000) fail("Voice connection closed ($code)")
            }
        })
        synchronized(sendLock) {
            socket = created
        }
    }

    private fun startCapture() {
        captureJob = scope.launch(Dispatchers.IO) {
            val readBuffer = ShortArray(960)
            val frame = ShortArray(960)
            var frameSamples = 0
            while (isActive && sessionId != null && serverReady) {
                val count = audio.read(readBuffer)
                if (count <= 0) continue
                if (!LiveVoicePlaybackGate.shouldTransmitInput(microphoneMuted, inputMode, activePttPressId)) {
                    frameSamples = 0
                    continue
                }
                var offset = 0
                while (offset < count) {
                    val copied = minOf(count - offset, frame.size - frameSamples)
                    readBuffer.copyInto(frame, frameSamples, offset, offset + copied)
                    frameSamples += copied
                    offset += copied
                    if (frameSamples == frame.size) {
                        val payload = audio.encodeInputFrame(frame)
                        val packet = encodeVoiceFrame(
                            VoiceFrame(
                                VoiceFrame.Kind.Input,
                                0u,
                                inputSequence++,
                                (System.currentTimeMillis() and 0xffffffffL).toUInt(),
                                payload,
                            ),
                        )
                        socket?.send(ByteString.of(*packet))
                        frameSamples = 0
                    }
                }
            }
        }
    }

    internal fun handleControl(text: String) {
        val raw = runCatching {
            com.outcomego.mobile.core.mobileJson.parseToJsonElement(text).jsonObject
        }.getOrNull() ?: return
        when (val msg = parseVoiceServerMessage(raw)) {
            is LiveVoiceServerMessage.Ready -> {
                negotiatedFeatures = msg.features.toSet()
                echoCancellation = msg.echoCancellation
                vadMode = msg.vadMode
                vadFallbackReason = msg.vadFallbackReason
                val negotiatedPtt = VOICE_FEATURE_PUSH_TO_TALK in negotiatedFeatures
                if (negotiatedPtt && msg.inputMode == VOICE_INPUT_MODE_HOLD) {
                    inputMode = VOICE_INPUT_MODE_HOLD
                } else {
                    inputMode = VOICE_INPUT_MODE_OPEN
                    if (requestedInputMode == VOICE_INPUT_MODE_HOLD && !negotiatedPtt) {
                        // Never silently open a microphone the user configured as hold-only.
                        microphoneMuted = true
                        inputModeNotice = "ptt_unsupported"
                    }
                }
                sendControl(LiveVoiceControlMessage.ClientReady)
                serverReady = true
                if (captureJob == null && sessionId != null) startCapture()
                emit(AndroidLiveVoiceState.Listening)
            }
            is LiveVoiceServerMessage.InputModeAck -> {
                pendingInputMode = null
                if (msg.accepted) {
                    inputMode = if (msg.mode == VOICE_INPUT_MODE_HOLD) VOICE_INPUT_MODE_HOLD else VOICE_INPUT_MODE_OPEN
                    inputModeNotice = null
                    if (inputMode == VOICE_INPUT_MODE_OPEN) activePttPressId = null
                } else {
                    inputModeNotice = msg.reason ?: "busy"
                }
                emitCurrent()
            }
            is LiveVoiceServerMessage.TurnStarted -> {
                userSpeaking = true
                notice = null
                emit(AndroidLiveVoiceState.Listening)
            }
            is LiveVoiceServerMessage.TranscriptPartial -> {
                onTranscript(msg.text, false, msg.turnId)
                // An empty partial is how the server withdraws a turn it discarded as noise.
                userSpeaking = msg.text.isNotEmpty()
                lastPartialTranscript = msg.text
                emit(AndroidLiveVoiceState.Listening, partialTranscript = msg.text)
            }
            is LiveVoiceServerMessage.TranscriptFinal -> {
                onTranscript(msg.text, true, msg.turnId)
                userSpeaking = false
                lastPartialTranscript = ""
                if (msg.text.isNotBlank()) {
                    synchronized(transcriptLock) {
                        transcript += AndroidLiveVoiceTranscript(
                            id = "${msg.turnId}:user",
                            role = AndroidLiveVoiceTranscript.Role.User,
                            text = msg.text,
                        )
                    }
                }
                emit(AndroidLiveVoiceState.Processing)
            }
            is LiveVoiceServerMessage.ReplyMessage -> {
                if (isGenerationStopped(stoppedGeneration, msg.generation)) return
                currentOutputGeneration = maxOf(currentOutputGeneration ?: 0u, msg.generation)
                if (msg.text.isNotBlank()) {
                    val entry = AndroidLiveVoiceTranscript(
                        id = msg.messageId,
                        role = AndroidLiveVoiceTranscript.Role.Assistant,
                        text = msg.text,
                        speakerBotId = msg.speakerBotId,
                    )
                    // A reply spoken while it was still being written shows the sentences so far first;
                    // the saved message replaces that line instead of adding a second one.
                    val replaced = msg.replaces.orEmpty()
                    synchronized(transcriptLock) {
                        val at = if (replaced.isBlank()) -1 else transcript.indexOfFirst { it.id == replaced }
                        if (at >= 0) transcript[at] = entry else transcript += entry
                    }
                }
                emit(AndroidLiveVoiceState.Speaking)
            }
            is LiveVoiceServerMessage.AudioStarted -> {
                if (isGenerationStopped(stoppedGeneration, msg.generation)) return
                currentOutputGeneration = maxOf(currentOutputGeneration ?: 0u, msg.generation)
                speakerBotId = msg.speakerBotId
                outputHeld = false
                emit(AndroidLiveVoiceState.Speaking)
            }
            is LiveVoiceServerMessage.OutputHold -> {
                if (audio.holdPlayback(msg.generation)) {
                    outputHeld = true
                    emitCurrent()
                }
            }
            is LiveVoiceServerMessage.OutputResume -> {
                if (audio.resumePlayback(msg.generation)) {
                    outputHeld = false
                    emit(AndroidLiveVoiceState.Speaking)
                }
            }
            is LiveVoiceServerMessage.BargeIn -> {
                stoppedGeneration = maxOf(stoppedGeneration ?: 0u, msg.generation)
                audio.stopPlayback(msg.generation)
                outputHeld = false
                speakerBotId = null
                emit(AndroidLiveVoiceState.Interrupted)
            }
            is LiveVoiceServerMessage.AudioStopped -> {
                stoppedGeneration = maxOf(stoppedGeneration ?: 0u, msg.generation)
                audio.stopPlayback(msg.generation)
                outputHeld = false
                speakerBotId = null
                emit(AndroidLiveVoiceState.Interrupted)
            }
            is LiveVoiceServerMessage.ModelStatus -> {
                modelLoadingStatus = VoiceModelLoadingStatus(
                    stage = msg.stage,
                    status = msg.status,
                    modelId = msg.modelId,
                    message = msg.message,
                )
                emitCurrent()
            }
            is LiveVoiceServerMessage.Ended -> stop()
            is LiveVoiceServerMessage.Error -> {
                if (isRecoverableVoiceError(msg.code, msg.retryable)) {
                    notice = msg.message.ifBlank { msg.code.ifBlank { "Voice request could not be completed" } }
                    if (msg.code in PTT_CLEAR_VOICE_ERROR_CODES) {
                        activePttPressId = null
                        userSpeaking = false
                    }
                    if (msg.code == "voice_stt_failed") {
                        userSpeaking = false
                        lastPartialTranscript = ""
                    }
                    emitCurrent()
                } else {
                    fail(msg.message.ifBlank { "Voice session failed" })
                }
            }
            is LiveVoiceServerMessage.SessionState,
            is LiveVoiceServerMessage.TurnCompleted,
            LiveVoiceServerMessage.Pong,
            is LiveVoiceServerMessage.Unknown,
            -> Unit
        }
    }

    private fun handleOutput(bytes: ByteArray) {
        val frame = decodeVoiceFrame(bytes, VoiceFrame.Kind.Output)
        if (isGenerationStopped(stoppedGeneration, frame.generation)) return
        if (speakerMuted) {
            if (!outputHeld) {
                sendControl(LiveVoiceControlMessage.PlaybackAck(frame.generation, frame.sequence))
            }
            return
        }
        audio.playOutputPacket(frame.payload, frame.generation, frame.sequence) { generation, sequence ->
            sendControl(LiveVoiceControlMessage.PlaybackAck(generation, sequence))
        }
    }

    private fun sendControl(message: LiveVoiceControlMessage, targetSocket: WebSocket? = null) {
        synchronized(sendLock) {
            val activeSocket = targetSocket ?: socket ?: return
            val encoded = com.outcomego.mobile.core.mobileJson.encodeToString(
                JsonObject.serializer(),
                message.toJson(sessionId.orEmpty(), sequence++),
            )
            activeSocket.send(encoded)
        }
    }

    private fun fail(message: String) {
        val id = sessionId
        sessionId = null
        serverReady = false
        captureJob?.cancel()
        captureJob = null
        activePttPressId = null
        outputHeld = false
        pendingInputMode = null
        synchronized(sendLock) {
            socket?.close(1011, message.take(120))
            socket = null
        }
        audio.close()
        if (id != null) {
            scope.launch { runCatching { api.request(HttpMethod.DELETE, "/api/voice/sessions/$id") } }
        }
        emit(AndroidLiveVoiceState.Error, error = message)
    }

    private fun emitCurrent() {
        val state = when {
            sessionId == null && lastState == AndroidLiveVoiceState.Idle -> AndroidLiveVoiceState.Idle
            lastState == AndroidLiveVoiceState.Idle -> AndroidLiveVoiceState.Connecting
            else -> lastState
        }
        emit(state, partialTranscript = lastPartialTranscript)
    }

    private fun emit(
        state: AndroidLiveVoiceState,
        partialTranscript: String = "",
        error: String? = null,
    ) {
        lastState = state
        if (state != AndroidLiveVoiceState.Listening) lastPartialTranscript = partialTranscript
        val transcriptCopy = synchronized(transcriptLock) { transcript.toList() }
        onSnapshot(
            AndroidLiveVoiceSnapshot(
                state = state,
                partialTranscript = partialTranscript,
                error = error,
                transcript = transcriptCopy,
                speakerBotId = speakerBotId,
                userSpeaking = userSpeaking,
                negotiatedFeatures = negotiatedFeatures,
                inputMode = inputMode,
                pendingInputMode = pendingInputMode,
                inputModeNotice = inputModeNotice,
                notice = notice,
                activePttPressId = activePttPressId,
                outputHeld = outputHeld,
                echoCancellation = echoCancellation,
                vadMode = vadMode,
                vadFallbackReason = vadFallbackReason,
                modelLoadingStatus = modelLoadingStatus,
                microphoneMuted = microphoneMuted,
            ),
        )
    }

    private fun JsonObject.string(name: String): String =
        this[name]?.jsonPrimitive?.contentOrNull.orEmpty()
}
