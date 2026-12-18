import { SpeechFragment } from "./live-screen-instant-commands";
import type { VoiceBackgroundTask, VoiceScreenControlSet } from "@outcomego/contracts";
import type { LiveSeedContext } from "./live-voice-context";
import { LiveVoiceDigestService, type VoiceDigest } from "./live-voice-digest";
import { LiveVoiceScreen, type LiveScreenBridge } from "./live-voice-screen";
import type {
  LiveTool,
  LiveToolCall,
  RealtimeVoiceBrain,
  RealtimeVoiceEvents,
} from "./realtime-voice-brain";

const string = { type: "STRING" };
const integer = { type: "INTEGER" };
const boolean = { type: "BOOLEAN" };
const parameters = (properties: object, ...required: string[]) => ({
  type: "OBJECT",
  properties,
  required,
});
export const backgroundTools: LiveTool[] = [
  {
    name: "dispatch_background_task",
    description:
      "Delegate any actionable work to the background PiAgent (workspace files, code, workspace shell commands, web search, connected apps/connectors, emails/messages, documents, routines, or multi-step work). Call this instead of guessing or saying you cannot do it. Pass a complete, self-contained goal and relevant contextSummary. The full result goes to chat and a spoken summary returns when idle. Never delegate Mac screen control or local Mac shell commands.",
    parameters: parameters(
      {
        goal: {
          type: "STRING",
          description:
            "Clear, self-contained task instruction including all user requirements, names, paths, or parameters.",
        },
        contextSummary: {
          type: "STRING",
          description: "Relevant details from the current voice call needed to complete the task.",
        },
      },
      "goal"
    ),
    behavior: "NON_BLOCKING",
  },
  {
    name: "check_background_task",
    description:
      "Check status of a background task from this call. Omit taskId to check the latest task in this call.",
    parameters: parameters({ taskId: string }),
  },
  {
    name: "cancel_background_task",
    description:
      "Cancel a running background task from this call. Omit taskId to cancel the latest running task in this call.",
    parameters: parameters({ taskId: string }),
  },
];

const FENCED_CODE_RE = /(```|~~~)[\s\S]*?\1/g;

function summarizeForSpeech(text: string, limit = 400): string {
  const trimmed = text.trim();
  if (trimmed.length <= limit) return trimmed;
  const cleaned = trimmed
    .replace(FENCED_CODE_RE, "[代码片段已发送到聊天]")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (cleaned.length <= limit) return cleaned;
  const cut = cleaned.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "");
  const minBoundary = Math.floor(limit * 0.6);
  let boundary = -1;
  for (let i = cut.length - 1; i >= minBoundary; i--) {
    const ch = cut[i]!;
    if (ch === "。" || ch === "！" || ch === "？" || ch === "!" || ch === "?" || ch === "\n") {
      boundary = i + 1;
      break;
    }
    if (ch === "." && (i === cut.length - 1 || /\s/.test(cut[i + 1]!))) {
      boundary = i + 1;
      break;
    }
  }
  return boundary > 0 ? cut.slice(0, boundary).trimEnd() : cut;
}
const screenStepProperties = {
  action: {
    type: "STRING",
    enum: [
      "focus_app",
      "click",
      "type",
      "scroll",
      "key",
      "drag",
      "move",
      "wait",
      "ax_press",
      "ax_focus",
      "ax_insert_text",
    ],
  },
  app: string,
  bundleId: string,
  pid: integer,
  controlIdx: integer,
  controlVersion: integer,
  x: { type: "INTEGER", description: "Normalized horizontal coordinate 0-1000 (0=left, 1000=right)." },
  y: { type: "INTEGER", description: "Normalized vertical coordinate 0-1000 (0=top, 1000=bottom)." },
  x2: { type: "INTEGER", description: "Normalized drag end X coordinate 0-1000." },
  y2: { type: "INTEGER", description: "Normalized drag end Y coordinate 0-1000." },
  text: string,
  pressEnter: boolean,
  key: string,
  durationMs: { type: "INTEGER", description: "For action='wait': pause duration in milliseconds (10-5000)." },
  direction: string,
  amount: integer,
  target: parameters({ pid: integer, role: string, title: string, identifier: string }),
};
const screenTools: LiveTool[] = [
  {
    name: "enable_screen_control",
    description:
      "Enable viewing and operating the user's Mac screen when the user explicitly asks to see their screen, switch windows, or operate an app. Returns runningApps and current window controls.",
    parameters: parameters({}),
  },
  {
    name: "host_screen",
    description:
      "Operate the user's Mac screen (auto-enables when the user explicitly asked and screen control is not paused). ALL x/y/x2/y2 coordinates use normalized 0-1000 space across the full visible frame (0,0 = top-left; 1000,1000 = bottom-right). Prefer controlIdx + controlVersion when a matching control exists in controls. Use action='focus_app' to switch apps. To open a URL in a browser, focus the browser, press key='cmd+l' (or 'cmd+t'), then type with pressEnter=true. NEVER put literal '\\n' or '/n' in text. For piano, music, or rhythm games, NEVER use action='type' (it fires characters at 8ms each); ALWAYS use action='sequence' with alternating key and wait steps (e.g. [{\"action\":\"key\",\"key\":\"1\"},{\"action\":\"wait\",\"durationMs\":380},{\"action\":\"key\",\"key\":\"1\"},{\"action\":\"wait\",\"durationMs\":380}], up to 32 steps in ONE call). Never approve high-risk prompts.",
    parameters: parameters(
      {
        ...screenStepProperties,
        action: {
          type: "STRING",
          enum: [
            "sequence",
            "focus_app",
            "click",
            "type",
            "scroll",
            "key",
            "drag",
            "move",
            "wait",
            "ax_press",
            "ax_focus",
            "ax_insert_text",
          ],
        },
        steps: {
          type: "ARRAY",
          description:
            "Up to 32 sequential steps executed locally in order with exact timing (e.g. key/wait rhythm sequences or click+type+Return).",
          items: parameters(screenStepProperties, "action"),
        },
      },
      "action"
    ),
  },
  {
    name: "refresh_screen_controls",
    description: "Refresh the Mac screen, runningApps list, and current focused window AX controls.",
    parameters: parameters({}),
  },
];

export interface LiveTurn {
  id: string;
  user: string;
  assistant: string;
  messageId: string;
  generation: number;
  interrupted: boolean;
}

export interface LiveVoiceBackend {
  persist(turn: LiveTurn): Promise<void>;
  digest(request: VoiceDigest): Promise<void>;
  // Delivery to normal chat belongs to the durable worker, even after this observer disconnects.
  dispatch(
    taskId: string,
    goal: string,
    signal: AbortSignal,
    disconnected: AbortSignal
  ): Promise<string>;
}

interface Options {
  sessionId: string;
  botId: string;
  channelId: string;
  enterprise: boolean;
  engine?: "gemini_live" | "cascaded_llm";
  bridge?: LiveScreenBridge;
  brain: RealtimeVoiceBrain;
  backend: LiveVoiceBackend;
  send(message: Record<string, unknown>): void;
  generation(): number;
  stopAudio(): number;
  play(pcm: Int16Array, turnId: string, flush: boolean): void;
  unavailable(): void;
}

interface LiveScreenTurnMetrics {
  setupMs?: number;
  seedChars?: number;
  firstAudioMs?: number;
  toolDispatchMs?: number;
  digestDurationMs?: number;
  resumptionCount?: number;
  toolName?: string;
  action?: string;
  resultStatus?: string;
  reasonCode?: string;
}

export class LiveVoiceCoordinator implements RealtimeVoiceEvents {
  private readonly screen: LiveVoiceScreen;
  private readonly digest: LiveVoiceDigestService;
  private readonly disconnected = new AbortController();
  private readonly tasks = new Map<string, VoiceBackgroundTask>();
  private readonly calls = new Map<string, AbortController>();
  private turn?: LiveTurn;
  private readonly fragment = new SpeechFragment();
  private readonly cancellations = new Map<string, AbortController>();
  private readonly dispatched = new Set<string>();
  private finalized = false;
  private speaking = false;
  private started = 0;
  private persistence = Promise.resolve();

  constructor(private readonly options: Options) {
    this.digest = new LiveVoiceDigestService(async (request) => {
      const start = performance.now();
      await options.backend.digest(request);
      this.metrics({ digestDurationMs: performance.now() - start });
    });
    this.screen = new LiveVoiceScreen({
      ...options,
      state: (message) => this.send({ ...message }),
      interrupt: () => this.interrupt(),
      action: (action) => {
        this.digest.append("screen", action);
        this.metrics({ action });
      },
    });
  }

  private metrics(data: LiveScreenTurnMetrics) {
    console.info({
      sessionId: this.options.sessionId,
      turnId: this.turn?.id,
      engine: this.options.engine ?? "gemini_live",
      ...data,
    });
  }

  async connect(seed: LiveSeedContext) {
    const start = performance.now();
    const tools =
      this.options.bridge && !this.options.enterprise
        ? [...backgroundTools, ...screenTools]
        : backgroundTools;
    await this.options.brain.connect(seed, tools, this);
    this.metrics({
      setupMs: performance.now() - start,
      seedChars: seed.stats.systemChars + seed.stats.historyChars,
    });
  }

  resumed(resumptionCount: number) {
    this.metrics({ resumptionCount });
  }
  unavailable() {
    if (!this.disconnected.signal.aborted) this.options.unavailable();
  }
  setScreen(message: VoiceScreenControlSet) {
    if (!this.disconnected.signal.aborted) return this.screen.set(message);
  }
  private send(message: Record<string, unknown>) {
    if (!this.disconnected.signal.aborted) this.options.send(message);
  }
  private current() {
    if (!this.turn) {
      this.started = performance.now();
      this.turn = {
        id: crypto.randomUUID(),
        user: "",
        assistant: "",
        messageId: crypto.randomUUID(),
        generation: this.options.generation(),
        interrupted: false,
      };
      this.send({ type: "turn.started", turnId: this.turn.id });
    }
    return this.turn;
  }

  input(text: string, interim: boolean, finished: boolean) {
    const turn = this.current();
    const transcript = (turn.user + text).slice(0, 20000);
    if (!interim) turn.user = transcript;
    const fragment = this.fragment.append(text, interim);
    this.screen.hear(fragment, finished && !interim, this.speaking);
    if (finished && !interim) this.fragment.reset();
    if (this.turn !== turn) return;
    this.send({ type: "transcript.partial", turnId: turn.id, text: transcript, isFinal: false });
    if (finished && !interim) this.finalizeInput();
  }

  private finalizeInput() {
    if (!this.turn?.user || this.finalized) return;
    this.finalized = true;
    const turn = this.turn;
    if (this.fragment.text) this.screen.hear(this.fragment.text, true, this.speaking);
    this.fragment.reset();
    this.send({ type: "transcript.final", turnId: turn.id, text: turn.user, isFinal: true });
  }

  output(text: string) {
    const turn = this.current();
    const replaces = turn.assistant ? turn.messageId : undefined;
    turn.assistant = (turn.assistant + text).slice(0, 20000);
    this.send({
      type: "reply.message",
      turnId: turn.id,
      text: turn.assistant,
      generation: turn.generation,
      speakerBotId: this.options.botId,
      messageId: turn.messageId,
      replaces,
    });
  }

  audio(pcm: Int16Array) {
    const turn = this.current();
    if (!this.speaking) {
      this.finalizeInput();
      if (this.turn !== turn) return;
      this.fragment.reset();
      this.speaking = true;
      this.metrics({ firstAudioMs: performance.now() - this.started });
      this.send({
        type: "audio.started",
        generation: turn.generation,
        turnId: turn.id,
        speakerBotId: this.options.botId,
      });
    }
    this.options.play(pcm, turn.id, false);
  }

  interrupted() {
    const generation = this.options.stopAudio();
    this.send({ type: "barge_in", turnId: this.turn?.id ?? "", generation });
    this.send({ type: "audio.stopped", generation, reason: "barge_in" });
    this.finish(true);
  }
  interrupt() {
    this.options.brain.interrupt();
    this.interrupted();
  }
  turnComplete() {
    this.finish(false);
  }

  private finish(interrupted: boolean) {
    const turn = this.turn;
    if (!turn) return;
    if (!interrupted) {
      this.finalizeInput();
      if (this.turn !== turn) return;
      if (this.speaking) this.options.play(new Int16Array(), turn.id, true);
    }
    this.fragment.reset();
    this.turn = undefined;
    this.finalized = this.speaking = false;
    this.screen.resetTurn();
    turn.interrupted = interrupted;
    if (!turn.user && !turn.assistant) return;
    this.digest.append("user", turn.user);
    this.digest.append("assistant", turn.assistant);
    this.persistence = this.persistence
      .then(() => this.options.backend.persist(turn))
      .catch(() => this.metrics({ reasonCode: "voice_transcript_failed" }));
  }

  tool(call: LiveToolCall) {
    if (
      this.disconnected.signal.aborted ||
      this.calls.has(call.id) ||
      typeof call.id !== "string" ||
      !call.id ||
      call.id.length > 256
    )
      return;
    if (call.name === "host_screen" || call.name === "enable_screen_control") {
      this.finalizeInput();
      this.fragment.reset();
    }
    const abort = new AbortController();
    this.calls.set(call.id, abort);
    const start = performance.now();
    void this.runTool(call, abort.signal)
      .catch(() => ({ status: "failed" }))
      .then((response) => {
        if (this.disconnected.signal.aborted) return;
        const { cancelledByUser, ...toolPayload } = response as {
          status: string;
          cancelledByUser?: boolean;
          [key: string]: unknown;
        };
        if (abort.signal.aborted) {
          if (
            call.name === "dispatch_background_task" &&
            toolPayload.status !== "invalid_arguments" &&
            !cancelledByUser
          ) {
            const taskId = typeof toolPayload.taskId === "string" ? toolPayload.taskId : "";
            const summary = typeof toolPayload.summary === "string" ? toolPayload.summary : "";
            const notice =
              toolPayload.status === "completed"
                ? `Background task ${taskId} completed. Briefly tell the user this result (full result is already in chat): ${summary}`
                : `Background task ${taskId} ended (${toolPayload.status}). Briefly inform the user: ${summary || "Task failed"}`;
            if (this.options.brain.announceWhenIdle) {
              this.options.brain.announceWhenIdle(notice);
            } else {
              this.options.brain.injectSilentContext(notice);
            }
          }
          return;
        }
        this.metrics({
          toolName: call.name,
          ...(typeof call.args.action === "string" ? { action: call.args.action } : {}),
          resultStatus: toolPayload.status,
          toolDispatchMs: performance.now() - start,
        });
        const scheduling =
          call.name === "dispatch_background_task"
            ? "WHEN_IDLE"
            : undefined;
        this.options.brain.sendToolResponse(call.id, call.name, toolPayload, scheduling);
      })
      .finally(() => this.calls.delete(call.id));
  }

  private resolveTask(rawTaskId: unknown, preferRunning: boolean): VoiceBackgroundTask | undefined {
    if (typeof rawTaskId === "string" && rawTaskId.trim()) {
      return this.tasks.get(rawTaskId.trim());
    }
    const all = [...this.tasks.values()];
    for (let i = all.length - 1; i >= 0; i--) {
      if (all[i]!.status === "running") return all[i];
    }
    return preferRunning ? undefined : all.at(-1);
  }

  private async runTool(
    { id, name, args }: LiveToolCall,
    signal: AbortSignal
  ): Promise<{ status: string; cancelledByUser?: boolean; [key: string]: unknown }> {
    if (name === "enable_screen_control") {
      return this.screen.enableByVoice();
    }
    if (name === "host_screen" || name === "refresh_screen_controls") {
      return this.screen.tool(name === "host_screen" ? args : { action: "screenshot" }, signal);
    }
    if (name === "check_background_task" || name === "cancel_background_task") {
      const task = this.resolveTask(args.taskId, name === "cancel_background_task");
      if (!task) return { status: "unknown" };
      if (name === "cancel_background_task" && task.status === "running") {
        this.cancellations.get(task.taskId)?.abort();
        return { status: "cancelling", taskId: task.taskId };
      }
      return { ...task };
    }
    if (
      name !== "dispatch_background_task" ||
      typeof args.goal !== "string" ||
      !args.goal.trim() ||
      args.goal.length > 8000 ||
      this.dispatched.has(id)
    )
      return { status: "invalid_arguments" };
    this.dispatched.add(id);
    const taskId = crypto.randomUUID();
    const cancellation = new AbortController();
    this.cancellations.set(taskId, cancellation);
    const update = (status: VoiceBackgroundTask["status"], summary?: string) => {
      const task: VoiceBackgroundTask = {
        type: "voice.background_task",
        taskId,
        status,
        summary,
      };
      this.tasks.set(taskId, task);
      if (!this.disconnected.signal.aborted) this.digest.append("task", taskId + " " + status);
      this.send({ ...task });
      return { ...task };
    };
    update("running");
    this.options.brain.injectSilentContext(JSON.stringify({ taskId, status: "running" }));
    const goalText = args.goal.trim();
    const context =
      typeof args.contextSummary === "string" ? args.contextSummary.trim().slice(0, 2000) : "";
    const spoken = this.turn?.user.trim().slice(0, 1000) ?? "";
    const dispatchPrompt = [
      goalText,
      context,
      spoken && !goalText.includes(spoken) && !context.includes(spoken)
        ? `User's spoken request: ${spoken}`
        : "",
    ]
      .filter(Boolean)
      .join("\n");
    try {
      const result = await this.options.backend.dispatch(
        taskId,
        dispatchPrompt,
        cancellation.signal,
        this.disconnected.signal
      );
      cancellation.signal.throwIfAborted();
      if (!result.trim()) throw new Error("Missing delivery");
      return update("completed", summarizeForSpeech(result, 400));
    } catch (error) {
      const cancelledByUser = cancellation.signal.aborted;
      const timedOut = !cancelledByUser && error instanceof Error && error.message === "Task timed out";
      const summary = cancelledByUser
        ? "Cancelled"
        : timedOut
          ? "Task timed out waiting for result; check chat later"
          : "Task failed";
      return { ...update("failed", summary), cancelledByUser };
    } finally {
      this.cancellations.delete(taskId);
    }
  }

  cancel(ids: string[]) {
    for (const id of ids) this.calls.get(id)?.abort();
  }

  close() {
    if (this.disconnected.signal.aborted) return;
    this.disconnected.abort();
    this.screen.stop();
    this.options.brain.close();
    this.finish(true);
    return Promise.all([this.persistence, this.digest.flush(true)]);
  }
}
