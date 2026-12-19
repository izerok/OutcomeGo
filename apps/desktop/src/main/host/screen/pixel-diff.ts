/**
 * Real-pixel change detection and change-gated frame filter (Spec 021 Task 3.1 / 3.2).
 *
 * Experiment 0.5 demonstrated that OS dirty rectangles and frame status flags are unreliable
 * (reporting ~61.8% dirty on a completely static display). All change and stability decisions
 * therefore operate strictly on sampled real pixel luminance:
 * - 128 x 72 grayscale grid (9,216 sample points)
 * - 32 x 18 tiles (576 tiles; 40 x 40 px each on a 1280 x 720 frame, 4 x 4 samples per tile)
 * - Per-sample luminance delta threshold > 6
 * - Minimum changed tile count + debounce to suppress localized idle jitter (menu clock, caret)
 * - Maximum emission rate of 2 fps (500 ms minimum send interval)
 */

export const SAMPLE_GRID_WIDTH = 128;
export const SAMPLE_GRID_HEIGHT = 72;
export const SAMPLE_GRID_SIZE = SAMPLE_GRID_WIDTH * SAMPLE_GRID_HEIGHT;

export const TILE_COLUMNS = 32;
export const TILE_ROWS = 18;
export const TILE_COUNT = TILE_COLUMNS * TILE_ROWS;
export const TILE_PIXEL_SIZE = 40;
export const TILE_SAMPLE_STEP_X = SAMPLE_GRID_WIDTH / TILE_COLUMNS;
export const TILE_SAMPLE_STEP_Y = SAMPLE_GRID_HEIGHT / TILE_ROWS;

/** Luminance delta must strictly exceed 6 to count as changed (matches screen-probe experiment 0.5). */
export const DEFAULT_LUMA_DIFF_THRESHOLD = 6;
/**
 * Minimum number of changed 40x40 tiles required to consider the screen meaningfully changed.
 * 3 / 576 (~0.52%) filters out localized 1-2 tile idle jitter (menu bar clock, blinking cursor)
 * while remaining sensitive to real UI updates.
 */
export const DEFAULT_MIN_CHANGED_TILES = 3;
/** Minimum sustained change duration (ms) before emitting a frame (filters transient 1-frame spikes). */
export const DEFAULT_DEBOUNCE_MS = 150;
/** Minimum interval (ms) between emitted frames: 500 ms enforces the <= 2 fps cap. */
export const DEFAULT_MIN_SEND_INTERVAL_MS = 500;

export interface TileBoundingBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PixelDiffResult {
  changedTiles: number;
  totalTiles: number;
  changedTileRatio: number;
  changedSamples: number;
  boundingBox: TileBoundingBox | null;
}

/**
 * Downsamples a 4-byte-per-pixel bitmap (BGRA or RGBA) into a 128x72 grayscale grid.
 * Average of channels 0..2 is invariant to BGRA vs RGBA byte order and matches screen-probe/main.swift.
 */
export function sampleGrayscaleFromBitmap(
  pixels: Uint8Array,
  width: number,
  height: number,
  bytesPerRow = width * 4
): Uint8Array {
  if (width <= 0 || height <= 0) {
    throw new Error(`Invalid bitmap dimensions: ${width}x${height}`);
  }
  const minRequiredBytes = (height - 1) * bytesPerRow + width * 4;
  if (pixels.byteLength < minRequiredBytes) {
    throw new Error(
      `Bitmap buffer too small: got ${pixels.byteLength} bytes, need at least ${minRequiredBytes}`
    );
  }

  const samples = new Uint8Array(SAMPLE_GRID_SIZE);
  for (let gy = 0; gy < SAMPLE_GRID_HEIGHT; gy++) {
    const py = Math.min(height - 1, Math.floor((gy * height) / SAMPLE_GRID_HEIGHT));
    const rowOffset = py * bytesPerRow;
    const sampleRowOffset = gy * SAMPLE_GRID_WIDTH;
    for (let gx = 0; gx < SAMPLE_GRID_WIDTH; gx++) {
      const px = Math.min(width - 1, Math.floor((gx * width) / SAMPLE_GRID_WIDTH));
      const offset = rowOffset + px * 4;
      samples[sampleRowOffset + gx] = Math.floor(
        (pixels[offset]! + pixels[offset + 1]! + pixels[offset + 2]!) / 3
      );
    }
  }
  return samples;
}

/**
 * Deterministic 128x72 fallback luminance sample derived from frame dimensions and encoded payload
 * when a test double omits `lumaSample`. Identical payloads yield 0 changed tiles; differing payloads
 * differ across all tiles.
 */
export function fallbackLumaSampleFromEncoded(
  width: number,
  height: number,
  data: string
): Uint8Array {
  const out = new Uint8Array(SAMPLE_GRID_SIZE);
  let hash = 2166136261;
  const text = `${width}x${height}:${data}`;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  let state = hash || 1;
  for (let i = 0; i < SAMPLE_GRID_SIZE; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    out[i] = (state >>> 24) & 0xff;
  }
  return out;
}

/**
 * Compares two 128x72 grayscale sample grids on a 32x18 tile grid using luminance threshold 6.
 */
export function compareGrayscaleSamples(
  previous: Uint8Array,
  current: Uint8Array,
  lumaThreshold = DEFAULT_LUMA_DIFF_THRESHOLD
): PixelDiffResult {
  if (previous.length !== SAMPLE_GRID_SIZE || current.length !== SAMPLE_GRID_SIZE) {
    throw new Error(
      `Expected ${SAMPLE_GRID_SIZE}-byte 128x72 grayscale samples (got ${previous.length} and ${current.length})`
    );
  }

  const dirtyTiles = new Uint8Array(TILE_COUNT);
  let changedSamples = 0;
  let changedTiles = 0;
  let minTileX = TILE_COLUMNS;
  let minTileY = TILE_ROWS;
  let maxTileX = -1;
  let maxTileY = -1;

  for (let gy = 0; gy < SAMPLE_GRID_HEIGHT; gy++) {
    const rowOffset = gy * SAMPLE_GRID_WIDTH;
    const tileY = Math.floor(gy / TILE_SAMPLE_STEP_Y);
    const tileRowOffset = tileY * TILE_COLUMNS;
    for (let gx = 0; gx < SAMPLE_GRID_WIDTH; gx++) {
      const idx = rowOffset + gx;
      if (Math.abs(current[idx]! - previous[idx]!) > lumaThreshold) {
        changedSamples += 1;
        const tileX = Math.floor(gx / TILE_SAMPLE_STEP_X);
        const tileIdx = tileRowOffset + tileX;
        if (dirtyTiles[tileIdx] === 0) {
          dirtyTiles[tileIdx] = 1;
          changedTiles += 1;
          if (tileX < minTileX) minTileX = tileX;
          if (tileY < minTileY) minTileY = tileY;
          if (tileX > maxTileX) maxTileX = tileX;
          if (tileY > maxTileY) maxTileY = tileY;
        }
      }
    }
  }

  const boundingBox =
    changedTiles > 0
      ? {
          x: minTileX * TILE_PIXEL_SIZE,
          y: minTileY * TILE_PIXEL_SIZE,
          width: (maxTileX - minTileX + 1) * TILE_PIXEL_SIZE,
          height: (maxTileY - minTileY + 1) * TILE_PIXEL_SIZE,
        }
      : null;

  return {
    changedTiles,
    totalTiles: TILE_COUNT,
    changedTileRatio: changedTiles / TILE_COUNT,
    changedSamples,
    boundingBox,
  };
}

export interface ChangeGatedFrameFilterOptions {
  /** Per-sample luminance delta threshold (default 6). */
  lumaThreshold?: number;
  /** Minimum changed tiles out of 576 required to emit (default 3). */
  minChangedTiles?: number;
  /** Minimum sustained change duration in ms before emitting (default 150). */
  debounceMs?: number;
  /** Minimum interval in ms between emitted frames (default 500 = max 2 fps). */
  minSendIntervalMs?: number;
  /** Whether the very first baseline frame should be emitted immediately (default true). */
  emitInitialFrame?: boolean;
}

export type FrameGateReason =
  | "initial"
  | "unchanged"
  | "below_area_threshold"
  | "debouncing"
  | "rate_limited"
  | "changed";

export interface FrameGateDecision {
  shouldSend: boolean;
  reason: FrameGateReason;
  diff: PixelDiffResult;
}

const EMPTY_DIFF: PixelDiffResult = {
  changedTiles: 0,
  totalTiles: TILE_COUNT,
  changedTileRatio: 0,
  changedSamples: 0,
  boundingBox: null,
};

/**
 * Stateful change-gated frame filter:
 * - Compares every incoming sample against the last emitted frame's baseline sample.
 * - Drops static frames and localized small-area jitter (< minChangedTiles).
 * - Requires changes to persist across debounceMs so transient 1-frame flickers cancel out.
 * - Caps emitted frames to at most 1 per minSendIntervalMs (2 fps by default).
 */
export class ChangeGatedFrameFilter {
  readonly lumaThreshold: number;
  readonly minChangedTiles: number;
  readonly debounceMs: number;
  readonly minSendIntervalMs: number;
  readonly emitInitialFrame: boolean;

  private lastSentSample: Uint8Array | null = null;
  private lastSentAt: number | null = null;
  private pendingSince: number | null = null;

  constructor(options: ChangeGatedFrameFilterOptions = {}) {
    this.lumaThreshold = options.lumaThreshold ?? DEFAULT_LUMA_DIFF_THRESHOLD;
    this.minChangedTiles = Math.max(1, options.minChangedTiles ?? DEFAULT_MIN_CHANGED_TILES);
    this.debounceMs = Math.max(0, options.debounceMs ?? DEFAULT_DEBOUNCE_MS);
    this.minSendIntervalMs = Math.max(0, options.minSendIntervalMs ?? DEFAULT_MIN_SEND_INTERVAL_MS);
    this.emitInitialFrame = options.emitInitialFrame ?? true;
  }

  /** Evaluates a 128x72 grayscale sample at `nowMs` and returns whether this frame should be sent. */
  evaluate(sample: Uint8Array, nowMs: number): FrameGateDecision {
    if (sample.length !== SAMPLE_GRID_SIZE) {
      throw new Error(`Expected ${SAMPLE_GRID_SIZE}-byte 128x72 grayscale sample`);
    }

    if (this.lastSentSample === null) {
      this.lastSentSample = new Uint8Array(sample);
      this.lastSentAt = nowMs;
      this.pendingSince = null;
      return {
        shouldSend: this.emitInitialFrame,
        reason: "initial",
        diff: EMPTY_DIFF,
      };
    }

    const diff = compareGrayscaleSamples(this.lastSentSample, sample, this.lumaThreshold);

    if (diff.changedTiles === 0) {
      this.pendingSince = null;
      return { shouldSend: false, reason: "unchanged", diff };
    }

    if (diff.changedTiles < this.minChangedTiles) {
      this.pendingSince = null;
      return { shouldSend: false, reason: "below_area_threshold", diff };
    }

    if (this.pendingSince === null) {
      this.pendingSince = nowMs;
    }

    if (nowMs - this.pendingSince < this.debounceMs) {
      return { shouldSend: false, reason: "debouncing", diff };
    }

    if (this.lastSentAt !== null && nowMs - this.lastSentAt < this.minSendIntervalMs) {
      return { shouldSend: false, reason: "rate_limited", diff };
    }

    this.lastSentSample = new Uint8Array(sample);
    this.lastSentAt = nowMs;
    this.pendingSince = null;
    return { shouldSend: true, reason: "changed", diff };
  }

  /** Clears baseline and debounce state (e.g. when a session ends or display changes). */
  reset(): void {
    this.lastSentSample = null;
    this.lastSentAt = null;
    this.pendingSince = null;
  }
}
