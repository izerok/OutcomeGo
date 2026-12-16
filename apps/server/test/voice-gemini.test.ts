import { expect, test } from "bun:test";
import { GeminiLiveStt, GeminiTts } from "../src/services/voice-providers/gemini";

class LiveSocket extends EventTarget {
  static latest: LiveSocket;
  readonly sent: Array<Record<string, unknown>> = [];
  closed = false;
  constructor(readonly url: string, readonly options: { headers: Record<string, string> }) {
    super();
    LiveSocket.latest = this;
  }
  send(data: string) { this.sent.push(JSON.parse(data)); }
  close() { this.closed = true; }
  receive(payload: object, binary = false) {
    const json = JSON.stringify(payload);
    this.dispatchEvent(new MessageEvent("message", { data: binary ? new TextEncoder().encode(json).buffer : json }));
  }
}

test("Gemini Live waits for setup, streams only the provided PCM slice and commits final segments once", async () => {
  const original = globalThis.WebSocket;
  try {
    globalThis.WebSocket = LiveSocket as unknown as typeof WebSocket;
    const stt = new GeminiLiveStt("voice-secret", "gemini-transcribe-live-1", "");
    const socket = LiveSocket.latest;
    expect(socket.url).not.toContain("voice-secret");
    expect(socket.options.headers["x-goog-api-key"]).toBe("voice-secret");
    const events: string[] = [];
    stt.onResult(event => events.push(event.text));
    const sending = stt.pushPcm(new Int16Array([99, 1, 2, 99]).subarray(1, 3));
    socket.dispatchEvent(new Event("open"));
    expect(socket.sent).toEqual([{ setup: {
      model: "models/gemini-transcribe-live-1",
      generationConfig: { responseModalities: ["TEXT"] },
      realtimeInputConfig: { automaticActivityDetection: { disabled: true } },
      inputAudioTranscription: { mode: "VERBATIM", languageCodes: [] },
    } }]);
    socket.receive({ setupComplete: {} }, true);
    await sending;
    expect(socket.sent[1]).toEqual({ realtimeInput: { activityStart: {} } });
    expect(socket.sent[2]).toEqual({ realtimeInput: { audio: { mimeType: "audio/pcm;rate=16000", data: "AQACAA==" } } });
    await stt.pushPcm(new Int16Array([3]));
    expect(socket.sent[3]).toEqual({ realtimeInput: { audio: { mimeType: "audio/pcm;rate=16000", data: "AwA=" } } });
    socket.receive({ serverContent: { interimInputTranscription: { text: "Hi" } } });
    socket.receive({ serverContent: { inputTranscription: { text: "Hello" } } });
    const result = stt.finish({ recording: true });
    await Promise.resolve();
    expect(socket.sent[4]).toEqual({ realtimeInput: { activityEnd: {} } });
    socket.receive({ serverContent: { inputTranscription: { text: " world", languageCode: "en-US" }, turnComplete: true } }, true);
    expect(await result).toEqual({ text: "Hello world", language: "en-US" });
    expect(events).toEqual(["Hi", "Hello", "Hello world"]);
    expect(socket.closed).toBe(true);
  } finally {
    globalThis.WebSocket = original;
  }
});

test("Gemini Live aborts during setup and sanitizes provider errors", async () => {
  const original = globalThis.WebSocket;
  try {
    globalThis.WebSocket = LiveSocket as unknown as typeof WebSocket;
    const controller = new AbortController();
    const stt = new GeminiLiveStt("secret", "model", "", controller.signal);
    const probe = stt.checkConnection();
    const pending = stt.pushPcm(new Int16Array(10));
    const results = Promise.allSettled([probe, pending]);
    LiveSocket.latest.dispatchEvent(new Event("open"));
    await Promise.resolve();
    controller.abort();
    for (const result of await results) {
      expect(result).toMatchObject({ status: "rejected", reason: { message: "Gemini Live transcription cancelled" } });
    }
    expect(LiveSocket.latest.closed).toBe(true);
    const failed = new GeminiLiveStt("secret", "model", "");
    LiveSocket.latest.receive({ error: { message: "secret" } });
    await expect(failed.finish()).rejects.toThrow("Gemini Live rejected the request");
  } finally {
    globalThis.WebSocket = original;
  }
});

test("Gemini TTS sends only bot text and reassembles fragmented audio events", async () => {
  let init: RequestInit | undefined;
  const tts = new GeminiTts("voice-secret", "gemini-3.8-flash-tts", "Puck", undefined, async (url, options) => {
    expect(String(url)).toBe("https://generativelanguage.googleapis.com/v1beta/interactions");
    init = options;
    return new Response(new ReadableStream({
      start(controller) {
        for (const line of [
          'data: {"event_type":"interaction.start"}\n\ndata: {"event_type":"step.',
          'delta","delta":{"type":"audio","data":"AQACAA=="}}\r\n\r\n',
          'data: {"event_type":"step.delta","delta":{"type":"audio","data":"AwA="}}\n\ndata: [DONE]\n',
        ]) controller.enqueue(new TextEncoder().encode(line));
        controller.close();
      },
    }));
  });
  await tts.writeText("Bot ");
  await tts.writeText("reply");
  await tts.end();
  expect(new Headers(init?.headers).get("x-goog-api-key")).toBe("voice-secret");
  expect(init?.redirect).toBe("error");
  expect(JSON.parse(String(init?.body))).toEqual({
    model: "gemini-3.8-flash-tts",
    input: [{ type: "user_input", content: [{ type: "text", text: "Bot reply" }] }],
    generation_config: { speech_config: [{ voice: "Puck" }] },
    response_format: { type: "audio" }, stream: true, store: false,
  });
  const output: number[] = [];
  for await (const chunk of tts.audio) output.push(...chunk);
  expect(output).toEqual([1, 0, 2, 0, 3, 0]);
});

test("Gemini TTS rejects empty audio and never echoes upstream errors", async () => {
  for (const response of [new Response("secret", { status: 403 }), new Response('data: {"event_type":"interaction.complete"}\n')]) {
    const tts = new GeminiTts("secret", "model", "Kore", undefined, async () => response);
    await tts.writeText("sample");
    await tts.end();
    await expect(tts.audio.next()).rejects.toThrow(/^Gemini TTS (failed \(HTTP 403\)|returned invalid audio)$/);
  }
});
