import type { BrowserProfileMode } from "@outcomego/contracts/execution-environment";
import type { ChildProcess } from "node:child_process";

export type ScreenState = "starting" | "ready" | "failed";

export interface ScreenSessionOptions {
  browserProfileMode?: BrowserProfileMode;
}

export interface ScreenSession {
  width?:number;
  height?:number;
  botId: string;
  cwd: string;
  browserProfileMode?: BrowserProfileMode;
  slot: number;
  display: number;
  rfbPort: number;
  viewerPort: number;
  viewerPassword: string;
  browserDebugPort: number;
  profileDirectory: string;
  runtimeDirectory: string;
  state: ScreenState;
  error: string | null;
  controlPending?: boolean;
  controlSession?: { id: string; generation: number } | null;
  humanTakeoverUntil: number;
  /** Last time the user operated the computer; the lease lapses after HUMAN_IDLE_RELEASE_MS without it. */
  humanActiveAt: number;
  agentInputPaused: boolean;
  destroyed: boolean;
  stopping: boolean;
  processes: ChildProcess[];
  browserProcess: ChildProcess | null;
  startPromise: Promise<void> | null;
  lastHealthCheckAt: number;
  healthCheckPromise: Promise<boolean> | null;
}

export interface ScreenStatus {
  botId: string;
  state: ScreenState;
  width: number;
  height: number;
  display: number;
  viewerPort: number;
  viewerPassword: string;
  controlPending?: boolean;
  controlSession?: { id: string; generation: number } | null;
  humanTakeover: boolean;
  agentInputPaused: boolean;
  apps: Array<"chromium" | "thunar" | "terminal">;
  browserProfileMode?: BrowserProfileMode;
  browserProfileScope: "computer" | "bot";
  browserSessionScope: "computer" | "bot";
  browserSessionMechanism: "shared-profiles" | "isolated-profile";
  browserStateCoverage: Array<
    | "cookies"
    | "local-storage"
    | "indexed-db"
    | "service-workers"
    | "cache-storage"
    | "extensions"
    | "saved-passwords"
    | "client-certificates"
    | "settings"
    | "bookmarks"
    | "history"
  >;
  browserTargetRouting: "bot-owned-tabs";
  error: string | null;
}
