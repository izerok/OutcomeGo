import type { LiveSeedContext } from "../live-voice-context";
import type {
  LiveTool,
  RealtimeVoiceBrain,
  RealtimeVoiceEvents,
  Scheduling,
} from "../realtime-voice-brain";
import { LIVE_URL } from "./gemini";

interface Options {
  apiKey: string;
  model?: string;
  voice?: string;
  language?: string;
  url?: string;
}

const CTRL_TOKEN_RE = /<ctrl\d+>/g;
export const DEFAULT_GEMINI_LIVE_MODEL = "gemini-4-live";

const thinkingConfigForModel = (model: string): Record<string, unknown> | undefined => {
  if (/^gemini-4(?:\b|-)/.test(model)) return { thinkingLevel: "MINIMAL" };
  if (/^gemini-(?:2\.5|3\.1)(?:\b|-)/.test(model)) return { thinkingBudget: 0 };
  return undefined;
};

export class GeminiLiveSession implements RealtimeVoiceBrain {
  private socket?: WebSocket;
  private state: "connecting" | "ready" | "resuming" | "closed" = "connecting";
  private previous?: WebSocket;
  private pendingScreen?: string;
  private pendingSamples = 0;
  private latestControls?: string;
  private pendingStatuses: string[] = [];
  private pendingAnnouncements: string[] = [];
  private get closed() { return this.state === "closed"; }
  private get ready() { return this.state === "ready"; }
  private handle?: string;
  private pending: { data: string; samples: number }[] = [];
  private resumptions = 0;
  private muted = false;
  private generating = false;
  private readonly nonBlockingTools = new Set<string>();
  private cancelSetup?: () => void;
  private events!: RealtimeVoiceEvents;

  constructor(private readonly options: Options) {}

  connect(seed: LiveSeedContext, tools: LiveTool[], events: RealtimeVoiceEvents) {
    this.events = events;
    this.nonBlockingTools.clear();
    for (const tool of tools) {
      if (tool.behavior === "NON_BLOCKING") this.nonBlockingTools.add(tool.name);
    }
    const { voice, model = DEFAULT_GEMINI_LIVE_MODEL } = this.options;
    const thinkingConfig = thinkingConfigForModel(model);
    const setup = {
      model: "models/" + model,
      systemInstruction: { parts: [{ text: seed.systemInstruction }] },
      generationConfig: {
        responseModalities: ["AUDIO"],
        ...(thinkingConfig && { thinkingConfig }),
        ...(voice && {
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } },
        }),
      },
      realtimeInputConfig: {
        automaticActivityDetection: {
          endOfSpeechSensitivity: "END_SENSITIVITY_HIGH",
          silenceDurationMs: 500,
        },
      },
      contextWindowCompression: { slidingWindow: {} },
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      tools: [
        {
          functionDeclarations: tools.map(({ behavior, ...tool }) =>
            behavior ? { ...tool, behavior } : tool
          ),
        },
      ],
    };
    return this.open(setup, seed.turns);
  }

  private async open(setup: object, turns: LiveSeedContext["turns"]) {
    if (this.closed) throw new Error("Session closed");
    this.previous = this.socket;
    this.state = this.previous ? "resuming" : "connecting";
    const Socket = WebSocket as unknown as new (
      url: string,
      options: { headers: Record<string, string> }
    ) => WebSocket;
    const socket = (this.socket = new Socket(this.options.url ?? LIVE_URL, {
      headers: { "x-goog-api-key": this.options.apiKey },
    }));

    socket.binaryType = "arraybuffer";
    const handle = this.handle;
    return new Promise<void>((resolve, reject) => {
      const failed = () => {
        if (socket !== this.socket || this.closed) return;
        const established = this.ready || this.state === "resuming";
        this.close();
        if (established) this.events.unavailable();
      };
      const timer = setTimeout(failed, 8000);
      this.cancelSetup = () => {
        clearTimeout(timer);
        reject(new Error("Gemini Live setup failed"));
      };
      socket.addEventListener("error", failed);
      socket.addEventListener("close", failed);
      socket.addEventListener("open", () => {
        if (socket !== this.socket || this.closed) return;
        try {
          socket.send(JSON.stringify({ setup: { ...setup, sessionResumption: { handle } } }));
        } catch {
          failed();
        }
      });
      socket.addEventListener("message", (event) => {
        if (this.closed || this.socket !== socket) return;
        try {
          const message = JSON.parse(
            typeof event.data === "string" ? event.data : new TextDecoder().decode(event.data)
          );
          if (message.error) return failed();
          if (message.setupComplete && !this.ready) {
            if (!handle && turns.length)
              socket.send(JSON.stringify({ clientContent: { turns, turnComplete: false } }));
            if (this.pendingScreen) socket.send(this.pendingScreen);
            for (const { data } of this.pending) socket.send(data);
            this.pendingSamples = 0;
            this.pendingScreen = undefined;
            this.pending = [];
            clearTimeout(timer);
            this.cancelSetup = undefined;
            this.state = "ready";
            this.previous?.close();
            this.previous = undefined;
            this.flushContext();
            resolve();
          }
          if (!this.ready) return;
          const update = message.sessionResumptionUpdate;
          if (update?.resumable !== false && update?.newHandle) this.handle = update.newHandle;
          const content = message.serverContent;
          if (content?.interrupted) {
            this.muted = this.generating = false;
            this.events.interrupted();
          }
          const input = content?.inputTranscription;
          if (input) this.events.input(input.text ?? "", false, input.finished === true);
          const interim = content?.interimInputTranscription;
          if (interim?.text) this.events.input(interim.text, true, false);
          if (content?.modelTurn || content?.outputTranscription) this.generating = true;
          if (!this.muted && !content?.interrupted) {
            for (const part of content?.modelTurn?.parts ?? []) {
              const blob = part.inlineData;
              if (!blob?.mimeType?.startsWith("audio/pcm")) continue;
              const bytes = Buffer.from(blob.data, "base64");
              if (bytes.length % 2) return failed();
              this.events.audio(new Int16Array(bytes.buffer, bytes.byteOffset, bytes.length / 2));
            }
            if (content?.outputTranscription?.text) {
              const cleaned = String(content.outputTranscription.text).replace(CTRL_TOKEN_RE, "");
              if (cleaned) this.events.output(cleaned);
            }
          }
          for (const call of message.toolCall?.functionCalls ?? []) {
            if (this.muted || content?.interrupted) {
              if (call.id && call.name) {
                this.sendToolResponse(
                  call.id,
                  call.name,
                  { status: "cancelled", reason: "interrupted" },
                  this.nonBlockingTools.has(call.name) ? "SILENT" : undefined
                );
              }
              continue;
            }
            this.events.tool({ id: call.id, name: call.name, args: call.args ?? {} });
          }
          if (message.toolCallCancellation)
            this.events.cancel(message.toolCallCancellation.ids ?? []);
          if (content?.turnComplete) {
            this.muted = this.generating = false;
            this.events.turnComplete();
            this.flushContext();
          }
          if (message.goAway && !this.closed) {
            if (!this.handle) return failed();
            void this.open(setup, turns).then(
              () => this.events.resumed(++this.resumptions),
              () => {
                if (!this.closed) { this.close(); this.events.unavailable(); }
              }
            );
          }
        } catch {
          failed();
        }
      });
    });
  }

  private send(payload: object, samples = 0) {
    if (this.closed) return;
    const data = JSON.stringify(payload);
    if (!this.ready) {
      this.pending.push({ data, samples });
      this.pendingSamples += samples;
      while (this.pendingSamples > 32000) {
        const index = this.pending.findIndex(item => item.samples > 0);
        this.pendingSamples -= this.pending.splice(index, 1)[0]!.samples;
      }
      if (this.pending.length > 500) { this.close(); this.events.unavailable(); }
      return;
    }
    try {
      if (this.ready && this.socket?.readyState === WebSocket.OPEN) return this.socket.send(data);
    } catch {
      /* A transport failure must not leak the payload. */
    }
    this.close();
    this.events.unavailable();
  }

  pushInputPcm(pcm: Int16Array) {
    const data = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength).toString("base64");
    this.send({ realtimeInput: { audio: { data, mimeType: "audio/pcm;rate=16000" } } }, pcm.length);
  }
  endInput() {
    this.send({ realtimeInput: { audioStreamEnd: true } });
  }
  pushScreenFrame(data: string) {
    const frame = { realtimeInput: { video: { mimeType: "image/jpeg", data } } };
    if (this.ready) this.send(frame);
    else if (!this.closed) this.pendingScreen = JSON.stringify(frame);
  }
  clearScreen() {
    this.pendingScreen = undefined;
    this.latestControls = undefined;
  }
  injectSilentContext(text: string, kind: "status" | "controls" = "status") {
    if (this.closed) return;
    if (kind === "controls") {
      // Never flush AX control tables as unsolicited user turns; attach them to the next screen toolResponse.
      this.latestControls = text;
      return;
    }
    if (this.pendingStatuses.at(-1) !== text) {
      this.pendingStatuses.push(text);
      if (this.pendingStatuses.length > 20) this.pendingStatuses.shift();
    }
    this.flushContext();
  }
  announceWhenIdle(text: string) {
    if (this.closed || !text.trim()) return;
    this.pendingAnnouncements.push(text);
    if (this.pendingAnnouncements.length > 10) this.pendingAnnouncements.shift();
    this.flushContext();
  }
  private flushContext() {
    if (!this.ready || this.generating) return;
    if (this.pendingStatuses.length > 0) {
      const text = this.pendingStatuses.splice(0).join("\n");
      // Use clientContent(turnComplete: false) rather than realtimeInput.text so silent status updates never trigger unsolicited speech.
      this.send({ clientContent: { turns: [{ role: "user", parts: [{ text }] }], turnComplete: false } });
    }
    if (this.pendingAnnouncements.length > 0) {
      const text = this.pendingAnnouncements.splice(0).join("\n");
      this.send({ clientContent: { turns: [{ role: "user", parts: [{ text }] }], turnComplete: true } });
    }
  }
  remindConfirmation() {
    this.send({ realtimeInput: { text: "Say this now to the user: 请在屏幕上确认或取消。Only a local click can approve." } });
  }
  sendToolResponse(id: string, name: string, response: object, scheduling?: Scheduling) {
    const controls = this.latestControls;
    if (
      controls &&
      (name === "host_screen" || name === "refresh_screen_controls" || name === "enable_screen_control")
    ) {
      response = { ...response, controlsContext: controls };
      this.latestControls = undefined;
    }
    const entry: Record<string, unknown> = { id, name, response };
    if (scheduling && this.nonBlockingTools.has(name)) entry.scheduling = scheduling;
    this.send({ toolResponse: { functionResponses: [entry] } });
  }
  // Automatic activity detection controls upstream interruption. Suppress residual packets locally.
  interrupt() {
    this.muted = this.generating;
  }
  close() {
    if (this.closed) return;
    this.state = "closed";
    this.previous?.close();
    this.previous = undefined;
    this.pendingScreen = undefined;
    this.latestControls = undefined;
    this.pendingStatuses = [];
    this.pendingAnnouncements = [];
    this.cancelSetup?.();
    this.pending = [];
    this.socket?.close();
    this.socket = undefined;
  }
}
