/**
 * What this computer tells the center it can do, sent with enroll, heartbeat
 * and poll (see WIN-NODE-INTERFACE). The center stores it so bots are only
 * sent work this machine can actually run, and the Devices page can show
 * capability tags instead of guessing from the platform.
 *
 * The claims mirror the code paths that exist today:
 * - shell/files/browser run on every desktop platform (host jobs, file
 *   transfer and the browser network are not platform gated);
 * - desktopControl is the macOS screenbot helper (screenshot + keys), which
 *   only ships on darwin;
 * - iMessage, Contacts and Chrome login import are hard-gated to darwin in
 *   HostCapabilities.execute, so they are false everywhere else.
 */
export interface MachineCapabilities {
  shell: boolean;
  files: boolean;
  browser: boolean;
  desktopControl: boolean;
  imessage: boolean;
  contacts: boolean;
  chromeImport: boolean;
}

export interface MachineReport {
  /** process.platform verbatim: "darwin" | "win32" | "linux" | … */
  platform: string;
  /** The shell host jobs actually spawn on this platform. */
  shellKind: "powershell" | "bash";
  appVersion: string;
  capabilities: MachineCapabilities;
}

export function buildMachineReport(input: {
  platform: string;
  appVersion: string;
}): MachineReport {
  const { platform, appVersion } = input;
  const darwin = platform === "darwin";
  return {
    platform,
    // jobs.ts spawns /bin/bash on darwin/linux and powershell.exe on win32.
    shellKind: platform === "win32" ? "powershell" : "bash",
    appVersion,
    capabilities: {
      shell: true,
      files: true,
      browser: true,
      desktopControl: darwin,
      imessage: darwin,
      contacts: darwin,
      chromeImport: darwin,
    },
  };
}
