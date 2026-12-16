import { describe, expect, test } from "bun:test";
import { hostShellCommand } from "../../src/main/host/jobs";

describe("host shell selection", () => {
  test("windows runs the command through non-interactive PowerShell without environment capture", () => {
    const shell = hostShellCommand("win32", "Get-ChildItem");
    expect(shell.file).toBe("powershell.exe");
    expect(shell.shellKind).toBe("powershell");
    expect(shell.captureEnvironment).toBe(false);
    // Process-scope execution policy only, never a machine/user change.
    expect(shell.args.slice(0, 5)).toEqual([
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-Command",
    ]);
    const wrapped = shell.args[5]!;
    expect(wrapped).toContain("[Console]::OutputEncoding = [System.Text.Encoding]::UTF8");
    expect(wrapped).toContain("$OutputEncoding = [System.Text.Encoding]::UTF8");
    expect(wrapped).toContain("Get-ChildItem");
    expect(wrapped).toContain("exit $LASTEXITCODE");
  });

  test("macos and linux keep the bash path with environment capture", () => {
    for (const platform of ["darwin", "linux"]) {
      const shell = hostShellCommand(platform, "ls -la");
      expect(shell.file).toBe("/bin/bash");
      expect(shell.args.slice(0, 3)).toEqual(["--noprofile", "--norc", "-c"]);
      expect(shell.args[3]).toContain("ls -la");
      expect(shell.args[3]).toContain("trap");
      expect(shell.shellKind).toBe("bash");
      expect(shell.captureEnvironment).toBeTrue();
    }
  });
});
