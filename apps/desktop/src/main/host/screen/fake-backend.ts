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
  ScreenUserInputEvent,
} from "./backend";
import { targetFrameSize } from "./geometry";
import { SAMPLE_GRID_SIZE } from "./pixel-diff";

export interface FakeScreenBackendOptions {
  displays?: ScreenDisplay[];
  permissions?: ScreenPermissions;
  monitorAvailable?: boolean;
  monitorError?: string;
  captureImpl?: (
    display: ScreenDisplay,
    maxWidth: number,
    signal?: AbortSignal
  ) => Promise<ScreenCapturedFrame> | ScreenCapturedFrame;
  injectImpl?: (action: ScreenInputAction, signal?: AbortSignal) => Promise<void> | void;
  accessibilityImpl?: (
    action: ScreenAccessibilityAction,
    signal?: AbortSignal
  ) => Promise<ScreenAccessibilityElementInfo> | ScreenAccessibilityElementInfo;
  inspectImpl?: (
    target: ScreenInspectTarget,
    signal?: AbortSignal
  ) => Promise<ScreenAccessibilityElementInfo | null> | ScreenAccessibilityElementInfo | null;
}

export const DEFAULT_FAKE_DISPLAYS: ScreenDisplay[] = [
  {
    index: 0,
    id: "display-primary",
    primary: true,
    bounds: { x: 0, y: 0, width: 2560, height: 1440 },
    scaleFactor: 2,
  },
];

/**
 * Deterministic in-memory ScreenBackend for automated tests.
 * Never touches real displays, system permissions, or OS input queues.
 */
export class FakeScreenBackend implements ScreenBackend {
  displayList: ScreenDisplay[];
  permissionState: ScreenPermissions;
  monitorAvailable: boolean;
  monitorError?: string;
  monitoring = false;
  monitoringTransitions: boolean[] = [];
  capturedCalls: Array<{ display: ScreenDisplay; maxWidth: number }> = [];
  injectedActions: ScreenInputAction[] = [];
  accessibilityActions: ScreenAccessibilityAction[] = [];
  inspectCalls: ScreenInspectTarget[] = [];
  releaseAllCount = 0;

  private captureImpl?: FakeScreenBackendOptions["captureImpl"];
  private injectImpl?: FakeScreenBackendOptions["injectImpl"];
  private accessibilityImpl?: FakeScreenBackendOptions["accessibilityImpl"];
  private inspectImpl?: FakeScreenBackendOptions["inspectImpl"];
  private readonly userInputHandlers = new Set<(event: ScreenUserInputEvent) => void>();
  private readonly escapeTwiceHandlers = new Set<() => void>();

  constructor(options: FakeScreenBackendOptions = {}) {
    this.displayList = options.displays
      ? options.displays.map((display) => ({ ...display, bounds: { ...display.bounds } }))
      : DEFAULT_FAKE_DISPLAYS.map((display) => ({ ...display, bounds: { ...display.bounds } }));
    this.permissionState = options.permissions
      ? { ...options.permissions }
      : { screenRecording: true, accessibility: true };
    this.monitorAvailable = options.monitorAvailable ?? true;
    this.monitorError = options.monitorError;
    this.captureImpl = options.captureImpl;
    this.injectImpl = options.injectImpl;
    this.accessibilityImpl = options.accessibilityImpl;
    this.inspectImpl = options.inspectImpl;
  }

  setCaptureImpl(impl: FakeScreenBackendOptions["captureImpl"]) {
    this.captureImpl = impl;
  }

  setInjectImpl(impl: FakeScreenBackendOptions["injectImpl"]) {
    this.injectImpl = impl;
  }

  setAccessibilityImpl(impl: FakeScreenBackendOptions["accessibilityImpl"]) {
    this.accessibilityImpl = impl;
  }

  setInspectImpl(impl: FakeScreenBackendOptions["inspectImpl"]) {
    this.inspectImpl = impl;
  }

  async displays(): Promise<ScreenDisplay[]> {
    return this.displayList.map((display) => ({ ...display, bounds: { ...display.bounds } }));
  }

  async capture(
    display: ScreenDisplay,
    maxWidth: number,
    signal?: AbortSignal
  ): Promise<ScreenCapturedFrame> {
    signal?.throwIfAborted();
    this.capturedCalls.push({ display: { ...display, bounds: { ...display.bounds } }, maxWidth });
    if (this.captureImpl) {
      return await this.captureImpl(display, maxWidth, signal);
    }
    const { width, height } = targetFrameSize(display, maxWidth);
    const payload = Buffer.from(`fake-jpeg-${display.id}-${width}x${height}`);
    const lumaSample = new Uint8Array(SAMPLE_GRID_SIZE);
    lumaSample.fill(128);
    return {
      data: payload.toString("base64"),
      mimeType: "image/jpeg",
      width,
      height,
      byteLength: payload.byteLength,
      lumaSample,
    };
  }

  async inject(action: ScreenInputAction, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    this.injectedActions.push(structuredClone(action));
    if (this.injectImpl) {
      await this.injectImpl(action, signal);
    }
  }

  async performAccessibility(
    action: ScreenAccessibilityAction,
    signal?: AbortSignal
  ): Promise<ScreenAccessibilityElementInfo> {
    signal?.throwIfAborted();
    this.accessibilityActions.push(structuredClone(action));
    if (this.accessibilityImpl) {
      return await this.accessibilityImpl(action, signal);
    }
    if (action.action === "focus_app") {
      return {
        role: "AXApplication",
        appName: action.app,
        bundleId: action.bundleId,
        secure: false,
      };
    }
    return {
      role: action.target?.role ?? (action.action === "ax_press" ? "AXButton" : "AXTextField"),
      title: action.target?.title,
      identifier: action.target?.identifier,
      appName: action.target?.app,
      bundleId: action.target?.bundleId,
      secure: action.target?.role === "AXSecureTextField",
    };
  }

  axListResult: ScreenAxList = { items: [] };

  async axList(_query: ScreenAxListQuery, signal?: AbortSignal): Promise<ScreenAxList> {
    signal?.throwIfAborted();
    return structuredClone(this.axListResult);
  }

  async inspectTarget(
    target: ScreenInspectTarget,
    signal?: AbortSignal
  ): Promise<ScreenAccessibilityElementInfo | null> {
    signal?.throwIfAborted();
    this.inspectCalls.push(structuredClone(target));
    if (this.inspectImpl) {
      return await this.inspectImpl(target, signal);
    }
    return null;
  }

  async releaseAll(): Promise<void> {
    this.releaseAllCount += 1;
  }

  async setMonitoring(active: boolean): Promise<boolean> {
    this.monitoringTransitions.push(active);
    if (active && !this.monitorAvailable) {
      this.monitoring = false;
      if (this.monitorError) throw new Error(this.monitorError);
      return false;
    }
    this.monitoring = active;
    return active;
  }

  onUserInput(handler: (event: ScreenUserInputEvent) => void): () => void {
    this.userInputHandlers.add(handler);
    return () => {
      this.userInputHandlers.delete(handler);
    };
  }

  onEscapeTwice(handler: () => void): () => void {
    this.escapeTwiceHandlers.add(handler);
    return () => {
      this.escapeTwiceHandlers.delete(handler);
    };
  }

  async permissions(): Promise<ScreenPermissions> {
    return { ...this.permissionState };
  }

  /** Test helper: simulate a real or injected user input event. */
  emitUserInput(event: ScreenUserInputEvent): void {
    for (const handler of [...this.userInputHandlers]) handler(event);
  }

  /** Test helper: simulate a native double-Escape emergency stop event. */
  emitEscapeTwice(): void {
    for (const handler of [...this.escapeTwiceHandlers]) handler();
  }
}
