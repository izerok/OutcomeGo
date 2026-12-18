import { describe, expect, test } from "bun:test";
import type { ComputerStreamInferenceEvent } from "@outcomego/contracts/service-protocol";
import { ComputerRuntime } from "../src/runtime";

function createStreamRuntime(options?: {
  enterprise?: boolean;
  defaultModel?: { providerId: string; modelId: string };
  supportsImage?: boolean;
  authenticated?: boolean;
  streamEvents?: Array<{ type: string; delta?: string }>;
  onStreamSimple?: (model: any, context: any, opts: any) => void;
  delayMs?: number;
}) {
  const runtime = Object.create(ComputerRuntime.prototype) as any;
  const supportsImage = options?.supportsImage ?? true;
  const authenticated = options?.authenticated ?? true;
  const defaultModel = options?.defaultModel ?? { providerId: "openai", modelId: "gpt-5" };
  const fakeModel = {
    id: defaultModel.modelId,
    provider: defaultModel.providerId,
    api: "openai-responses",
    baseUrl: "https://api.openai.com/v1",
    input: supportsImage ? ["text", "image"] : ["text"],
    reasoning: true,
  };
  Object.assign(runtime, {
    agentDir: "/tmp/stream-infer-test",
    authPath: "/tmp/stream-infer-test/auth.json",
    inferenceSettings: {
      providerId: defaultModel.providerId,
      modelId: defaultModel.modelId,
      reasoning: "medium",
    },
    inferenceConnections: {
      acquire: () => undefined,
    },
    start: async () => {},
    refreshAuthentication: async () => {},
    getModelGateway: () => ({
      isEnterpriseMode: () => options?.enterprise === true,
      accountPool: {
        selectSlot: () => null,
      },
    }),
    resolveModel: () => fakeModel,
    requireModelRuntime: () => ({
      checkAuth: async () => (authenticated ? { type: "api_key", source: "auth" } : null),
      streamSimple: (model: any, context: any, opts: any) => {
        options?.onStreamSimple?.(model, context, opts);
        const items = options?.streamEvents ?? [
          { type: "text_delta", delta: "SAY: 好的，" },
          { type: "text_delta", delta: "我来帮你点击。\n" },
          { type: "text_delta", delta: 'ACT: {"action":"click","x":500,"y":400}\n' },
        ];
        const gen = (async function* () {
          for (const item of items) {
            if (options?.delayMs) await Bun.sleep(options.delayMs);
            if (opts.signal?.aborted) break;
            yield item;
          }
        })();
        return {
          [Symbol.asyncIterator]: () => gen[Symbol.asyncIterator](),
          result: async () => ({
            stopReason: opts.signal?.aborted ? "aborted" : "stop",
            content: [
              {
                type: "text",
                text: items.map((item) => item.delta ?? "").join(""),
              },
            ],
            usage: { input: 120, output: 30, cacheRead: 10 },
          }),
        };
      },
    }),
  });
  return runtime as ComputerRuntime;
}

async function collect(
  iterable: AsyncIterable<ComputerStreamInferenceEvent>
): Promise<ComputerStreamInferenceEvent[]> {
  const out: ComputerStreamInferenceEvent[] = [];
  for await (const event of iterable) out.push(event);
  return out;
}

describe("ComputerRuntime.streamInfer", () => {
  test("streams text deltas incrementally using the default model with image input and reasoning=off", async () => {
    let capturedContext: any;
    let capturedOpts: any;
    const runtime = createStreamRuntime({
      onStreamSimple: (_model, context, opts) => {
        capturedContext = context;
        capturedOpts = opts;
      },
    });
    const events = await collect(
      runtime.streamInfer({
        instructions: "Stream screen actions",
        messages: [
          { role: "user", text: "Open settings" },
          { role: "assistant", text: "SAY: 好的" },
          {
            role: "user",
            text: "Now click Save",
            images: [{ mimeType: "image/jpeg", data: "ZmFrZQ==" }],
          },
        ],
        reasoning: "off",
        maxTokens: 512,
        timeoutMs: 10_000,
        cwd: "/tmp",
      })
    );

    expect(events.map((event) => event.type)).toEqual(["delta", "delta", "delta", "done"]);
    expect(events[0]).toEqual({ type: "delta", text: "SAY: 好的，" });
    const done = events.at(-1);
    expect(done).toMatchObject({
      type: "done",
      providerId: "openai",
      modelId: "gpt-5",
      usage: { status: "known", inputTokens: 120, outputTokens: 30, cachedInputTokens: 10 },
    });
    expect(capturedContext.systemPrompt).toBe("Stream screen actions");
    expect(capturedContext.messages).toHaveLength(3);
    expect(capturedContext.messages[1].role).toBe("assistant");
    expect(capturedContext.messages[2].content).toEqual([
      { type: "text", text: "Now click Save" },
      { type: "image", data: "ZmFrZQ==", mimeType: "image/jpeg" },
    ]);
    expect(capturedOpts.maxTokens).toBe(512);
    expect(capturedOpts.reasoning).toBeUndefined();
  });

  test("returns vision_unsupported when messages include images on a text-only default model", async () => {
    const runtime = createStreamRuntime({ supportsImage: false });
    const events = await collect(
      runtime.streamInfer({
        instructions: "Control screen",
        messages: [
          {
            role: "user",
            text: "Click button",
            images: [{ mimeType: "image/jpeg", data: "ZmFrZQ==" }],
          },
        ],
        reasoning: "off",
        timeoutMs: 10_000,
        cwd: "/tmp",
      })
    );
    expect(events).toEqual([
      {
        type: "error",
        code: "vision_unsupported",
        message: "Selected inference model does not support image input",
      },
    ]);
  });

  test("rejects personal stream inference in enterprise mode and when model is unconfigured", async () => {
    const enterpriseRuntime = createStreamRuntime({ enterprise: true });
    expect(
      await collect(
        enterpriseRuntime.streamInfer({
          instructions: "Hi",
          messages: [{ role: "user", text: "Hello" }],
          reasoning: "off",
          timeoutMs: 10_000,
          cwd: "/tmp",
        })
      )
    ).toEqual([
      {
        type: "error",
        code: "enterprise_stream_unsupported",
        message: "Personal stream inference is unavailable in enterprise mode",
      },
    ]);

    const unconfiguredRuntime = createStreamRuntime({
      defaultModel: { providerId: "openai", modelId: "" },
    });
    const unconfigured = await collect(
      unconfiguredRuntime.streamInfer({
        instructions: "Hi",
        messages: [{ role: "user", text: "Hello" }],
        reasoning: "off",
        timeoutMs: 10_000,
        cwd: "/tmp",
      })
    );
    expect(unconfigured[0]).toMatchObject({ type: "error", code: "model_unconfigured" });
  });

  test("aborts upstream stream promptly when caller cancels", async () => {
    const runtime = createStreamRuntime({
      delayMs: 25,
      streamEvents: [
        { type: "text_delta", delta: "first " },
        { type: "text_delta", delta: "second " },
        { type: "text_delta", delta: "third" },
      ],
    });
    const controller = new AbortController();
    const received: ComputerStreamInferenceEvent[] = [];
    for await (const event of runtime.streamInfer({
      instructions: "Hi",
      messages: [{ role: "user", text: "Hello" }],
      reasoning: "off",
      timeoutMs: 10_000,
      cwd: "/tmp",
      signal: controller.signal,
    })) {
      received.push(event);
      if (event.type === "delta") controller.abort();
    }
    expect(received[0]).toEqual({ type: "delta", text: "first " });
    expect(received.at(-1)).toMatchObject({ type: "error", code: "aborted" });
  });
});
