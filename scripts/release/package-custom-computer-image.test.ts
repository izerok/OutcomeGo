import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const SCRIPT_PATH = join(REPO_ROOT, "scripts/release/package-custom-computer-image.sh");

function runSync(cmd: string[], cwd = REPO_ROOT): { exitCode: number; stdout: string; stderr: string } {
  const proc = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  return {
    exitCode: proc.exitCode,
    stdout: new TextDecoder().decode(proc.stdout),
    stderr: new TextDecoder().decode(proc.stderr),
  };
}

const dockerAvailable = runSync(["docker", "info"]).exitCode === 0;

describe.skipIf(!dockerAvailable)("017.5.1 AC-4 Custom computer derivative image validation & OCI delta export", () => {
  const workDir = mkdtempSync(join(tmpdir(), "og-ac4-"));
  const baseTag = `og-test-base-computer:${Date.now()}`;
  const validTag = `og-test-custom-valid:${Date.now()}`;
  const invalidTag = `og-test-custom-bad:${Date.now()}`;

  afterAll(() => {
    runSync(["docker", "rmi", "-f", validTag, invalidTag, baseTag]);
    rmSync(workDir, { recursive: true, force: true });
  });

  test("valid derivative image passes static + /health smoke, exports full & smaller OCI delta archive; /usr/local violation is blocked", () => {
    // 1. Build a mock standard base image with a non-trivial base blob (~2 MB random payload)
    //    and a minimal /health HTTP server on port 8790.
    const baseDockerfile = join(workDir, "Dockerfile.base");
    writeFileSync(
      baseDockerfile,
      `FROM python:3.12-alpine
RUN mkdir -p /app/apps/computer/dist /usr/lib/outcomego/bin /usr/share/outcomego /opt/base-blob \\
  && dd if=/dev/urandom of=/opt/base-blob/heavy.bin bs=1024 count=2048 2>/dev/null \\
  && rm -rf /usr/local/* \\
  && printf '// mock computer runtime\\n' > /app/apps/computer/dist/main.js \\
  && printf '#!/bin/sh\\nwhile true; do printf "HTTP/1.1 200 OK\\\\r\\\\nContent-Type: application/json\\\\r\\\\nContent-Length: 18\\\\r\\\\n\\\\r\\\\n{\\\\"status\\\\":\\\\"ready\\\\"}" | nc -l -p 8790 >/dev/null 2>&1; done\\n' > /usr/lib/outcomego/bin/outcomego-computer-entrypoint \\
  && chmod 0755 /usr/lib/outcomego/bin/outcomego-computer-entrypoint \\
  && printf 'busybox\\n' > /usr/share/outcomego/apt-baseline \\
  && printf 'base-build-0001\\n' > /usr/lib/outcomego/build-id
EXPOSE 8790
ENTRYPOINT ["/usr/lib/outcomego/bin/outcomego-computer-entrypoint"]
`,
      "utf8"
    );
    const baseBuild = runSync(["docker", "build", "-q", "-f", baseDockerfile, "-t", baseTag, workDir]);
    expect(baseBuild.exitCode).toBe(0);

    // 2. Build a valid derivative image adding a small custom tool under /opt + labels + refreshed build-id.
    const validDockerfile = join(workDir, "Dockerfile.valid");
    writeFileSync(
      validDockerfile,
      `FROM ${baseTag}
RUN mkdir -p /opt/dev-tools && echo "custom-v1.1.0" > /opt/dev-tools/tool.txt \\
  && echo "custom-build-110" > /usr/lib/outcomego/build-id
LABEL org.outcomego.computer.base-version="0.2.0" \\
      org.outcomego.computer.profile="dev-computer" \\
      org.outcomego.computer.custom-version="1.1.0"
`,
      "utf8"
    );
    const validBuild = runSync(["docker", "build", "-q", "-f", validDockerfile, "-t", validTag, workDir]);
    expect(validBuild.exitCode).toBe(0);

    // 3. Run full export via package-custom-computer-image.sh.
    const outDir = join(workDir, "out");
    const fullRun = runSync([
      "bash",
      SCRIPT_PATH,
      "--image",
      validTag,
      "--profile",
      "dev-computer",
      "--version",
      "1.1.0",
      "--out",
      outDir,
    ]);
    if (fullRun.exitCode !== 0) {
      console.error("FULL RUN STDERR:", fullRun.stderr);
      console.error("FULL RUN STDOUT:", fullRun.stdout);
    }
    expect(fullRun.exitCode).toBe(0);

    const fullManifest = JSON.parse(
      readFileSync(join(outDir, "dev-computer-1.1.0.manifest.json"), "utf8")
    ) as {
      format: string;
      profile: string;
      version: string;
      baseVersion: string;
      buildId: string;
      imageDigest: string;
      layerDigests: string[];
      includedLayerDigests: string[];
      archiveSizeBytes: number;
    };
    expect(fullManifest.format).toBe("OCI_FULL_ARCHIVE");
    expect(fullManifest.baseVersion).toBe("0.2.0");
    expect(fullManifest.buildId).toBe("custom-build-110");
    expect(fullManifest.imageDigest.startsWith("sha256:")).toBe(true);
    expect(fullManifest.layerDigests.length).toBeGreaterThanOrEqual(2);

    // 4. Construct base-layers.json containing all layers EXCEPT the last custom derivative layer,
    //    then run OCI delta export and verify dramatic size reduction.
    const parentLayers = fullManifest.layerDigests.slice(0, -1);
    const baseLayersPath = join(workDir, "base-layers.json");
    writeFileSync(baseLayersPath, JSON.stringify({ layerDigests: parentLayers }), "utf8");

    const deltaRun = runSync([
      "bash",
      SCRIPT_PATH,
      "--image",
      validTag,
      "--profile",
      "dev-computer",
      "--version",
      "1.1.0",
      "--out",
      outDir,
      "--base-layers",
      baseLayersPath,
    ]);
    expect(deltaRun.exitCode).toBe(0);

    const deltaManifest = JSON.parse(
      readFileSync(join(outDir, "dev-computer-1.1.0-delta.manifest.json"), "utf8")
    ) as {
      format: string;
      requiredParentLayerDigests: string[];
      includedLayerDigests: string[];
      archiveSizeBytes: number;
    };
    expect(deltaManifest.format).toBe("OCI_DELTA_ARCHIVE");
    expect(deltaManifest.requiredParentLayerDigests).toEqual(parentLayers);
    expect(deltaManifest.includedLayerDigests).toHaveLength(1);

    const fullSize = statSync(join(outDir, "dev-computer-1.1.0.tar.gz")).size;
    const deltaSize = statSync(join(outDir, "dev-computer-1.1.0-delta.tar.gz")).size;
    expect(deltaSize).toBeLessThan(fullSize / 5);

    // 5. Build a violating image that writes a file into /usr/local/bin and verify script rejects it.
    const badDockerfile = join(workDir, "Dockerfile.bad");
    writeFileSync(
      badDockerfile,
      `FROM ${baseTag}
RUN mkdir -p /usr/local/bin && echo "bad" > /usr/local/bin/forbidden-tool
LABEL org.outcomego.computer.base-version="0.2.0"
`,
      "utf8"
    );
    const badBuild = runSync(["docker", "build", "-q", "-f", badDockerfile, "-t", invalidTag, workDir]);
    expect(badBuild.exitCode).toBe(0);

    const badRun = runSync([
      "bash",
      SCRIPT_PATH,
      "--image",
      invalidTag,
      "--profile",
      "dev-computer",
      "--version",
      "1.1.1",
      "--out",
      outDir,
    ]);
    expect(badRun.exitCode).not.toBe(0);
    expect(badRun.stderr).toContain("FORBIDDEN_USR_LOCAL");
  }, 60_000);
});
