import { expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "../..");
const read = (file: string) => readFileSync(join(root, file), "utf8");
type Group = { group: string; filters: string };
type Job = { steps: { name?: string; run: string }[]; needs: string[]; if: string };
const ci = Bun.YAML.parse(read(".github/workflows/ci.yml")) as {
  jobs: { tests: { strategy: { matrix: { include: Group[] } } } };
};
const groups = ci.jobs.tests.strategy.matrix.include;
const { jobs } = Bun.YAML.parse(read(".github/workflows/release.yml")) as { jobs: Record<string, Job> };

test("the four isolated groups run every Turbo test task exactly once", () => {
  const tasks = (filters: string[]) => {
    const plan = execFileSync("node_modules/.bin/turbo", ["run", "test", "--dry=json", ...filters], {
      cwd: root, encoding: "utf8",
    });
    return JSON.parse(plan).tasks.filter((t: { task: string }) => t.task === "test")
      .map((t: { taskId: string }) => t.taskId);
  };
  expect(groups).toHaveLength(4);
  const shards = groups.map(({ filters }) => tasks(filters.split(/\s+/)));
  for (const shard of shards) expect(shard.length).toBeGreaterThan(0);
  expect(shards.flat().sort()).toEqual(tasks([]).sort());
}, 30000);

test("versioned tags wait for builds and App Store submission waits for signatures and verification", () => {
  for (const name of ["ci", "desktop", "images", "android", "macos", "cli-build", "windows-engine", "macos-engine"]) {
    expect(jobs["merge-images"]!.needs).toContain(name);
    expect(jobs["merge-images"]!.if).toContain(`needs.${name}.result == 'success'`);
  }
  for (const name of ["sign", "verify-images"]) expect(jobs.ios!.needs).toContain(name);
  expect(jobs.publish!.if).toContain("needs.ios.result == 'success'");
});

// Execute the workflow's actual shell against a stub. No credentials or GitHub calls.
const lookup = read("scripts/release/reuse-ci.sh");
const monitor = jobs.monitor!.steps[0]!.run;
const run = {
  head_sha: "abc", head_branch: "OutcomeGo", head_repository: { full_name: "org/product" },
  path: ".github/workflows/ci.yml", event: "push", id: 42, run_attempt: 1, status: "in_progress",
};
function simulate(script: string, records: object[], overrides = {}, attempt = "1") {
  const dir = mkdtempSync(join(tmpdir(), "release-ci-"));
  try {
    const output = join(dir, "summary");
    writeFileSync(output, "");
    const result = spawnSync("bash", ["-c", `
      gh() {
        echo "$*" >&2
        case "$*" in
          *workflows/ci.yml*) echo "$RUNS" ;;
          *jobs*) echo "$JOBS" ;;
          *POST*) return 0 ;;
          *) return 1 ;;
        esac
      }
      sleep() { exit 99; }
      ${script}`], {
      env: {
        PATH: process.env.PATH, GITHUB_SERVER_URL: "https://example.org", GITHUB_REPOSITORY: "org/product",
        GITHUB_SHA: "abc", GITHUB_RUN_ID: "77", GITHUB_RUN_ATTEMPT: attempt,
        GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: output,
        JOBS: JSON.stringify({ jobs: records }), RUNS: JSON.stringify({ workflow_runs: [{ ...run, ...overrides }] }),
      }, encoding: "utf8", timeout: 5000,
    });
    return { status: result.status, calls: result.stderr, summary: readFileSync(output, "utf8") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("reuse requires every matching check on the exact product push", () => {
  const records = ["static", "checks", "database-fresh-schema", ...groups.map(g => `tests (${g.group})`)]
    .map(name => ({ name, head_sha: "abc", conclusion: "success" }));
  expect(simulate(lookup, records).summary).toContain("reused=true");
  for (const mismatch of [{ event: "pull_request" }, { head_sha: "other" }, { run_attempt: 2 },
    { head_repository: { full_name: "fork/product" } }, { head_branch: "other" }]) {
    expect(simulate(lookup, records, mismatch).summary).toBe("");
  }
  expect(simulate(lookup, records.slice(1)).summary).toBe("");
  expect(simulate(lookup, records, {}, "2").calls).toBe("");
  const changed = (conclusion: string | null) => simulate(lookup, [{ ...records[0], conclusion }, ...records.slice(1)]);
  expect(changed("skipped").summary).toBe("");
  expect(changed("failure").status).toBe(1);
  expect(changed(null).status).toBe(99);
});

test.each(["failure", "timed_out"])("monitor cancels only its own run on %s", conclusion => {
  const failed = { name: "ci / tests (worker)", status: "completed", conclusion, html_url: "https://example.org/job" };
  const result = simulate(monitor, [failed, { name: "android", status: "in_progress" }], {}, "3");
  expect(result.calls).toContain("runs/77/attempts/3/jobs");
  expect(result.calls).toContain("POST repos/org/product/actions/runs/77/cancel");
  expect(result.summary).toContain(failed.html_url);
  expect(result.status).toBe(1);
  expect(simulate(monitor, [failed]).calls).not.toContain("POST");
});

test("monitor ignores disabled jobs and exits on publication or dry run completion", () => {
  const disabled = { name: "ios", status: "completed", conclusion: "skipped" };
  expect(simulate(monitor, [disabled]).status).toBe(99);
  for (const status of ["completed", "in_progress"]) {
    const result = simulate(monitor, [disabled, { name: "publish", status }]);
    expect(result.calls).not.toContain("POST");
    expect(result.status).toBe(0);
  }
});

test.each(["windows", "macos", "both", "tampered"])("engine transfer verifies signed bytes (%s)", mode => {
  const dir = mkdtempSync(join(tmpdir(), "release-engine-"));
  try {
    const core = join(dir, "core");
    mkdirSync(core);
    const stage = (artifact: string, filename: string) => {
      mkdirSync(join(dir, artifact), { recursive: true });
      writeFileSync(join(core, filename), "engine");
      writeFileSync(join(dir, artifact, filename), mode === "tampered" ? "different" : "engine");
    };
    if (mode !== "macos") stage("windows-engine", "outcomego-engine-windows-x64.tar.gz");
    if (mode !== "windows") {
      for (const arch of ["arm64", "x64"]) {
        for (const suffix of ["tar.gz", "qcow2"]) {
          stage(`macos-engine-${arch}`, `outcomego-engine-darwin-${arch}.${suffix}`);
        }
      }
    }
    const execute = (job: Job, prefix: string) => spawnSync("bash",
      ["-c", job.steps.find(s => s.name?.startsWith(prefix))!.run], { cwd: core }).status;
    expect(execute(jobs.sign!, "Record signed engine")).toBe(0);
    expect(execute(jobs.publish!, "Verify original binaries")).toBe(mode === "tampered" ? 1 : 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
