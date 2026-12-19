import type {
  ScreenAxList,
  ScreenAxListQuery,
  ScreenAccessibilityAction,
  ScreenAccessibilityElementInfo,
  ScreenBackend,
  ScreenCapturedFrame,
  ScreenDisplay,
  ScreenInputAction,
  ScreenInspectTarget,
  ScreenPermissions,
  ScreenRawCapturedFrame,
  ScreenUserInputEvent,
} from "./backend";
import { DEFAULT_MAX_FRAME_WIDTH, targetFrameSize } from "./geometry";
import { NativeScreenInputClient, type ScreenInputDriver } from "./native-input";
import { fallbackLumaSampleFromEncoded, sampleGrayscaleFromBitmap } from "./pixel-diff";

/** Maximum JPEG payload size per screenshot (250 KB, per spec NFR 1.3 and design §3.2.2). */
export const MAX_SCREENSHOT_BYTES = 250 * 1024;
/** Quality ladder tried before reducing image width. */
export const JPEG_QUALITY_STEPS = [70, 55, 40] as const;
const LOWEST_JPEG_QUALITY = JPEG_QUALITY_STEPS[2];
const MIN_RESIZED_WIDTH = 320;
const RESIZE_SCALE_STEP = 0.75;

/** Minimal image interface matching Electron's NativeImage, enabling pure unit testing. */
export interface EncodableNativeImage {
  getSize(): { width: number; height: number };
  resize(options: { width: number; height: number }): EncodableNativeImage;
  toJPEG(quality: number): Uint8Array;
  /** Optional raw 4-byte-per-pixel bitmap (BGRA/RGBA), matching Electron NativeImage.toBitmap(). */
  toBitmap?(): Uint8Array;
}

const extractLumaSample = (image: EncodableNativeImage): Uint8Array | undefined => {
  if (!image.toBitmap) return undefined;
  const { width, height } = image.getSize();
  if (width <= 0 || height <= 0) return undefined;
  const bitmap = image.toBitmap();
  if (bitmap.byteLength < width * height * 4) return undefined;
  return sampleGrayscaleFromBitmap(bitmap, width, height);
};

/**
 * Encodes an image to JPEG within `maxBytes`:
 * first lowers JPEG quality (70 -> 55 -> 40), then reduces dimensions if still over budget.
 */
export function encodeFrameWithinBudget(
  image: EncodableNativeImage,
  maxBytes = MAX_SCREENSHOT_BYTES,
  precomputedLumaSample?: Uint8Array
): ScreenCapturedFrame {
  const lumaSample = precomputedLumaSample ?? extractLumaSample(image);
  let current = image;
  let size = current.getSize();
  const width = Math.max(1, size.width);
  const height = Math.max(1, size.height);
  let bestBytes: Uint8Array | null = null;

  for (const quality of JPEG_QUALITY_STEPS) {
    const bytes = current.toJPEG(quality);
    bestBytes = bytes;
    if (bytes.byteLength <= maxBytes) {
      return {
        data: Buffer.from(bytes).toString("base64"),
        mimeType: "image/jpeg",
        width,
        height,
        byteLength: bytes.byteLength,
        ...(lumaSample ? { lumaSample } : {}),
      };
    }
  }

  let bestWidth = width;
  let bestHeight = height;
  bestBytes ??= current.toJPEG(LOWEST_JPEG_QUALITY);

  // Quality 40 was still above budget: step down width while keeping aspect ratio.
  while (bestBytes.byteLength > maxBytes && bestWidth > MIN_RESIZED_WIDTH) {
    const nextWidth = Math.max(MIN_RESIZED_WIDTH, Math.round(bestWidth * RESIZE_SCALE_STEP));
    if (nextWidth >= bestWidth) break;
    const nextHeight = Math.max(1, Math.round((nextWidth * bestHeight) / bestWidth));
    current = image.resize({ width: nextWidth, height: nextHeight });
    size = current.getSize();
    bestWidth = Math.max(1, size.width || nextWidth);
    bestHeight = Math.max(1, size.height || nextHeight);
    bestBytes = current.toJPEG(LOWEST_JPEG_QUALITY);
  }

  return {
    data: Buffer.from(bestBytes).toString("base64"),
    mimeType: "image/jpeg",
    width: bestWidth,
    height: bestHeight,
    byteLength: bestBytes.byteLength,
    ...(lumaSample ? { lumaSample } : {}),
  };
}

export const INPUT_DRIVER_UNAVAILABLE_MESSAGE =
  "input_monitor_unavailable: Native screen-input helper is not configured on this Mac, so Drive actions are refused (screenshots still work).";

export const AX_DRIVER_UNAVAILABLE_MESSAGE =
  "ax_unsupported: Native Accessibility helper is not configured on this Mac, so Background actions cannot run.";

export interface ElectronScreenRuntime {
  platform: NodeJS.Platform;
  screen: {
    getPrimaryDisplay(): {
      id: number;
      bounds: { x: number; y: number; width: number; height: number };
      scaleFactor: number;
    };
    getAllDisplays(): Array<{
      id: number;
      bounds: { x: number; y: number; width: number; height: number };
      scaleFactor: number;
    }>;
  };
  desktopCapturer: {
    getSources(options: {
      types: ["screen"];
      thumbnailSize: { width: number; height: number };
    }): Promise<Array<{ display_id: string; thumbnail: EncodableNativeImage & { isEmpty(): boolean } }>>;
  };
  systemPreferences: {
    getMediaAccessStatus(mediaType: "screen"): string;
    isTrustedAccessibilityClient(prompt: boolean): boolean;
  };
}

export interface ElectronScreenBackendOptions {
  /** Custom runtime loader (used by tests to inject a mock Electron runtime). */
  runtimeLoader?: () => Promise<ElectronScreenRuntime>;
  /** Custom input/monitoring/Accessibility driver (used by tests with a fake helper). */
  inputDriver?: ScreenInputDriver | null;
  /** Path to the compiled `screen-input` binary; creates a lazy NativeScreenInputClient if `inputDriver` is not given. */
  helperPath?: string | null;
}

let cachedRuntime: ElectronScreenRuntime | null = null;

async function loadElectronRuntime(): Promise<ElectronScreenRuntime> {
  if (cachedRuntime) return cachedRuntime;
  const electron = await import("electron");
  cachedRuntime = {
    platform: process.platform,
    screen: electron.screen,
    desktopCapturer: electron.desktopCapturer as unknown as ElectronScreenRuntime["desktopCapturer"],
    systemPreferences: electron.systemPreferences,
  };
  return cachedRuntime;
}

/**
 * Production macOS ScreenBackend:
 * - Screen listing, screenshot capture (desktopCapturer), and permission checks use Electron APIs.
 * - Input injection, listen-only emergency-stop monitoring, and Background Accessibility actions
 *   delegate to `ScreenInputDriver` (defaulting to `NativeScreenInputClient` when `helperPath` is provided).
 */
export class ElectronScreenBackend implements ScreenBackend {
  private readonly runtimeLoader: () => Promise<ElectronScreenRuntime>;
  private readonly inputDriver: ScreenInputDriver | null;

  constructor(
    optionsOrLoader:
      | (() => Promise<ElectronScreenRuntime>)
      | ElectronScreenBackendOptions = loadElectronRuntime
  ) {
    if (typeof optionsOrLoader === "function") {
      this.runtimeLoader = optionsOrLoader;
      this.inputDriver = null;
    } else {
      this.runtimeLoader = optionsOrLoader.runtimeLoader ?? loadElectronRuntime;
      if (optionsOrLoader.inputDriver !== undefined) {
        this.inputDriver = optionsOrLoader.inputDriver;
      } else if (optionsOrLoader.helperPath) {
        this.inputDriver = new NativeScreenInputClient({
          helperPath: optionsOrLoader.helperPath,
        });
      } else {
        this.inputDriver = null;
      }
    }
  }

  async displays(): Promise<ScreenDisplay[]> {
    const { screen } = await this.runtimeLoader();
    const primary = screen.getPrimaryDisplay();
    return screen.getAllDisplays().map((display, index) => ({
      index,
      id: String(display.id),
      primary: display.id === primary.id,
      bounds: {
        x: display.bounds.x,
        y: display.bounds.y,
        width: display.bounds.width,
        height: display.bounds.height,
      },
      scaleFactor: display.scaleFactor,
    }));
  }

  private async captureThumbnail(
    display: ScreenDisplay,
    maxWidth = DEFAULT_MAX_FRAME_WIDTH,
    signal?: AbortSignal
  ): Promise<EncodableNativeImage & { isEmpty(): boolean }> {
    signal?.throwIfAborted();
    const { desktopCapturer } = await this.runtimeLoader();
    const thumbnailSize = targetFrameSize(display, maxWidth);
    const sources = await desktopCapturer.getSources({
      types: ["screen"],
      thumbnailSize,
    });
    signal?.throwIfAborted();
    const source =
      sources.find((candidate) => candidate.display_id === display.id) ??
      (sources.length === 1 ? sources[0] : undefined);
    const image = source?.thumbnail;
    if (!image || image.isEmpty()) {
      throw new Error(
        "permission_missing: Screen capture returned an empty image. Check that OutcomeGo has Screen Recording permission in System Settings → Privacy & Security."
      );
    }
    return image;
  }

  async capture(
    display: ScreenDisplay,
    maxWidth = DEFAULT_MAX_FRAME_WIDTH,
    signal?: AbortSignal
  ): Promise<ScreenCapturedFrame> {
    const image = await this.captureThumbnail(display, maxWidth, signal);
    return encodeFrameWithinBudget(image);
  }

  async captureRaw(
    display: ScreenDisplay,
    maxWidth = DEFAULT_MAX_FRAME_WIDTH,
    signal?: AbortSignal
  ): Promise<ScreenRawCapturedFrame> {
    const image = await this.captureThumbnail(display, maxWidth, signal);
    const lumaSample = extractLumaSample(image);
    if (!lumaSample) {
      const encoded = encodeFrameWithinBudget(image);
      const fallback = fallbackLumaSampleFromEncoded(encoded.width, encoded.height, encoded.data);
      return {
        width: encoded.width,
        height: encoded.height,
        lumaSample: fallback,
        encode: () => encoded,
      };
    }
    const { width, height } = image.getSize();
    let encoded: ScreenCapturedFrame | null = null;
    return {
      width: Math.max(1, width),
      height: Math.max(1, height),
      lumaSample,
      encode: () => {
        encoded ??= encodeFrameWithinBudget(image, MAX_SCREENSHOT_BYTES, lumaSample);
        return encoded;
      },
    };
  }

  async inject(action: ScreenInputAction, signal?: AbortSignal): Promise<void> {
    if (!this.inputDriver) {
      throw new Error(INPUT_DRIVER_UNAVAILABLE_MESSAGE);
    }
    await this.inputDriver.inject(action, signal);
  }

  async releaseAll(): Promise<void> {
    if (!this.inputDriver) return;
    await this.inputDriver.releaseAll();
  }

  async setMonitoring(active: boolean): Promise<boolean> {
    if (!active) {
      if (!this.inputDriver) return false;
      return this.inputDriver.setMonitoring(false);
    }
    if (!this.inputDriver) {
      throw new Error(INPUT_DRIVER_UNAVAILABLE_MESSAGE);
    }
    return this.inputDriver.setMonitoring(true);
  }

  async performAccessibility(
    action: ScreenAccessibilityAction,
    signal?: AbortSignal
  ): Promise<ScreenAccessibilityElementInfo> {
    if (!this.inputDriver) {
      throw new Error(AX_DRIVER_UNAVAILABLE_MESSAGE);
    }
    return this.inputDriver.performAccessibility(action, signal);
  }

  async axList(query: ScreenAxListQuery, signal?: AbortSignal): Promise<ScreenAxList> {
    if (!this.inputDriver?.axList) throw new Error(AX_DRIVER_UNAVAILABLE_MESSAGE);
    return this.inputDriver.axList(query, signal);
  }

  async inspectTarget(
    target: ScreenInspectTarget,
    signal?: AbortSignal
  ): Promise<ScreenAccessibilityElementInfo | null> {
    if (!this.inputDriver) return null;
    return this.inputDriver.inspectTarget(target, signal);
  }

  onUserInput(handler: (event: ScreenUserInputEvent) => void): () => void {
    if (!this.inputDriver) return () => {};
    return this.inputDriver.onUserInput(handler);
  }

  onEscapeTwice(handler: () => void): () => void {
    if (!this.inputDriver) return () => {};
    return this.inputDriver.onEscapeTwice(handler);
  }

  onMonitoringLost(handler: (reason: { code: string; message: string }) => void): () => void {
    if (!this.inputDriver?.onMonitoringLost) return () => {};
    return this.inputDriver.onMonitoringLost(handler);
  }

  async permissions(): Promise<ScreenPermissions> {
    const runtime = await this.runtimeLoader();
    if (runtime.platform !== "darwin") {
      return { screenRecording: false, accessibility: false };
    }
    return {
      screenRecording: runtime.systemPreferences.getMediaAccessStatus("screen") === "granted",
      accessibility: runtime.systemPreferences.isTrustedAccessibilityClient(false),
    };
  }

  async requestScreenRecording(): Promise<void> {
    const runtime = await this.runtimeLoader();
    if (runtime.platform !== "darwin") return;
    try {
      // Requesting a 1x1 screen thumbnail prompts macOS to register this app in
      // Privacy & Security → Screen & System Audio Recording before opening Settings.
      await runtime.desktopCapturer.getSources({
        types: ["screen"],
        thumbnailSize: { width: 1, height: 1 },
      });
    } catch {
      // macOS may reject or return empty sources when denied; the call itself triggers registration.
    }
  }

  dispose(): void {
    this.inputDriver?.dispose();
  }
}
