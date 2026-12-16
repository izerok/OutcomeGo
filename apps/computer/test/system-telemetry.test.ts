import { describe, expect, test } from "bun:test";
import { parseLinuxOsRelease } from "../src/system-telemetry";

describe("computer system telemetry", () => {
  test("parses /etc/os-release into normalized OS info and family", () => {
    const debian = parseLinuxOsRelease(
      `PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"\nID=debian\nVERSION_ID="12"\n`,
      "x64",
      "6.8.0"
    );
    expect(debian).toEqual({
      platform: "linux",
      name: "Debian GNU/Linux 12 (bookworm)",
      family: "debian",
      arch: "x64",
      release: "6.8.0",
    });

    const ubuntu = parseLinuxOsRelease(
      `NAME="Ubuntu"\nVERSION_ID="24.04"\nID=ubuntu\nID_LIKE=debian\nPRETTY_NAME="Ubuntu 24.04.1 LTS"\n`,
      "arm64",
      "6.8.0"
    );
    expect(ubuntu.family).toBe("ubuntu");
    expect(ubuntu.name).toBe("Ubuntu 24.04.1 LTS");
    expect(ubuntu.arch).toBe("arm64");
  });
});
