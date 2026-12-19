package com.outcomego.platform

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.media.AudioAttributes
import android.media.AudioDeviceInfo
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.AudioTrack
import android.media.MediaRecorder
import android.media.audiofx.AcousticEchoCanceler
import android.os.Build
import android.os.Handler
import android.os.Looper
import androidx.core.content.ContextCompat
import com.outcomego.mobile.core.VOICE_INPUT_MODE_HOLD
import java.util.ArrayDeque

data class LiveVoiceAudioCapabilities(val echoCancellation: Boolean, val sampleRate: Int = 48_000, val channels: Int = 1, val frameMs: Int = 20)

/**
 * Pure state machine governing output playback hold/resume, generation boundaries,
 * deferred packet buffering during candidate hold, and PTT uplink gating.
 */
internal class LiveVoicePlaybackGate {
    data class PlaybackAck(
        val targetFrame: Long,
        val generation: UInt,
        val sequence: UInt,
        val callback: (UInt, UInt) -> Unit,
    )

    data class DeferredPacket(
        val packet: ByteArray,
        val generation: UInt,
        val sequence: UInt,
        val callback: (UInt, UInt) -> Unit,
    )

    enum class PacketAction { Play, Defer, Drop }

    private val pendingAcks = ArrayDeque<PlaybackAck>()
    private val deferredPackets = ArrayDeque<DeferredPacket>()
    private var writtenFrames = 0L
    private var playbackEpoch = 0
    private var heldGeneration: UInt? = null
    private var stoppedGeneration: UInt? = null

    val isHeld: Boolean get() = heldGeneration != null
    val currentHeldGeneration: UInt? get() = heldGeneration
    val currentStoppedGeneration: UInt? get() = stoppedGeneration
    val currentEpoch: Int get() = playbackEpoch
    val pendingAckCount: Int get() = pendingAcks.size
    val deferredCount: Int get() = deferredPackets.size

    fun reset() {
        pendingAcks.clear()
        deferredPackets.clear()
        writtenFrames = 0L
        playbackEpoch += 1
        heldGeneration = null
        stoppedGeneration = null
    }

    fun classifyPacket(generation: UInt): PacketAction {
        if (stoppedGeneration?.let { generation <= it } == true) return PacketAction.Drop
        val held = heldGeneration ?: return PacketAction.Play
        return when {
            generation < held -> PacketAction.Drop
            generation == held -> PacketAction.Defer
            else -> {
                // Newer generation supersedes an older hold cleanly.
                heldGeneration = null
                deferredPackets.clear()
                PacketAction.Play
            }
        }
    }

    fun enqueueDeferred(packet: ByteArray, generation: UInt, sequence: UInt, callback: (UInt, UInt) -> Unit) {
        deferredPackets.addLast(DeferredPacket(packet, generation, sequence, callback))
    }

    fun recordWritten(frameCount: Int, generation: UInt, sequence: UInt, callback: (UInt, UInt) -> Unit): Int {
        writtenFrames += frameCount
        pendingAcks.addLast(PlaybackAck(writtenFrames, generation, sequence, callback))
        return playbackEpoch
    }

    fun hold(generation: UInt): Boolean {
        if (stoppedGeneration?.let { generation <= it } == true) return false
        if (heldGeneration == generation) return true
        heldGeneration = generation
        return true
    }

    fun resume(generation: UInt): Pair<Int, List<DeferredPacket>>? {
        if (stoppedGeneration?.let { generation <= it } == true) return null
        if (heldGeneration != generation) return null
        heldGeneration = null
        val ready = mutableListOf<DeferredPacket>()
        while (deferredPackets.isNotEmpty()) {
            val item = deferredPackets.removeFirst()
            if (item.generation == generation) ready += item
        }
        return playbackEpoch to ready
    }

    fun stop(generation: UInt? = null) {
        if (generation != null) {
            stoppedGeneration = maxOf(stoppedGeneration ?: 0u, generation)
        }
        val stopped = stoppedGeneration
        if (generation == null || (stopped != null && heldGeneration?.let { it <= stopped } == true)) {
            heldGeneration = null
        }
        deferredPackets.clear()
        playbackEpoch += 1
        pendingAcks.clear()
        writtenFrames = 0L
    }

    fun drainPlayed(epoch: Int, playedHead: Long): Pair<List<PlaybackAck>, Boolean> {
        if (epoch != playbackEpoch || heldGeneration != null) {
            return emptyList<PlaybackAck>() to false
        }
        val completed = mutableListOf<PlaybackAck>()
        while (pendingAcks.isNotEmpty() && pendingAcks.first().targetFrame <= playedHead) {
            completed += pendingAcks.removeFirst()
        }
        return completed to pendingAcks.isNotEmpty()
    }

    companion object {
        fun shouldTransmitInput(
            microphoneMuted: Boolean,
            inputMode: String,
            activePttPressId: String?,
        ): Boolean {
            if (microphoneMuted) return false
            if (inputMode == VOICE_INPUT_MODE_HOLD) return !activePttPressId.isNullOrBlank()
            return true
        }
    }
}

class LiveVoiceAudio(private val context: Context? = null) {
    private var record: AudioRecord? = null
    private var track: AudioTrack? = null
    private var echo: AcousticEchoCanceler? = null
    private var inputCodec: AndroidOpus? = null
    private var outputCodec: AndroidOpus? = null
    private var playbackHandler: Handler? = null
    private val playbackTrackLock = Any()
    private val gateLock = Any()
    private val playbackGate = LiveVoicePlaybackGate()
    private var audioManager: AudioManager? = null
    private var previousAudioMode: Int? = null
    private var communicationDeviceSet = false
    private var scoStarted = false
    private var inputGain = 1f

    private companion object {
        const val INPUT_TARGET_RMS = 3_000.0
        const val INPUT_NOISE_FLOOR = 400.0
        const val INPUT_MAX_GAIN = 6f
        val HEADSET_TYPES = listOf(
            AudioDeviceInfo.TYPE_BLUETOOTH_SCO,
            AudioDeviceInfo.TYPE_BLE_HEADSET,
            AudioDeviceInfo.TYPE_WIRED_HEADSET,
            AudioDeviceInfo.TYPE_USB_HEADSET,
        )
    }

    fun capabilities(): LiveVoiceAudioCapabilities = LiveVoiceAudioCapabilities(AcousticEchoCanceler.isAvailable())

    fun start(): LiveVoiceAudioCapabilities {
        audioManager = context?.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
        previousAudioMode = audioManager?.mode
        audioManager?.mode = AudioManager.MODE_IN_COMMUNICATION
        routeToHeadset()
        val inputMin = AudioRecord.getMinBufferSize(48_000, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
        require(inputMin > 0) { "This device does not support 48 kHz microphone capture." }
        val min = inputMin.coerceAtLeast(1_920)
        val recorder = AudioRecord(MediaRecorder.AudioSource.VOICE_COMMUNICATION, 48_000, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, min * 2)
        check(recorder.state == AudioRecord.STATE_INITIALIZED) {
            recorder.release()
            "Microphone is unavailable. Grant microphone permission and close any other app using the microphone."
        }
        if (AcousticEchoCanceler.isAvailable()) echo = AcousticEchoCanceler.create(recorder.audioSessionId)?.also { it.enabled = true }
        val outputMinValue = AudioTrack.getMinBufferSize(24_000, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_16BIT)
        require(outputMinValue > 0) {
            recorder.release()
            "This device does not support 24 kHz voice playback."
        }
        val outputMin = outputMinValue.coerceAtLeast(960)
        val audioTrack = AudioTrack.Builder().setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build()).setAudioFormat(AudioFormat.Builder().setSampleRate(24_000).setEncoding(AudioFormat.ENCODING_PCM_16BIT).setChannelMask(AudioFormat.CHANNEL_OUT_MONO).build()).setBufferSizeInBytes(outputMin * 2).setTransferMode(AudioTrack.MODE_STREAM).build()
        check(audioTrack.state == AudioTrack.STATE_INITIALIZED) {
            recorder.release()
            audioTrack.release()
            "Voice playback is unavailable on this device."
        }
        inputCodec = AndroidOpus(48_000)
        outputCodec = AndroidOpus(24_000)
        record = recorder; track = audioTrack
        synchronized(gateLock) {
            playbackGate.reset()
        }
        try {
            recorder.startRecording()
            check(recorder.recordingState == AudioRecord.RECORDSTATE_RECORDING) {
                "Microphone could not start. Grant microphone permission and close any other app using the microphone."
            }
            audioTrack.play()
        } catch (error: Throwable) {
            runCatching { recorder.release() }
            runCatching { audioTrack.release() }
            runCatching { echo?.release() }
            echo = null
            record = null
            track = null
            inputCodec?.close()
            outputCodec?.close()
            inputCodec = null
            outputCodec = null
            releaseHeadsetRoute()
            previousAudioMode?.let { audioManager?.mode = it }
            previousAudioMode = null
            audioManager = null
            throw IllegalStateException(error.message ?: "Microphone could not start.", error)
        }
        return capabilities()
    }

    /**
     * Sends call audio to a connected headset instead of the loudspeaker. Without an explicit
     * communication device, Android keeps VOICE_COMMUNICATION audio on the built-in speaker.
     */
    private fun routeToHeadset() {
        val manager = audioManager ?: return
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            val granted = context?.let {
                ContextCompat.checkSelfPermission(it, Manifest.permission.BLUETOOTH_CONNECT) == PackageManager.PERMISSION_GRANTED
            } == true
            val devices = if (granted) manager.availableCommunicationDevices else emptyList()
            val preferred = HEADSET_TYPES.firstNotNullOfOrNull { type -> devices.firstOrNull { it.type == type } }
            if (preferred != null) communicationDeviceSet = manager.setCommunicationDevice(preferred)
        } else if (manager.isBluetoothScoAvailableOffCall) {
            @Suppress("DEPRECATION")
            manager.startBluetoothSco()
            @Suppress("DEPRECATION")
            manager.isBluetoothScoOn = true
            scoStarted = true
        }
    }

    private fun releaseHeadsetRoute() {
        val manager = audioManager ?: return
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            if (communicationDeviceSet) manager.clearCommunicationDevice()
        } else if (scoStarted) {
            @Suppress("DEPRECATION")
            manager.isBluetoothScoOn = false
            @Suppress("DEPRECATION")
            manager.stopBluetoothSco()
        }
        communicationDeviceSet = false
        scoStarted = false
    }

    fun read(buffer: ShortArray): Int = record?.read(buffer, 0, buffer.size) ?: 0
    fun play(buffer: ShortArray) { track?.write(buffer, 0, buffer.size) }

    /**
     * Phone microphones in VOICE_COMMUNICATION mode often deliver quiet speech, below the server's
     * voice-activity threshold. This lifts quiet speech toward a target level and leaves frames at
     * or below the noise floor alone, so room noise is not amplified into a false turn.
     */
    private fun applyInputGain(pcm: ShortArray) {
        var sum = 0.0
        for (sample in pcm) sum += sample.toDouble() * sample
        val rms = kotlin.math.sqrt(sum / pcm.size.coerceAtLeast(1))
        val desired = if (rms > INPUT_NOISE_FLOOR) (INPUT_TARGET_RMS / rms).toFloat().coerceIn(1f, INPUT_MAX_GAIN) else 1f
        inputGain += (desired - inputGain) * 0.2f
        if (inputGain <= 1.01f) return
        for (index in pcm.indices) {
            pcm[index] = (pcm[index] * inputGain).toInt().coerceIn(Short.MIN_VALUE.toInt(), Short.MAX_VALUE.toInt()).toShort()
        }
    }

    fun encodeInputFrame(pcm: ShortArray): ByteArray {
        val codec = inputCodec ?: error("Live voice audio is not started")
        applyInputGain(pcm)
        return codec.encode(pcm)
    }

    fun playOutputPacket(packet: ByteArray, generation: UInt, sequence: UInt, onPlayed: (UInt, UInt) -> Unit) {
        val precheck = synchronized(gateLock) { playbackGate.classifyPacket(generation) }
        if (precheck == LiveVoicePlaybackGate.PacketAction.Drop) return
        val pcm = outputCodec?.decode(packet) ?: error("Live voice audio is not started")
        writeDecodedPcm(packet, pcm, generation, sequence, onPlayed)
    }

    private fun writeDecodedPcm(
        packet: ByteArray,
        pcm: ShortArray,
        generation: UInt,
        sequence: UInt,
        onPlayed: (UInt, UInt) -> Unit,
    ) {
        val epoch = synchronized(playbackTrackLock) {
            val decision = synchronized(gateLock) {
                when (val action = playbackGate.classifyPacket(generation)) {
                    LiveVoicePlaybackGate.PacketAction.Defer -> {
                        playbackGate.enqueueDeferred(packet, generation, sequence, onPlayed)
                        action
                    }
                    else -> action
                }
            }
            if (decision != LiveVoicePlaybackGate.PacketAction.Play) return
            val audioTrack = track ?: return
            val written = audioTrack.write(pcm, 0, pcm.size)
            if (written <= 0) return
            // Holding playbackTrackLock guarantees hold/stop cannot interleave between write() and recordWritten().
            synchronized(gateLock) {
                playbackGate.recordWritten(written, generation, sequence, onPlayed)
            }
        }
        pollPlayback(epoch)
    }

    /**
     * Pauses playback cleanly without flushing buffered frames or advancing playback.ack.
     */
    fun holdPlayback(generation: UInt): Boolean = synchronized(playbackTrackLock) {
        val accepted = synchronized(gateLock) { playbackGate.hold(generation) }
        if (!accepted) return@synchronized false
        runCatching { track?.pause() }
        true
    }

    /**
     * Resumes playback from the exact buffered AudioTrack cursor if [generation] matches the active hold.
     */
    fun resumePlayback(generation: UInt): Boolean {
        val (epoch, deferred) = synchronized(playbackTrackLock) {
            val resumed = synchronized(gateLock) { playbackGate.resume(generation) } ?: return false
            runCatching { track?.play() }
            resumed
        }
        deferred.forEach { item ->
            val pcm = outputCodec?.decode(item.packet) ?: return@forEach
            writeDecodedPcm(item.packet, pcm, item.generation, item.sequence, item.callback)
        }
        val shouldPoll = synchronized(gateLock) {
            epoch == playbackGate.currentEpoch && !playbackGate.isHeld && playbackGate.pendingAckCount > 0
        }
        if (shouldPoll) pollPlayback(epoch)
        return true
    }

    private fun pollPlayback(epoch: Int) {
        val handler = playbackHandler ?: runCatching { Handler(Looper.getMainLooper()) }.getOrNull()?.also {
            playbackHandler = it
        } ?: return
        handler.post {
            val (callbacks, hasMore) = synchronized(gateLock) {
                val played = (track?.playbackHeadPosition?.toLong() ?: 0L) and 0xffffffffL
                playbackGate.drainPlayed(epoch, played)
            }
            callbacks.forEach { it.callback(it.generation, it.sequence) }
            if (hasMore) {
                handler.postDelayed({ pollPlayback(epoch) }, 10)
            }
        }
    }

    /**
     * Flushes all buffered audio and drops frames at or below [generation].
     */
    fun stopPlayback(generation: UInt? = null) {
        synchronized(playbackTrackLock) {
            runCatching { track?.pause() }
            runCatching { track?.flush() }
            synchronized(gateLock) {
                playbackGate.stop(generation)
            }
            runCatching { track?.play() }
        }
    }

    fun closePlayback() {
        stopPlayback(null)
    }

    fun close() {
        playbackHandler?.removeCallbacksAndMessages(null)
        synchronized(gateLock) {
            playbackGate.reset()
        }
        runCatching { record?.stop() }; runCatching { track?.stop() }
        record?.release(); track?.release(); echo?.release()
        inputCodec?.close(); outputCodec?.close()
        record = null; track = null; echo = null
        inputCodec = null; outputCodec = null
        releaseHeadsetRoute()
        inputGain = 1f
        previousAudioMode?.let { audioManager?.mode = it }
        previousAudioMode = null
        audioManager = null
    }
}

/** Raw 20 ms Opus codec backed by the vendored libopus JNI bridge. */
class AndroidOpus(private val sampleRate: Int) : AutoCloseable {
    private var handle: Long = nativeCreate(sampleRate)

    init { check(handle != 0L) { "Unable to create libopus codec at $sampleRate Hz" } }

    fun encode(pcm: ShortArray): ByteArray {
        check(handle != 0L) { "Opus codec is closed" }
        return nativeEncode(handle, pcm) ?: error("Opus encode failed")
    }

    fun decode(packet: ByteArray): ShortArray {
        check(handle != 0L) { "Opus codec is closed" }
        return nativeDecode(handle, packet) ?: error("Opus decode failed")
    }

    override fun close() {
        if (handle != 0L) {
            nativeClose(handle)
            handle = 0L
        }
    }

    private external fun nativeCreate(sampleRate: Int): Long
    private external fun nativeEncode(handle: Long, pcm: ShortArray): ByteArray?
    private external fun nativeDecode(handle: Long, packet: ByteArray): ShortArray?
    private external fun nativeClose(handle: Long)

    companion object {
        init { System.loadLibrary("outcomego_opus") }
    }
}
