import { execFile } from "node:child_process";
import { ApiError } from "@outcomego/contracts";
import { MAX_VOICE_NOTE_MS } from "@outcomego/contracts/transcription";
import { VOICE_MAX_BATCH_STT_BYTES } from "@outcomego/contracts/voice";
import type { VoiceSttFactory } from "../services/voice-provider";

const sampleRate = 16_000;
const maxSamples = (MAX_VOICE_NOTE_MS / 1000) * sampleRate;

// Only accept audio containers from the upload pipe. Never let a playlist or
// container reference another file or network address on the server.
export function decodeVoiceNote(bytes: Uint8Array, signal: AbortSignal): Promise<Int16Array> {
  signal.throwIfAborted();
  // M4A recorders may write the index after the audio. FFmpeg's seekable
  // cache can rewind the bounded upload without granting file URL access.
  const mp4 = String.fromCharCode(...bytes.subarray(4, 8)) === "ftyp";
  return new Promise((resolve, reject) => {
    const child = execFile("ffmpeg", [
      "-nostdin", "-v", "error", "-threads", "1",
      "-protocol_whitelist", mp4 ? "cache,pipe" : "pipe",
      ...(mp4 ? ["-read_ahead_limit", "-1"] : []),
      "-format_whitelist", "wav,matroska,webm,mov,mp4,m4a,3gp,3g2,mj2,ogg,mp3,flac",
      "-i", mp4 ? "cache:pipe:0" : "pipe:0", "-map", "0:a:0", "-ac", "1", "-ar", String(sampleRate),
      "-t", String(MAX_VOICE_NOTE_MS / 1000 + 1), "-f", "s16le", "pipe:1",
    ], {
      encoding: "buffer",
      signal,
      timeout: 30_000,
      maxBuffer: (maxSamples + sampleRate * 2) * 2,
    }, (error, output) => {
      if (signal.aborted) return reject(signal.reason);
      if (error?.code === "ENOENT") {
        return reject(new ApiError(503, "audio_decoder_missing", "Install FFmpeg on the OutcomeGo server to transcribe recordings."));
      }
      if (error || output.length === 0 || output.length % 2) {
        return reject(new ApiError(415, "unsupported_audio", "Could not decode the recording."));
      }
      if (output.length > maxSamples * 2) {
        return reject(new ApiError(413, "audio_too_long", "Voice notes must be five minutes or shorter."));
      }
      resolve(new Int16Array(output.buffer.slice(output.byteOffset, output.byteOffset + output.length)));
    });
    // A rejected container can close stdin before all upload bytes are written.
    child.stdin?.on("error", () => {}).end(bytes);
  });
}

export async function transcribeVoiceNote(
  bytes: Uint8Array,
  factory: VoiceSttFactory,
  language: string,
  signal: AbortSignal
): Promise<string> {
  const samples = await decodeVoiceNote(bytes, signal);
  const parts: string[] = [];
  // Batch adapters cap a turn at 60 seconds. Never silently drop the rest of a recording.
  const turnSamples = VOICE_MAX_BATCH_STT_BYTES / Int16Array.BYTES_PER_ELEMENT;
  for (let offset = 0; offset < samples.length; offset += turnSamples) {
    signal.throwIfAborted();
    const stt = await factory.open({ language, signal });
    let cancellation: Promise<void> | undefined;
    const cancel = () => cancellation ??= stt.cancel().catch(() => undefined);
    signal.addEventListener("abort", cancel, { once: true });
    try {
      const end = Math.min(samples.length, offset + turnSamples);
      const frame = factory.capabilities.partial ? sampleRate / 5 : turnSamples;
      for (let start = offset; start < end; start += frame) {
        signal.throwIfAborted();
        await stt.pushPcm(samples.subarray(start, Math.min(end, start + frame)));
      }
      const result = await stt.finish({ recording: true });
      signal.throwIfAborted();
      if (result?.text.trim()) parts.push(result.text.trim());
    } finally {
      signal.removeEventListener("abort", cancel);
      await cancel();
    }
  }
  const text = parts.join(" ");
  if (!text) throw new ApiError(422, "no_speech", "No speech was detected. Try recording again.");
  if (text.length > 100_000) throw new ApiError(502, "invalid_transcription_response", "The transcript is too long.");
  return text;
}
