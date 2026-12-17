import type { HostScreenAxListRequest, HostScreenAxListResponse } from "@outcomego/contracts/host-screen";

/** AX centers and dimensions in global macOS points, before frame scaling. */
export type ScreenAxList = Omit<HostScreenAxListResponse, "frame">;
export type ScreenAxListQuery = HostScreenAxListRequest & { bounds: ScreenDisplayBounds };

export interface ScreenDisplayBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ScreenDisplay {
  /** Zero-based index in the display list returned to callers. */
  index: number;
  /** Platform display identifier (Electron Display.id as string). */
  id: string;
  /** True for the system primary display (not necessarily index 0). */
  primary: boolean;
  /** Display bounds in global screen points (top-left origin). */
  bounds: ScreenDisplayBounds;
  /** Backing pixel density (e.g. 2 on Retina displays). */
  scaleFactor: number;
}

export interface ScreenCapturedFrame {
  /** Base64-encoded JPEG image bytes. */
  data: string;
  mimeType: "image/jpeg";
  /** Pixel width of the encoded JPEG image. */
  width: number;
  /** Pixel height of the encoded JPEG image. */
  height: number;
  /** Decoded JPEG byte size. */
  byteLength: number;
  /** Optional 128x72 grayscale luminance sample grid (9,216 bytes) for real-pixel diffing. */
  lumaSample?: Uint8Array;
}

/** Raw capture handle enabling pixel-diff gating before paying JPEG encoding cost. */
export interface ScreenRawCapturedFrame {
  width: number;
  height: number;
  lumaSample: Uint8Array;
  encode(): ScreenCapturedFrame;
}

export interface ScreenPermissions {
  screenRecording: boolean;
  accessibility: boolean;
}

export interface ScreenGlobalPoint {
  x: number;
  y: number;
}

/** Drive-mode input action already translated into global screen point coordinates. */
export type ScreenInputAction =
  | {
      action: "click";
      x?: number;
      y?: number;
      button?: "left" | "right" | "middle";
      count?: number;
      modifiers?: string;
      holdDurationMs?: number;
    }
  | {
      action: "move";
      x?: number;
      y?: number;
    }
  | {
      action: "drag";
      path: readonly ScreenGlobalPoint[];
      button?: "left" | "right" | "middle";
      modifiers?: string;
    }
  | {
      action: "type";
      text: string;
    }
  | {
      action: "key";
      key: string;
      modifiers?: string;
    }
  | {
      action: "scroll";
      x?: number;
      y?: number;
      direction: "up" | "down" | "left" | "right";
      amount?: number;
      modifiers?: string;
    };

/** Target locator for Background-mode Accessibility actions (Task 2.1). */
export interface ScreenAccessibilityTarget {
  app?: string;
  bundleId?: string;
  pid?: number;
  identifier?: string;
  title?: string;
  role?: string;
  index?: number;
}

/** Background-mode Accessibility action with optional global screen point coordinates. */
export type ScreenAccessibilityAction =
  | {
      action: "ax_press";
      x?: number;
      y?: number;
      target?: ScreenAccessibilityTarget;
    }
  | {
      action: "ax_focus";
      x?: number;
      y?: number;
      target?: ScreenAccessibilityTarget;
    }
  | {
      action: "ax_insert_text";
      text: string;
      replace?: boolean;
      x?: number;
      y?: number;
      target?: ScreenAccessibilityTarget;
    }
  | {
      action: "focus_app";
      app?: string;
      bundleId?: string;
      pid?: number;
    };

/** Lookup specification for inspecting UI element metadata without reading field values. */
export interface ScreenInspectTarget {
  x?: number;
  y?: number;
  target?: ScreenAccessibilityTarget;
  focused?: boolean;
}

/**
 * Sanitized Accessibility element metadata.
 * Never includes text field values or password contents (Requirement 6.1).
 */
export interface ScreenAccessibilityElementInfo {
  role?: string;
  subrole?: string;
  title?: string;
  description?: string;
  identifier?: string;
  appName?: string;
  bundleId?: string;
  secure: boolean;
}

/** Input event reported by the monitoring backend during an active screen session. */
export type ScreenUserInputEvent =
  | { kind: "mouseMove"; dx: number; dy: number; injected?: boolean }
  | { kind: "mouseClick"; injected?: boolean }
  | { kind: "keyDown"; key?: string; injected?: boolean };

/**
 * Pluggable platform backend for HostScreen.
 * Production macOS uses Electron desktopCapturer for screenshots and the `screen-input`
 * native helper for CGEvent injection, emergency-stop monitoring, and Accessibility actions;
 * tests supply FakeScreenBackend or a fake helper process.
 */
export interface ScreenBackend {
  axList?(query: ScreenAxListQuery, signal?: AbortSignal): Promise<ScreenAxList>;
  displays(): Promise<ScreenDisplay[]>;
  capture(
    display: ScreenDisplay,
    maxWidth: number,
    signal?: AbortSignal
  ): Promise<ScreenCapturedFrame>;
  /**
   * Optional lazy capture returning a 128x72 grayscale sample and a deferred JPEG encoder.
   * Used by change-gated streaming and stability detection to avoid encoding unchanged frames.
   */
  captureRaw?(
    display: ScreenDisplay,
    maxWidth: number,
    signal?: AbortSignal
  ): Promise<ScreenRawCapturedFrame>;
  inject(action: ScreenInputAction, signal?: AbortSignal): Promise<void>;
  releaseAll(): Promise<void>;
  /**
   * Starts or stops input and Escape-twice monitoring for a screen session.
   * Returning false or throwing marks input monitoring unavailable, blocking Drive actions
   * while still allowing screenshots.
   */
  setMonitoring?(active: boolean): Promise<boolean>;
  /**
   * Executes a Background-mode Accessibility action (press, focus, insert text) without
   * moving the real pointer or activating the target app. Never falls back to Drive mode.
   */
  performAccessibility?(
    action: ScreenAccessibilityAction,
    signal?: AbortSignal
  ): Promise<ScreenAccessibilityElementInfo>;
  /**
   * Inspects metadata (role, subrole, title, secure flag) of the target or focused UI element
   * for high-risk action classification without reading password or text field values.
   */
  inspectTarget?(
    target: ScreenInspectTarget,
    signal?: AbortSignal
  ): Promise<ScreenAccessibilityElementInfo | null>;
  onUserInput(handler: (event: ScreenUserInputEvent) => void): () => void;
  onEscapeTwice(handler: () => void): () => void;
  /** Optional listener notified when input monitoring stops unexpectedly (e.g. helper crash/protocol error). */
  onMonitoringLost?(handler: (reason: { code: string; message: string }) => void): () => void;
  permissions(): Promise<ScreenPermissions>;
  /**
   * Optional best-effort call that triggers macOS Screen Recording registration
   * (e.g. via desktopCapturer.getSources) so the app appears in System Settings.
   */
  requestScreenRecording?(): Promise<void>;
  dispose?(): void;
}
