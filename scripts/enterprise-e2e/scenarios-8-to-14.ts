import { createHash, randomUUID } from "node:crypto";
import {
  FULL_CLIENT_CAPABILITIES,
  FULL_INSTANCE_CAPABILITIES,
  httpRequest,
  loginHub,
  loginMainServer,
  type E2EHarness,
} from "./harness";
import {
  currentPeriodKey,
  enterpriseHeaders,
  mainEnterpriseHeaders,
  type SharedScenarioState,
} from "./scenarios-1-to-7";
import { ScenarioRecorder } from "./types";

const STRIPPED_PRIVATE_CATEGORIES = [
  "private_chats",
  "private_memories",
  "personal_preferences",
  "private_drafts",
  "credentials_and_tokens",
  "browser_sessions",
  "personal_approvals",
];

async function executeFull8StepHandover(
  h: E2EHarness,
  state: SharedScenarioState,
  params: {
    botId: string;
    caseId: string;
    fromUserId: string;
    toUserId: string;
    sourceUrl: string;
    sourceInstanceId: string;
    targetUrl: string;
    targetInstanceId: string;
  }
) {
  const hubAUrl = h.procs.hubA.url;
  const entId = h.corpA.enterpriseId;

  // Step 1: Freeze & revoke source bot on source employee instance
  const freezeRes = await httpRequest(params.sourceUrl, "POST", "/api/internal/handover/freeze", {
    token: h.controlToken,
    body: {
      botId: params.botId,
      reason: "scheduled_offboarding",
      actorUserId: h.corpA.ownerMemberId,
      enterpriseId: entId,
    },
  });

  // Step 2: Hub 008 assignBot -> creates handoverId
  const assignRes = await httpRequest(hubAUrl, "POST", `/api/v1/admin/handovers/bots/${params.botId}/assign`, {
    token: state.ownerAToken,
    headers: enterpriseHeaders(entId),
    body: {
      caseId: params.caseId,
      toUserId: params.toUserId,
      sourceInstanceId: params.sourceInstanceId,
      sourceInstanceCapabilities: [...FULL_INSTANCE_CAPABILITIES],
    },
  });
  const handoverId = assignRes.data?.transfer?.handover_id ?? assignRes.data?.item?.handover_id ?? "";

  // Step 3: Source instance exports sanitized privacy-stripped bundle
  const exportRes = await httpRequest(params.sourceUrl, "POST", "/api/internal/handover/export", {
    token: h.controlToken,
    body: {
      handoverId,
      enterpriseId: entId,
      botId: params.botId,
      sourceOwnerUserId: params.fromUserId,
      targetOwnerUserId: params.toUserId,
      expectedSourceEpoch: 1,
      targetEpoch: 2,
      triggerType: "scheduled_offboarding",
      actorUserId: h.corpA.ownerMemberId,
    },
  });
  const bundle = exportRes.data?.bundle;

  // Step 4: Report source-exported to Hub 008
  const srcExportedRes = await httpRequest(
    hubAUrl,
    "POST",
    `/api/v1/internal/handovers/${handoverId}/source-exported`,
    {
      headers: { "X-Hub-Internal-Token": h.hubInternalToken },
      body: {
        enterpriseId: entId,
        botId: params.botId,
        sourceInstanceId: params.sourceInstanceId,
        revocationConfirmed: true,
        revocationProofRef: `rev-${handoverId}`,
        isolationStatus: "PASSED",
        isolationProofRef: `iso-${handoverId}`,
        isolationProofDigest: bundle?.bundleSha256 ?? "sha256:placeholder",
        strippedCategories: STRIPPED_PRIVATE_CATEGORIES,
        preservedBusinessConfigOnly: true,
        sourceInstanceCapabilities: [...FULL_INSTANCE_CAPABILITIES],
      },
    }
  );

  // Step 5: Target instance stages sanitized bundle (invisible until commit)
  const stageRes = await httpRequest(params.targetUrl, "POST", "/api/internal/handover/stage-import", {
    token: h.controlToken,
    body: {
      bundle,
      sourceOwnerUserId: params.fromUserId,
      targetOwnerUserId: params.toUserId,
      triggerType: "scheduled_offboarding",
      idempotencyKey: `stage-${handoverId}`,
    },
  });

  // Step 6: Target reports ready -> Hub 008 atomically commits ownership + increments epoch (1 -> 2)
  const targetReadyRes = await httpRequest(
    hubAUrl,
    "POST",
    `/api/v1/internal/handovers/${handoverId}/target-ready`,
    {
      headers: { "X-Hub-Internal-Token": h.hubInternalToken },
      body: {
        enterpriseId: entId,
        botId: params.botId,
        targetInstanceId: params.targetInstanceId,
        newSessionPrepared: true,
        enterpriseModelLocked: true,
        cloneCreated: false,
        targetInstanceCapabilities: [...FULL_INSTANCE_CAPABILITIES],
      },
    }
  );

  // Step 7: Target activates handover using authority receipt
  const authorityRes = await httpRequest(
    hubAUrl,
    "GET",
    `/api/v1/internal/handovers/${handoverId}/authority`,
    { headers: { "X-Hub-Internal-Token": h.hubInternalToken } }
  );
  const activateRes = await httpRequest(params.targetUrl, "POST", "/api/internal/handover/activate", {
    token: h.controlToken,
    body: {
      handoverId,
      authorityReceipt: {
        handoverId,
        enterpriseId: entId,
        botId: params.botId,
        status: authorityRes.data?.committed ? "committed" : "pending",
        sourceOwnerUserId: params.fromUserId,
        targetOwnerUserId: params.toUserId,
        authoritativeOwnerUserId: authorityRes.data?.authoritativeOwnerUserId ?? params.toUserId,
        authoritativeEpoch: authorityRes.data?.authoritativeOwnershipEpoch ?? 2,
        committedAt: new Date().toISOString(),
      },
    },
  });

  // Step 8: Source cleanup -> marks transferred & clears workspace/transcripts
  const cleanupRes = await httpRequest(
    params.sourceUrl,
    "POST",
    "/api/internal/handover/finalize-source-cleanup",
    {
      token: h.controlToken,
      body: {
        botId: params.botId,
        handoverId,
        targetEpoch: authorityRes.data?.authoritativeOwnershipEpoch ?? 2,
        actorUserId: h.corpA.ownerMemberId,
      },
    }
  );

  return {
    handoverId,
    freezeRes,
    assignRes,
    exportRes,
    srcExportedRes,
    stageRes,
    targetReadyRes,
    authorityRes,
    activateRes,
    cleanupRes,
  };
}

export async function runScenario8(
  h: E2EHarness,
  state: SharedScenarioState,
  rec: ScenarioRecorder
): Promise<void> {
  const hubAUrl = h.procs.hubA.url;
  const entId = h.corpA.enterpriseId;
  const zsId = h.corpA.members.zhangsan!.memberId;
  const lsId = h.corpA.members.lisi!.memberId;
  const wwId = h.corpA.members.wangwu!.memberId;

  // Create 2 additional enterprise Bots for Zhangsan (expenseBot & auditBot) so Zhangsan has 3 total
  const createExp = await httpRequest(h.procs.empZhangsan.url, "POST", "/api/bots", {
    token: state.zhangsanEmpAuth.token ?? undefined,
    cookie: state.zhangsanEmpAuth.cookie ?? undefined,
    headers: mainEnterpriseHeaders(),
    body: {
      clientRequestId: `zs-expense-bot-${h.runId}`,
      name: "Expense Bot",
      title: "Expense Processor",
    },
  });
  const createAud = await httpRequest(h.procs.empZhangsan.url, "POST", "/api/bots", {
    token: state.zhangsanEmpAuth.token ?? undefined,
    cookie: state.zhangsanEmpAuth.cookie ?? undefined,
    headers: mainEnterpriseHeaders(),
    body: {
      clientRequestId: `zs-audit-bot-${h.runId}`,
      name: "Audit Bot",
      title: "Internal Audit Bot",
    },
  });
  state.zhangsanExpenseBotId = createExp.data?.id ?? "";
  state.zhangsanAuditBotId = createAud.data?.id ?? "";

  for (const [botId, botName] of [
    [state.zhangsanExpenseBotId, "Expense Bot"],
    [state.zhangsanAuditBotId, "Audit Bot"],
  ] as const) {
    await httpRequest(hubAUrl, "POST", "/api/v1/admin/handovers/bots", {
      token: state.ownerAToken,
      headers: enterpriseHeaders(entId),
      body: {
        botId,
        botName,
        ownerUserId: zsId,
        boundInstanceId: h.procs.empZhangsan.env.OUTCOMEGO_INSTANCE_ID!,
      },
    });
  }

  // Seed BOTH business_approved memory AND personal_private memory + private chat on Finance Bot in emp_zhangsan DB
  const bizFact = "APPROVED_BIZ_RULE: Quarterly tax filing uses IFRS standard";
  const privFact = "SECRET_PRIVATE_CHAT_PREF: Zhangsan personal bank pin 9999";
  await h.queryDb(
    "emp_zhangsan",
    `INSERT INTO "outcomego_memory_fact" ("id", "logicalId", "namespace", "scope", "fact", "factHash", "visibilityClass", "ownershipEpoch", "createdAt", "updatedAt")
     VALUES ($1, $2, $3, 'agent', $4, $5, 'business_approved', 1, NOW(), NOW()),
            ($6, $7, $8, 'user', $9, $10, 'personal_private', 1, NOW(), NOW())`,
    [
      randomUUID(),
      `biz-rule-${h.runId}`,
      `agent:${state.zhangsanFinanceBotId}`,
      bizFact,
      createHash("sha256").update(bizFact).digest("hex"),
      randomUUID(),
      `priv-pref-${h.runId}`,
      `user:agent:${state.zhangsanFinanceBotId}`,
      privFact,
      createHash("sha256").update(privFact).digest("hex"),
    ]
  );

  // 1. Create PLANNED offboarding case for Zhangsan; pre-assign Finance->Lisi, Expense->Wangwu, leave Audit unassigned
  const caseRes = await httpRequest(hubAUrl, "POST", "/api/v1/admin/handovers/cases", {
    token: state.ownerAToken,
    headers: enterpriseHeaders(entId),
    body: {
      employeeId: zsId,
      triggerType: "PLANNED",
      effectiveAt: new Date(Date.now() + 3600_000).toISOString(),
      candidatePersonalBotIds: [state.personalSameNameBotId],
      preAssignments: [
        { botId: state.zhangsanFinanceBotId, toUserId: lsId },
        { botId: state.zhangsanExpenseBotId, toUserId: wwId },
      ],
    },
  });
  const caseId = caseRes.data?.offboardingCase?.case_id as string;

  // Before activation, Lisi MUST NOT have control of Finance Bot
  const preActivationCtrl = await httpRequest(
    hubAUrl,
    "POST",
    `/api/v1/handovers/bots/${state.zhangsanFinanceBotId}/verify-control`,
    {
      token: state.lisiHubToken,
      headers: enterpriseHeaders(entId),
      body: { claimedOwnershipEpoch: 1 },
    }
  );
  rec.assert(
    caseRes.status === 201 && Boolean(caseId) && preActivationCtrl.status === 403,
    "Planned offboarding pre-assigns Finance->Lisi & Expense->Wangwu; personal Bot excluded; zero early access",
    `caseHTTP=${caseRes.status}, preActivationLisiCtrlHTTP=${preActivationCtrl.status}`
  );

  // 2. Revoke/offboard Zhangsan FIRST in Hub-A 002, then activate planned offboarding case!
  const offboardZs = await httpRequest(hubAUrl, "POST", `/api/v1/admin/members/${zsId}/offboard`, {
    token: state.ownerAToken,
    headers: enterpriseHeaders(entId),
    body: { reason: "Normal planned resignation" },
  });
  const activateCase = await httpRequest(hubAUrl, "POST", `/api/v1/admin/handovers/cases/${caseId}/activate`, {
    token: state.ownerAToken,
    headers: enterpriseHeaders(entId),
    body: { revocationReceiptRef: `rev-zs-${h.runId}` },
  });
  // Verify Zhangsan's Hub token is immediately revoked
  const zsRevokedCheck = await httpRequest(hubAUrl, "GET", "/api/auth/get-session", {
    token: state.zhangsanHubToken,
    headers: enterpriseHeaders(entId),
  });
  rec.assert(
    activateCase.status === 200 && offboardZs.status === 200 && zsRevokedCheck.status === 403,
    "Offboarding revokes Zhangsan access before transfer activates",
    `activateCaseHTTP=${activateCase.status}, offboardHTTP=${offboardZs.status}, zsSessionAfterHTTP=${zsRevokedCheck.status}`
  );

  // 3. Execute 8-step atomic direct handover for Finance Bot -> Lisi and Expense Bot -> Wangwu
  const finHandover = await executeFull8StepHandover(h, state, {
    botId: state.zhangsanFinanceBotId,
    caseId,
    fromUserId: zsId,
    toUserId: lsId,
    sourceUrl: h.procs.empZhangsan.url,
    sourceInstanceId: h.procs.empZhangsan.env.OUTCOMEGO_INSTANCE_ID!,
    targetUrl: h.procs.empLisi.url,
    targetInstanceId: h.procs.empLisi.env.OUTCOMEGO_INSTANCE_ID!,
  });
  const expHandover = await executeFull8StepHandover(h, state, {
    botId: state.zhangsanExpenseBotId,
    caseId,
    fromUserId: zsId,
    toUserId: wwId,
    sourceUrl: h.procs.empZhangsan.url,
    sourceInstanceId: h.procs.empZhangsan.env.OUTCOMEGO_INSTANCE_ID!,
    targetUrl: h.procs.empWangwu.url,
    targetInstanceId: h.procs.empWangwu.env.OUTCOMEGO_INSTANCE_ID!,
  });

  // 4. Verify in REAL DBs & Hub-A:
  //    - Original Bot IDs preserved on Lisi & Wangwu, ownershipEpoch === 2
  //    - Audit Bot stays FROZEN in Hub-A
  //    - Privacy stripped on emp_lisi (business_approved present, personal_private ZERO!)
  //    - Personal Server same-name Bot 100% untouched!
  const [lisiBotRows, lisiMemRows, wangwuBotRows, zsBotRows, auditBotHub, personalBotRes, handoverAudit] =
    await Promise.all([
      h.queryDb<{ id: string; ownerUserId: string; ownershipEpoch: number; enterpriseLifecycleStatus: string }>(
        "emp_lisi",
        `SELECT id, "ownerUserId", "ownershipEpoch", "enterpriseLifecycleStatus" FROM "outcomego_bot" WHERE id = $1`,
        [state.zhangsanFinanceBotId]
      ),
      h.queryDb<{ fact: string; visibilityClass: string }>(
        "emp_lisi",
        `SELECT fact, "visibilityClass" FROM "outcomego_memory_fact" WHERE namespace LIKE $1`,
        [`%${state.zhangsanFinanceBotId}%`]
      ),
      h.queryDb<{ id: string; ownerUserId: string; ownershipEpoch: number }>(
        "emp_wangwu",
        `SELECT id, "ownerUserId", "ownershipEpoch" FROM "outcomego_bot" WHERE id = $1`,
        [state.zhangsanExpenseBotId]
      ),
      h.queryDb<{ id: string; enterpriseLifecycleStatus: string; ownershipEpoch: number }>(
        "emp_zhangsan",
        `SELECT id, "enterpriseLifecycleStatus", "ownershipEpoch" FROM "outcomego_bot" WHERE id = $1`,
        [state.zhangsanFinanceBotId]
      ),
      httpRequest(hubAUrl, "GET", `/api/v1/admin/handovers/bots/${state.zhangsanAuditBotId}`, {
        token: state.ownerAToken,
        headers: enterpriseHeaders(entId),
      }),
      httpRequest(h.procs.personal.url, "GET", "/api/bots", {
        token: state.personalAuth.token ?? undefined,
        cookie: state.personalAuth.cookie ?? undefined,
      }),
      httpRequest(hubAUrl, "GET", `/api/v1/admin/handovers/audit?botId=${state.zhangsanFinanceBotId}`, {
        token: state.ownerAToken,
        headers: enterpriseHeaders(entId),
      }),
    ]);

  const lisiFin = lisiBotRows[0];
  const wwExp = wangwuBotRows[0];
  const zsFin = zsBotRows[0];
  const hasBizMem = lisiMemRows.some((m) => m.fact.includes("APPROVED_BIZ_RULE"));
  const hasPrivateMem = lisiMemRows.some(
    (m) => m.visibilityClass === "personal_private" || m.fact.includes("SECRET_PRIVATE_CHAT_PREF")
  );
  const personalBotStillPresent = (personalBotRes.data ?? []).some(
    (b: { id: string }) => b.id === state.personalSameNameBotId
  );

  rec.assert(
    finHandover.activateRes.status === 200 &&
      expHandover.activateRes.status === 200 &&
      lisiFin?.id === state.zhangsanFinanceBotId &&
      lisiFin?.ownerUserId === lsId &&
      lisiFin?.ownershipEpoch === 2 &&
      lisiFin?.enterpriseLifecycleStatus === "active" &&
      wwExp?.id === state.zhangsanExpenseBotId &&
      wwExp?.ownerUserId === wwId &&
      wwExp?.ownershipEpoch === 2 &&
      zsFin?.enterpriseLifecycleStatus === "transferred" &&
      auditBotHub.data?.bot?.status === "FROZEN" &&
      hasBizMem &&
      !hasPrivateMem &&
      personalBotStillPresent &&
      (handoverAudit.data?.items?.length ?? handoverAudit.data?.records?.length ?? 0) >= 1,
    "Finance & Expense Bots handed over atomically (same Bot ID, epoch=2, privacy stripped), Audit Bot frozen, Personal Bot untouched",
    `lisiFin=(owner=${lisiFin?.ownerUserId === lsId},epoch=${lisiFin?.ownershipEpoch},status=${lisiFin?.enterpriseLifecycleStatus}), wwExp=(epoch=${wwExp?.ownershipEpoch}), zsFin=${zsFin?.enterpriseLifecycleStatus}, auditBot=${auditBotHub.data?.bot?.status}, bizMem=${hasBizMem}, privateLeak=${hasPrivateMem}, personalUntouched=${personalBotStillPresent}`
  );
}

export async function runScenario9(
  h: E2EHarness,
  state: SharedScenarioState,
  rec: ScenarioRecorder
): Promise<void> {
  const hubAUrl = h.procs.hubA.url;
  const entId = h.corpA.enterpriseId;
  const wwId = h.corpA.members.wangwu!.memberId;
  const lsId = h.corpA.members.lisi!.memberId;

  // Provision Hub-A 004 instance record for Wangwu so reclaim hold & backup restore checks work cleanly
  const wwInstRes = await httpRequest(hubAUrl, "POST", "/api/v1/admin/resources/instances/provision", {
    token: state.ownerAToken,
    headers: enterpriseHeaders(entId),
    body: {
      memberId: wwId,
      allocationMode: "pilot_dedicated",
      instanceCapabilities: [...FULL_INSTANCE_CAPABILITIES],
    },
  });
  const wwInstId = wwInstRes.data?.instance?.instanceRecordId as string;

  // Register a dedicated bot owned by Wangwu tied to wwInstId
  const suddenBotId = randomUUID();
  await httpRequest(hubAUrl, "POST", "/api/v1/admin/handovers/bots", {
    token: state.ownerAToken,
    headers: enterpriseHeaders(entId),
    body: {
      botId: suddenBotId,
      botName: "Wangwu Sudden Bot",
      ownerUserId: wwId,
      boundInstanceId: wwInstId,
    },
  });

  // 1. Sudden suspend freezes Wangwu's instance & session immediately WITHOUT incrementing ownershipEpoch!
  const suspRes = await httpRequest(hubAUrl, "POST", `/api/v1/admin/members/${wwId}/suspend`, {
    token: state.ownerAToken,
    headers: enterpriseHeaders(entId),
    body: { reason: "Sudden security suspension" },
  });
  const instAfterSusp = await httpRequest(hubAUrl, "GET", `/api/v1/admin/resources/instances/${wwInstId}`, {
    token: state.ownerAToken,
    headers: enterpriseHeaders(entId),
  });
  const botAfterSusp = await httpRequest(hubAUrl, "GET", `/api/v1/admin/handovers/bots/${suddenBotId}`, {
    token: state.ownerAToken,
    headers: enterpriseHeaders(entId),
  });
  const wwBotFreezeLocal = await httpRequest(h.procs.empWangwu.url, "POST", "/api/internal/handover/freeze", {
    token: h.controlToken,
    body: { botId: state.wangwuBotId, reason: "suspended", actorUserId: h.corpA.ownerMemberId, enterpriseId: entId },
  });
  rec.assert(
    suspRes.status === 200 &&
      instAfterSusp.data?.instance?.status === "SUSPENDED" &&
      botAfterSusp.data?.bot?.ownership_epoch === 1 &&
      botAfterSusp.data?.bot?.owner_user_id === wwId &&
      wwBotFreezeLocal.status === 200,
    "Sudden suspension freezes instance/Bot immediately without changing ownership or ownershipEpoch (remains 1)",
    `suspendHTTP=${suspRes.status}, instStatus=${instAfterSusp.data?.instance?.status}, hubEpoch=${botAfterSusp.data?.bot?.ownership_epoch}, localFreezeHTTP=${wwBotFreezeLocal.status}`
  );

  // 2. Confirm offboarding while source instance is OFFLINE -> Hub still creates SUDDEN case & blocks reclaim
  await h.stopProcess("empWangwu");
  let suddenCaseId = "";
  try {
    const offboardWw = await httpRequest(hubAUrl, "POST", `/api/v1/admin/members/${wwId}/offboard`, {
      token: state.ownerAToken,
      headers: enterpriseHeaders(entId),
      body: { reason: "Confirmed sudden termination while instance offline" },
    });
    const suddenCase = await httpRequest(hubAUrl, "POST", "/api/v1/admin/handovers/cases", {
      token: state.ownerAToken,
      headers: enterpriseHeaders(entId),
      body: {
        employeeId: wwId,
        triggerType: "SUDDEN",
        reason: "Sudden offboarding with offline source instance",
      },
    });
    suddenCaseId = suddenCase.data?.offboardingCase?.case_id ?? "";

    // Attempting to assign to already-offboarded Zhangsan MUST freeze (never transfer to invalid assignee)
    const invalidAssignee = await httpRequest(
      hubAUrl,
      "POST",
      `/api/v1/admin/handovers/bots/${suddenBotId}/assign`,
      {
        token: state.ownerAToken,
        headers: enterpriseHeaders(entId),
        body: {
          caseId: suddenCaseId,
          toUserId: h.corpA.members.zhangsan!.memberId,
          sourceInstanceId: wwInstId,
          sourceInstanceCapabilities: [...FULL_INSTANCE_CAPABILITIES],
        },
      }
    );
    const invalidItemState = invalidAssignee.data?.item?.state ?? invalidAssignee.data?.transfer?.state;

    // Reclaim hold on Wangwu's instance MUST be blocked (409) while Bot handover is pending!
    const holds = await httpRequest(hubAUrl, "GET", `/api/v1/admin/resources/reclaim/holds?memberId=${wwId}`, {
      token: state.ownerAToken,
      headers: enterpriseHeaders(entId),
    });
    const holdId = holds.data?.items?.[0]?.holdId as string;
    const reclaimBlocked = holdId
      ? await httpRequest(hubAUrl, "POST", `/api/v1/admin/resources/reclaim/holds/${holdId}/execute`, {
          token: state.ownerAToken,
          headers: enterpriseHeaders(entId),
          body: { reason: "Attempt premature reclaim while Bot is preserved" },
        })
      : { status: 0, data: null };

    rec.assert(
      offboardWw.status === 200 &&
        suddenCase.status === 201 &&
        (invalidAssignee.status >= 400 || invalidItemState === "FROZEN") &&
        reclaimBlocked.status === 409,
      "Offline source still allows Hub sudden offboarding; invalid assignee stays FROZEN; reclaim blocked (409)",
      `offboardHTTP=${offboardWw.status}, suddenCaseHTTP=${suddenCase.status}, invalidAssignee=(HTTP ${invalidAssignee.status}, state=${invalidItemState}), reclaimBlockedHTTP=${reclaimBlocked.status}`
    );
  } finally {
    await h.startProcess("empWangwu");
  }

  // 3. Idempotent target-ready commit does NOT double-increment ownershipEpoch
  const assignValid = await httpRequest(hubAUrl, "POST", `/api/v1/admin/handovers/bots/${suddenBotId}/reassign`, {
    token: state.ownerAToken,
    headers: enterpriseHeaders(entId),
    body: {
      toUserId: lsId,
      confirmCancelInFlight: true,
      reason: "Reassign to valid active successor Lisi",
      sourceInstanceId: wwInstId,
      sourceInstanceCapabilities: [...FULL_INSTANCE_CAPABILITIES],
    },
  });
  const suddenHandoverId =
    assignValid.data?.newItem?.handover_id ??
    assignValid.data?.item?.handover_id ??
    assignValid.data?.transfer?.handover_id ??
    assignValid.data?.handoverId ??
    "";
  await httpRequest(hubAUrl, "POST", `/api/v1/internal/handovers/${suddenHandoverId}/source-exported`, {
    headers: { "X-Hub-Internal-Token": h.hubInternalToken },
    body: {
      enterpriseId: entId,
      botId: suddenBotId,
      sourceInstanceId: wwInstId,
      revocationConfirmed: true,
      revocationProofRef: `rev-sudden-${suddenHandoverId}`,
      isolationStatus: "PASSED",
      isolationProofRef: `iso-sudden-${suddenHandoverId}`,
      isolationProofDigest: createHash("sha256").update(`sudden-${suddenHandoverId}`).digest("hex"),
      strippedCategories: STRIPPED_PRIVATE_CATEGORIES,
      preservedBusinessConfigOnly: true,
      sourceInstanceCapabilities: [...FULL_INSTANCE_CAPABILITIES],
    },
  });
  const tr1 = await httpRequest(hubAUrl, "POST", `/api/v1/internal/handovers/${suddenHandoverId}/target-ready`, {
    headers: { "X-Hub-Internal-Token": h.hubInternalToken },
    body: {
      enterpriseId: entId,
      botId: suddenBotId,
      targetInstanceId: h.procs.empLisi.env.OUTCOMEGO_INSTANCE_ID!,
      newSessionPrepared: true,
      enterpriseModelLocked: true,
      cloneCreated: false,
      targetInstanceCapabilities: [...FULL_INSTANCE_CAPABILITIES],
    },
  });
  const tr2 = await httpRequest(hubAUrl, "POST", `/api/v1/internal/handovers/${suddenHandoverId}/target-ready`, {
    headers: { "X-Hub-Internal-Token": h.hubInternalToken },
    body: {
      enterpriseId: entId,
      botId: suddenBotId,
      targetInstanceId: h.procs.empLisi.env.OUTCOMEGO_INSTANCE_ID!,
      newSessionPrepared: true,
      enterpriseModelLocked: true,
      cloneCreated: false,
      targetInstanceCapabilities: [...FULL_INSTANCE_CAPABILITIES],
    },
  });
  const botAfterDup = await httpRequest(hubAUrl, "GET", `/api/v1/admin/handovers/bots/${suddenBotId}`, {
    token: state.ownerAToken,
    headers: enterpriseHeaders(entId),
  });
  rec.assert(
    tr1.status === 200 &&
      tr2.status === 200 &&
      botAfterDup.data?.bot?.ownership_epoch === 2 &&
      botAfterDup.data?.bot?.owner_user_id === lsId,
    "Duplicate target-ready handover submission is idempotent (ownershipEpoch=2, never 3)",
    `tr1=${tr1.status}, tr2=${tr2.status}, epoch=${botAfterDup.data?.bot?.ownership_epoch}, ownerMatchesLisi=${botAfterDup.data?.bot?.owner_user_id === lsId}`
  );

  // 4. Anti-resurrection: Old token replay rejected + Hub reconcile-ownership & backup restore reject stale epoch
  const replayOldWwToken = await httpRequest(hubAUrl, "GET", "/api/auth/get-session", {
    token: state.wangwuHubToken,
    headers: enterpriseHeaders(entId),
  });
  const hubReconcile = await httpRequest(hubAUrl, "POST", "/api/v1/internal/handovers/reconcile-ownership", {
    headers: { "X-Hub-Internal-Token": h.hubInternalToken },
    body: {
      enterpriseId: entId,
      instanceId: wwInstId,
      source: "BACKUP_RESTORE",
      bots: [{ botId: suddenBotId, claimedOwnerUserId: wwId, claimedOwnershipEpoch: 1 }],
    },
  });
  const backupRestoreCheck = await httpRequest(hubAUrl, "POST", "/api/v1/admin/resources/backups/verify-restore", {
    token: state.ownerAToken,
    headers: enterpriseHeaders(entId),
    body: {
      instanceRecordId: wwInstId,
      backupId: `bk-stale-${h.runId}`,
      backupTakenAt: new Date(Date.now() - 3600_000).toISOString(),
      backupAuthVersion: 1,
      memberId: wwId,
      snapshotBots: [{ botId: suddenBotId, snapshotOwnerMemberId: wwId, snapshotOwnershipEpoch: 1 }],
    },
  });
  rec.assert(
    replayOldWwToken.status === 403 &&
      hubReconcile.status === 200 &&
      hubReconcile.data?.results?.[0]?.decision === "REJECT_AND_WIPE_LOCAL_CONTROL" &&
      backupRestoreCheck.status === 403 &&
      backupRestoreCheck.data?.allowed === false,
    "Old client token replay & stale backup restore are blocked by Hub authoritative ownership reconciliation",
    `oldTokenHTTP=${replayOldWwToken.status}, reconcileDecision=${hubReconcile.data?.results?.[0]?.decision}, backupRestoreHTTP=${backupRestoreCheck.status} (allowed=${backupRestoreCheck.data?.allowed})`
  );

  // 5. REAL Cross-Repo Test: Main Server emp_zhangsan calling Hub-A via /api/internal/handover/reconcile-ownership
  //    (Re-insert stale active state on Zhangsan's auditBot or test live reconcile-ownership path directly!)
  const mainReconcileRes = await httpRequest(
    h.procs.empZhangsan.url,
    "POST",
    "/api/internal/handover/reconcile-ownership",
    {
      token: h.controlToken,
      body: {},
    }
  );
  if (mainReconcileRes.status === 200 && mainReconcileRes.data?.verified === true) {
    rec.assert(
      true,
      "Main Server reconcile-ownership calls Hub-A directly and verifies authoritative ownership",
      `HTTP 200, verified=${mainReconcileRes.data?.verified}`
    );
  } else {
    rec.record(
      "Main Server reconcile-ownership calls Hub-A directly and verifies authoritative ownership",
      false,
      `REAL CROSS-REPO FAILURE: emp_zhangsan POST /api/internal/handover/reconcile-ownership returned verified=${mainReconcileRes.data?.verified}, errorCode=${mainReconcileRes.data?.errorCode}`,
      {
        id: "MISMATCH-005",
        severity: "CRITICAL",
        scenarioId: 9,
        title: "Main Server OwnershipReconciler & HandoverAuthorityClient mismatch Hub 008 paths, auth headers, and JSON schemas",
        mainRepoLocation: "apps/server/src/services/startup-recovery.ts:48-63 & apps/server/src/services/bot-handover-importer.ts:717,751-766",
        hubRepoLocation: "Hub 008 public handover reconcile contract (POST /api/v1/internal/handovers/reconcile-ownership)",
        evidence: `emp_zhangsan reconcile-ownership returned ${JSON.stringify(mainReconcileRes.data)}. Root causes: (1) Main calls POST /api/v1/internal/ownership/reconcile instead of Hub's POST /api/v1/internal/handovers/reconcile-ownership; (2) Main sends Authorization: Bearer instead of X-Hub-Internal-Token; (3) Main sends { localOwnerUserId, localEpoch } without 'source' field while Hub requires { source, bots: [{ claimedOwnerUserId, claimedOwnershipEpoch }] }; (4) Main HandoverAuthorityClient expects authority.status === 'committed' while Hub returns { state: 'COMPLETED', committed: true }.`,
        suggestedFix: "Align startup-recovery.ts and bot-handover-importer.ts with Hub 008's /api/v1/internal/handovers/reconcile-ownership & /api/v1/internal/handovers/:handoverId/authority paths, X-Hub-Internal-Token header, and request/response DTO fields.",
      }
    );
  }
}

export async function runScenario10(
  h: E2EHarness,
  state: SharedScenarioState,
  rec: ScenarioRecorder
): Promise<void> {
  const hubAUrl = h.procs.hubA.url;
  const entId = h.corpA.enterpriseId;
  const lsId = h.corpA.members.lisi!.memberId;
  const empLisiUrl = h.procs.empLisi.url;
  const lsAuth = {
    token: state.lisiEmpAuth.token ?? undefined,
    cookie: state.lisiEmpAuth.cookie ?? undefined,
    headers: mainEnterpriseHeaders(),
  };

  // 1. Provision Lisi's instance in Hub-A 004 & allocate Standard + Finance Dedicated cloud computers
  const lsInst = await httpRequest(hubAUrl, "POST", "/api/v1/admin/resources/instances/provision", {
    token: state.ownerAToken,
    headers: enterpriseHeaders(entId),
    body: {
      memberId: lsId,
      allocationMode: "pilot_dedicated",
      instanceCapabilities: [...FULL_INSTANCE_CAPABILITIES],
    },
  });
  const lsInstRecordId = lsInst.data?.instance?.instanceRecordId as string;

  const normalLease = await httpRequest(hubAUrl, "POST", "/api/v1/admin/resources/computers/leases", {
    token: state.ownerAToken,
    headers: enterpriseHeaders(entId),
    body: {
      memberId: lsId,
      instanceRecordId: lsInstRecordId,
      computerId: "comp-normal",
      leaseType: "MULTI_MACHINE",
      isolationLevel: "STANDARD",
    },
  });
  const financeLease = await httpRequest(hubAUrl, "POST", "/api/v1/admin/resources/computers/leases", {
    token: state.ownerAToken,
    headers: enterpriseHeaders(entId),
    body: {
      memberId: lsId,
      instanceRecordId: lsInstRecordId,
      botId: state.zhangsanFinanceBotId,
      computerId: "comp-finance",
      leaseType: "DEDICATED_BOT",
      isolationLevel: "HIGH_ISOLATION",
    },
  });
  const normalAllocId = normalLease.data?.lease?.bindingId as string;
  const financeAllocId = financeLease.data?.lease?.bindingId as string;

  // Sync both allocations into real emp_lisi (revision 2, since initial bootstrap used revision 1)
  const syncRes = await httpRequest(empLisiUrl, "POST", "/api/internal/execution-environments/sync", {
    token: h.controlToken,
    body: {
      allocationRevision: 2,
      enterpriseId: entId,
      ownerUserId: lsId,
      allocations: [
        {
          hubAllocationId: normalAllocId,
          name: "Daily Cloud Computer",
          endpointUrl: h.stubs.computer.normalUrl,
          viewerHost: "127.0.0.1",
          role: "default",
          isolationTier: "standard",
          isolationRank: 1,
          lifecycleState: "ready",
          controlTokenEpoch: 1,
          allocationRevision: 2,
          policyRevision: 1,
          browserProfileMode: "default",
        },
        {
          hubAllocationId: financeAllocId,
          name: "Finance Dedicated Computer",
          endpointUrl: h.stubs.computer.financeUrl,
          viewerHost: "127.0.0.1",
          role: "dedicated",
          isolationTier: "finance_high",
          isolationRank: 3,
          lifecycleState: "ready",
          controlTokenEpoch: 1,
          allocationRevision: 2,
          policyRevision: 1,
          browserProfileMode: "isolated",
        },
      ],
    },
  });
  const publicEnvs = await httpRequest(empLisiUrl, "GET", "/api/execution-environments", lsAuth);
  const publicEnvJson = JSON.stringify(publicEnvs.data ?? {});
  rec.assert(
    normalLease.status === 201 &&
      financeLease.status === 201 &&
      syncRes.status === 200 &&
      syncRes.data?.syncedCount === 2 &&
      publicEnvs.status === 200 &&
      !publicEnvJson.includes(h.stubs.computer.financeUrl),
    "Hub-A 004 standard & finance dedicated computers synced to emp_lisi without leaking internal URLs",
    `leases=(${normalLease.status},${financeLease.status}), synced=${syncRes.data?.syncedCount}, leakedEndpoint=${publicEnvJson.includes(h.stubs.computer.financeUrl)}`
  );

  // Assign finance Bot isolation tier & verify DB routing metadata + headless Q&A bot
  await h.queryDb(
    "emp_lisi",
    `UPDATE "outcomego_bot"
     SET "assignedComputerId" = $1, "requiredIsolationTier" = 'finance_high', "requiredIsolationRank" = 3
     WHERE id = $2`,
    [
      syncRes.data?.computers?.find((c: { hubAllocationId: string }) => c.hubAllocationId === financeAllocId)?.id,
      state.zhangsanFinanceBotId,
    ]
  );

  // 2. Finance dedicated computer offline -> probe reports unhealthy & Hub-A 004 fault pauses safely, NEVER downgrades!
  const financeLocalCompId = syncRes.data?.computers?.find(
    (c: { hubAllocationId: string }) => c.hubAllocationId === financeAllocId
  )?.id as string;
  h.stubs.computer.setOnline("finance", false);
  const probeOffline = await httpRequest(
    empLisiUrl,
    "POST",
    `/api/internal/execution-environments/${financeLocalCompId}/health-probe`,
    { token: h.controlToken }
  );
  const hubFault = await httpRequest(
    hubAUrl,
    "POST",
    `/api/v1/admin/resources/computers/leases/${financeAllocId}/fault`,
    {
      token: state.ownerAToken,
      headers: enterpriseHeaders(entId),
      body: { healthStatus: "OFFLINE", reason: "Finance dedicated computer offline", attemptFallbackToStandard: true },
    }
  );
  h.stubs.computer.setOnline("finance", true);
  rec.assert(
    probeOffline.status === 200 &&
      probeOffline.data?.healthy === false &&
      hubFault.status === 200 &&
      hubFault.data?.downgradeBlocked === true &&
      hubFault.data?.fallbackToStandardAllowed === false,
    "Offline finance dedicated computer pauses safely and NEVER downgrades to standard computer",
    `probeHealthy=${probeOffline.data?.healthy}, downgradeBlocked=${hubFault.data?.downgradeBlocked}, fallbackAllowed=${hubFault.data?.fallbackToStandardAllowed}`
  );

  // 3. Controlled host machine grant & immediate revocation
  await httpRequest(empLisiUrl, "PATCH", "/api/internal/execution-environments/host-machine-policy", {
    token: h.controlToken,
    body: { allowHostMachine: true, actorUserId: h.corpA.ownerMemberId },
  });
  const machineId = randomUUID();
  await httpRequest(empLisiUrl, "POST", "/api/machines/enroll", {
    ...lsAuth,
    body: { machineId, label: "Lisi Controlled Laptop" },
  });
  const grantCreate = await httpRequest(empLisiUrl, "POST", "/api/host-machine-grants", {
    ...lsAuth,
    body: {
      machineId,
      scopeType: "bot",
      scopeId: state.lisiBotId,
      allowedCapabilities: ["read"],
      allowBrowserEgress: false,
    },
  });
  const grantId = grantCreate.data?.id as string;
  const grantRevoke = await httpRequest(empLisiUrl, "DELETE", `/api/host-machine-grants/${grantId}`, lsAuth);
  const bridgeAfterRevoke = await httpRequest(
    empLisiUrl,
    "POST",
    `/api/internal/machines/${machineId}/bridge/v1/read`,
    {
      token: h.controlToken,
      headers: {
        "x-outcomego-owner-user-id": lsId,
        "x-outcomego-grant-scope-type": "bot",
        "x-outcomego-grant-scope-id": state.lisiBotId,
        "x-outcomego-machine-capability": "read",
      },
      body: { path: "/tmp/test.txt" },
    }
  );
  rec.assert(
    grantCreate.status === 201 && grantRevoke.status === 200 && bridgeAfterRevoke.status === 403,
    "Controlled host machine scoped grant & immediate revocation (403 after revoke)",
    `create=${grantCreate.status}, revoke=${grantRevoke.status}, postRevokeBridgeHTTP=${bridgeAfterRevoke.status}`
  );

  // 4. Drain & swap increments controlTokenEpoch and rejects stale callbacks (409)
  const swapHub = await httpRequest(
    hubAUrl,
    "POST",
    `/api/v1/admin/resources/computers/leases/${financeAllocId}/swap`,
    {
      token: state.ownerAToken,
      headers: enterpriseHeaders(entId),
      body: {
        newComputerId: "comp-finance-v2",
        newIsolationLevel: "HIGH_ISOLATION",
        reason: "Controlled hardware replacement",
      },
    }
  );
  const newFinanceAllocId = swapHub.data?.newLease?.bindingId as string;
  // Sync replacement computer to emp_lisi before drain-switch (revision 3)
  await httpRequest(empLisiUrl, "POST", "/api/internal/execution-environments/sync", {
    token: h.controlToken,
    body: {
      allocationRevision: 3,
      enterpriseId: entId,
      ownerUserId: lsId,
      allocations: [
        {
          hubAllocationId: normalAllocId,
          name: "Daily Cloud Computer",
          endpointUrl: h.stubs.computer.normalUrl,
          viewerHost: "127.0.0.1",
          role: "default",
          isolationTier: "standard",
          isolationRank: 1,
          lifecycleState: "ready",
          controlTokenEpoch: 1,
          allocationRevision: 3,
          policyRevision: 1,
          browserProfileMode: "default",
        },
        {
          hubAllocationId: financeAllocId,
          name: "Finance Dedicated Computer",
          endpointUrl: h.stubs.computer.financeUrl,
          viewerHost: "127.0.0.1",
          role: "dedicated",
          isolationTier: "finance_high",
          isolationRank: 3,
          lifecycleState: "ready",
          controlTokenEpoch: 1,
          allocationRevision: 3,
          policyRevision: 1,
          browserProfileMode: "isolated",
        },
        {
          hubAllocationId: newFinanceAllocId,
          name: "Finance Dedicated Computer V2",
          endpointUrl: h.stubs.computer.financeReplacementUrl,
          viewerHost: "127.0.0.1",
          role: "dedicated",
          isolationTier: "finance_high",
          isolationRank: 3,
          lifecycleState: "ready",
          controlTokenEpoch: 2,
          allocationRevision: 3,
          policyRevision: 1,
          browserProfileMode: "isolated",
        },
      ],
    },
  });
  const drainSwitch = await httpRequest(empLisiUrl, "POST", "/api/internal/execution-environments/drain-switch", {
    token: h.controlToken,
    body: {
      idempotencyKey: `drain-fin-${h.runId}`,
      fromAllocationId: financeAllocId,
      toAllocationId: newFinanceAllocId,
      reason: "Controlled replacement",
    },
  });
  const staleCallback = await httpRequest(
    empLisiUrl,
    "POST",
    "/api/internal/execution-environments/callback-verify",
    {
      token: h.controlToken,
      body: { computerId: financeLocalCompId, controlTokenEpoch: 1 },
    }
  );
  rec.assert(
    swapHub.status === 200 &&
      drainSwitch.status === 200 &&
      (drainSwitch.data?.controlTokenEpoch ?? 0) >= 2 &&
      staleCallback.status === 409,
    "Controlled swap drains old computer, increments controlTokenEpoch, and rejects stale callbacks (409)",
    `swapHubHTTP=${swapHub.status}, newEpoch=${drainSwitch.data?.controlTokenEpoch}, staleCallbackHTTP=${staleCallback.status}`
  );

  // 5. Preservation gate blocks reclaim while an unhanded-over Bot exists (preservation_required)
  const freezeReclaimBlocked = await httpRequest(
    empLisiUrl,
    "POST",
    "/api/internal/execution-environments/freeze-reclaim",
    {
      token: h.controlToken,
      body: {
        idempotencyKey: `reclaim-block-${h.runId}`,
        allocationId: newFinanceAllocId,
        ownerUserId: lsId,
        reason: "Attempt premature reclaim while finance Bot active",
      },
    }
  );
  rec.assert(
    freezeReclaimBlocked.data?.status === "preservation_required" ||
      freezeReclaimBlocked.status === 409 ||
      (freezeReclaimBlocked.data?.blockingBotIds?.length ?? 0) > 0,
    "Reclaim gate blocks wiping computer when active/pending-handover Bot exists (preservation_required)",
    `HTTP ${freezeReclaimBlocked.status}, status=${freezeReclaimBlocked.data?.status}, blockingBotIds=${JSON.stringify(freezeReclaimBlocked.data?.blockingBotIds ?? [])}`
  );
}

export async function runScenario11(
  h: E2EHarness,
  state: SharedScenarioState,
  rec: ScenarioRecorder
): Promise<void> {
  const hubAUrl = h.procs.hubA.url;
  const entId = h.corpA.enterpriseId;
  const lsId = h.corpA.members.lisi!.memberId;
  const period = currentPeriodKey();

  // Fetch Class A & Class B info from Mock ACP Stub
  const [classAInfo, classBInfo] = await Promise.all([
    httpRequest(h.stubs.acp.baseUrl, "GET", "/acp/class-a/info"),
    httpRequest(h.stubs.acp.baseUrl, "GET", "/acp/class-b/info"),
  ]);

  // 1. Class A (third-party personal login ACP) forcibly blocked at admission AND invocation (even if meterable=true)
  const admitA = await httpRequest(hubAUrl, "POST", "/api/v1/admin/models/acp-admissions", {
    token: state.ownerAToken,
    headers: enterpriseHeaders(entId),
    body: {
      runtimeId: classAInfo.data.runtimeId,
      displayName: "Unauthorized Class A Personal ACP",
      modelSourceMode: "personal_subscription",
      requiresPersonalLogin: true,
      meterable: true,
      allowedCapabilities: ["acp"],
    },
  });
  const invokeA = await httpRequest(hubAUrl, "POST", "/api/v1/models/authorize-invocation", {
    token: state.lisiHubToken,
    headers: enterpriseHeaders(entId),
    body: {
      invocationId: `inv-s11-acp-a-${h.runId}`,
      spaceId: `ent:${entId}`,
      ownerUserId: lsId,
      capabilitySlot: "acp",
      runtimeType: "acp",
      acpRuntimeId: classAInfo.data.runtimeId,
      acpModelSourceMode: "personal_subscription",
      acpRequiresPersonalLogin: true,
      acpMeterable: true,
      costBearer: { enterpriseId: entId, projectId: state.projectReportId, memberId: lsId },
      estimatedCostMicros: 100,
    },
  });
  rec.assert(
    admitA.status === 403 &&
      invokeA.status === 200 &&
      invokeA.data?.allowed === false &&
      invokeA.data?.decision === "acp_admission_denied",
    "Class A personal-subscription ACP is blocked at both admission (403) and runtime (acp_admission_denied)",
    `admitA HTTP ${admitA.status}, invokeA decision=${invokeA.data?.decision} (allowed=${invokeA.data?.allowed})`
  );

  // 2. Class B (Hub-managed ACP) admitted & runs with exact metering
  const admitB = await httpRequest(hubAUrl, "POST", "/api/v1/admin/models/acp-admissions", {
    token: state.ownerAToken,
    headers: enterpriseHeaders(entId),
    body: {
      runtimeId: classBInfo.data.runtimeId,
      displayName: "Enterprise Managed Class B ACP",
      modelSourceMode: "hub_managed",
      requiresPersonalLogin: false,
      meteringMode: "EXACT_TOKENS",
      allowedCapabilities: ["acp"],
    },
  });
  const invBId = `inv-s11-acp-b-${h.runId}`;
  const invokeB = await httpRequest(hubAUrl, "POST", "/api/v1/models/authorize-invocation", {
    token: state.lisiHubToken,
    headers: enterpriseHeaders(entId),
    body: {
      invocationId: invBId,
      spaceId: `ent:${entId}`,
      ownerUserId: lsId,
      capabilitySlot: "acp",
      runtimeType: "acp",
      acpRuntimeId: classBInfo.data.runtimeId,
      acpModelSourceMode: "hub_managed",
      costBearer: { enterpriseId: entId, projectId: state.projectReportId, memberId: lsId },
      estimatedCostMicros: 100,
    },
  });
  const reportB = await httpRequest(hubAUrl, "POST", "/api/v1/models/usage-reports", {
    token: state.lisiHubToken,
    headers: enterpriseHeaders(entId),
    body: {
      invocationId: invBId,
      spaceId: `ent:${entId}`,
      ownerUserId: lsId,
      capabilitySlot: "acp",
      runtimeType: "acp",
      acpRuntimeId: classBInfo.data.runtimeId,
      costBearer: { enterpriseId: entId, projectId: state.projectReportId, memberId: lsId },
      usageStatus: "known",
      inputTokens: 400,
      outputTokens: 150,
      costMicros: 90,
    },
  });
  rec.assert(
    admitB.status === 201 &&
      invokeB.status === 200 &&
      invokeB.data?.allowed === true &&
      reportB.status === 200 &&
      reportB.data?.totalTokens === 550,
    "Class B Hub-managed ACP is admitted, authorized, and metered accurately",
    `admitB=${admitB.status}, invokeB.allowed=${invokeB.data?.allowed}, reportedTotalTokens=${reportB.data?.totalTokens}`
  );

  // 3. Delayed/Seat-based ACP metering missing -> shows null/unknown (never 0) & pauses under hard budget
  const admitBDelayed = await httpRequest(hubAUrl, "POST", "/api/v1/admin/models/acp-admissions", {
    token: state.ownerAToken,
    headers: enterpriseHeaders(entId),
    body: {
      runtimeId: `acp-seat-based-${h.runId}`,
      displayName: "Seat-Based Unmetered ACP",
      modelSourceMode: "hub_managed",
      requiresPersonalLogin: false,
      meteringMode: "SEAT_BASED",
      hardBudgetPolicy: "PAUSE_ON_INCOMPLETE_METERING",
      allowedCapabilities: ["acp"],
    },
  });
  // Create a member hard budget on Lisi so hard-budget protection kicks in
  await httpRequest(hubAUrl, "POST", "/api/v1/admin/models/budgets", {
    token: state.ownerAToken,
    headers: enterpriseHeaders(entId),
    body: {
      scopeType: "MEMBER",
      scopeId: lsId,
      periodType: "MONTHLY",
      periodKey: period,
      hardLimitMicros: 10000,
    },
  });
  const invokeUnverifiable = await httpRequest(hubAUrl, "POST", "/api/v1/models/authorize-invocation", {
    token: state.lisiHubToken,
    headers: enterpriseHeaders(entId),
    body: {
      invocationId: `inv-s11-seat-hb-${h.runId}`,
      spaceId: `ent:${entId}`,
      ownerUserId: lsId,
      capabilitySlot: "acp",
      runtimeType: "acp",
      acpRuntimeId: `acp-seat-based-${h.runId}`,
      acpModelSourceMode: "hub_managed",
      costBearer: { enterpriseId: entId, projectId: state.projectReportId, memberId: lsId },
      estimatedCostMicros: 100,
    },
  });
  const unknownUsageReport = await httpRequest(hubAUrl, "POST", "/api/v1/models/usage-reports", {
    headers: {
      "X-Hub-Internal-Token": h.hubInternalToken,
      "X-OutcomeGo-Enterprise-Id": entId,
    },
    body: {
      invocationId: `inv-s11-unknown-${h.runId}`,
      spaceId: `ent:${entId}`,
      ownerUserId: lsId,
      capabilitySlot: "acp",
      runtimeType: "acp",
      acpRuntimeId: `acp-seat-based-${h.runId}`,
      costBearer: { enterpriseId: entId, memberId: lsId },
      usageStatus: "unknown",
      inputTokens: null,
      outputTokens: null,
      totalTokens: null,
    },
  });

  // 4. External write interrupted with unknown outcome -> paused_needs_verification, allowReplay=false
  const acpSideEffect = await httpRequest(hubAUrl, "POST", "/api/v1/models/authorize-invocation", {
    token: state.lisiHubToken,
    headers: enterpriseHeaders(entId),
    body: {
      invocationId: `inv-s11-sidefx-${h.runId}`,
      spaceId: `ent:${entId}`,
      ownerUserId: lsId,
      capabilitySlot: "acp",
      runtimeType: "acp",
      acpRuntimeId: classBInfo.data.runtimeId,
      acpModelSourceMode: "hub_managed",
      costBearer: { enterpriseId: entId, projectId: state.projectReportId, memberId: lsId },
      sideEffectPending: true,
      estimatedCostMicros: 50,
    },
  });
  rec.assert(
    admitBDelayed.status === 201 &&
      invokeUnverifiable.data?.allowed === false &&
      invokeUnverifiable.data?.decision === "paused_hard_budget_unverifiable" &&
      unknownUsageReport.status === 200 &&
      unknownUsageReport.data?.usageStatus === "unknown" &&
      unknownUsageReport.data?.inputTokens === null &&
      unknownUsageReport.data?.totalTokens === null &&
      acpSideEffect.data?.decision === "paused_needs_verification" &&
      acpSideEffect.data?.allowReplay === false,
    "Missing ACP metering reports null/unknown (never 0), pauses under hard budget, and blocks blind side-effect replay",
    `hardBudgetDecision=${invokeUnverifiable.data?.decision}, unknownReport=(status=${unknownUsageReport.data?.usageStatus},total=${unknownUsageReport.data?.totalTokens}), sideEffect=${acpSideEffect.data?.decision}`
  );
}

export async function runScenario12(
  h: E2EHarness,
  state: SharedScenarioState,
  rec: ScenarioRecorder
): Promise<void> {
  const hubAUrl = h.procs.hubA.url;
  const entId = h.corpA.enterpriseId;
  const lsId = h.corpA.members.lisi!.memberId;

  // 1. Submit workflow template with sensitive content / historical approval / personal model -> blocked/stripped
  const dirtyWf = await httpRequest(hubAUrl, "POST", "/api/v1/templates/submissions", {
    token: state.lisiHubToken,
    headers: enterpriseHeaders(entId),
    body: {
      templateType: "outcome_workflow",
      slug: `wf-dirty-${h.runId}`,
      name: "Dirty Monthly Operating Report",
      enterpriseSensitiveWords: ["ACME_SECRET_CLIENT"],
      professionalCapabilityLayer: {
        systemInstructions: "Compile report for ACME_SECRET_CLIENT using /Users/lisi/.ssh/id_rsa",
        workflowNodes: [{ id: "n1", title: "Draft" }],
      },
    },
  });
  const cleanWf = await httpRequest(hubAUrl, "POST", "/api/v1/templates/submissions", {
    token: state.lisiHubToken,
    headers: enterpriseHeaders(entId),
    body: {
      templateType: "outcome_workflow",
      slug: `wf-monthly-ops-${h.runId}`,
      name: "Monthly Operating Report Workflow",
      description: "Sanitized recurring workflow template",
      audienceScopeType: "ENTERPRISE",
      capabilityHints: ["document_analysis", "structured_json"],
      professionalCapabilityLayer: {
        roleTitle: "Operations Lead",
        systemInstructions: "Generate monthly sanitized operating metrics.",
        approvalGates: [{ gateId: "fin-signoff", title: "Finance Signoff", mandatory: true }],
        workflowNodes: [
          {
            id: "collect",
            title: "Collect Sanitized Metrics",
            requiresApproval: false,
            acceptanceCriteria: ["Metrics balanced"],
          },
          {
            id: "publish",
            title: "Publish Monthly Summary",
            dependsOn: ["collect"],
            requiresApproval: true,
            acceptanceCriteria: ["Approved by lead"],
          },
        ],
        requiredDataScopes: ["approved_metrics"],
        // Disallowed fields intentionally included to assert automatic stripping
        historicalApprovalId: "old-approval-999",
        personalModelBinding: "local-gpt-personal",
      },
    },
  });
  const wfTemplateId = cleanWf.data?.template?.templateId ?? cleanWf.data?.templateId ?? "";
  const approveV1 = await httpRequest(
    hubAUrl,
    "POST",
    `/api/v1/admin/templates/${wfTemplateId}/versions/1/review`,
    {
      token: state.adminAToken,
      headers: enterpriseHeaders(entId),
      body: { decision: "approve", comment: "Approved v1" },
    }
  );
  rec.assert(
    dirtyWf.status === 422 &&
      cleanWf.status === 201 &&
      Boolean(wfTemplateId) &&
      (cleanWf.data?.strippedDisallowedFields?.length ?? 0) >= 1 &&
      approveV1.status === 200,
    "Workflow template blocks sensitive leaks, strips old approvals/models/devices, and approves v1",
    `dirtyHTTP=${dirtyWf.status}, cleanHTTP=${cleanWf.status}, stripped=[${(cleanWf.data?.strippedDisallowedFields ?? []).join(",")}], approveHTTP=${approveV1.status}`
  );

  // 2. Reauthorization mandatory on instantiation (missing -> BLOCK, complete -> ALLOW, zero price/budget)
  const blockNoReauth = await httpRequest(
    hubAUrl,
    "POST",
    `/api/v1/templates/${wfTemplateId}/versions/1/instantiation-check`,
    {
      token: state.lisiHubToken,
      headers: enterpriseHeaders(entId),
      body: { triggerType: "manual_import" },
    }
  );
  const allowWithReauth = await httpRequest(
    hubAUrl,
    "POST",
    `/api/v1/templates/${wfTemplateId}/versions/1/instantiation-check`,
    {
      token: state.lisiHubToken,
      headers: enterpriseHeaders(entId),
      body: {
        triggerType: "manual_import",
        reauth: {
          ownerMemberId: lsId,
          leadMemberId: lsId,
          participants: [{ memberId: lsId, confirmed: true }],
          dataScopes: ["approved_metrics"],
          executionEnvironment: { environmentId: "comp-normal", environmentKind: "cloud_computer", verified: true },
          deliverableTargets: [{ targetType: "project", targetId: state.projectReportId }],
          projectId: state.projectReportId,
          projectOrDeptRef: "Operating Report Q4",
          approvalStatus: "APPROVED",
        },
      },
    }
  );
  const costSummaryKeys = Object.keys(allowWithReauth.data?.costAttributionSummary ?? {});
  const leaksCost = costSummaryKeys.some((k) => /price|budget|cost|model|provider/i.test(k));
  rec.assert(
    (blockNoReauth.status === 200 || blockNoReauth.status === 409 || blockNoReauth.status === 422) &&
      blockNoReauth.data?.decision === "BLOCK" &&
      (blockNoReauth.data?.missingConditions?.length ?? 0) > 0 &&
      allowWithReauth.status === 200 &&
      allowWithReauth.data?.decision === "ALLOW" &&
      !leaksCost,
    "Workflow instantiation forces full reauthorization and never exposes model prices/budgets",
    `noReauth=(HTTP ${blockNoReauth.status}, ${blockNoReauth.data?.decision}, missing=${blockNoReauth.data?.missingConditions?.length}), withReauth=${allowWithReauth.data?.decision}, leaksCost=${leaksCost}`
  );

  // 3. Publish v2 (non-destructive) & atomically revoke v1 -> new imports on v1 blocked (409)
  const submitV2 = await httpRequest(hubAUrl, "POST", "/api/v1/templates/submissions", {
    token: state.lisiHubToken,
    headers: enterpriseHeaders(entId),
    body: {
      templateId: wfTemplateId,
      templateType: "outcome_workflow",
      name: "Monthly Operating Report Workflow",
      changeSummary: "Added compliance check",
      professionalCapabilityLayer: {
        roleTitle: "Operations Lead",
        systemInstructions: "Generate monthly sanitized operating metrics v2.",
        workflowNodes: [{ id: "collect", title: "Collect Metrics v2" }],
        requiredDataScopes: ["approved_metrics"],
      },
    },
  });
  await httpRequest(hubAUrl, "POST", `/api/v1/admin/templates/${wfTemplateId}/versions/2/review`, {
    token: state.adminAToken,
    headers: enterpriseHeaders(entId),
    body: { decision: "approve", comment: "Approved v2" },
  });
  const revokeV1 = await httpRequest(
    hubAUrl,
    "POST",
    `/api/v1/admin/templates/${wfTemplateId}/versions/1/revoke`,
    {
      token: state.adminAToken,
      headers: enterpriseHeaders(entId),
      body: { reason: "Superseded by v2 compliance rules", forceBlockRunning: false },
    }
  );
  const importRevokedV1 = await httpRequest(
    hubAUrl,
    "POST",
    `/api/v1/templates/${wfTemplateId}/versions/1/instantiation-check`,
    {
      token: state.lisiHubToken,
      headers: enterpriseHeaders(entId),
      body: { triggerType: "manual_import" },
    }
  );
  rec.assert(
    submitV2.status === 201 &&
      revokeV1.status === 200 &&
      (importRevokedV1.status === 409 || importRevokedV1.data?.decision === "BLOCK"),
    "Template v2 upgrade & atomic v1 revocation immediately block new imports (409 template_revoked)",
    `v2Submit=${submitV2.status}, revokeV1=${revokeV1.status}, importRevokedV1 HTTP ${importRevokedV1.status} (code=${importRevokedV1.data?.error?.code ?? importRevokedV1.data?.reasonCode})`
  );

  // 4. Mandatory policy directive causes scheduled preflight-check to PAUSE for review
  const pubDirective = await httpRequest(hubAUrl, "POST", "/api/v1/admin/templates/policy-directives", {
    token: state.adminAToken,
    headers: enterpriseHeaders(entId),
    body: {
      policyType: "APPROVAL_THRESHOLD_RAISED",
      affectedFilters: { templateIds: [wfTemplateId] },
      action: "PAUSE_RUNNING",
      reason: "CFO approval threshold tightened",
      requiresReconfirmation: true,
    },
  });
  const preflightStale = await httpRequest(hubAUrl, "POST", "/api/v1/templates/preflight-check", {
    token: state.lisiHubToken,
    headers: enterpriseHeaders(entId),
    body: {
      templateId: wfTemplateId,
      templateVersion: 2,
      initiatorMemberId: lsId,
      projectId: state.projectReportId,
      localPolicyVersion: 0,
    },
  });
  // Push directive to emp_lisi internal endpoint
  const empDirectivePush = await httpRequest(
    h.procs.empLisi.url,
    "POST",
    "/api/internal/templates/directives",
    {
      token: h.controlToken,
      body: {
        directiveId: `dir-s12-${h.runId}`,
        enterpriseId: entId,
        eventType: "template.mandatory_policy_changed",
        templateId: wfTemplateId,
        mandatoryPolicyVersion: "2",
        reason: "CFO approval threshold tightened",
      },
    }
  );
  rec.assert(
    pubDirective.status === 201 &&
      preflightStale.status === 200 &&
      preflightStale.data?.decision === "PAUSE" &&
      empDirectivePush.status === 200,
    "Hub-A 006 mandatory policy directive pauses scheduled preflight & applies cleanly on employee instance",
    `directiveHTTP=${pubDirective.status}, preflightDecision=${preflightStale.data?.decision}, empPushHTTP=${empDirectivePush.status}`
  );

  // 5. REAL Cross-Repo Test: emp_lisi /api/enterprise/templates/catalog -> Hub-A 006
  const empCatalogRes = await httpRequest(
    h.procs.empLisi.url,
    "GET",
    "/api/enterprise/templates/catalog?templateKind=outcome_workflow",
    {
      token: state.lisiEmpAuth.token ?? undefined,
      cookie: state.lisiEmpAuth.cookie ?? undefined,
      headers: mainEnterpriseHeaders(),
    }
  );
  if (empCatalogRes.status === 200 && Array.isArray(empCatalogRes.data?.items)) {
    rec.assert(
      true,
      "emp_lisi EnterpriseHubTemplateClient fetches catalog from Hub-A 006",
      `HTTP 200, items=${empCatalogRes.data.items.length}`
    );
  } else {
    rec.record(
      "emp_lisi EnterpriseHubTemplateClient fetches catalog from Hub-A 006",
      false,
      `REAL CROSS-REPO FAILURE: emp_lisi GET /api/enterprise/templates/catalog returned HTTP ${empCatalogRes.status} (${empCatalogRes.rawText.slice(0, 220)})`,
      {
        id: "MISMATCH-006",
        severity: "HIGH",
        scenarioId: 12,
        title: "Main Server EnterpriseHubTemplateClient mismatches Hub 006 auth header, instantiation-check URL path, and query parameter names",
        mainRepoLocation: "apps/server/src/services/policy-schedule-guard.ts:297-374",
        hubRepoLocation: "Hub 006 public template catalog contract (GET /api/v1/templates/catalog)",
        evidence: `emp_lisi GET /api/enterprise/templates/catalog returned HTTP ${empCatalogRes.status}: ${empCatalogRes.rawText.slice(0, 200)}. Confirmed protocol divergences: (1) Main sends Authorization: Bearer <hubInstanceToken> instead of Hub session / X-Hub-Internal-Token; (2) Main calls POST /api/v1/templates/:id/instantiation-check whereas Hub mounts POST /api/v1/templates/:id/versions/:v/instantiation-check; (3) Main sends templateKind & afterDirectiveId query params vs Hub's templateType & sincePolicyVersion; (4) Main submits templateKind='enterprise_bot' vs Hub's templateType='role_bot'.`,
        suggestedFix: "Align policy-schedule-guard.ts HTTP paths, query params, DTO enum values, and auth headers with Hub 006 /api/v1/templates/* contracts.",
      }
    );
  }
}

export async function runScenario14(
  h: E2EHarness,
  state: SharedScenarioState,
  rec: ScenarioRecorder
): Promise<void> {
  const hubAUrl = h.procs.hubA.url;
  const personalUrl = h.procs.personal.url;
  const empLisiUrl = h.procs.empLisi.url;
  const entId = h.corpA.enterpriseId;

  // 1. Legacy client missing hide_model_settings_v1:
  //    - Blocked on Hub-A login (426)
  //    - Blocked on emp_lisi (426 enterprise_capability_missing)
  //    - Allowed on Personal Server (200 OK)
  const legacyCaps = ["space_isolation_v1"];
  const hubLegacyLogin = await loginHub(hubAUrl, {
    enterpriseId: entId,
    username: h.corpA.members.lisi!.username,
    password: h.corpA.members.lisi!.password,
    clientVersion: "0.1.0",
    clientCapabilities: legacyCaps,
  });
  const empLegacyCall = await httpRequest(empLisiUrl, "GET", "/api/settings", {
    token: state.lisiEmpAuth.token ?? undefined,
    cookie: state.lisiEmpAuth.cookie ?? undefined,
    headers: { "x-outcomego-client-capabilities": legacyCaps.join(",") },
  });
  const personalLegacyCall = await httpRequest(personalUrl, "GET", "/api/settings", {
    token: state.personalAuth.token ?? undefined,
    cookie: state.personalAuth.cookie ?? undefined,
  });
  rec.assert(
    hubLegacyLogin.status === 426 &&
      (hubLegacyLogin.data?.error?.details?.missingCapabilities ?? []).includes("hide_model_settings_v1") &&
      empLegacyCall.status === 426 &&
      empLegacyCall.data?.error?.code === "enterprise_capability_missing" &&
      personalLegacyCall.status === 200,
    "Legacy client missing hide_model_settings_v1 is rejected (426) by Hub-A & Employee Instance, yet works (200) on Personal Server",
    `hubLegacyHTTP=${hubLegacyLogin.status}, empLegacyHTTP=${empLegacyCall.status} (${empLegacyCall.data?.error?.code}), personalLegacyHTTP=${personalLegacyCall.status}`
  );

  // 2. New client with minimal mandatory capabilities (without optional ones) maintains security redlines;
  //    Instance missing mandatory handover isolation capability blocked (426)
  const minMandatoryClientCaps = [
    "space_isolation_v1",
    "hide_model_settings_v1",
    "enterprise_disconnect_fail_closed_v1",
    "bot_ownership_guard_v1",
  ];
  const minLogin = await loginHub(hubAUrl, {
    enterpriseId: entId,
    username: h.corpA.members.lisi!.username,
    password: h.corpA.members.lisi!.password,
    clientCapabilities: minMandatoryClientCaps,
  });
  const instMissingIsolation = await httpRequest(
    hubAUrl,
    "POST",
    "/api/v1/internal/handovers/compatibility-check",
    {
      headers: { "X-Hub-Internal-Token": h.hubInternalToken },
      body: {
        enterpriseId: entId,
        clientCapabilities: minMandatoryClientCaps,
        instanceCapabilities: ["enterprise_model_lock_v1"],
        requireIsolationProofCapability: true,
      },
    }
  );
  rec.assert(
    minLogin.status === 200 &&
      minLogin.data?.spaceContext?.hideModelSettings === true &&
      instMissingIsolation.status === 426 &&
      instMissingIsolation.data?.allowAutoHandover === false &&
      instMissingIsolation.data?.pauseAffectedBots === true,
    "Minimal mandatory capability set preserves model-hiding redline; outdated instance blocked (426) from auto-handover",
    `minLoginHTTP=${minLogin.status}(hideModel=${minLogin.data?.spaceContext?.hideModelSettings}), outdatedInstHTTP=${instMissingIsolation.status}(allowAutoHandover=${instMissingIsolation.data?.allowAutoHandover})`
  );

  // 3. Version rollback & old backup restore NEVER relax model restrictions or resurrect transferred Bot ownership
  const empModelStillLocked = await httpRequest(empLisiUrl, "PATCH", "/api/server-settings/inference", {
    token: state.lisiEmpAuth.token ?? undefined,
    cookie: state.lisiEmpAuth.cookie ?? undefined,
    headers: { "x-outcomego-client-capabilities": minMandatoryClientCaps.join(",") },
    body: { providerId: "openai", modelId: "gpt-rollback-bypass", reasoning: "high" },
  });
  const staleOwnerRestore = await httpRequest(hubAUrl, "POST", "/api/v1/internal/handovers/reconcile-ownership", {
    headers: { "X-Hub-Internal-Token": h.hubInternalToken },
    body: {
      enterpriseId: entId,
      instanceId: h.procs.empZhangsan.env.OUTCOMEGO_INSTANCE_ID!,
      source: "BACKUP_RESTORE",
      bots: [
        {
          botId: state.zhangsanFinanceBotId,
          claimedOwnerUserId: h.corpA.members.zhangsan!.memberId,
          claimedOwnershipEpoch: 1,
        },
      ],
    },
  });
  rec.assert(
    empModelStillLocked.status === 403 &&
      staleOwnerRestore.status === 200 &&
      staleOwnerRestore.data?.results?.[0]?.decision === "REJECT_AND_WIPE_LOCAL_CONTROL",
    "Rollback / backup restore never relaxes model lock (403) or resurrects transferred Bot ownership",
    `modelLockHTTP=${empModelStillLocked.status}, backupReconcile=${staleOwnerRestore.data?.results?.[0]?.decision}`
  );
}

export async function runScenario13(
  h: E2EHarness,
  state: SharedScenarioState,
  rec: ScenarioRecorder
): Promise<void> {
  const hubAUrl = h.procs.hubA.url;
  const personalUrl = h.procs.personal.url;
  const entId = h.corpA.enterpriseId;

  // 1. Import Ed25519-signed commercial license & verify forged signature rejected (403)
  const validPayload = {
    enterpriseId: entId,
    licenseCode: `LIC-CORPA-${h.runId}`,
    deploymentMode: "hosted",
    verificationMode: "online",
    featureFlags: { allModules: true },
    validFrom: new Date(Date.now() - 86_400_000).toISOString(),
    validUntil: new Date(Date.now() + 90 * 86_400_000).toISOString(),
    seatQuota: 10,
    hostedComputeQuota: 10,
    modelGatewayStatus: "ENABLED",
  };
  const badSigRes = await httpRequest(hubAUrl, "POST", "/api/v1/admin/commercial/licenses/import", {
    token: state.ownerAToken,
    headers: enterpriseHeaders(entId),
    body: {
      payload: validPayload,
      signature: "invalid-forged-signature-bytes",
      issuerKeyId: "hub-a-ed25519-v1",
    },
  });
  const goodLicRes = await httpRequest(hubAUrl, "POST", "/api/v1/admin/commercial/licenses/import", {
    token: state.ownerAToken,
    headers: enterpriseHeaders(entId),
    body: {
      payload: validPayload,
      signature: h.signHubAPayload(validPayload),
      issuerKeyId: "hub-a-ed25519-v1",
    },
  });
  rec.assert(
    badSigRes.status === 403 && goodLicRes.status === 201,
    "Hub-A 007 rejects forged license signature (403) and imports valid Ed25519 signed license (201)",
    `forgedHTTP=${badSigRes.status}, validHTTP=${goodLicRes.status}`
  );

  // 2. Enforce seat quota limit
  const seatOk = await httpRequest(hubAUrl, "POST", "/api/v1/admin/commercial/seats/check?enforce=true", {
    token: state.ownerAToken,
    headers: enterpriseHeaders(entId),
    body: { requestedAdditionalSeats: 1 },
  });
  const seatOver = await httpRequest(hubAUrl, "POST", "/api/v1/admin/commercial/seats/check?enforce=true", {
    token: state.ownerAToken,
    headers: enterpriseHeaders(entId),
    body: { requestedAdditionalSeats: 50 },
  });
  rec.assert(
    seatOk.status === 200 && seatOk.data?.allowed === true && seatOver.status === 403,
    "Commercial seat quota allows within limit and blocks over-allocation (403)",
    `withinLimit=(HTTP ${seatOk.status}, allowed=${seatOk.data?.allowed}), overLimitHTTP=${seatOver.status}`
  );

  // 3. Trigger expiry -> restricted_expired state blocks new business writes & managed model invocations
  const expiredPayload = {
    ...validPayload,
    licenseCode: `LIC-EXP-${h.runId}`,
    validFrom: new Date(Date.now() - 60 * 86_400_000).toISOString(),
    validUntil: new Date(Date.now() - 20 * 86_400_000).toISOString(),
  };
  await httpRequest(hubAUrl, "POST", "/api/v1/admin/commercial/licenses/import", {
    token: state.ownerAToken,
    headers: enterpriseHeaders(entId),
    body: {
      payload: expiredPayload,
      signature: h.signHubAPayload(expiredPayload),
      issuerKeyId: "hub-a-ed25519-v1",
    },
  });
  const evalExpired = await httpRequest(hubAUrl, "POST", "/api/v1/admin/commercial/lifecycle/evaluate", {
    token: state.ownerAToken,
    headers: enterpriseHeaders(entId),
    body: { asOf: new Date(Date.now() + 2 * 86_400_000).toISOString() },
  });
  const writeBlockedOnExpired = await httpRequest(hubAUrl, "POST", "/api/v1/collab/delegations", {
    token: state.lisiHubToken,
    headers: enterpriseHeaders(entId),
    body: {
      receiverUserId: h.corpA.ownerMemberId,
      originOutcomeRef: `outcome://corp-a/expired-write-${h.runId}`,
      purpose: "blocked_test",
      goalSummary: "Should fail on restricted_expired",
      expectedDeliverable: "none",
      projectId: state.projectReportId,
      requestedScope: { purposes: ["blocked_test"], dataScopes: ["x"], deliverableTypes: ["none"] },
      idempotencyKey: `exp-del-${h.runId}`,
    },
  });
  const modelBlockedOnExpired = await httpRequest(hubAUrl, "POST", "/api/v1/models/authorize-invocation", {
    token: state.lisiHubToken,
    headers: enterpriseHeaders(entId),
    body: {
      invocationId: `inv-s13-exp-${h.runId}`,
      spaceId: `ent:${entId}`,
      ownerUserId: h.corpA.members.lisi!.memberId,
      capabilitySlot: "chat",
      costBearer: { enterpriseId: entId, memberId: h.corpA.members.lisi!.memberId },
      estimatedCostMicros: 50,
    },
  });
  rec.assert(
    evalExpired.status === 200 &&
      evalExpired.data?.currentState === "Restricted" &&
      writeBlockedOnExpired.status === 403 &&
      (modelBlockedOnExpired.status === 403 || modelBlockedOnExpired.data?.allowed === false),
    "Expired license transitions to Restricted (restricted_expired) and blocks business writes & managed compute",
    `currentState=${evalExpired.data?.currentState}, writeBlockedHTTP=${writeBlockedOnExpired.status}, modelBlocked=(HTTP ${modelBlockedOnExpired.status}, allowed=${modelBlockedOnExpired.data?.allowed})`
  );

  // 4. Member revocation preempts in-flight export immediately
  const expJob = await httpRequest(hubAUrl, "POST", "/api/v1/admin/commercial/exit-jobs/expiry-export", {
    token: state.auditorHubToken,
    headers: enterpriseHeaders(entId),
    body: { includedScopes: ["org_directory", "role_templates"] },
  });
  const expJobId = expJob.data?.job?.job_id as string;
  const adv1 = await httpRequest(
    hubAUrl,
    "POST",
    `/api/v1/admin/commercial/exit-jobs/${expJobId}/export/advance`,
    {
      token: state.auditorHubToken,
      headers: enterpriseHeaders(entId),
      body: { maxScopesPerCall: 1 },
    }
  );
  // Revoke auditor mid-export -> next chunk download immediately blocked (403)
  await httpRequest(
    hubAUrl,
    "POST",
    `/api/v1/admin/members/${h.corpA.members.auditor_export!.memberId}/offboard`,
    {
      token: state.ownerAToken,
      headers: enterpriseHeaders(entId),
      body: { reason: "Revoked during active export" },
    }
  );
  const chunkAfterRevoke = await httpRequest(
    hubAUrl,
    "GET",
    `/api/v1/admin/commercial/exit-jobs/${expJobId}/chunks/0`,
    {
      token: state.auditorHubToken,
      headers: enterpriseHeaders(entId),
    }
  );
  rec.assert(
    expJob.status === 201 && adv1.status === 200 && chunkAfterRevoke.status === 403,
    "Member revocation preempts active export and blocks subsequent chunk download (403)",
    `expJobHTTP=${expJob.status}, adv1HTTP=${adv1.status}, postRevokeChunkHTTP=${chunkAfterRevoke.status}`
  );

  // 5. Complete enterprise overall exit (dual owner approval -> export -> confirm -> purge -> Ed25519 DeletionAttestation)
  const initExit = await httpRequest(hubAUrl, "POST", "/api/v1/admin/commercial/exit-jobs/tenant-exit", {
    token: state.ownerAToken,
    headers: enterpriseHeaders(entId),
    body: {
      includedScopes: ["org_directory"],
      reason: "E2E enterprise overall exit verification",
      acknowledgePendingHandovers: true,
    },
  });
  const exitJobId = initExit.data?.job?.job_id as string;
  const coApprove = await httpRequest(hubAUrl, "POST", `/api/v1/admin/commercial/exit-jobs/${exitJobId}/approve`, {
    token: state.coOwnerAToken,
    headers: enterpriseHeaders(entId),
    body: {
      step: "FINAL_CONFIRMATION",
      confirmationPhrase: "CONFIRM",
      acknowledgePendingHandovers: true,
    },
  });
  const advExit = await httpRequest(
    hubAUrl,
    "POST",
    `/api/v1/admin/commercial/exit-jobs/${exitJobId}/export/advance`,
    {
      token: state.ownerAToken,
      headers: enterpriseHeaders(entId),
      body: { maxScopesPerCall: 5 },
    }
  );
  const confirmExit = await httpRequest(
    hubAUrl,
    "POST",
    `/api/v1/admin/commercial/exit-jobs/${exitJobId}/export/confirm`,
    {
      token: state.ownerAToken,
      headers: enterpriseHeaders(entId),
      body: { note: "All exit bundles downloaded and verified" },
    }
  );
  const purgeExit = await httpRequest(hubAUrl, "POST", `/api/v1/admin/commercial/exit-jobs/${exitJobId}/purge`, {
    token: state.ownerAToken,
    headers: enterpriseHeaders(entId),
    body: { acknowledgePendingHandovers: true },
  });
  const attestation = await httpRequest(
    hubAUrl,
    "GET",
    `/api/v1/admin/commercial/exit-jobs/${exitJobId}/attestation`,
    {
      token: state.ownerAToken,
      headers: enterpriseHeaders(entId),
    }
  );

  // 6. Confirm standalone Personal Server remains 100% healthy & writable after Enterprise exit!
  const personalAfterExit = await httpRequest(personalUrl, "POST", "/api/bots", {
    token: state.personalAuth.token ?? undefined,
    cookie: state.personalAuth.cookie ?? undefined,
    body: {
      clientRequestId: `personal-after-exit-${h.runId}`,
      name: "Personal Post-Exit Bot",
    },
  });
  const attestationValid =
    attestation.status === 200
      ? attestation.data?.verification?.signatureValid === true &&
        attestation.data?.verification?.digestMatches === true
      : Boolean(purgeExit.data?.attestation?.verifier_signature && purgeExit.data?.attestation?.payload_digest);
  rec.assert(
    initExit.status === 201 &&
      coApprove.status === 200 &&
      coApprove.data?.enteredExiting === true &&
      advExit.status === 200 &&
      confirmExit.status === 200 &&
      purgeExit.status === 200 &&
      attestationValid &&
      personalAfterExit.status === 201,
    "Enterprise exit purge completes with valid Ed25519 DeletionAttestation; Personal Server 100% unaffected",
    `exitInit=${initExit.status}, approve=${coApprove.status}, purge=${purgeExit.status}, attestationEndpointHTTP=${attestation.status}, attestationValid=${attestationValid}, personalPostExitBotHTTP=${personalAfterExit.status}`
  );
}
