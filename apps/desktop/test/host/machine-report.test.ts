import { describe, expect, test } from "bun:test";
import { buildMachineReport } from "../../src/main/host/machine-report";

describe("machine capability report", () => {
  test("windows reports powershell and only shell/files/browser", () => {
    expect(buildMachineReport({ platform: "win32", appVersion: "0.1.9" })).toEqual({
      platform: "win32",
      shellKind: "powershell",
      appVersion: "0.1.9",
      capabilities: {
        shell: true,
        files: true,
        browser: true,
        desktopControl: false,
        imessage: false,
        contacts: false,
        chromeImport: false,
      },
    });
  });

  test("macos reports bash and every capability, including screenbot desktop control", () => {
    const report = buildMachineReport({ platform: "darwin", appVersion: "0.1.9" });
    expect(report.shellKind).toBe("bash");
    expect(Object.values(report.capabilities).every(Boolean)).toBeTrue();
    expect(Object.keys(report.capabilities)).toHaveLength(7);
  });

  test("linux matches windows capabilities with a bash shell", () => {
    const report = buildMachineReport({ platform: "linux", appVersion: "0.1.9" });
    expect(report.platform).toBe("linux");
    expect(report.shellKind).toBe("bash");
    expect(report.capabilities).toEqual(
      buildMachineReport({ platform: "win32", appVersion: "0.1.9" }).capabilities
    );
  });
});
