#!/usr/bin/env bun
/**
 * Independent Cross-Repo E2E Verification Suite (E2E-CROSS-REPO-14).
 *
 * Strictly enforces dual-repo isolation:
 * - Zero source imports from HUB_REPO_DIR (Hub runs solely as black-box HTTP subprocesses).
 * - Disposable in-memory PostgreSQL Docker container with 6 isolated logical DBs.
 * - All subprocesses launched with `bun --no-env-file` and clean explicit env.
 * - Guaranteed cleanup of all subprocesses, Docker container, and `/tmp/og-e2e-<runId>`.
 */

import { bootstrapHarness, type E2EHarness } from "./enterprise-e2e/harness";
import {
  runScenario1,
  runScenario2,
  runScenario3,
  runScenario4,
  runScenario5,
  runScenario6,
  runScenario7,
  type SharedScenarioState,
} from "./enterprise-e2e/scenarios-1-to-7";
import {
  runScenario10,
  runScenario11,
  runScenario12,
  runScenario13,
  runScenario14,
  runScenario8,
  runScenario9,
} from "./enterprise-e2e/scenarios-8-to-14";
import { ScenarioRecorder, type ContractMismatchRecord, type ScenarioResult } from "./enterprise-e2e/types";

interface ScenarioDefinition {
  id: number;
  name: string;
  run: (h: E2EHarness, state: SharedScenarioState, rec: ScenarioRecorder) => Promise<void>;
}

// Execute Scenario 13 LAST because it executes enterprise overall exit + purge on Corp A.
// Results are sorted back to 1..14 for reporting.
const SCENARIO_EXECUTION_ORDER: ScenarioDefinition[] = [
  { id: 1, name: "个人空间兼容", run: runScenario1 },
  { id: 2, name: "连接企业", run: runScenario2 },
  { id: 3, name: "错误连接与断连", run: runScenario3 },
  { id: 4, name: "企业模型强制管理", run: runScenario4 },
  { id: 5, name: "额度耗尽与自动接力", run: runScenario5 },
  { id: 6, name: "同一模板创建独立机器人", run: runScenario6 },
  { id: 7, name: "跨员工协作", run: runScenario7 },
  { id: 8, name: "正常离职", run: runScenario8 },
  { id: 9, name: "突发离职与交接失败", run: runScenario9 },
  { id: 10, name: "多云电脑", run: runScenario10 },
  { id: 11, name: "ACP 外部运行时", run: runScenario11 },
  { id: 12, name: "Outcome 工作流模板", run: runScenario12 },
  { id: 14, name: "跨版本兼容", run: runScenario14 },
  { id: 13, name: "企业商业授权与退出", run: runScenario13 },
];

function createInitialState(): SharedScenarioState {
  return {
    ownerAToken: "",
    coOwnerAToken: "",
    adminAToken: "",
    zhangsanHubToken: "",
    lisiHubToken: "",
    wangwuHubToken: "",
    guestHubToken: "",
    auditorHubToken: "",
    zhangsanEmpAuth: { token: null, cookie: null },
    lisiEmpAuth: { token: null, cookie: null },
    wangwuEmpAuth: { token: null, cookie: null },
    personalAuth: { token: null, cookie: null },
    personalSameNameBotId: "",
    deptFinanceId: "",
    deptOpsId: "",
    projectReportId: "",
    projectOtherId: "",
    providerId: "",
    primaryAccountId: "",
    backupAccountId: "",
    roleTemplateId: "",
    zhangsanFinanceBotId: "",
    zhangsanExpenseBotId: "",
    zhangsanAuditBotId: "",
    lisiBotId: "",
    wangwuBotId: "",
  };
}

async function main() {
  const startedAt = Date.now();
  let harness: E2EHarness | null = null;
  const results: ScenarioResult[] = [];
  const allMismatches: ContractMismatchRecord[] = [];

  try {
    harness = await bootstrapHarness();
    const state = createInitialState();

    console.log("\n[e2e] Executing all 14 mandatory cross-repo acceptance scenarios...\n");
    for (const scenario of SCENARIO_EXECUTION_ORDER) {
      const rec = new ScenarioRecorder();
      const sStart = Date.now();
      let errorMsg: string | undefined;
      try {
        await scenario.run(harness, state, rec);
      } catch (err) {
        errorMsg = err instanceof Error ? `${err.message}\n${err.stack ?? ""}` : String(err);
        rec.record("Unhandled scenario exception", false, errorMsg);
      }
      const durationMs = Date.now() - sStart;
      const allPassed = rec.checks.length > 0 && rec.checks.every((c) => c.passed) && !errorMsg;
      const status: "PASS" | "FAIL" = allPassed ? "PASS" : "FAIL";
      results.push({
        id: scenario.id,
        name: scenario.name,
        status,
        durationMs,
        checks: rec.checks,
        mismatches: rec.mismatches,
        error: errorMsg,
      });
      allMismatches.push(...rec.mismatches);

      const passedCount = rec.checks.filter((c) => c.passed).length;
      console.log(
        `[${status}] Scenario ${String(scenario.id).padStart(2, "0")} (${scenario.name}) - ${passedCount}/${rec.checks.length} checks passed (${durationMs}ms)`
      );
      for (const check of rec.checks) {
        const icon = check.passed ? "  ✓" : "  ✗";
        console.log(`${icon} ${check.name}: ${check.evidence}`);
      }
    }
  } finally {
    if (harness) {
      console.log(`\n[e2e] Cleaning up subprocesses, Docker container (${harness.pgContainerId.slice(0, 12)}), and ${harness.tmpRoot}...`);
      await harness.cleanup();
      console.log("[e2e] Cleanup completed.");
    }
  }

  results.sort((a, b) => a.id - b.id);
  const passCount = results.filter((r) => r.status === "PASS").length;
  const failCount = results.filter((r) => r.status === "FAIL").length;
  const totalMs = Date.now() - startedAt;

  console.log("\n======================================================================");
  console.log(`E2E-CROSS-REPO-14 SUMMARY: ${passCount}/14 PASS, ${failCount}/14 FAIL (${totalMs}ms)`);
  console.log("======================================================================");
  console.log("| 场景 | 名称 | 结果 | 检查项 | 耗时(ms) |");
  console.log("| --- | --- | --- | --- | --- |");
  for (const r of results) {
    const ok = r.checks.filter((c) => c.passed).length;
    console.log(`| 场景 ${r.id} | ${r.name} | ${r.status} | ${ok}/${r.checks.length} | ${r.durationMs} |`);
  }

  if (allMismatches.length > 0) {
    console.log("\n--- REAL CROSS-REPO CONTRACT MISMATCHES DETECTED ---");
    for (const m of allMismatches) {
      console.log(`\n[${m.severity}] ${m.id} (Scenario ${m.scenarioId}): ${m.title}`);
      console.log(`  Main Repo: ${m.mainRepoLocation}`);
      console.log(`  Hub Repo : ${m.hubRepoLocation}`);
      console.log(`  Evidence : ${m.evidence}`);
      console.log(`  Fix      : ${m.suggestedFix}`);
    }
  }

  if (failCount > 0) {
    process.exit(1);
  }
}

await main();
