import type { ScreenBackend, ScreenCapturedFrame, ScreenDisplay } from "./backend";
import {
  compareGrayscaleSamples,
  DEFAULT_LUMA_DIFF_THRESHOLD,
  DEFAULT_MIN_CHANGED_TILES,
  fallbackLumaSampleFromEncoded,
} from "./pixel-diff";

/** Default interval (ms) between consecutive stability-check captures. */
export const DEFAULT_STABILITY_POLL_MS = 80;
/** Default quiet window (ms) required to declare the screen visually stable after an action. */
export const DEFAULT_STABILITY_DURATION_MS = 240;
/** Default hard timeout (ms) before returning the current frame as unstable. */
export const DEFAULT_STABILITY_TIMEOUT_MS = 2_000;

export interface ScreenStabilityConfig {
  /** Capture polling interval in ms while waiting for the screen to settle (default 80). */
  pollIntervalMs: number;
  /** Quiet duration in ms without significant pixel changes required for stability (default 240). */
  stableDurationMs: number;
  /** Maximum wait duration in ms before returning the latest frame with stable=false (default 2000). */
  timeoutMs: number;
  /** Per-sample luminance delta threshold (default 6, shared with Task 3.1). */
  lumaThreshold: number;
  /** Minimum changed 40x40 tiles out of 576 treated as motion (default 3, shared with Task 3.1). */
  minChangedTiles: number;
}

export interface WaitForStableScreenOptions extends Partial<ScreenStabilityConfig> {
  backend: ScreenBackend;
  display: ScreenDisplay;
  maxWidth: number;
  signal?: AbortSignal;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface ScreenStabilityResult {
  frame: ScreenCapturedFrame;
  stable: boolean;
  stabilityNote?: string;
  elapsedMs: number;
  captures: number;
}

interface SampledCapture {
  lumaSample: Uint8Array;
  encode(): ScreenCapturedFrame;
}

const createAbortError = (message = "The HostScreen request was aborted.") => {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
};

const defaultSleepAbortable = (ms: number, signal?: AbortSignal): Promise<void> => {
  if (ms <= 0) {
    signal?.throwIfAborted();
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? createAbortError());
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? createAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
};

async function captureSampled(
  backend: ScreenBackend,
  display: ScreenDisplay,
  maxWidth: number,
  signal?: AbortSignal
): Promise<SampledCapture> {
  if (backend.captureRaw) {
    const raw = await backend.captureRaw(display, maxWidth, signal);
    return {
      lumaSample: raw.lumaSample,
      encode: raw.encode,
    };
  }
  const frame = await backend.capture(display, maxWidth, signal);
  return {
    lumaSample: frame.lumaSample ?? fallbackLumaSampleFromEncoded(frame.width, frame.height, frame.data),
    encode: () => frame,
  };
}

/**
 * Resolves effective stability config, preserving backward compatibility with legacy `settleMs`.
 */
export function resolveStabilityConfig(
  stability?: Partial<ScreenStabilityConfig>,
  legacySettleMs?: number
): ScreenStabilityConfig {
  const stableDurationMs =
    stability?.stableDurationMs ??
    (legacySettleMs !== undefined ? Math.max(0, legacySettleMs) : DEFAULT_STABILITY_DURATION_MS);
  const pollIntervalMs =
    stability?.pollIntervalMs ??
    (legacySettleMs !== undefined && legacySettleMs > 0
      ? Math.min(DEFAULT_STABILITY_POLL_MS, Math.max(10, Math.floor(legacySettleMs / 2)))
      : DEFAULT_STABILITY_POLL_MS);
  const timeoutMs =
    stability?.timeoutMs ??
    Math.max(DEFAULT_STABILITY_TIMEOUT_MS, stableDurationMs > 0 ? stableDurationMs * 4 : 0);

  return {
    pollIntervalMs: Math.max(1, pollIntervalMs),
    stableDurationMs: Math.max(0, stableDurationMs),
    timeoutMs: Math.max(stableDurationMs, timeoutMs),
    lumaThreshold: stability?.lumaThreshold ?? DEFAULT_LUMA_DIFF_THRESHOLD,
    minChangedTiles: Math.max(1, stability?.minChangedTiles ?? DEFAULT_MIN_CHANGED_TILES),
  };
}

/**
 * Waits until the display remains visually quiet for `stableDurationMs` using Task 3.1's
 * 128x72 / 32x18 real-pixel luminance diff, or returns the latest frame with `stable: false`
 * once `timeoutMs` is reached (Spec 021 Task 3.2).
 */
export async function waitForStableScreen(
  options: WaitForStableScreenOptions
): Promise<ScreenStabilityResult> {
  const config = resolveStabilityConfig(options);
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? defaultSleepAbortable;
  const { backend, display, maxWidth, signal } = options;

  signal?.throwIfAborted();
  const startedAt = now();
  let latest = await captureSampled(backend, display, maxWidth, signal);
  let captures = 1;

  if (config.stableDurationMs <= 0) {
    return {
      frame: latest.encode(),
      stable: true,
      elapsedMs: Math.max(0, now() - startedAt),
      captures,
    };
  }

  let baselineSample = latest.lumaSample;
  let stableSince = now();

  for (;;) {
    signal?.throwIfAborted();
    const currentNow = now();
    const elapsedMs = Math.max(0, currentNow - startedAt);
    const quietMs = Math.max(0, currentNow - stableSince);

    if (captures >= 2 && quietMs >= config.stableDurationMs) {
      return {
        frame: latest.encode(),
        stable: true,
        elapsedMs,
        captures,
      };
    }

    if (elapsedMs >= config.timeoutMs) {
      return {
        frame: latest.encode(),
        stable: false,
        stabilityNote: `Screen did not stabilize within ${config.timeoutMs}ms after the action; returning the current frame.`,
        elapsedMs,
        captures,
      };
    }

    const remainingToTimeout = Math.max(1, config.timeoutMs - elapsedMs);
    const remainingToStable = Math.max(1, config.stableDurationMs - quietMs);
    const waitMs = Math.min(config.pollIntervalMs, remainingToTimeout, remainingToStable);
    await sleep(waitMs, signal);

    signal?.throwIfAborted();
    const next = await captureSampled(backend, display, maxWidth, signal);
    captures += 1;
    latest = next;

    const sampleNow = now();
    const diff = compareGrayscaleSamples(baselineSample, next.lumaSample, config.lumaThreshold);
    if (diff.changedTiles >= config.minChangedTiles) {
      baselineSample = next.lumaSample;
      stableSince = sampleNow;
    }

    const updatedElapsedMs = Math.max(0, sampleNow - startedAt);
    const updatedQuietMs = Math.max(0, sampleNow - stableSince);
    if (diff.changedTiles < config.minChangedTiles && updatedQuietMs >= config.stableDurationMs) {
      return {
        frame: latest.encode(),
        stable: true,
        elapsedMs: updatedElapsedMs,
        captures,
      };
    }
    if (updatedElapsedMs >= config.timeoutMs) {
      return {
        frame: latest.encode(),
        stable: false,
        stabilityNote: `Screen did not stabilize within ${config.timeoutMs}ms after the action; returning the current frame.`,
        elapsedMs: updatedElapsedMs,
        captures,
      };
    }
  }
}
