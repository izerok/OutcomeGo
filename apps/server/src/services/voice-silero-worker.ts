/**
 * Dedicated worker thread for Silero VAD v5 ONNX inference.
 * Maintains per-connection recurrent LSTM state across 16 kHz, 512-sample (32 ms) windows.
 */
declare const self: Worker;

interface InitMessage {
  type: "init";
  modelPath: string;
}

interface InferMessage {
  type: "infer";
  id: number;
  samples: Float32Array;
}

interface ResetMessage {
  type: "reset";
}

type WorkerRequest = InitMessage | InferMessage | ResetMessage;

let session: {
  run: (feeds: Record<string, unknown>) => Promise<Record<string, { data: Float32Array }>>;
} | null = null;
let ort: {
  InferenceSession: { create: (path: string, options?: Record<string, unknown>) => Promise<typeof session> };
  Tensor: new (type: string, data: Float32Array | BigInt64Array, dims: number[]) => unknown;
} | null = null;
let state = new Float32Array(2 * 1 * 128);
let context = new Float32Array(64);

const resetState = () => {
  state = new Float32Array(2 * 1 * 128);
  context = new Float32Array(64);
};

self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const message = event.data;
  if (message.type === "reset") {
    resetState();
    return;
  }
  if (message.type === "init") {
    try {
      const moduleName = "onnxruntime-node";
      ort = (await import(moduleName)) as typeof ort;
      if (!ort) throw new Error("onnxruntime-node unavailable");
      session = await ort.InferenceSession.create(message.modelPath, {
        executionProviders: ["cpu"],
        intraOpNumThreads: 1,
        interOpNumThreads: 1,
      });
      resetState();
      self.postMessage({ type: "ready" });
    } catch (error) {
      self.postMessage({
        type: "init_error",
        reason: error instanceof Error ? error.message : "silero_runtime_unavailable",
      });
    }
    return;
  }
  if (message.type === "infer") {
    if (!session || !ort) {
      self.postMessage({ type: "infer_error", id: message.id, reason: "silero_not_initialized" });
      return;
    }
    try {
      // Silero VAD v5 prepends 64 context samples to each 512-sample 16 kHz window (576 samples total).
      const inputWithContext = new Float32Array(64 + message.samples.length);
      inputWithContext.set(context, 0);
      inputWithContext.set(message.samples, 64);
      context = message.samples.slice(Math.max(0, message.samples.length - 64));

      const feeds = {
        input: new ort.Tensor("float32", inputWithContext, [1, inputWithContext.length]),
        state: new ort.Tensor("float32", state, [2, 1, 128]),
        sr: new ort.Tensor("int64", BigInt64Array.from([16_000n]), []),
      };
      const outputs = await session.run(feeds);
      const outputData = outputs.output?.data;
      const nextState = outputs.stateN?.data;
      if (nextState && nextState.length === state.length) {
        state = new Float32Array(nextState);
      }
      const probability = outputData && outputData.length > 0 ? Number(outputData[0]) : 0;
      self.postMessage({ type: "result", id: message.id, probability });
    } catch (error) {
      self.postMessage({
        type: "infer_error",
        id: message.id,
        reason: error instanceof Error ? error.message : "silero_inference_failed",
      });
    }
  }
};
