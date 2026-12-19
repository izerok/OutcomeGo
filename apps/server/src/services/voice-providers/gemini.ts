import type { SttEvent, SttResult, StreamingStt, StreamingTts } from "../voice-provider";
import type { FetchLike } from "./compatible";

export const LIVE_URL = "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
const SPEECH_URL = "https://generativelanguage.googleapis.com/v1beta/interactions";

// OutcomeGo owns turn boundaries and bot replies. Live only receives microphone audio.
export class GeminiLiveStt implements StreamingStt {
  private readonly socket: WebSocket;
  private listener?: (event: SttEvent) => void;
  private text = "";
  private language?: string;
  private error?: Error;
  private closed = false;
  private started = false;
  private ending = false;
  private markReady!: () => void;
  private readonly ready = new Promise<void>(resolve => { this.markReady = resolve; });
  private markDone!: () => void;
  private readonly done = new Promise<void>(resolve => { this.markDone = resolve; });
  private timer: ReturnType<typeof setTimeout>;
  private readonly abort = () => this.close(new Error("Gemini Live transcription cancelled"));

  constructor(apiKey: string, model: string, language: string, private readonly signal?: AbortSignal) {
    signal?.throwIfAborted();
    const Socket = WebSocket as unknown as new (url: string, options: { headers: Record<string, string> }) => WebSocket;
    const socket = this.socket = new Socket(LIVE_URL, { headers: { "x-goog-api-key": apiKey } });
    socket.binaryType = "arraybuffer";
    this.timer = setTimeout(() => this.close(new Error("Gemini Live connection timed out")), 10_000);
    signal?.addEventListener("abort", this.abort, { once: true });
    socket.addEventListener("open", () => {
      if (this.closed) return;
      this.send({ setup: {
        model: `models/${model}`,
        generationConfig: { responseModalities: ["TEXT"] },
        realtimeInputConfig: { automaticActivityDetection: { disabled: true } },
        inputAudioTranscription: { mode: "VERBATIM", languageCodes: language ? [language] : [] },
      } });
    });
    socket.addEventListener("message", event => this.receive(event.data));
    socket.addEventListener("error", () => this.close(new Error("Gemini Live connection failed")));
    socket.addEventListener("close", () => this.close(new Error("Gemini Live connection closed unexpectedly")));
  }

  private send(payload: object): void {
    try {
      this.socket.send(JSON.stringify(payload));
    } catch {
      this.close(new Error("Gemini Live send failed"));
    }
  }

  private receive(data: string | ArrayBuffer): void {
    if (this.closed) return;
    try {
      const message = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data));
      if (message.error) return this.close(new Error("Gemini Live rejected the request"));
      if (message.setupComplete) {
        clearTimeout(this.timer);
        this.markReady();
      }
      const content = message.serverContent;
      if (!content) return;
      const final = content.inputTranscription;
      if (typeof final?.text === "string" && final.text) {
        this.text += final.text;
        if (typeof final.languageCode === "string") this.language = final.languageCode;
        this.listener?.({ text: this.text, language: this.language, isFinal: true });
      }
      const partial = content.interimInputTranscription?.text;
      if (typeof partial === "string" && partial) {
        this.listener?.({ text: this.text + partial, isFinal: false });
      }
      if (this.ending && (content.turnComplete || content.generationComplete)) this.close();
    } catch {
      this.close(new Error("Invalid Gemini Live response"));
    }
  }

  onResult(listener: (event: SttEvent) => void): void { this.listener = listener; }

  // A silent turn may never receive turnComplete. Only setupComplete confirms the probe.
  async checkConnection(): Promise<void> {
    await this.ready;
    if (this.error) throw this.error;
    if (this.closed) throw new Error("Gemini Live connection closed");
  }

  async pushPcm(pcm: Int16Array): Promise<void> {
    await this.ready;
    if (this.error) throw this.error;
    if (this.closed || this.ending) return;
    if (!this.started) {
      this.started = true;
      this.send({ realtimeInput: { activityStart: {} } });
      if (this.error) throw this.error;
    }
    const data = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength).toString("base64");
    this.send({ realtimeInput: { audio: { data, mimeType: "audio/pcm;rate=16000" } } });
    if (this.error) throw this.error;
  }

  async finish(options?: { recording: boolean }): Promise<SttResult | null> {
    await this.ready;
    if (!this.started) this.close();
    if (!this.closed && !this.ending) {
      this.ending = true;
      this.timer = setTimeout(() => this.close(new Error("Gemini Live transcription timed out")), options?.recording ? 30_000 : 8_000);
      this.send({ realtimeInput: { activityEnd: {} } });
    }
    await this.done;
    if (this.error) throw this.error;
    const text = this.text.trim();
    return text ? { text, language: this.language } : null;
  }

  async cancel(): Promise<void> { this.close(); }

  private close(error?: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.error = error;
    clearTimeout(this.timer);
    this.signal?.removeEventListener("abort", this.abort);
    this.markReady();
    this.markDone();
    this.socket.close();
  }
}

// Streaming interactions return 24 kHz mono PCM16, matching the voice playback codec.
async function* readAudio(response: Response): AsyncGenerator<Uint8Array> {
  if (!response.ok || !response.body) throw new Error(`Gemini TTS failed (HTTP ${response.status})`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      pending += decoder.decode(value, { stream: !done });
      const lines = pending.split("\n");
      pending = done ? "" : lines.pop()!;
      if (pending.length > 4 * 1024 * 1024) throw new Error("Gemini TTS event too large");
      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (!data || data === "[DONE]") continue;
        const event = JSON.parse(data);
        if (event.error || event.event_type === "error" || event.event_type === "interaction.failed") {
          throw new Error("Gemini TTS rejected the request");
        }
        if (event.event_type !== "step.delta" || event.delta?.type !== "audio" || !event.delta.data) continue;
        const pcm = Buffer.from(event.delta.data, "base64");
        bytes += pcm.length;
        if (bytes > 16 * 1024 * 1024) throw new Error("Gemini TTS audio too large");
        if (pcm.length) yield pcm;
      }
      if (done) break;
    }
    if (!bytes || bytes % 2) throw new Error("Gemini TTS returned invalid audio");
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

export class GeminiTts implements StreamingTts {
  private text = "";
  private readonly abort = new AbortController();
  private readonly signal: AbortSignal;
  private response?: Promise<Response | null>;
  readonly audio = this.stream();

  constructor(
    private readonly apiKey: string,
    private readonly model: string,
    private readonly voice: string,
    signal?: AbortSignal,
    private readonly fetchImpl: FetchLike = fetch,
  ) {
    this.signal = signal ? AbortSignal.any([signal, this.abort.signal]) : this.abort.signal;
  }

  async writeText(text: string): Promise<void> {
    if (!this.response && !this.signal.aborted) this.text += text;
  }

  async end(): Promise<void> {
    if (this.response || this.signal.aborted || !this.text.trim()) return;
    // Start synthesis while the previous speaker is still playing.
    this.response = this.fetchImpl(SPEECH_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": this.apiKey },
      redirect: "error",
      signal: AbortSignal.any([this.signal, AbortSignal.timeout(30_000)]),
      body: JSON.stringify({
        model: this.model,
        input: [{ type: "user_input", content: [{ type: "text", text: this.text }] }],
        response_format: { type: "audio" },
        generation_config: { speech_config: [{ voice: this.voice }] },
        store: false,
        stream: true,
      }),
    }).catch(() => null);
  }

  async cancel(): Promise<void> { this.abort.abort(); }

  private async *stream(): AsyncGenerator<Uint8Array> {
    if (!this.response) return;
    try {
      const response = await this.response;
      if (this.signal.aborted) return;
      if (!response) throw new Error("Gemini TTS connection failed");
      yield* readAudio(response);
    } catch (error) {
      if (this.signal.aborted) return;
      if (error instanceof Error && error.message.startsWith("Gemini TTS ")) throw error;
      throw new Error("Invalid Gemini TTS response");
    } finally {
      this.abort.abort();
    }
  }
}
