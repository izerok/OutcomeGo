import { basename } from "node:path";
import type { ScreenPermissions } from "./backend";

export const SCREEN_CAPTURE_SETTINGS_URL =
  "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture";
export const ACCESSIBILITY_SETTINGS_URL =
  "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility";

export type ScreenPermissionRequest = "screenRecording" | "accessibility";

export interface ScreenPermissionsResponse extends ScreenPermissions {
  /** Present only in unpackaged dev builds (e.g. "Electron") to clarify the TCC target app. */
  devTargetApp?: string;
}

export interface ScreenPermissionsCoordinatorOptions {
  readPermissions: () => Promise<ScreenPermissions>;
  requestScreenRecording?: () => Promise<void>;
  requestAccessibilityPrompt: () => boolean;
  openExternal: (url: string) => Promise<void>;
  reportEnrollment: () => Promise<void>;
  devTargetApp?: string;
}

/**
 * Resolves the macOS app name TCC attributes permissions to during unpackaged development
 * (for example `Electron` from `.../Electron.app/Contents/MacOS/Electron`).
 * Returns `undefined` for packaged builds.
 */
export function resolveDevTargetApp(isPackaged: boolean, execPath: string): string | undefined {
  if (isPackaged) return undefined;
  const appBundleMatch = /([^/\\]+)\.app(?:[/\\]|$)/.exec(execPath);
  if (appBundleMatch?.[1]) return appBundleMatch[1];
  const binary = basename(execPath).trim();
  return binary || undefined;
}

const permissionsEqual = (a: ScreenPermissions, b: ScreenPermissions): boolean =>
  a.screenRecording === b.screenRecording && a.accessibility === b.accessibility;

/**
 * Coordinates macOS Screen Recording and Accessibility permission requests, refreshes,
 * and server enrollment reporting so permission transitions are propagated immediately
 * without spamming heartbeats during dialog polling.
 */
export class ScreenPermissionsCoordinator {
  private lastReported: ScreenPermissions | null = null;

  constructor(private readonly options: ScreenPermissionsCoordinatorOptions) {}

  /** Records the last permission snapshot already included in a machine heartbeat. */
  noteReported(permissions: ScreenPermissions): void {
    this.lastReported = {
      screenRecording: permissions.screenRecording,
      accessibility: permissions.accessibility,
    };
  }

  private withMetadata(permissions: ScreenPermissions): ScreenPermissionsResponse {
    return this.options.devTargetApp
      ? {
          screenRecording: permissions.screenRecording,
          accessibility: permissions.accessibility,
          devTargetApp: this.options.devTargetApp,
        }
      : {
          screenRecording: permissions.screenRecording,
          accessibility: permissions.accessibility,
        };
  }

  private async report(permissions: ScreenPermissions): Promise<void> {
    this.noteReported(permissions);
    try {
      await this.options.reportEnrollment();
    } catch {
      // Transient enrollment failures must not prevent returning current local permissions.
    }
  }

  async handle(request?: unknown): Promise<ScreenPermissionsResponse> {
    if (request === "screenRecording") {
      let permissions = await this.options.readPermissions();
      if (!permissions.screenRecording) {
        await this.options.requestScreenRecording?.();
        permissions = await this.options.readPermissions();
        if (!permissions.screenRecording) {
          await this.options.openExternal(SCREEN_CAPTURE_SETTINGS_URL);
          permissions = await this.options.readPermissions();
        }
      }
      await this.report(permissions);
      return this.withMetadata(permissions);
    }

    if (request === "accessibility") {
      const trusted = this.options.requestAccessibilityPrompt();
      if (!trusted) {
        await this.options.openExternal(ACCESSIBILITY_SETTINGS_URL);
      }
      const permissions = await this.options.readPermissions();
      await this.report(permissions);
      return this.withMetadata(permissions);
    }

    const permissions = await this.options.readPermissions();
    if (!this.lastReported || !permissionsEqual(this.lastReported, permissions)) {
      await this.report(permissions);
    }
    return this.withMetadata(permissions);
  }
}
