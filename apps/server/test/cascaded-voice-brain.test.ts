import { describe, expect, test } from "bun:test";
import type {
  ComputerStreamInferenceEvent,
  ComputerStreamInferenceRequest,
} from "@outcomego/contracts/service-protocol";
import { buildLiveVoiceSeedContext } from "../src/services/live-voice-context";
import { backgroundTools } from "../src/services/live-voice-coordinator";
import type { LiveTool, LiveToolCall, RealtimeVoiceEvents } from "../src/services/realtime-voice-brain";
import type { StreamingStt, StreamingTts, VoiceSttFactory, VoiceTtsFactory } from "../src/services/voice-provider";
import {
  CascadedVoiceBrain,
  type CascadedInferenceClient,
} from "../src/services/voice-providers/cascaded-voice-brain";

const allTools: LiveTool[] = [
  ...backgroundTools,
  { name: "enable_screen_control", description: "Enable screen control", parameters: { type: "OBJECT", properties: {}, required: [] } },
  { name: "host_screen", description: "Operate Mac screen", parameters: { type: "OBJECT", properties: {}, required: [] } },
  { name: "refresh_screen_controls", description: "Refresh controls", parameters: { type: "OBJECT", properties: {}, required: [] } },
];

function makeSttFactory(transcripts: string[], partials?: string[]): VoiceSttFactory {
  let index = 0;
  return {
    kind: "compatible",
    capabilities: { partial: true },
    async open(): Promise<StreamingStt> {
      const target = transcripts[index++] ?? "";
      const listeners = new Set<(event: { text: string; isFinal: boolean }) => void>();
      let sentPartials = false;
      return {
        onResult(listener) {
          listeners.add(listener);
        },
        async pushPcm() {
          if (!sentPartials && partials?.length) {
            sentPartials = true;
            for (const p of partials) {
              for (const fn of listeners) fn({ text: p, isFinal: false });
            }
          }
        },
        async finish() {
          for (const fn of listeners) fn({ text: target, isFinal: true });
          return { text: target };
        },
        async cancel() {},
      };
    },
  };
}

function makeTtsFactory(spokenTexts: string[]): VoiceTtsFactory {
  return {
    kind: "compatible",
    capabilities: { warmable: false, format: "pcm" },
    async open(): Promise<StreamingTts> {
      let text = "";
      let cancelled = false;
      return {
        async writeText(chunk: string) {
          text += chunk;
        },
        async end() {
          spokenTexts.push(text);
        },
        async cancel() {
          cancelled = true;
        },
        audio: (async function* () {
          if (cancelled) return;
          // 20ms at 24kHz mono PCM16 = 480 samples = 960 bytes
          const pcm = new Int16Array(480).fill(1234);
          yield new Uint8Array(pcm.buffer);
        })(),
      };
    },
  };
}

function feedSpeechAndSilence(brain: CascadedVoiceBrain) {
  // 16kHz PCM: 320 samples = 20ms. Energy VAD starts speech on loud frames and ends after endSilenceMs.
  const loud = new Int16Array(320);
  for (let i = 0; i < loud.length; i++) loud[i] = Math.round(Math.sin(i * 0.4) * 14_000);
  const silent = new Int16Array(320);
  for (let i = 0; i < 25; i++) brain.pushInputPcm(loud);
  for (let i = 0; i < 25; i++) brain.pushInputPcm(silent);
}

async function until(check: () => unknown, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await Bun.sleep(10);
  }
  throw new Error("Timed out waiting for condition");
}

describe("CascadedVoiceBrain", () => {
  test("streams Observe-Plan-Act screen steps with single-frame invariant and real-time TTS output", async () => {
    const requests: ComputerStreamInferenceRequest[] = [];
    const spokenTts: string[] = [];
    const outputs: string[] = [];
    const audioChunks: number[] = [];
    const toolCalls: LiveToolCall[] = [];
    let turnCompleted = 0;

    let stepIdx = 0;
    const infer: CascadedInferenceClient = {
      async *stream(req): AsyncIterable<ComputerStreamInferenceEvent> {
        requests.push(structuredClone(req));
        stepIdx += 1;
        if (stepIdx === 1) {
          yield { type: "delta", text: "SAY: 好的，我帮你点开设置。\n" };
          yield { type: "delta", text: 'ACT: {"action":"click","controlIdx":1,"controlVersion":1}\n' };
          yield { type: "done", text: 'SAY: 好的，我帮你点开设置。\nACT: {"action":"click","controlIdx":1,"controlVersion":1}\n' };
        } else {
          yield { type: "delta", text: "SAY: 设置已经打开了。\nDONE\n" };
          yield { type: "done", text: "SAY: 设置已经打开了。\nDONE\n" };
        }
      },
    };

    const brain = new CascadedVoiceBrain({
      sessionId: "sess-1",
      infer,
      sttFactory: makeSttFactory(["帮我打开设置"]),
      ttsFactory: makeTtsFactory(spokenTts),
      language: "zh-CN",
      ttsLanguage: "zh-CN",
      voice: "zf_001",
      routeDefaultVoice: "zf_001",
      interaction: { vad: "energy", endSilenceMs: 300, allowInterrupt: true, recoverNoise: false },
      isPlaybackActive: () => false,
      getOutputGeneration: () => 0,
      isEchoCancellationEnabled: () => true,
      supportsPauseOutput: () => false,
      postActionSettleMs: 10,
    });

    const events: RealtimeVoiceEvents = {
      input() {},
      output: (text) => outputs.push(text),
      audio: (pcm) => audioChunks.push(pcm.length),
      turnComplete: () => {
        turnCompleted += 1;
      },
      interrupted() {},
      cancel() {},
      resumed() {},
      unavailable() {},
      tool: (call) => {
        toolCalls.push(call);
        // Simulate screen update + tool completion from LiveVoiceScreen.
        brain.pushScreenFrame("ZnJhbWUtMg==");
        brain.injectSilentContext('{"appName":"Settings","controlVersion":2,"controls":[]}', "controls");
        brain.sendToolResponse(call.id, call.name, { status: "completed", action: "click", controlVersion: 2 });
      },
    };

    const seed = buildLiveVoiceSeedContext({ persona: "Ada", messages: [] });
    await brain.connect(seed, allTools, events);
    brain.pushScreenFrame("ZnJhbWUtMQ==");
    brain.injectSilentContext('{"appName":"Desktop","controlVersion":1,"controls":[{"idx":1,"role":"AXButton","title":"Settings"}]}', "controls");

    feedSpeechAndSilence(brain);
    await until(() => turnCompleted === 1);

    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0]).toMatchObject({
      name: "host_screen",
      args: { action: "click", controlIdx: 1, controlVersion: 1 },
    });
    expect(requests).toHaveLength(2);
    // Step 1 attaches latest frame #1; Step 2 strips image from Step 1 and attaches only latest frame #2 (single-frame invariant).
    expect(requests[0]!.messages.at(-1)?.images).toEqual([{ mimeType: "image/jpeg", data: "ZnJhbWUtMQ==" }]);
    const step2ImageCount = requests[1]!.messages.reduce((sum, msg) => sum + (msg.images?.length ?? 0), 0);
    expect(step2ImageCount).toBe(1);
    expect(requests[1]!.messages.at(-1)?.images).toEqual([{ mimeType: "image/jpeg", data: "ZnJhbWUtMg==" }]);
    expect(outputs).toEqual(["好的，我帮你点开设置。", "设置已经打开了。"]);
    expect(spokenTts).toEqual(["好的，我帮你点开设置。", "设置已经打开了。"]);
    expect(audioChunks.length).toBeGreaterThanOrEqual(2);
    brain.close();
  });

  test("automatically falls back to AX-only mode when default model returns vision_unsupported", async () => {
    const requests: ComputerStreamInferenceRequest[] = [];
    const spokenTts: string[] = [];
    let turnCompleted = 0;

    const infer: CascadedInferenceClient = {
      async *stream(req): AsyncIterable<ComputerStreamInferenceEvent> {
        requests.push(structuredClone(req));
        const hasImages = req.messages.some((m) => (m.images?.length ?? 0) > 0);
        if (hasImages) {
          yield { type: "error", code: "vision_unsupported", message: "No image input" };
          return;
        }
        yield { type: "delta", text: "SAY: 我通过控件列表看到了保存按钮。\nDONE\n" };
        yield { type: "done", text: "SAY: 我通过控件列表看到了保存按钮。\nDONE\n" };
      },
    };

    const brain = new CascadedVoiceBrain({
      sessionId: "sess-vision-fallback",
      infer,
      sttFactory: makeSttFactory(["看看屏幕上有什么"]),
      ttsFactory: makeTtsFactory(spokenTts),
      language: "zh-CN",
      ttsLanguage: "zh-CN",
      voice: "zf_001",
      routeDefaultVoice: "zf_001",
      interaction: { vad: "energy", endSilenceMs: 300, allowInterrupt: true, recoverNoise: false },
      isPlaybackActive: () => false,
      getOutputGeneration: () => 0,
      isEchoCancellationEnabled: () => true,
      supportsPauseOutput: () => false,
    });

    await brain.connect(buildLiveVoiceSeedContext({ persona: "Ada", messages: [] }), allTools, {
      input() {},
      output() {},
      audio() {},
      turnComplete: () => {
        turnCompleted += 1;
      },
      interrupted() {},
      cancel() {},
      resumed() {},
      unavailable() {},
      tool() {},
    });
    brain.pushScreenFrame("ZnJhbWU=");
    brain.injectSilentContext('{"appName":"Notes","controls":[{"idx":0,"title":"Save"}]}', "controls");

    feedSpeechAndSilence(brain);
    await until(() => turnCompleted === 1);

    expect(requests).toHaveLength(2);
    expect(requests[0]!.messages.at(-1)?.images).toHaveLength(1);
    expect(requests[1]!.messages.every((m) => !m.images)).toBe(true);
    expect(requests[1]!.instructions).toContain("does not accept images");
    expect(spokenTts).toEqual(["我通过控件列表看到了保存按钮。"]);
    brain.close();
  });

  test("stops autonomous loop on confirmation prompt and aborts in-flight stream on interrupt", async () => {
    const spokenTts: string[] = [];
    const cancelledToolIds: string[][] = [];
    let turnCompleted = 0;
    let streamAborted = false;
    let callCount = 0;

    const infer: CascadedInferenceClient = {
      async *stream(_req, signal): AsyncIterable<ComputerStreamInferenceEvent> {
        callCount += 1;
        if (callCount === 1) {
          yield { type: "delta", text: 'ACT: {"action":"click","x":100,"y":100}\n' };
          yield { type: "done", text: 'ACT: {"action":"click","x":100,"y":100}\n' };
          return;
        }
        // Second turn hangs until aborted.
        yield { type: "delta", text: 'ACT: {"action":"scroll","direction":"down"}\n' };
        await new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => {
            streamAborted = true;
            resolve();
          });
        });
      },
    };

    const brain = new CascadedVoiceBrain({
      sessionId: "sess-safety",
      infer,
      sttFactory: makeSttFactory(["发送这封邮件", "继续滚动"]),
      ttsFactory: makeTtsFactory(spokenTts),
      language: "zh-CN",
      ttsLanguage: "zh-CN",
      voice: "zf_001",
      routeDefaultVoice: "zf_001",
      interaction: { vad: "energy", endSilenceMs: 300, allowInterrupt: true, recoverNoise: false },
      isPlaybackActive: () => false,
      getOutputGeneration: () => 0,
      isEchoCancellationEnabled: () => true,
      supportsPauseOutput: () => false,
    });

    await brain.connect(buildLiveVoiceSeedContext({ persona: "Ada", messages: [] }), allTools, {
      input() {},
      output() {},
      audio() {},
      turnComplete: () => {
        turnCompleted += 1;
      },
      interrupted() {},
      cancel: (ids) => cancelledToolIds.push(ids),
      resumed() {},
      unavailable() {},
      tool: (call) => {
        if (callCount === 1) {
          brain.sendToolResponse(call.id, call.name, { status: "awaiting_user_confirmation_on_mac" });
        } else {
          // Simulate user interrupting while tool & stream are in flight.
          setTimeout(() => brain.interrupt(), 15);
        }
      },
    });

    // Turn 1: high-risk confirmation stops loop without starting a second LLM step.
    feedSpeechAndSilence(brain);
    await until(() => turnCompleted === 1);
    expect(callCount).toBe(1);
    expect(spokenTts).toEqual(["请在屏幕上确认或取消。"]);

    // Turn 2: interrupt aborts stream and cancels pending tool call.
    feedSpeechAndSilence(brain);
    await until(() => streamAborted && cancelledToolIds.length > 0);
    expect(streamAborted).toBe(true);
    expect(cancelledToolIds[0]!.length).toBe(1);

    // Background task announcement when idle speaks directly.
    brain.sendToolResponse("bg-1", "dispatch_background_task", { status: "completed", summary: "报告已生成" }, "WHEN_IDLE");
    await until(() => spokenTts.some((text) => text.includes("报告已生成")));
    expect(spokenTts.at(-1)).toContain("报告已生成");

    brain.close();
  });
});
