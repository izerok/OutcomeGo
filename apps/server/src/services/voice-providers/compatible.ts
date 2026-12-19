import {
  ApiError,
  VOICE_MAX_BATCH_STT_BYTES,
  VOICE_OUTPUT_SAMPLE_RATE,
  type VoiceCompatibleTtsFormat,
  type VoiceRouteKind,
} from "@outcomego/contracts";
import type {
  SttEvent,
  SttResult,
  StreamingStt,
  StreamingTts,
  VoiceSttFactory,
  VoiceTtsFactory,
} from "../voice-provider";

export const COMPATIBLE_STT_TIMEOUT_MS = 15_000;
export const COMPATIBLE_TTS_FIRST_CHUNK_TIMEOUT_MS = 10_000;
export const COMPATIBLE_TTS_IDLE_CHUNK_TIMEOUT_MS = 10_000;
export const COMPATIBLE_TTS_MAX_DURATION_MS = 30_000;
export const COMPATIBLE_TTS_MAX_BYTES = 16 * 1024 * 1024;
export const COMPATIBLE_TTS_MAX_CODEPOINTS = 160;

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface CompatibleSttConfig {
  kind: Extract<VoiceRouteKind, "compatible" | "managed">;
  baseUrl: string;
  apiKey?: string;
  resolveRequestHeaders?: (signal?: AbortSignal) => Promise<Record<string, string>>;
  model: string;
  language?: string;
  timeoutMs?: number;
  fetchImpl?: FetchLike;
}

export interface CompatibleTtsConfig {
  kind: Extract<VoiceRouteKind, "compatible" | "managed">;
  baseUrl: string;
  apiKey?: string;
  resolveRequestHeaders?: (signal?: AbortSignal) => Promise<Record<string, string>>;
  model: string;
  voice: string;
  format: VoiceCompatibleTtsFormat;
  firstChunkTimeoutMs?: number;
  idleChunkTimeoutMs?: number;
  maxDurationMs?: number;
  maxBytes?: number;
  fetchImpl?: FetchLike;
}

/** Wraps raw 16-bit mono PCM into a canonical 44-byte RIFF/WAVE buffer. */
export function encodePcm16Wav(pcmBytes: Uint8Array, sampleRate: number, channels = 1): Uint8Array {
  const byteLength = pcmBytes.byteLength - (pcmBytes.byteLength % 2);
  const header = new Uint8Array(44 + byteLength);
  const view = new DataView(header.buffer);
  header.set([0x52, 0x49, 0x46, 0x46], 0); // "RIFF"
  view.setUint32(4, 36 + byteLength, true);
  header.set([0x57, 0x41, 0x56, 0x45], 8); // "WAVE"
  header.set([0x66, 0x6d, 0x74, 0x20], 12); // "fmt "
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);
  header.set([0x64, 0x61, 0x74, 0x61], 36); // "data"
  view.setUint32(40, byteLength, true);
  header.set(pcmBytes.subarray(0, byteLength), 44);
  return header;
}

/**
 * Splits text for sentence-level TTS requests: prefers punctuation boundaries and breaks
 * overlong spans at 160 Unicode code points without splitting surrogate pairs.
 */
export function splitTtsSentences(input: string, maxCodePoints = COMPATIBLE_TTS_MAX_CODEPOINTS): string[] {
  const trimmed = input.trim();
  if (!trimmed) return [];
  const rawSegments: string[] = [];
  let current = "";
  const chars = Array.from(trimmed);
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i]!;
    current += ch;
    const isCjkEnd = "。！？；\n".includes(ch);
    const isLatinEnd = (ch === "." || ch === "!" || ch === "?" || ch === ";") && (i + 1 === chars.length || /\s/.test(chars[i + 1]!));
    if (isCjkEnd || isLatinEnd) {
      const piece = current.trim();
      if (piece) rawSegments.push(piece);
      current = "";
    }
  }
  if (current.trim()) rawSegments.push(current.trim());

  const result: string[] = [];
  for (const segment of rawSegments) {
    const segChars = Array.from(segment);
    if (segChars.length <= maxCodePoints) {
      result.push(segment);
      continue;
    }
    for (let start = 0; start < segChars.length; start += maxCodePoints) {
      const piece = segChars.slice(start, start + maxCodePoints).join("").trim();
      if (piece) result.push(piece);
    }
  }
  return result;
}

/** Rejects compressed/unsupported audio signatures so they are never played as raw PCM. */
function isUnsupportedAudioMagic(bytes: Uint8Array): boolean {
  if (bytes.byteLength >= 3 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) return true; // ID3 (MP3)
  if (bytes.byteLength >= 2 && bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0) return true; // MPEG sync
  if (bytes.byteLength >= 4 && bytes[0] === 0x4f && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53) return true; // OggS
  if (bytes.byteLength >= 4 && bytes[0] === 0x66 && bytes[1] === 0x4c && bytes[2] === 0x61 && bytes[3] === 0x43) return true; // fLaC
  if (bytes.byteLength >= 8 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) return true; // MP4/M4A ftyp
  return false;
}

function assertSupportedContentType(contentType: string | null, expectedFormat: VoiceCompatibleTtsFormat): void {
  if (!contentType) return;
  const lower = contentType.toLowerCase().split(";")[0]!.trim();
  const unsupported = [
    "audio/mpeg",
    "audio/mp3",
    "audio/ogg",
    "audio/opus",
    "audio/aac",
    "audio/flac",
    "audio/mp4",
    "audio/webm",
    "text/html",
    "application/json",
  ];
  if (unsupported.includes(lower)) {
    throw new ApiError(400, "voice_format_unsupported", `Unsupported TTS audio content-type (${lower}); expected ${expectedFormat}`);
  }
}

/**
 * Stateful streaming resampler from any 8..48 kHz mono PCM16 stream to 24 kHz mono PCM16,
 * preserving phase and boundary sample across arbitrary network chunks.
 */
class ContinuousMonoResampler {
  private readonly step: number;
  private phase = 0;
  private prevSample: number | null = null;

  constructor(private readonly inputRate: number, private readonly outputRate = VOICE_OUTPUT_SAMPLE_RATE) {
    this.step = inputRate / outputRate;
  }

  push(samples: Int16Array): Uint8Array {
    if (samples.length === 0) return new Uint8Array(0);
    if (this.inputRate === this.outputRate) {
      const copy = new Int16Array(samples);
      return new Uint8Array(copy.buffer, copy.byteOffset, copy.byteLength);
    }

    // Virtual input array is [prevSample?, ...samples]; `this.phase` is already relative to index 0 (prevSample).
    const hasPrev = this.prevSample !== null;
    const totalLen = samples.length + (hasPrev ? 1 : 0);
    const getAt = (idx: number): number => {
      if (hasPrev) return idx === 0 ? this.prevSample! : samples[idx - 1]!;
      return samples[idx]!;
    };

    let pos = this.phase;
    const out: number[] = [];
    while (pos < totalLen - 1) {
      const i0 = Math.floor(pos);
      const frac = pos - i0;
      const s0 = getAt(i0);
      const s1 = getAt(i0 + 1);
      const value = Math.round(s0 + (s1 - s0) * frac);
      out.push(Math.max(-32_768, Math.min(32_767, value)));
      pos += this.step;
    }

    // Carry remaining phase relative to the last sample (which becomes prevSample at index 0 for the next chunk).
    this.prevSample = samples[samples.length - 1]!;
    this.phase = pos - (totalLen - 1);
    const result = new Int16Array(out);
    return new Uint8Array(result.buffer, result.byteOffset, result.byteLength);
  }

  flush(): Uint8Array {
    if (this.prevSample === null || this.inputRate === this.outputRate) return new Uint8Array(0);
    if (this.phase <= 0.5) {
      const result = new Int16Array([this.prevSample]);
      this.prevSample = null;
      return new Uint8Array(result.buffer, result.byteOffset, result.byteLength);
    }
    this.prevSample = null;
    return new Uint8Array(0);
  }
}

/**
 * Streaming PCM/WAV normalizer producing 24 kHz mono PCM16 bytes.
 * Handles arbitrary chunk boundaries, extra RIFF chunks (LIST/INFO/JUNK/fact), stereo downmix,
 * resampling, odd-byte carry, and truncated sample errors.
 */
export class StreamingTtsAudioNormalizer {
  private readonly format: VoiceCompatibleTtsFormat;
  private headerBuf: Uint8Array = new Uint8Array(0);
  private wavState: "riff" | "chunk_header" | "fmt" | "skip" | "data" | "done" = "riff";
  private skipRemaining = 0;
  private chunkRemaining = 0;
  private chunkHasPadByte = false;
  private dataRemaining: number | null = null; // null when streaming indeterminate WAV length (0xffffffff)
  private channels = 1;
  private sampleRate: number = VOICE_OUTPUT_SAMPLE_RATE;
  private resampler: ContinuousMonoResampler | null = null;
  private oddCarry: Uint8Array = new Uint8Array(0);
  private totalAudioBytes = 0;
  private checkedMagic = false;
  private magicBuf: Uint8Array = new Uint8Array(0);

  constructor(format: VoiceCompatibleTtsFormat) {
    this.format = format;
  }

  private validateLeadingBytes(bytes: Uint8Array): void {
    if (isUnsupportedAudioMagic(bytes)) {
      throw new ApiError(400, "voice_format_unsupported", "TTS returned a compressed audio format that is not supported");
    }
    if (
      this.format === "pcm" &&
      bytes.byteLength >= 4 &&
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46
    ) {
      throw new ApiError(400, "voice_format_unsupported", "TTS returned a WAV header when raw PCM was requested");
    }
  }

  push(chunk: Uint8Array): Uint8Array {
    if (chunk.byteLength === 0) return new Uint8Array(0);
    let data = chunk;
    if (!this.checkedMagic) {
      const combined = this.magicBuf.byteLength > 0 ? concatBytes(this.magicBuf, chunk) : chunk;
      // Reject known compressed/RIFF signatures immediately even before 8 bytes arrive.
      this.validateLeadingBytes(combined);
      if (combined.byteLength < 8) {
        this.magicBuf = combined;
        return new Uint8Array(0);
      }
      this.checkedMagic = true;
      this.magicBuf = new Uint8Array(0);
      data = combined;
    }

    if (this.format === "pcm") {
      return this.consumePcmSamples(data, 1, null);
    }
    return this.consumeWavBytes(data);
  }

  finish(): Uint8Array {
    let leadingOut: Uint8Array = new Uint8Array(0);
    if (!this.checkedMagic && this.magicBuf.byteLength > 0) {
      this.checkedMagic = true;
      const buffered = this.magicBuf;
      this.magicBuf = new Uint8Array(0);
      this.validateLeadingBytes(buffered);
      leadingOut =
        this.format === "pcm" ? this.consumePcmSamples(buffered, 1, null) : this.consumeWavBytes(buffered);
    }
    if (this.format === "wav") {
      if (this.wavState !== "data" && this.wavState !== "done") {
        throw new ApiError(400, "voice_format_unsupported", "Incomplete or invalid WAV header from TTS service");
      }
      if (this.dataRemaining !== null && this.dataRemaining > 0) {
        throw new ApiError(502, "voice_tts_failed", "Truncated WAV audio payload from TTS service");
      }
    }
    if (this.oddCarry.byteLength > 0) {
      throw new ApiError(502, "voice_tts_failed", "Truncated PCM sample at end of TTS audio stream");
    }
    const flushed = this.resampler ? this.resampler.flush() : new Uint8Array(0);
    if (leadingOut.byteLength === 0) return flushed;
    if (flushed.byteLength === 0) return leadingOut;
    return concatBytes(leadingOut, flushed);
  }

  private consumePcmSamples(bytes: Uint8Array, channels: number, resampler: ContinuousMonoResampler | null): Uint8Array {
    const frameBytes = channels * 2;
    const combined = this.oddCarry.byteLength > 0 ? concatBytes(this.oddCarry, bytes) : bytes;
    const alignedLen = combined.byteLength - (combined.byteLength % frameBytes);
    this.oddCarry = combined.slice(alignedLen);
    if (alignedLen === 0) return new Uint8Array(0);

    this.totalAudioBytes += alignedLen;
    if (channels === 1 && !resampler) {
      return combined.slice(0, alignedLen);
    }

    const view = new DataView(combined.buffer, combined.byteOffset, alignedLen);
    const frameCount = alignedLen / frameBytes;
    const mono = new Int16Array(frameCount);
    if (channels === 1) {
      for (let i = 0; i < frameCount; i += 1) {
        mono[i] = view.getInt16(i * 2, true);
      }
    } else {
      for (let i = 0; i < frameCount; i += 1) {
        const left = view.getInt16(i * 4, true);
        const right = view.getInt16(i * 4 + 2, true);
        mono[i] = Math.round((left + right) / 2);
      }
    }
    if (!resampler) {
      return new Uint8Array(mono.buffer, mono.byteOffset, mono.byteLength);
    }
    return resampler.push(mono);
  }

  private consumeWavBytes(input: Uint8Array): Uint8Array {
    let buf = this.headerBuf.byteLength > 0 ? concatBytes(this.headerBuf, input) : input;
    this.headerBuf = new Uint8Array(0);
    const outputs: Uint8Array[] = [];

    while (buf.byteLength > 0) {
      if (this.wavState === "done") {
        break;
      }
      if (this.wavState === "riff") {
        if (buf.byteLength < 12) {
          this.headerBuf = buf;
          break;
        }
        const riff = ascii(buf, 0, 4);
        const wave = ascii(buf, 8, 4);
        if (riff !== "RIFF" || wave !== "WAVE") {
          throw new ApiError(400, "voice_format_unsupported", "TTS WAV response is missing RIFF/WAVE header");
        }
        buf = buf.subarray(12);
        this.wavState = "chunk_header";
        continue;
      }
      if (this.wavState === "chunk_header") {
        if (buf.byteLength < 8) {
          this.headerBuf = buf;
          break;
        }
        const chunkId = ascii(buf, 0, 4);
        const chunkSize = new DataView(buf.buffer, buf.byteOffset, 8).getUint32(4, true);
        buf = buf.subarray(8);
        this.chunkHasPadByte = (chunkSize & 1) === 1;
        if (chunkId === "fmt ") {
          if (chunkSize < 16 || chunkSize > 1024) {
            throw new ApiError(400, "voice_format_unsupported", "Unsupported WAV fmt chunk size");
          }
          this.chunkRemaining = chunkSize;
          this.wavState = "fmt";
        } else if (chunkId === "data") {
          if (!this.resampler) {
            throw new ApiError(400, "voice_format_unsupported", "WAV data chunk appeared before fmt chunk");
          }
          // 0xffffffff or 0x7fffffff is commonly used by streaming WAV encoders for unknown length.
          this.dataRemaining = chunkSize === 0xffffffff || chunkSize === 0x7fffffff ? null : chunkSize;
          this.wavState = "data";
        } else {
          this.skipRemaining = chunkSize + (this.chunkHasPadByte ? 1 : 0);
          this.wavState = "skip";
        }
        continue;
      }
      if (this.wavState === "fmt") {
        const needed = this.chunkRemaining + (this.chunkHasPadByte ? 1 : 0);
        if (buf.byteLength < needed) {
          this.headerBuf = buf;
          break;
        }
        const view = new DataView(buf.buffer, buf.byteOffset, this.chunkRemaining);
        const audioFormat = view.getUint16(0, true);
        const channels = view.getUint16(2, true);
        const sampleRate = view.getUint32(4, true);
        const bitsPerSample = view.getUint16(14, true);
        if (audioFormat !== 1 || bitsPerSample !== 16 || (channels !== 1 && channels !== 2) || sampleRate < 8_000 || sampleRate > 48_000) {
          throw new ApiError(
            400,
            "voice_format_unsupported",
            `Unsupported WAV format (codec=${audioFormat}, bits=${bitsPerSample}, ch=${channels}, rate=${sampleRate})`,
          );
        }
        this.channels = channels;
        this.sampleRate = sampleRate;
        this.resampler = new ContinuousMonoResampler(sampleRate, VOICE_OUTPUT_SAMPLE_RATE);
        buf = buf.subarray(needed);
        this.wavState = "chunk_header";
        continue;
      }
      if (this.wavState === "skip") {
        if (buf.byteLength < this.skipRemaining) {
          this.skipRemaining -= buf.byteLength;
          buf = new Uint8Array(0);
          break;
        }
        buf = buf.subarray(this.skipRemaining);
        this.skipRemaining = 0;
        this.wavState = "chunk_header";
        continue;
      }
      if (this.wavState === "data") {
        if (this.dataRemaining === null) {
          const out = this.consumePcmSamples(buf, this.channels, this.resampler);
          if (out.byteLength > 0) outputs.push(out);
          buf = new Uint8Array(0);
          break;
        }
        const take = Math.min(buf.byteLength, this.dataRemaining);
        const slice = buf.subarray(0, take);
        const out = this.consumePcmSamples(slice, this.channels, this.resampler);
        if (out.byteLength > 0) outputs.push(out);
        this.dataRemaining -= take;
        buf = buf.subarray(take);
        if (this.dataRemaining === 0) {
          this.wavState = "done";
          break;
        }
      }
    }

    if (outputs.length === 0) return new Uint8Array(0);
    if (outputs.length === 1) return outputs[0]!;
    return concatMany(outputs);
  }
}

function classifyHttpError(stage: "STT" | "TTS", status: number, bodyCode?: string): ApiError {
  if (bodyCode === "voice_model_not_ready" || status === 409) {
    return new ApiError(409, "voice_model_not_ready", `Voice ${stage} model is not ready`);
  }
  if (bodyCode === "voice_model_busy" || status === 503) {
    return new ApiError(503, "voice_model_busy", `Voice ${stage} service is busy`);
  }
  if (bodyCode === "voice_format_unsupported") {
    return new ApiError(400, "voice_format_unsupported", `Voice ${stage} audio format is not supported`);
  }
  if (status === 401 || status === 403) {
    return new ApiError(status, stage === "STT" ? "voice_stt_failed" : "voice_tts_failed", `Voice ${stage} authentication failed (HTTP ${status})`);
  }
  if (status === 400 || status === 422) {
    return new ApiError(400, bodyCode || (stage === "STT" ? "voice_stt_failed" : "voice_tts_failed"), `Voice ${stage} rejected request (HTTP ${status})`);
  }
  if (status === 429) {
    return new ApiError(429, stage === "STT" ? "voice_stt_failed" : "voice_tts_failed", `Voice ${stage} rate limited (HTTP 429)`);
  }
  return new ApiError(502, stage === "STT" ? "voice_stt_failed" : "voice_tts_failed", `Voice ${stage} service returned HTTP ${status}`);
}

async function readErrorCode(response: Response): Promise<string | undefined> {
  try {
    const contentType = response.headers.get("content-type") ?? "";
    if (!contentType.includes("json")) return undefined;
    const parsed = (await response.json()) as { code?: unknown; error?: { code?: unknown } };
    if (typeof parsed.code === "string") return parsed.code;
    if (typeof parsed.error?.code === "string") return parsed.error.code;
  } catch { /* Never echo untrusted error bodies. */ }
  return undefined;
}

class CompatibleBatchStt implements StreamingStt {
  private readonly chunks: Uint8Array[] = [];
  private totalBytes = 0;
  private capped = false;
  private cancelled = false;
  private finished = false;
  private listener: ((event: SttEvent) => void) | null = null;
  private readonly abort = new AbortController();

  constructor(
    private readonly config: CompatibleSttConfig,
    private readonly language: string,
    externalSignal?: AbortSignal,
  ) {
    if (externalSignal) {
      if (externalSignal.aborted) {
        this.cancelled = true;
        this.abort.abort();
      } else {
        externalSignal.addEventListener("abort", () => {
          this.cancelled = true;
          this.abort.abort();
        }, { once: true });
      }
    }
  }

  onResult(listener: (event: SttEvent) => void): void {
    this.listener = listener;
  }

  async pushPcm(pcm: Int16Array): Promise<void> {
    if (this.cancelled || this.finished || this.capped || pcm.length === 0) return;
    const raw = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    const remaining = VOICE_MAX_BATCH_STT_BYTES - this.totalBytes;
    if (remaining <= 0) {
      this.capped = true;
      return;
    }
    const copyLen = Math.min(raw.byteLength, remaining) & ~1; // keep 16-bit sample alignment
    if (copyLen > 0) {
      this.chunks.push(new Uint8Array(raw.subarray(0, copyLen)));
      this.totalBytes += copyLen;
    }
    if (this.totalBytes >= VOICE_MAX_BATCH_STT_BYTES) {
      this.capped = true;
    }
  }

  async finish(): Promise<SttResult | null> {
    if (this.cancelled || this.finished) return null;
    this.finished = true;
    if (this.totalBytes === 0) return null;

    const pcm = concatMany(this.chunks);
    this.chunks.length = 0;
    const wav = encodePcm16Wav(pcm, 16_000, 1);

    const form = new FormData();
    form.append("file", new Blob([wav as Uint8Array<ArrayBuffer>], { type: "audio/wav" }), "speech.wav");
    form.append("model", this.config.model);
    const lang = (this.language || this.config.language || "").trim();
    if (lang) form.append("language", lang);

    const headers: Record<string, string> = {};
    if (this.config.apiKey) headers.Authorization = `Bearer ${this.config.apiKey}`;

    const fetchFn = this.config.fetchImpl ?? fetch;
    const timeoutMs = this.config.timeoutMs ?? COMPATIBLE_STT_TIMEOUT_MS;
    const timer = setTimeout(() => this.abort.abort(new Error("Voice STT request timed out")), timeoutMs);

    try {
      if (this.config.resolveRequestHeaders) {
        Object.assign(headers, await this.config.resolveRequestHeaders(this.abort.signal));
      }
      const response = await fetchFn(`${this.config.baseUrl.replace(/\/+$/, "")}/audio/transcriptions`, {
        method: "POST",
        headers,
        body: form,
        redirect: "error",
        signal: this.abort.signal,
      });
      if (!response.ok) {
        const bodyCode = await readErrorCode(response);
        throw classifyHttpError("STT", response.status, bodyCode);
      }
      let payload: unknown;
      try {
        payload = await response.json();
      } catch {
        throw new ApiError(502, "voice_stt_failed", "Voice STT returned invalid JSON");
      }
      if (!payload || typeof payload !== "object" || typeof (payload as { text?: unknown }).text !== "string") {
        throw new ApiError(502, "voice_stt_failed", "Voice STT response is missing text field");
      }
      const text = (payload as { text: string }).text.trim();
      if (!text) return null;
      this.listener?.({ text, isFinal: true, ...(lang ? { language: lang } : {}) });
      return {
        text,
        ...(lang ? { language: lang } : {}),
        providerMetadata: { kind: this.config.kind, model: this.config.model },
      };
    } catch (error) {
      if (this.cancelled) return null;
      if (error instanceof ApiError) throw error;
      if (this.abort.signal.aborted) {
        throw new ApiError(504, "voice_stt_failed", "Voice STT request timed out");
      }
      throw new ApiError(502, "voice_stt_failed", "Voice STT service is unreachable");
    } finally {
      clearTimeout(timer);
    }
  }

  async cancel(): Promise<void> {
    this.cancelled = true;
    this.chunks.length = 0;
    this.abort.abort();
  }
}

const MAX_QUEUED_PCM_BYTES = 96_000; // ~2 seconds of 24 kHz mono PCM16 backpressure bound

class CompatibleChunkedTts implements StreamingTts {
  private text = "";
  private cancelled = false;
  private ended = false;
  private readonly abort = new AbortController();
  private readonly queue: Uint8Array[] = [];
  private queuedBytes = 0;
  private readonly waiters: Array<{ resolve: (r: IteratorResult<Uint8Array>) => void; reject: (e: Error) => void }> = [];
  private readonly drainWaiters: Array<() => void> = [];
  private done = false;
  private failure: Error | null = null;
  readonly audio: AsyncIterable<Uint8Array> = { [Symbol.asyncIterator]: () => ({ next: () => this.next() }) };

  constructor(
    private readonly config: CompatibleTtsConfig,
    private readonly voice: string,
    externalSignal?: AbortSignal,
  ) {
    if (externalSignal) {
      if (externalSignal.aborted) {
        this.cancelled = true;
        this.abort.abort();
      } else {
        externalSignal.addEventListener("abort", () => {
          void this.cancel();
        }, { once: true });
      }
    }
  }

  async writeText(text: string): Promise<void> {
    if (this.cancelled || this.ended) return;
    this.text += text;
  }

  async end(): Promise<void> {
    if (this.cancelled || this.ended) return;
    this.ended = true;
    const sentences = splitTtsSentences(this.text);
    if (sentences.length === 0) {
      this.finishQueue();
      return;
    }
    void this.runSentences(sentences);
  }

  async cancel(): Promise<void> {
    if (this.cancelled) return;
    this.cancelled = true;
    this.abort.abort();
    this.finishQueue();
  }

  private async runSentences(sentences: string[]): Promise<void> {
    try {
      for (const sentence of sentences) {
        if (this.cancelled) break;
        await this.waitForQueueSpace();
        if (this.cancelled) break;
        await this.synthesizeSegment(sentence);
      }
      this.finishQueue();
    } catch (error) {
      if (this.cancelled) {
        this.finishQueue();
        return;
      }
      this.failQueue(error instanceof Error ? error : new ApiError(502, "voice_tts_failed", "Voice synthesis failed"));
    }
  }

  private async synthesizeSegment(segmentText: string): Promise<void> {
    const fetchFn = this.config.fetchImpl ?? fetch;
    const firstChunkTimeoutMs = this.config.firstChunkTimeoutMs ?? COMPATIBLE_TTS_FIRST_CHUNK_TIMEOUT_MS;
    const idleChunkTimeoutMs = this.config.idleChunkTimeoutMs ?? COMPATIBLE_TTS_IDLE_CHUNK_TIMEOUT_MS;
    const maxDurationMs = this.config.maxDurationMs ?? COMPATIBLE_TTS_MAX_DURATION_MS;
    const maxBytes = this.config.maxBytes ?? COMPATIBLE_TTS_MAX_BYTES;

    const segmentAbort = new AbortController();
    const onParentAbort = () => segmentAbort.abort();
    this.abort.signal.addEventListener("abort", onParentAbort, { once: true });

    let timedOut = false;
    const durationTimer = setTimeout(() => {
      timedOut = true;
      segmentAbort.abort();
    }, maxDurationMs);

    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.config.apiKey) headers.Authorization = `Bearer ${this.config.apiKey}`;

    try {
      if (this.config.resolveRequestHeaders) {
        Object.assign(headers, await this.config.resolveRequestHeaders(segmentAbort.signal));
      }
      const response = await withTimeout(
        fetchFn(`${this.config.baseUrl.replace(/\/+$/, "")}/audio/speech`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            model: this.config.model,
            input: segmentText,
            voice: this.voice || this.config.voice,
            response_format: this.config.format,
          }),
          redirect: "error",
          signal: segmentAbort.signal,
        }),
        firstChunkTimeoutMs,
        () => {
          timedOut = true;
          segmentAbort.abort();
          return new ApiError(504, "voice_tts_failed", "Voice TTS timed out waiting for response");
        },
      );

      if (!response.ok) {
        const bodyCode = await readErrorCode(response);
        throw classifyHttpError("TTS", response.status, bodyCode);
      }
      assertSupportedContentType(response.headers.get("content-type"), this.config.format);

      const normalizer = new StreamingTtsAudioNormalizer(this.config.format);
      let receivedBytes = 0;

      if (!response.body) {
        const all = new Uint8Array(await response.arrayBuffer());
        if (all.byteLength > maxBytes) {
          throw new ApiError(502, "voice_tts_failed", "Voice TTS audio exceeded size limit");
        }
        const normalized = normalizer.push(all);
        if (normalized.byteLength > 0) this.pushChunk(normalized);
        const tail = normalizer.finish();
        if (tail.byteLength > 0) this.pushChunk(tail);
        return;
      }

      const reader = response.body.getReader();
      let firstChunkSeen = false;
      try {
        while (!this.cancelled) {
          const readTimeout = firstChunkSeen ? idleChunkTimeoutMs : firstChunkTimeoutMs;
          const { value, done } = await withTimeout(
            reader.read(),
            readTimeout,
            () => {
              timedOut = true;
              segmentAbort.abort();
              return new ApiError(504, "voice_tts_failed", "Voice TTS stream timed out");
            },
          );
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          firstChunkSeen = true;
          receivedBytes += value.byteLength;
          if (receivedBytes > maxBytes) {
            segmentAbort.abort();
            throw new ApiError(502, "voice_tts_failed", "Voice TTS audio exceeded 16 MiB limit");
          }
          const normalized = normalizer.push(value);
          if (normalized.byteLength > 0 && !this.cancelled) {
            await this.pushChunk(normalized);
          }
        }
      } finally {
        reader.releaseLock();
      }

      if (!this.cancelled) {
        const tail = normalizer.finish();
        if (tail.byteLength > 0) await this.pushChunk(tail);
      }
    } catch (error) {
      if (this.cancelled) return;
      if (error instanceof ApiError) throw error;
      if (timedOut || segmentAbort.signal.aborted) {
        throw new ApiError(504, "voice_tts_failed", "Voice TTS request timed out");
      }
      throw new ApiError(502, "voice_tts_failed", "Voice TTS service is unreachable");
    } finally {
      clearTimeout(durationTimer);
      this.abort.signal.removeEventListener("abort", onParentAbort);
    }
  }

  private async waitForQueueSpace(): Promise<void> {
    while (!this.cancelled && !this.done && this.queuedBytes >= MAX_QUEUED_PCM_BYTES) {
      await new Promise<void>(resolve => this.drainWaiters.push(resolve));
    }
  }

  private wakeDrainWaiters(): void {
    for (const resolve of this.drainWaiters.splice(0)) resolve();
  }

  private async pushChunk(chunk: Uint8Array): Promise<void> {
    if (this.done || this.cancelled) return;
    await this.waitForQueueSpace();
    if (this.done || this.cancelled) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter.resolve({ value: chunk, done: false });
    else {
      this.queue.push(chunk);
      this.queuedBytes += chunk.byteLength;
    }
  }

  private finishQueue(): void {
    if (this.done) return;
    this.done = true;
    this.wakeDrainWaiters();
    for (const waiter of this.waiters.splice(0)) waiter.resolve({ value: undefined, done: true });
  }

  private failQueue(error: Error): void {
    if (this.done) return;
    this.failure = error;
    this.done = true;
    this.wakeDrainWaiters();
    for (const waiter of this.waiters.splice(0)) waiter.reject(error);
  }

  private next(): Promise<IteratorResult<Uint8Array>> {
    if (this.queue.length > 0) {
      const chunk = this.queue.shift()!;
      this.queuedBytes = Math.max(0, this.queuedBytes - chunk.byteLength);
      if (this.queuedBytes < MAX_QUEUED_PCM_BYTES) this.wakeDrainWaiters();
      return Promise.resolve({ value: chunk, done: false });
    }
    if (this.failure) return Promise.reject(this.failure);
    if (this.done) return Promise.resolve({ value: undefined, done: true });
    return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
  }
}

export class CompatibleVoiceSttFactory implements VoiceSttFactory {
  readonly kind: Extract<VoiceRouteKind, "compatible" | "managed">;
  readonly capabilities = { partial: false } as const;

  constructor(private readonly config: CompatibleSttConfig) {
    this.kind = config.kind;
  }

  async open(input: { language: string; signal?: AbortSignal }): Promise<StreamingStt> {
    return new CompatibleBatchStt(this.config, input.language, input.signal);
  }
}

export class CompatibleVoiceTtsFactory implements VoiceTtsFactory {
  readonly kind: Extract<VoiceRouteKind, "compatible" | "managed">;
  readonly capabilities: { warmable: false; format: VoiceCompatibleTtsFormat };

  constructor(private readonly config: CompatibleTtsConfig) {
    this.kind = config.kind;
    this.capabilities = { warmable: false, format: config.format };
  }

  async open(input: { language: string; voice: string; signal?: AbortSignal }): Promise<StreamingTts> {
    return new CompatibleChunkedTts(this.config, input.voice || this.config.voice, input.signal);
  }
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  let out = "";
  for (let i = 0; i < length; i += 1) out += String.fromCharCode(bytes[offset + i]!);
  return out;
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}

function concatMany(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function withTimeout<T>(promise: Promise<T>, ms: number, onTimeout: () => Error): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(onTimeout()), ms);
    promise.then(
      value => {
        clearTimeout(timer);
        resolve(value);
      },
      error => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}
