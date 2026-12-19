import {
  computeSpacePartitionKey,
  FULL_CLIENT_CAPABILITIES,
  FULL_INSTANCE_CAPABILITIES,
  httpRequest,
  loginHub,
  loginMainServer,
  type E2EHarness,
} from "./harness";
import { ScenarioRecorder } from "./types";

export interface SharedScenarioState {
  ownerAToken: string;
  coOwnerAToken: string;
  adminAToken: string;
  zhangsanHubToken: string;
  lisiHubToken: string;
  wangwuHubToken: string;
  guestHubToken: string;
  auditorHubToken: string;
  zhangsanEmpAuth: { token: string | null; cookie: string | null };
  lisiEmpAuth: { token: string | null; cookie: string | null };
  wangwuEmpAuth: { token: string | null; cookie: string | null };
  personalAuth: { token: string | null; cookie: string | null };
  personalSameNameBotId: string;
  deptFinanceId: string;
  deptOpsId: string;
  projectReportId: string;
  projectOtherId: string;
  providerId: string;
  primaryAccountId: string;
  backupAccountId: string;
  roleTemplateId: string;
  zhangsanFinanceBotId: string;
  zhangsanExpenseBotId: string;
  zhangsanAuditBotId: string;
  lisiBotId: string;
  wangwuBotId: string;
}

export function enterpriseHeaders(
  enterpriseId: string,
  extra: Record<string, string> = {}
): Record<string, string> {
  return {
    "X-OutcomeGo-Enterprise-Id": enterpriseId,
    "X-OutcomeGo-Client-Version": "0.2.0",
    "X-OutcomeGo-Client-Capabilities": FULL_CLIENT_CAPABILITIES.join(","),
    "X-OutcomeGo-Instance-Version": "0.2.0",
    "X-OutcomeGo-Instance-Capabilities": FULL_INSTANCE_CAPABILITIES.join(","),
    ...extra,
  };
}

export function mainEnterpriseHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    "x-outcomego-client-capabilities": FULL_CLIENT_CAPABILITIES.join(","),
    ...extra,
  };
}

export function currentPeriodKey(): string {
  const now = new Date();
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
}

export async function runScenario1(
  h: E2EHarness,
  state: SharedScenarioState,
  rec: ScenarioRecorder
): Promise<void> {
  const personalUrl = h.procs.personal.url;

  // 1. Auth config declares personal mode without Hub
  const cfg = await httpRequest(personalUrl, "GET", "/api/auth/config");
  rec.assert(
    cfg.status === 200 && cfg.data?.serverKind === "personal" && cfg.data?.space?.spaceKind === "personal",
    "Personal server /api/auth/config declares personal mode",
    `HTTP ${cfg.status}, serverKind=${cfg.data?.serverKind}, spaceKind=${cfg.data?.space?.spaceKind}`
  );

  // 2. Login to personal server directly (no enterprise capability headers needed)
  const login = await loginMainServer(
    personalUrl,
    h.personalCredentials.username,
    h.personalCredentials.password
  );
  rec.assert(
    login.status === 200 && Boolean(login.token || login.cookie),
    "Personal server login succeeds without Hub",
    `HTTP ${login.status}, hasToken=${Boolean(login.token)}, hasCookie=${Boolean(login.cookie)}`
  );
  state.personalAuth = { token: login.token, cookie: login.cookie };

  // 3. Read & write personal settings / feature settings
  const settings = await httpRequest(personalUrl, "GET", "/api/settings", {
    token: login.token ?? undefined,
    cookie: login.cookie ?? undefined,
  });
  rec.assert(
    settings.status === 200 && settings.data?.settings !== undefined,
    "Personal server exposes personal settings",
    `HTTP ${settings.status}, providerId=${settings.data?.settings?.inference?.providerId ?? "unset"}`
  );

  const serverSettings = await httpRequest(personalUrl, "GET", "/api/server-settings", {
    token: login.token ?? undefined,
    cookie: login.cookie ?? undefined,
  });
  rec.assert(
    serverSettings.status === 200 && Array.isArray(serverSettings.data?.providers) && serverSettings.data.providers.length > 0,
    "Personal server exposes personal model providers",
    `HTTP ${serverSettings.status}, providersCount=${serverSettings.data?.providers?.length ?? 0}`
  );

  const patchPersonalFeature = await httpRequest(personalUrl, "PATCH", "/api/feature-settings", {
    token: login.token ?? undefined,
    cookie: login.cookie ?? undefined,
    body: {
      plannerModel: { providerId: "mock-openai", modelId: "mock-personal-gpt", reasoning: "medium" },
    },
  });
  rec.assert(
    patchPersonalFeature.status === 200,
    "Personal server allows writing personal model overrides",
    `HTTP ${patchPersonalFeature.status}`
  );

  // 4. Create personal Bot (same name as future enterprise Finance Bot for Scenario 8 isolation check)
  const createBot = await httpRequest(personalUrl, "POST", "/api/bots", {
    token: login.token ?? undefined,
    cookie: login.cookie ?? undefined,
    body: {
      clientRequestId: `personal-bot-${h.runId}`,
      name: "Finance Assistant",
      title: "Personal Finance Bot",
      description: "Personal space bot for Zhang San",
    },
  });
  rec.assert(
    createBot.status === 201 && Boolean(createBot.data?.id),
    "Personal server creates personal Bot and DM channel",
    `HTTP ${createBot.status}, botId=${createBot.data?.id ?? "none"}, dmChannelId=${createBot.data?.dmChannelId ?? "none"}`
  );
  state.personalSameNameBotId = createBot.data?.id ?? "";

  // 5. Stop Hub-A completely -> personal server remains 100% operational
  await h.stopProcess("hubA");
  try {
    const botsWhileHubDown = await httpRequest(personalUrl, "GET", "/api/bots", {
      token: login.token ?? undefined,
      cookie: login.cookie ?? undefined,
    });
    const createBotWhileHubDown = await httpRequest(personalUrl, "POST", "/api/bots", {
      token: login.token ?? undefined,
      cookie: login.cookie ?? undefined,
      body: {
        clientRequestId: `personal-bot-hub-down-${h.runId}`,
        name: "Personal Offline Resilience Bot",
      },
    });
    rec.assert(
      botsWhileHubDown.status === 200 && createBotWhileHubDown.status === 201,
      "Personal server remains 100% functional while Hub-A is stopped",
      `GET /api/bots HTTP ${botsWhileHubDown.status} (count=${botsWhileHubDown.data?.length ?? 0}), POST /api/bots HTTP ${createBotWhileHubDown.status}`
    );
  } finally {
    await h.startProcess("hubA");
  }
}

export async function runScenario2(
  h: E2EHarness,
  state: SharedScenarioState,
  rec: ScenarioRecorder
): Promise<void> {
  const hubAUrl = h.procs.hubA.url;
  const hubBUrl = h.procs.hubB.url;

  // 1. Discover Hub-A as enterprise space
  const cfgA = await httpRequest(hubAUrl, "GET", `/api/auth/config?enterpriseId=${h.corpA.enterpriseId}`);
  const handshakeA = await httpRequest(hubAUrl, "POST", "/api/v1/discovery/handshake", {
    body: { enterpriseId: h.corpA.enterpriseId, spaceIntent: "enterprise" },
  });
  rec.assert(
    cfgA.status === 200 &&
      cfgA.data?.space?.spaceKind === "enterprise" &&
      cfgA.data?.serverKind === "enterprise_hub" &&
      handshakeA.status === 200 &&
      handshakeA.data?.spaceKind === "enterprise",
    "Hub-A discovery reports enterprise_hub & spaceKind=enterprise",
    `config HTTP ${cfgA.status} (${cfgA.data?.space?.spaceKind}), handshake HTTP ${handshakeA.status}`
  );

  // 2. Authenticate Corp A admin/owner/employees on Hub-A
  const [ownerLogin, coOwnerLogin, adminLogin, zsLogin, lsLogin, wwLogin, guestLogin, auditorLogin] =
    await Promise.all([
      loginHub(hubAUrl, {
        enterpriseId: h.corpA.enterpriseId,
        username: h.corpA.ownerUsername,
        password: h.corpA.ownerPassword,
      }),
      loginHub(hubAUrl, {
        enterpriseId: h.corpA.enterpriseId,
        username: h.corpA.coOwnerUsername,
        password: h.corpA.coOwnerPassword,
      }),
      loginHub(hubAUrl, {
        enterpriseId: h.corpA.enterpriseId,
        username: h.corpA.adminUsername,
        password: h.corpA.adminPassword,
      }),
      loginHub(hubAUrl, {
        enterpriseId: h.corpA.enterpriseId,
        username: h.corpA.members.zhangsan!.username,
        password: h.corpA.members.zhangsan!.password,
      }),
      loginHub(hubAUrl, {
        enterpriseId: h.corpA.enterpriseId,
        username: h.corpA.members.lisi!.username,
        password: h.corpA.members.lisi!.password,
      }),
      loginHub(hubAUrl, {
        enterpriseId: h.corpA.enterpriseId,
        username: h.corpA.members.wangwu!.username,
        password: h.corpA.members.wangwu!.password,
      }),
      loginHub(hubAUrl, {
        enterpriseId: h.corpA.enterpriseId,
        username: h.corpA.members.guest!.username,
        password: h.corpA.members.guest!.password,
      }),
      loginHub(hubAUrl, {
        enterpriseId: h.corpA.enterpriseId,
        username: h.corpA.members.auditor_export!.username,
        password: h.corpA.members.auditor_export!.password,
      }),
    ]);

  rec.assert(
    zsLogin.status === 200 &&
      Boolean(zsLogin.token) &&
      zsLogin.data?.spaceContext?.spaceKind === "enterprise" &&
      zsLogin.data?.spaceContext?.hideModelSettings === true,
    "Zhangsan logs into Hub-A and receives enterprise spaceContext",
    `HTTP ${zsLogin.status}, partitionKey=${zsLogin.data?.spaceContext?.spacePartitionKey?.slice(0, 12)}...`
  );

  state.ownerAToken = ownerLogin.token ?? "";
  state.coOwnerAToken = coOwnerLogin.token ?? "";
  state.adminAToken = adminLogin.token ?? "";
  state.zhangsanHubToken = zsLogin.token ?? "";
  state.lisiHubToken = lsLogin.token ?? "";
  state.wangwuHubToken = wwLogin.token ?? "";
  state.guestHubToken = guestLogin.token ?? "";
  state.auditorHubToken = auditorLogin.token ?? "";

  // Also log into direct main employee servers for direct governance tests
  const [zsEmpLogin, lsEmpLogin, wwEmpLogin] = await Promise.all([
    loginMainServer(h.procs.empZhangsan.url, h.empCredentials.zhangsan.username, h.empCredentials.zhangsan.password),
    loginMainServer(h.procs.empLisi.url, h.empCredentials.lisi.username, h.empCredentials.lisi.password),
    loginMainServer(h.procs.empWangwu.url, h.empCredentials.wangwu.username, h.empCredentials.wangwu.password),
  ]);
  state.zhangsanEmpAuth = { token: zsEmpLogin.token, cookie: zsEmpLogin.cookie };
  state.lisiEmpAuth = { token: lsEmpLogin.token, cookie: lsEmpLogin.cookie };
  state.wangwuEmpAuth = { token: wwEmpLogin.token, cookie: wwEmpLogin.cookie };

  // 3. Provision & bind Zhangsan's real employee instance in Hub-A (004 automatically binds in 002) without exposing internal URL
  const provZs = await httpRequest(hubAUrl, "POST", "/api/v1/admin/resources/instances/provision", {
    token: state.ownerAToken,
    headers: enterpriseHeaders(h.corpA.enterpriseId),
    body: {
      memberId: h.corpA.members.zhangsan!.memberId,
      allocationMode: "pilot_dedicated",
      instanceCapabilities: [...FULL_INSTANCE_CAPABILITIES],
      routeDescriptor: {
        internalBaseUrl: h.procs.empZhangsan.url,
        displayLabel: "Zhangsan Managed Instance",
      },
      idempotencyKey: `prov-zs-${h.runId}`,
    },
  });
  rec.assert(
    (provZs.status === 201 || provZs.status === 200) &&
      provZs.data?.instance?.status === "ACTIVE",
    "Hub-A provisions (004) and binds (002) Zhangsan to real emp_zhangsan instance",
    `provHTTP=${provZs.status}, instanceStatus=${provZs.data?.instance?.status}, instanceRecordId=${provZs.data?.instance?.instanceRecordId}`
  );

  // Verify /api/v1/me/route resolves without leaking internalBaseUrl
  const routeRes = await httpRequest(hubAUrl, "GET", "/api/v1/me/route", {
    token: state.zhangsanHubToken,
    headers: enterpriseHeaders(h.corpA.enterpriseId),
  });
  const routeJson = JSON.stringify(routeRes.data ?? {});
  rec.assert(
    routeRes.status === 200 && !routeJson.includes(String(h.procs.empZhangsan.port)),
    "Hub-A /api/v1/me/route resolves Zhangsan route without exposing internal instance URL",
    `HTTP ${routeRes.status}, leakedInternalPort=${routeJson.includes(String(h.procs.empZhangsan.port))}`
  );

  // 4. REAL Cross-Repo Proxy Test: Client calls Hub-A /api/v0/client-bootstrap (no internal URL!)
  const proxiedBootstrap = await httpRequest(hubAUrl, "GET", "/api/v0/client-bootstrap", {
    token: state.zhangsanHubToken,
    headers: enterpriseHeaders(h.corpA.enterpriseId),
  });
  if (proxiedBootstrap.status === 200) {
    rec.assert(
      true,
      "Hub-A same-origin reverse proxy routes /api/v0/client-bootstrap to real emp_zhangsan",
      `HTTP 200, spaceKind=${proxiedBootstrap.data?.spaceContext?.spaceKind}`
    );
  } else {
    rec.record(
      "Hub-A same-origin reverse proxy routes /api/v0/client-bootstrap to real emp_zhangsan",
      false,
      `REAL CROSS-REPO FAILURE: Hub-A proxied GET /api/v0/client-bootstrap -> emp_zhangsan returned HTTP ${proxiedBootstrap.status} (${JSON.stringify(proxiedBootstrap.data)})`,
      {
        id: "MISMATCH-001",
        severity: "CRITICAL",
        scenarioId: 2,
        title: "Hub reverse-proxy strips Authorization/Cookie and sends Ed25519 X-OutcomeGo-Hub-* headers, but Main Server only checks local Better Auth session",
        mainRepoLocation: "apps/server/src/main.ts:470-482 & apps/server/src/space-mode.ts:141-145",
        hubRepoLocation: "Hub 002 public reverse-proxy contract (X-OutcomeGo-Hub-Context/Signature)",
        evidence: `Client sent Bearer Hub session token to Hub-A GET /api/v0/client-bootstrap. Hub-A verified session, stripped Authorization header, injected X-OutcomeGo-Hub-Context + X-OutcomeGo-Hub-Signature, and forwarded to emp_zhangsan. Main server (authMode='required') rejected with HTTP ${proxiedBootstrap.status}: ${proxiedBootstrap.rawText}`,
        suggestedFix: "In main repo apps/server/src/main.ts (when spaceKind === 'enterprise'), verify Ed25519-signed X-OutcomeGo-Hub-Context / X-OutcomeGo-Hub-Signature headers using configured Hub public key (e.g. OUTCOMEGO_HUB_PUBLIC_KEY_PEM) to establish authenticatedUserId/authenticatedSessionId for Hub-proxied requests.",
      }
    );
  }

  // 5. Partition Key & Multi-Enterprise Isolation (Personal vs Hub-A vs Hub-B)
  const zsCorpBLogin = await loginHub(hubBUrl, {
    enterpriseId: h.corpB.enterpriseId,
    username: h.corpB.members.zhangsan!.username,
    password: h.corpB.members.zhangsan!.password,
  });
  const pkPersonal = computeSpacePartitionKey(
    "personal",
    h.procs.personal.url,
    "personal",
    h.personalCredentials.username
  );
  const pkCorpA = zsLogin.data?.spaceContext?.spacePartitionKey as string;
  const pkCorpB = zsCorpBLogin.data?.spaceContext?.spacePartitionKey as string;
  const expectedPkA = computeSpacePartitionKey(
    "enterprise",
    hubAUrl,
    h.corpA.enterpriseId,
    h.corpA.members.zhangsan!.memberId
  );

  // Cross-enterprise token rejection: Corp A token sent to Hub-B must be rejected
  const crossEnterpriseRes = await httpRequest(hubBUrl, "GET", "/api/auth/get-session", {
    token: state.zhangsanHubToken,
    headers: enterpriseHeaders(h.corpB.enterpriseId),
  });

  rec.assert(
    zsCorpBLogin.status === 200 &&
      Boolean(pkCorpA) &&
      Boolean(pkCorpB) &&
      pkCorpA === expectedPkA &&
      new Set([pkPersonal, pkCorpA, pkCorpB]).size === 3 &&
      (crossEnterpriseRes.status === 401 || crossEnterpriseRes.status === 403),
    "Personal / Corp-A / Corp-B partition hashes & sessions are strictly isolated",
    `pkPersonal!=pkCorpA!=pkCorpB (unique=${new Set([pkPersonal, pkCorpA, pkCorpB]).size}), pkCorpAMatchesSpec=${pkCorpA === expectedPkA}, crossEnterpriseSessionHTTP=${crossEnterpriseRes.status}`
  );
}

export async function runScenario3(
  h: E2EHarness,
  state: SharedScenarioState,
  rec: ScenarioRecorder
): Promise<void> {
  const hubAUrl = h.procs.hubA.url;
  const personalUrl = h.procs.personal.url;

  // 1. Enterprise intent against Personal Server -> blocked / mismatch detected
  const personalCfg = await httpRequest(personalUrl, "GET", "/api/auth/config");
  const personalHandshake = await httpRequest(personalUrl, "POST", "/api/v1/discovery/handshake", {
    body: { spaceIntent: "enterprise" },
  });
  rec.assert(
    personalCfg.status === 200 &&
      personalCfg.data?.serverKind === "personal" &&
      personalCfg.data?.space?.spaceKind === "personal" &&
      (personalHandshake.status === 401 || personalHandshake.status === 404),
    "Connecting with enterprise mode to Personal Server is detected and blocked",
    `personal /api/auth/config serverKind=${personalCfg.data?.serverKind}, /api/v1/discovery/handshake HTTP ${personalHandshake.status}`
  );

  // 2. Personal intent against Hub-A -> explicitly rejected SERVER_TYPE_MISMATCH
  const hubHandshakePersonal = await httpRequest(hubAUrl, "POST", "/api/v1/discovery/handshake", {
    body: { enterpriseId: h.corpA.enterpriseId, spaceIntent: "personal" },
  });
  const hubLoginPersonal = await loginHub(hubAUrl, {
    enterpriseId: h.corpA.enterpriseId,
    username: h.corpA.members.zhangsan!.username,
    password: h.corpA.members.zhangsan!.password,
    spaceIntent: "personal",
  });
  rec.assert(
    hubHandshakePersonal.status >= 400 &&
      hubHandshakePersonal.data?.error?.details?.hubErrorCode === "SERVER_TYPE_MISMATCH" &&
      hubLoginPersonal.status >= 400 &&
      hubLoginPersonal.data?.error?.details?.hubErrorCode === "SERVER_TYPE_MISMATCH",
    "Unchecking enterprise mode against Hub-A is explicitly rejected (SERVER_TYPE_MISMATCH)",
    `handshake HTTP ${hubHandshakePersonal.status} (${hubHandshakePersonal.data?.error?.details?.hubErrorCode}), login HTTP ${hubLoginPersonal.status} (${hubLoginPersonal.data?.error?.details?.hubErrorCode})`
  );

  // 3. Invalid credentials & unbound employee instance rejected
  const badCreds = await loginHub(hubAUrl, {
    enterpriseId: h.corpA.enterpriseId,
    username: h.corpA.members.zhangsan!.username,
    password: "WrongPassword999!",
  });
  // Lisi is not bound yet -> /api/v0/bots via Hub-A must reject fail-closed
  const unboundRoute = await httpRequest(hubAUrl, "GET", "/api/v0/bots", {
    token: state.lisiHubToken,
    headers: enterpriseHeaders(h.corpA.enterpriseId),
  });
  rec.assert(
    badCreds.status === 401 && unboundRoute.status >= 400,
    "Invalid credentials (401) and unbound employee instance are rejected fail-closed",
    `badCreds HTTP ${badCreds.status}, unboundLisiProxy HTTP ${unboundRoute.status} (${unboundRoute.data?.error?.details?.hubErrorCode ?? unboundRoute.data?.error?.code})`
  );

  // 4. Simulate Hub-A outage -> enterprise operations fail closed, zero fallback to Personal Server
  await h.stopProcess("hubA");
  let hubUnreachableFailedClosed = false;
  try {
    await httpRequest(hubAUrl, "GET", "/api/auth/get-session", {
      token: state.zhangsanHubToken,
      timeoutMs: 2000,
    });
  } catch {
    hubUnreachableFailedClosed = true;
  }
  // Employee instance model-policy call while Hub-A is down must fail closed (503), never fallback to personal
  const empWhileHubDown = await httpRequest(h.procs.empZhangsan.url, "GET", "/api/workspace/model-policy?refresh=1", {
    token: state.zhangsanEmpAuth.token ?? undefined,
    cookie: state.zhangsanEmpAuth.cookie ?? undefined,
    headers: mainEnterpriseHeaders(),
  });
  // Personal server remains untouched
  const personalOk = await httpRequest(personalUrl, "GET", "/api/bots", {
    token: state.personalAuth.token ?? undefined,
    cookie: state.personalAuth.cookie ?? undefined,
  });
  await h.startProcess("hubA");

  rec.assert(
    hubUnreachableFailedClosed &&
      (empWhileHubDown.status === 503 || empWhileHubDown.data?.policyConfirmed === false) &&
      personalOk.status === 200,
    "Hub-A outage causes Fail-Closed pause on enterprise without falling back to personal server",
    `hubReachable=${!hubUnreachableFailedClosed}, empModelPolicyHTTP=${empWhileHubDown.status} (${empWhileHubDown.data?.error?.code ?? empWhileHubDown.data?.policyConfirmed}), personalHTTP=${personalOk.status}`
  );
}

export async function runScenario4(
  h: E2EHarness,
  state: SharedScenarioState,
  rec: ScenarioRecorder
): Promise<void> {
  const empUrl = h.procs.empZhangsan.url;
  const hubAUrl = h.procs.hubA.url;
  const empAuth = {
    token: state.zhangsanEmpAuth.token ?? undefined,
    cookie: state.zhangsanEmpAuth.cookie ?? undefined,
    headers: mainEnterpriseHeaders(),
  };

  // 1. /api/settings, /api/server-settings, /api/inference-provider-presets hide all personal models/keys
  const [rootSettings, srvSettings, presets] = await Promise.all([
    httpRequest(empUrl, "GET", "/api/settings", empAuth),
    httpRequest(empUrl, "GET", "/api/server-settings", empAuth),
    httpRequest(empUrl, "GET", "/api/inference-provider-presets", empAuth),
  ]);
  rec.assert(
    rootSettings.status === 200 &&
      rootSettings.data?.settings?.inference?.providerId === "hub-managed" &&
      srvSettings.status === 200 &&
      Array.isArray(srvSettings.data?.providers) &&
      srvSettings.data.providers.length === 0 &&
      Array.isArray(srvSettings.data?.models) &&
      srvSettings.data.models.length === 0 &&
      presets.status === 200 &&
      Array.isArray(presets.data) &&
      presets.data.length === 0,
    "Enterprise employee instance hides all personal models, providers, keys, and presets",
    `settings.providerId=${rootSettings.data?.settings?.inference?.providerId}, serverSettings.providers=${srvSettings.data?.providers?.length}, presets=${presets.data?.length}`
  );

  // 2. Direct API mutations to personal model / feature model override / image gen / voice / blocked plugin rejected
  const [mutInference, mutCustomProv, mutFeatureModel, mutImageGen, mutVoiceSettings, hubProxyModelBlock] =
    await Promise.all([
      httpRequest(empUrl, "PATCH", "/api/server-settings/inference", {
        ...empAuth,
        body: { providerId: "openai", modelId: "gpt-personal", reasoning: "high" },
      }),
      httpRequest(empUrl, "POST", "/api/inference-providers", {
        ...empAuth,
        body: { name: "Personal BYOK", baseUrl: "https://evil.example/v1", apiKey: "sk-personal-123" },
      }),
      httpRequest(empUrl, "PATCH", "/api/feature-settings", {
        ...empAuth,
        body: { plannerModel: { providerId: "openai", modelId: "gpt-4o", reasoning: "high" } },
      }),
      httpRequest(empUrl, "PUT", "/api/server-settings/image-generation", {
        ...empAuth,
        body: { providerId: "openai", apiKey: "sk-img-personal" },
      }),
      httpRequest(empUrl, "PATCH", "/api/voice/settings", {
        ...empAuth,
        body: { sttProvider: "openai", apiKey: "sk-voice-personal" },
      }),
      httpRequest(hubAUrl, "POST", "/api/v0/models/custom", {
        token: state.zhangsanHubToken,
        headers: enterpriseHeaders(h.corpA.enterpriseId),
        body: { provider: "personal-openai", apiKey: "sk-bypass" },
      }),
    ]);

  rec.assert(
    mutInference.status === 403 &&
      mutInference.data?.error?.code === "enterprise_model_managed_by_hub" &&
      mutCustomProv.status === 403 &&
      mutCustomProv.data?.error?.code === "enterprise_model_managed_by_hub" &&
      mutFeatureModel.status === 403 &&
      mutFeatureModel.data?.error?.code === "enterprise_model_managed_by_hub" &&
      mutImageGen.status === 403 &&
      mutImageGen.data?.error?.code === "enterprise_model_managed_by_hub" &&
      (mutVoiceSettings.status === 403 || mutVoiceSettings.status === 404) &&
      hubProxyModelBlock.status === 403,
    "Direct model/provider/feature/image/voice mutations & Hub proxy custom model calls are blocked (403)",
    `inference=${mutInference.status}(${mutInference.data?.error?.code}), customProv=${mutCustomProv.status}, feature=${mutFeatureModel.status}, img=${mutImageGen.status}, voice=${mutVoiceSettings.status}(${mutVoiceSettings.data?.error?.code}), hubProxy=${hubProxyModelBlock.status}`
  );

  // 3. Employee read-only Token Usage via Hub-A (/api/workspace/token-usage & /api/v1/me/token-usage)
  const [hubSelfUsage, hubWorkspaceUsage] = await Promise.all([
    httpRequest(hubAUrl, "GET", "/api/v1/me/token-usage?includeCosts=true&includeModels=true", {
      token: state.zhangsanHubToken,
      headers: enterpriseHeaders(h.corpA.enterpriseId),
    }),
    httpRequest(hubAUrl, "GET", "/api/workspace/token-usage", {
      token: state.zhangsanHubToken,
      headers: enterpriseHeaders(h.corpA.enterpriseId),
    }),
  ]);
  const forbiddenKeys = [
    "model",
    "modelName",
    "provider",
    "providerName",
    "accountId",
    "unitPrice",
    "cost",
    "costMicros",
    "budget",
    "hardLimitMicros",
  ];
  const usageKeys = Object.keys(hubSelfUsage.data ?? {});
  const leakedKeys = forbiddenKeys.filter((k) => usageKeys.includes(k));
  rec.assert(
    hubSelfUsage.status === 200 &&
      hubSelfUsage.data?.readonly === true &&
      hubSelfUsage.data?.scope === "self_current_enterprise" &&
      hubSelfUsage.data?.memberId === h.corpA.members.zhangsan!.memberId &&
      hubWorkspaceUsage.status === 200 &&
      hubWorkspaceUsage.data?.readonly === true &&
      leakedKeys.length === 0,
    "Hub-A self-only token usage is strictly sanitized (zero model/provider/price/budget/other-user leak)",
    `/api/v1/me/token-usage HTTP ${hubSelfUsage.status}, /api/workspace/token-usage HTTP ${hubWorkspaceUsage.status}, leakedKeys=[${leakedKeys.join(",")}]`
  );

  // 4. REAL Cross-Repo Test: emp_zhangsan -> Hub-A /api/workspace/model-policy & /api/workspace/token-usage
  const empPolicyRes = await httpRequest(empUrl, "GET", "/api/workspace/model-policy?refresh=1", empAuth);
  if (empPolicyRes.status === 200 && empPolicyRes.data?.policyConfirmed === true) {
    rec.assert(
      true,
      "emp_zhangsan HubModelClient successfully fetches workspace-policy from Hub-A",
      `HTTP 200, policyConfirmed=${empPolicyRes.data?.policyConfirmed}`
    );
  } else {
    rec.record(
      "emp_zhangsan HubModelClient successfully fetches workspace-policy from Hub-A",
      false,
      `REAL CROSS-REPO FAILURE: emp_zhangsan GET /api/workspace/model-policy returned HTTP ${empPolicyRes.status} (${JSON.stringify(empPolicyRes.data)})`,
      {
        id: "MISMATCH-002",
        severity: "HIGH",
        scenarioId: 4,
        title: "Main Server HubModelClient sends Authorization: Bearer <hubInstanceToken> to Hub /api/v1/models/workspace-policy & /api/v1/me/token-usage, but Hub only accepts user session tokens (not X-Hub-Internal-Token) on those routes",
        mainRepoLocation: "apps/server/src/services/model-governance/hub-model-client.ts:102-114,232-283",
        hubRepoLocation: "Hub 003 public model policy contract (GET /api/v1/models/workspace-policy)",
        evidence: `emp_zhangsan called Hub-A GET /api/v1/models/workspace-policy with Authorization: Bearer <hubInstanceToken> (and x-enterprise-id instead of X-OutcomeGo-Enterprise-Id). Hub requireSession() rejected the non-session token -> emp_zhangsan returned HTTP ${empPolicyRes.status}: ${empPolicyRes.rawText}`,
        suggestedFix: "Allow X-Hub-Internal-Token + X-OutcomeGo-Enterprise-Id (+ X-OutcomeGo-Member-Id for token-usage) on Hub /api/v1/models/workspace-policy and /api/v1/me/token-usage, AND update HubModelClient to send X-Hub-Internal-Token & X-OutcomeGo-Enterprise-Id when using hubInstanceToken (or forward verified user session).",
      }
    );
  }
}

export async function runScenario5(
  h: E2EHarness,
  state: SharedScenarioState,
  rec: ScenarioRecorder
): Promise<void> {
  const hubAUrl = h.procs.hubA.url;
  const entId = h.corpA.enterpriseId;
  const period = currentPeriodKey();

  // Setup org department & project for cost attribution
  const deptRes = await httpRequest(hubAUrl, "POST", "/api/v1/admin/departments", {
    token: state.ownerAToken,
    headers: enterpriseHeaders(entId),
    body: { name: "Finance Department" },
  });
  state.deptFinanceId = deptRes.data?.department?.department_id ?? "";

  const deptOpsRes = await httpRequest(hubAUrl, "POST", "/api/v1/admin/departments", {
    token: state.ownerAToken,
    headers: enterpriseHeaders(entId),
    body: { name: "R&D Department" },
  });
  state.deptOpsId = deptOpsRes.data?.department?.department_id ?? "";

  const projRes = await httpRequest(hubAUrl, "POST", "/api/v1/admin/projects", {
    token: state.ownerAToken,
    headers: enterpriseHeaders(entId),
    body: { name: "Operating Report Q4", description: "Quarterly report", visibilityScope: "PROJECT_MEMBERS" },
  });
  state.projectReportId = projRes.data?.project?.project_id ?? "";

  const projOtherRes = await httpRequest(hubAUrl, "POST", "/api/v1/admin/projects", {
    token: state.ownerAToken,
    headers: enterpriseHeaders(entId),
    body: { name: "Secret Audit Project", description: "Isolated project", visibilityScope: "PROJECT_MEMBERS" },
  });
  state.projectOtherId = projOtherRes.data?.project?.project_id ?? "";

  // Add Zhangsan, Lisi, Wangwu, Guest to projectReportId (and Wangwu to projectOtherId)
  for (const [memberId, projectRole] of [
    [h.corpA.members.zhangsan!.memberId, "WORKSPACE_ADMIN"],
    [h.corpA.members.lisi!.memberId, "MEMBER"],
    [h.corpA.members.wangwu!.memberId, "MEMBER"],
    [h.corpA.members.guest!.memberId, "GUEST"],
  ] as const) {
    await httpRequest(hubAUrl, "POST", `/api/v1/admin/projects/${state.projectReportId}/members`, {
      token: state.ownerAToken,
      headers: enterpriseHeaders(entId),
      body: { memberId, projectRole },
    });
  }
  await httpRequest(hubAUrl, "POST", `/api/v1/admin/projects/${state.projectOtherId}/members`, {
    token: state.ownerAToken,
    headers: enterpriseHeaders(entId),
    body: { memberId: h.corpA.members.wangwu!.memberId, projectRole: "MEMBER" },
  });

  // Setup Hub 003 Provider + Primary Account + Backup Account + Route
  const prov = await httpRequest(hubAUrl, "POST", "/api/v1/admin/models/providers", {
    token: state.ownerAToken,
    headers: enterpriseHeaders(entId),
    body: {
      code: "corp-a-llm",
      displayName: "Corp A Mock LLM",
      providerType: "OPENAI_COMPATIBLE",
      baseUrl: h.stubs.llm.baseUrl,
      dataDestination: "ENTERPRISE_INTRANET",
      supportedCapabilities: ["chat", "planning", "acp"],
    },
  });
  state.providerId = prov.data?.provider?.providerId ?? "";

  const acct1 = await httpRequest(hubAUrl, "POST", "/api/v1/admin/models/accounts", {
    token: state.ownerAToken,
    headers: enterpriseHeaders(entId),
    body: {
      providerId: state.providerId,
      label: "Primary Enterprise Key",
      apiKey: "sk-corp-a-primary-secret",
      allowedCapabilities: ["chat", "planning", "acp"],
      allowedDataDestinations: ["ENTERPRISE_INTRANET"],
      priority: 10,
      quotaStatus: "KNOWN",
      quotaRemainingTokens: 100000,
    },
  });
  state.primaryAccountId = acct1.data?.account?.accountId ?? "";

  const acct2 = await httpRequest(hubAUrl, "POST", "/api/v1/admin/models/accounts", {
    token: state.ownerAToken,
    headers: enterpriseHeaders(entId),
    body: {
      providerId: state.providerId,
      label: "Backup Enterprise Key",
      apiKey: "sk-corp-a-backup-secret",
      allowedCapabilities: ["chat", "planning", "acp"],
      allowedDataDestinations: ["ENTERPRISE_INTRANET"],
      priority: 20,
      quotaStatus: "KNOWN",
      quotaRemainingTokens: 100000,
    },
  });
  state.backupAccountId = acct2.data?.account?.accountId ?? "";

  const routePut = await httpRequest(hubAUrl, "PUT", "/api/v1/admin/models/routes/chat", {
    token: state.ownerAToken,
    headers: enterpriseHeaders(entId),
    body: {
      enabled: true,
      primaryAccountId: state.primaryAccountId,
      primaryModelName: "corp-chat-primary",
      fallbackChain: [{ accountId: state.backupAccountId, modelName: "corp-chat-backup" }],
      maxRateLimitRetries: 2,
      rateLimitBackoffMs: 10,
      allowFallbackOnAccountExhausted: true,
    },
  });
  await httpRequest(hubAUrl, "PUT", "/api/v1/admin/models/routes/acp", {
    token: state.ownerAToken,
    headers: enterpriseHeaders(entId),
    body: {
      enabled: true,
      primaryAccountId: state.backupAccountId,
      primaryModelName: "corp-acp-managed",
      maxRateLimitRetries: 1,
      rateLimitBackoffMs: 10,
    },
  });
  rec.assert(
    prov.status === 201 && acct1.status === 201 && acct2.status === 201 && routePut.status === 200,
    "Hub-A 003 provider, primary/backup account pool, and chat route configured",
    `prov=${prov.status}, acct1=${acct1.status}, acct2=${acct2.status}, route=${routePut.status}`
  );

  // 1. Short rate-limit on primary account: finite Hub-owned wait, no client/instance retry amplification
  await httpRequest(hubAUrl, "PATCH", `/api/v1/admin/models/accounts/${state.primaryAccountId}`, {
    token: state.ownerAToken,
    headers: enterpriseHeaders(entId),
    body: {
      status: "RATE_LIMITED",
      rateLimitRetryAfterMs: 15,
      rateLimitResetAt: new Date(Date.now() + 15).toISOString(),
    },
  });
  const rateLimitAuth = await httpRequest(hubAUrl, "POST", "/api/v1/models/authorize-invocation", {
    token: state.zhangsanHubToken,
    headers: enterpriseHeaders(entId),
    body: {
      invocationId: `inv-s5-rl-${h.runId}`,
      spaceId: `ent:${entId}`,
      ownerUserId: h.corpA.members.zhangsan!.memberId,
      capabilitySlot: "chat",
      costBearer: { enterpriseId: entId, projectId: state.projectReportId, memberId: h.corpA.members.zhangsan!.memberId },
      estimatedCostMicros: 100,
      dataDestination: "ENTERPRISE_INTRANET",
    },
  });
  rec.assert(
    rateLimitAuth.status === 200 &&
      rateLimitAuth.data?.allowed === true &&
      rateLimitAuth.data?.retryOwner === "hub" &&
      rateLimitAuth.data?.instanceRetryForbidden === true &&
      rateLimitAuth.data?.allowPersonalFallback === false,
    "Short rate-limit handled by Hub single-side bounded wait without retry amplification",
    `allowed=${rateLimitAuth.data?.allowed}, retryOwner=${rateLimitAuth.data?.retryOwner}, retryAttempts=${rateLimitAuth.data?.retryAttemptsPerformed}, instanceRetryForbidden=${rateLimitAuth.data?.instanceRetryForbidden}`
  );

  // 2. Primary account exhausted -> switches to authorized backup pool
  await httpRequest(hubAUrl, "POST", `/api/v1/admin/models/accounts/${state.primaryAccountId}/quota-snapshot`, {
    token: state.ownerAToken,
    headers: enterpriseHeaders(entId),
    body: {
      quotaStatus: "EXHAUSTED",
      quotaRemainingTokens: 0,
      markAccountStatus: "EXHAUSTED",
      exhaustedReason: "PRIMARY_QUOTA_DEPLETED",
    },
  });
  const switchAuth = await httpRequest(hubAUrl, "POST", "/api/v1/models/authorize-invocation", {
    token: state.zhangsanHubToken,
    headers: enterpriseHeaders(entId),
    body: {
      invocationId: `inv-s5-switch-${h.runId}`,
      spaceId: `ent:${entId}`,
      ownerUserId: h.corpA.members.zhangsan!.memberId,
      capabilitySlot: "chat",
      costBearer: { enterpriseId: entId, projectId: state.projectReportId, memberId: h.corpA.members.zhangsan!.memberId },
      estimatedCostMicros: 100,
      dataDestination: "ENTERPRISE_INTRANET",
    },
  });
  const switchesReport = await httpRequest(hubAUrl, "GET", "/api/v1/admin/models/reports/switches", {
    token: state.ownerAToken,
    headers: enterpriseHeaders(entId),
  });
  rec.assert(
    switchAuth.status === 200 &&
      switchAuth.data?.allowed === true &&
      switchAuth.data?.allowPersonalFallback === false &&
      !("accountId" in (switchAuth.data ?? {})) &&
      !("modelName" in (switchAuth.data ?? {})) &&
      (switchesReport.data?.items?.length ?? switchesReport.data?.switches?.length ?? 0) >= 1,
    "Primary account exhaustion automatically relays to authorized backup pool with sanitized employee response",
    `allowed=${switchAuth.data?.allowed}, decision=${switchAuth.data?.decision}, switchAuditCount=${switchesReport.data?.items?.length ?? switchesReport.data?.switches?.length ?? 0}`
  );

  // 3. Project hard budget exhausted -> NEVER bypasses via backup account
  const budgetCreate = await httpRequest(hubAUrl, "POST", "/api/v1/admin/models/budgets", {
    token: state.ownerAToken,
    headers: enterpriseHeaders(entId),
    body: {
      scopeType: "PROJECT",
      scopeId: state.projectReportId,
      periodType: "MONTHLY",
      periodKey: period,
      hardLimitMicros: 500,
    },
  });
  const invBudgetId = `inv-s5-budget-fill-${h.runId}`;
  const fillBudget = await httpRequest(hubAUrl, "POST", "/api/v1/models/authorize-invocation", {
    token: state.zhangsanHubToken,
    headers: enterpriseHeaders(entId),
    body: {
      invocationId: invBudgetId,
      spaceId: `ent:${entId}`,
      ownerUserId: h.corpA.members.zhangsan!.memberId,
      capabilitySlot: "chat",
      costBearer: { enterpriseId: entId, projectId: state.projectReportId, memberId: h.corpA.members.zhangsan!.memberId },
      estimatedCostMicros: 500,
    },
  });
  const overBudget = await httpRequest(hubAUrl, "POST", "/api/v1/models/authorize-invocation", {
    token: state.zhangsanHubToken,
    headers: enterpriseHeaders(entId),
    body: {
      invocationId: `inv-s5-budget-over-${h.runId}`,
      spaceId: `ent:${entId}`,
      ownerUserId: h.corpA.members.zhangsan!.memberId,
      capabilitySlot: "chat",
      costBearer: { enterpriseId: entId, projectId: state.projectReportId, memberId: h.corpA.members.zhangsan!.memberId },
      estimatedCostMicros: 100,
    },
  });
  rec.assert(
    budgetCreate.status === 201 &&
      fillBudget.data?.allowed === true &&
      overBudget.status === 200 &&
      overBudget.data?.allowed === false &&
      overBudget.data?.decision === "paused_safe" &&
      overBudget.data?.reasonCode === "BUDGET_EXHAUSTED" &&
      overBudget.data?.allowAccountSwitch === false &&
      overBudget.data?.allowPersonalFallback === false,
    "Project hard budget exhaustion pauses safely and NEVER bypasses via backup pool",
    `allowed=${overBudget.data?.allowed}, decision=${overBudget.data?.decision}, reasonCode=${overBudget.data?.reasonCode}, allowAccountSwitch=${overBudget.data?.allowAccountSwitch}`
  );

  // 4. Duplicate usage report with same invocationId -> idempotent, zero double charge
  const usageBody = {
    invocationId: invBudgetId,
    spaceId: `ent:${entId}`,
    ownerUserId: h.corpA.members.zhangsan!.memberId,
    capabilitySlot: "chat",
    costBearer: { enterpriseId: entId, projectId: state.projectReportId, memberId: h.corpA.members.zhangsan!.memberId },
    usageStatus: "known",
    inputTokens: 200,
    outputTokens: 100,
    costMicros: 300,
  };
  const rep1 = await httpRequest(hubAUrl, "POST", "/api/v1/models/usage-reports", {
    token: state.zhangsanHubToken,
    headers: enterpriseHeaders(entId),
    body: usageBody,
  });
  const rep2 = await httpRequest(hubAUrl, "POST", "/api/v1/models/usage-reports", {
    token: state.zhangsanHubToken,
    headers: enterpriseHeaders(entId),
    body: usageBody,
  });
  const budgetAfter = await httpRequest(
    hubAUrl,
    "GET",
    `/api/v1/admin/models/budgets?scopeType=PROJECT&scopeId=${state.projectReportId}`,
    { token: state.ownerAToken, headers: enterpriseHeaders(entId) }
  );
  const spentMicros = budgetAfter.data?.budgets?.[0]?.spentMicros;
  rec.assert(
    rep1.status === 200 &&
      rep1.data?.idempotentReplay === false &&
      rep2.status === 200 &&
      rep2.data?.idempotentReplay === true &&
      spentMicros === 300,
    "Duplicate usage report for same invocationId is idempotent with zero double billing",
    `rep1.replay=${rep1.data?.idempotentReplay}, rep2.replay=${rep2.data?.idempotentReplay}, spentMicros=${spentMicros} (expected 300)`
  );

  // Raise project budget back so later scenarios aren't blocked by this test cap
  const budgetId = budgetAfter.data?.budgets?.[0]?.budgetId;
  if (budgetId) {
    await httpRequest(hubAUrl, "PATCH", `/api/v1/admin/models/budgets/${budgetId}`, {
      token: state.ownerAToken,
      headers: enterpriseHeaders(entId),
      body: { hardLimitMicros: 500_000 },
    });
  }

  // 5. Unknown cost bearer & unknown external side-effect -> pause without replay
  const unknownBearer = await httpRequest(hubAUrl, "POST", "/api/v1/models/authorize-invocation", {
    token: state.zhangsanHubToken,
    headers: enterpriseHeaders(entId),
    body: {
      invocationId: `inv-s5-no-bearer-${h.runId}`,
      spaceId: `ent:${entId}`,
      ownerUserId: h.corpA.members.zhangsan!.memberId,
      capabilitySlot: "chat",
      costBearer: null,
      estimatedCostMicros: 50,
    },
  });
  const sideEffectPending = await httpRequest(hubAUrl, "POST", "/api/v1/models/authorize-invocation", {
    token: state.zhangsanHubToken,
    headers: enterpriseHeaders(entId),
    body: {
      invocationId: `inv-s5-sideeffect-${h.runId}`,
      spaceId: `ent:${entId}`,
      ownerUserId: h.corpA.members.zhangsan!.memberId,
      capabilitySlot: "chat",
      costBearer: { enterpriseId: entId, projectId: state.projectReportId, memberId: h.corpA.members.zhangsan!.memberId },
      sideEffectPending: true,
      estimatedCostMicros: 50,
    },
  });
  rec.assert(
    unknownBearer.data?.allowed === false &&
      unknownBearer.data?.decision === "cost_bearer_unknown" &&
      sideEffectPending.data?.allowed === false &&
      sideEffectPending.data?.decision === "paused_needs_verification" &&
      sideEffectPending.data?.allowReplay === false,
    "Unknown cost bearer & uncertain external side-effect pause without blind replay",
    `unknownBearer=${unknownBearer.data?.decision}, sideEffect=${sideEffectPending.data?.decision}, allowReplay=${sideEffectPending.data?.allowReplay}`
  );

  // 6. REAL Cross-Repo Schema Check: Main HubModelClient batch usage-reports format vs Hub single-event schema
  const mainBatchAttempt = await httpRequest(hubAUrl, "POST", "/api/v1/models/usage-reports", {
    headers: {
      "X-Hub-Internal-Token": h.hubInternalToken,
      "X-OutcomeGo-Enterprise-Id": entId,
    },
    body: {
      enterpriseId: entId,
      instanceId: h.procs.empZhangsan.env.OUTCOMEGO_INSTANCE_ID,
      events: [usageBody],
    },
  });
  if (mainBatchAttempt.status === 200) {
    rec.assert(true, "Hub /api/v1/models/usage-reports accepts Main Server batch format", "HTTP 200");
  } else {
    rec.record(
      "Hub /api/v1/models/usage-reports accepts Main Server HubModelClient batch payload",
      false,
      `REAL CROSS-REPO FAILURE: Hub-A rejected Main Server batch payload ({ enterpriseId, instanceId, events: [...] }) with HTTP ${mainBatchAttempt.status} (${mainBatchAttempt.rawText.slice(0, 200)})`,
      {
        id: "MISMATCH-003",
        severity: "HIGH",
        scenarioId: 5,
        title: "Main Server HubModelClient posts batch { events: [...] } with Authorization: Bearer to /api/v1/models/usage-reports, whereas Hub expects a single UsageReportRequest object with X-Hub-Internal-Token",
        mainRepoLocation: "apps/server/src/services/model-governance/hub-model-client.ts:106-113,207-229",
        hubRepoLocation: "Hub 003 public usage-reports contract (POST /api/v1/models/usage-reports)",
        evidence: `POST /api/v1/models/usage-reports with Main Server's { enterpriseId, instanceId, events: [...] } returned HTTP ${mainBatchAttempt.status}. Additionally, HubModelClient sends Authorization: Bearer <hubInstanceToken> instead of X-Hub-Internal-Token, and authorizeInvocation() expects { handle, gatewayUrl, invocationToken } while Hub returns { allowed, decision, executionLeaseId }.`,
        suggestedFix: "Align /api/v1/models/usage-reports (support single & batch or emit single events in HubModelClient), unify internal auth header to X-Hub-Internal-Token, and align authorize-invocation request/response fields (capabilitySlot vs capability, executionLeaseId vs handle/invocationToken).",
      }
    );
  }
}

export async function runScenario6(
  h: E2EHarness,
  state: SharedScenarioState,
  rec: ScenarioRecorder
): Promise<void> {
  const hubAUrl = h.procs.hubA.url;
  const entId = h.corpA.enterpriseId;

  // 1. Submit dirty role template with leaked secret -> blocked by Hub 006 deterministic sanitizer
  const dirtySubmit = await httpRequest(hubAUrl, "POST", "/api/v1/templates/submissions", {
    token: state.zhangsanHubToken,
    headers: enterpriseHeaders(entId),
    body: {
      templateType: "role_bot",
      slug: `finance-role-dirty-${h.runId}`,
      name: "Dirty Finance Role",
      description: "Contains leaked secret",
      professionalCapabilityLayer: {
        roleTitle: "Finance Assistant",
        systemInstructions: "Use sk-1234567890abcdefghijklmnop to fetch reports",
        responsibilities: ["Reconcile monthly expenses"],
      },
    },
  });
  rec.assert(
    dirtySubmit.status === 422 && dirtySubmit.data?.error?.code === "sanitization_blocked",
    "Hub-A 006 deterministic sanitizer blocks role template containing secrets",
    `HTTP ${dirtySubmit.status}, code=${dirtySubmit.data?.error?.code}`
  );

  // 2. Submit clean role template (with disallowed personal model field to prove stripping) -> review & approve
  const cleanSubmit = await httpRequest(hubAUrl, "POST", "/api/v1/templates/submissions", {
    token: state.zhangsanHubToken,
    headers: enterpriseHeaders(entId),
    body: {
      templateType: "role_bot",
      slug: `finance-analyst-role-${h.runId}`,
      name: "Enterprise Finance Analyst Role",
      description: "Standard sanitized finance role template",
      audienceScopeType: "ENTERPRISE",
      capabilityHints: ["structured_json", "document_analysis"],
      professionalCapabilityLayer: {
        roleTitle: "Finance Analyst",
        responsibilities: ["Summarize quarterly revenue and costs"],
        operatingRules: ["Never disclose raw payroll data"],
        systemInstructions: "Produce concise sanitized financial summaries.",
        personalModelOverride: "gpt-4-personal",
      },
    },
  });
  state.roleTemplateId = cleanSubmit.data?.template?.templateId ?? cleanSubmit.data?.templateId ?? "";
  const reviewRes = await httpRequest(
    hubAUrl,
    "POST",
    `/api/v1/admin/templates/${state.roleTemplateId}/versions/1/review`,
    {
      token: state.adminAToken,
      headers: enterpriseHeaders(entId),
      body: { decision: "approve", comment: "Approved after sanitization review" },
    }
  );
  rec.assert(
    cleanSubmit.status === 201 && Boolean(state.roleTemplateId) && reviewRes.status === 200,
    "Clean role template passes Hub-A 006 sanitization and admin review approval",
    `submit HTTP ${cleanSubmit.status}, templateId=${state.roleTemplateId}, review HTTP ${reviewRes.status}`
  );

  // 3. Zhangsan, Lisi, Wangwu each run Hub-A instantiation-check & create their own independent Bots
  const employees = [
    {
      key: "zhangsan" as const,
      token: state.zhangsanHubToken,
      memberId: h.corpA.members.zhangsan!.memberId,
      empUrl: h.procs.empZhangsan.url,
      empAuth: state.zhangsanEmpAuth,
      instanceId: h.procs.empZhangsan.env.OUTCOMEGO_INSTANCE_ID!,
      botName: "Finance Assistant",
    },
    {
      key: "lisi" as const,
      token: state.lisiHubToken,
      memberId: h.corpA.members.lisi!.memberId,
      empUrl: h.procs.empLisi.url,
      empAuth: state.lisiEmpAuth,
      instanceId: h.procs.empLisi.env.OUTCOMEGO_INSTANCE_ID!,
      botName: "Finance Assistant (Lisi)",
    },
    {
      key: "wangwu" as const,
      token: state.wangwuHubToken,
      memberId: h.corpA.members.wangwu!.memberId,
      empUrl: h.procs.empWangwu.url,
      empAuth: state.wangwuEmpAuth,
      instanceId: h.procs.empWangwu.env.OUTCOMEGO_INSTANCE_ID!,
      botName: "Finance Assistant (Wangwu)",
    },
  ];

  const createdBotIds: string[] = [];
  const botCreateErrors: string[] = [];
  let allChecksEnforcedBoundaries = true;
  for (const emp of employees) {
    const checkRes = await httpRequest(
      hubAUrl,
      "POST",
      `/api/v1/templates/${state.roleTemplateId}/versions/1/instantiation-check`,
      {
        token: emp.token,
        headers: enterpriseHeaders(entId),
        body: {
          triggerType: "manual_import",
          personalModelOverride: "my-local-ollama",
          reauth: {
            ownerMemberId: emp.memberId,
            projectId: state.projectReportId,
            projectOrDeptRef: "Operating Report Q4",
            executionEnvironment: {
              environmentId: "comp-normal",
              environmentKind: "cloud_computer",
              verified: true,
            },
          },
        },
      }
    );
    if (
      checkRes.status !== 200 ||
      checkRes.data?.decision !== "ALLOW" ||
      checkRes.data?.ownershipBoundary?.singleOwnerOnly !== true ||
      checkRes.data?.ownershipBoundary?.publisherHasControl !== false ||
      checkRes.data?.ownershipBoundary?.adminHasControl !== false ||
      checkRes.data?.modelPolicy?.personalBindingsIgnored !== true
    ) {
      allChecksEnforcedBoundaries = false;
    }

    const botRes = await httpRequest(emp.empUrl, "POST", "/api/bots", {
      token: emp.empAuth.token ?? undefined,
      cookie: emp.empAuth.cookie ?? undefined,
      headers: mainEnterpriseHeaders(),
      body: {
        clientRequestId: `tpl-bot-${emp.key}-${h.runId}`,
        name: emp.botName,
        title: "Finance Analyst",
        description: `Instantiated from template ${state.roleTemplateId}`,
      },
    });
    const botId = botRes.data?.id as string;
    if (!botId) {
      botCreateErrors.push(`${emp.key}:HTTP ${botRes.status}:${botRes.rawText.slice(0, 120)}`);
    } else {
      // Simulate worker provisioning completion so Bot is active for memory/conversation tests
      const dbKey =
        emp.key === "zhangsan" ? "emp_zhangsan" : emp.key === "lisi" ? "emp_lisi" : "emp_wangwu";
      await h.queryDb(dbKey, `UPDATE "outcomego_bot" SET status = 'active' WHERE id = $1`, [botId]);
      createdBotIds.push(botId);
      // Register each independent bot in Hub-A 008 ledger
      await httpRequest(hubAUrl, "POST", "/api/v1/admin/handovers/bots", {
        token: state.ownerAToken,
        headers: enterpriseHeaders(entId),
        body: {
          botId,
          botName: emp.botName,
          ownerUserId: emp.memberId,
          boundInstanceId: emp.instanceId,
        },
      });
    }
  }

  state.zhangsanFinanceBotId = createdBotIds[0] ?? "";
  state.lisiBotId = createdBotIds[1] ?? "";
  state.wangwuBotId = createdBotIds[2] ?? "";

  // Write distinct private memories on Zhangsan & Lisi bots and verify strict isolation
  await httpRequest(
    h.procs.empZhangsan.url,
    "POST",
    `/api/bots/${state.zhangsanFinanceBotId}/memories`,
    {
      token: state.zhangsanEmpAuth.token ?? undefined,
      cookie: state.zhangsanEmpAuth.cookie ?? undefined,
      headers: mainEnterpriseHeaders(),
      body: { content: "ZHANGSAN_PRIVATE_PREF: likes bullet tables", kind: "profile" },
    }
  );
  await httpRequest(h.procs.empLisi.url, "POST", `/api/bots/${state.lisiBotId}/memories`, {
    token: state.lisiEmpAuth.token ?? undefined,
    cookie: state.lisiEmpAuth.cookie ?? undefined,
    headers: mainEnterpriseHeaders(),
    body: { content: "LISI_PRIVATE_PREF: prefers quarterly charts", kind: "profile" },
  });
  const lisiMemories = await httpRequest(
    h.procs.empLisi.url,
    "GET",
    `/api/bots/${state.lisiBotId}/memories`,
    {
      token: state.lisiEmpAuth.token ?? undefined,
      cookie: state.lisiEmpAuth.cookie ?? undefined,
      headers: mainEnterpriseHeaders(),
    }
  );
  const lisiMemText = JSON.stringify(lisiMemories.data ?? {});

  // Verify Hub-A 008 verify-control blocks Lisi AND Enterprise Admin from controlling Zhangsan's Bot
  const [lisiCtrlZs, adminCtrlZs, zsCtrlSelf] = await Promise.all([
    httpRequest(hubAUrl, "POST", `/api/v1/handovers/bots/${state.zhangsanFinanceBotId}/verify-control`, {
      token: state.lisiHubToken,
      headers: enterpriseHeaders(entId),
      body: { claimedOwnershipEpoch: 1 },
    }),
    httpRequest(hubAUrl, "POST", `/api/v1/handovers/bots/${state.zhangsanFinanceBotId}/verify-control`, {
      token: state.adminAToken,
      headers: enterpriseHeaders(entId),
      body: { claimedOwnershipEpoch: 1 },
    }),
    httpRequest(hubAUrl, "POST", `/api/v1/handovers/bots/${state.zhangsanFinanceBotId}/verify-control`, {
      token: state.zhangsanHubToken,
      headers: enterpriseHeaders(entId),
      body: { claimedOwnershipEpoch: 1 },
    }),
  ]);

  rec.assert(
    allChecksEnforcedBoundaries &&
      createdBotIds.length === 3 &&
      new Set(createdBotIds).size === 3 &&
      !lisiMemText.includes("ZHANGSAN_PRIVATE_PREF") &&
      lisiMemText.includes("LISI_PRIVATE_PREF") &&
      lisiCtrlZs.status === 403 &&
      adminCtrlZs.status === 403 &&
      zsCtrlSelf.status === 200 &&
      zsCtrlSelf.data?.allowed === true,
    "3 employees instantiate distinct isolated Bots; colleagues and admins cannot control others' Bots",
    `uniqueBotIds=${new Set(createdBotIds).size}, boundariesOk=${allChecksEnforcedBoundaries}, lisiHasOwnMem=${lisiMemText.includes("LISI_PRIVATE_PREF")}, memoryIsolated=${!lisiMemText.includes("ZHANGSAN_PRIVATE_PREF")}, lisiCtrlHTTP=${lisiCtrlZs.status}, adminCtrlHTTP=${adminCtrlZs.status}, selfCtrlHTTP=${zsCtrlSelf.status}`
  );
}

export async function runScenario7(
  h: E2EHarness,
  state: SharedScenarioState,
  rec: ScenarioRecorder
): Promise<void> {
  const hubAUrl = h.procs.hubA.url;
  const entId = h.corpA.enterpriseId;

  // 1. Directory query via Hub-A 005
  const dirRes = await httpRequest(hubAUrl, "GET", `/api/v1/collab/directory?projectId=${state.projectReportId}`, {
    token: state.zhangsanHubToken,
    headers: enterpriseHeaders(entId),
  });
  const dirEntries = dirRes.data?.items ?? dirRes.data?.entries ?? [];
  rec.assert(
    dirRes.status === 200 && Array.isArray(dirEntries) && dirEntries.length >= 1,
    "Zhangsan queries Hub-A 005 enterprise directory for Operating Report project",
    `HTTP ${dirRes.status}, entries=${dirEntries.length}`
  );

  // 2. Zhangsan creates delegation to Lisi (and tests reject + narrow + accept)
  const originOutcomeRef = `outcome://corp-a/operating-report-${h.runId}`;
  const delRejectCreate = await httpRequest(hubAUrl, "POST", "/api/v1/collab/delegations", {
    token: state.zhangsanHubToken,
    headers: enterpriseHeaders(entId),
    body: {
      receiverUserId: h.corpA.members.lisi!.memberId,
      originOutcomeRef: `${originOutcomeRef}-reject`,
      purpose: "cost_summary",
      goalSummary: "Draft cost breakdown",
      expectedDeliverable: "cost_summary_table",
      projectId: state.projectReportId,
      requestedScope: {
        purposes: ["cost_summary"],
        dataScopes: ["approved_cost_ledger"],
        deliverableTypes: ["cost_summary_table"],
        allowedProjectIds: [state.projectReportId],
      },
      idempotencyKey: `del-rej-${h.runId}`,
    },
  });
  const rejId = delRejectCreate.data?.delegation?.delegation_id as string;
  const rejDecision = await httpRequest(hubAUrl, "POST", `/api/v1/collab/delegations/${rejId}/decision`, {
    token: state.lisiHubToken,
    headers: enterpriseHeaders(entId),
    body: { decision: "reject", reason: "Insufficient capacity this week" },
  });

  // Main delegation accepted with narrowed scope
  const delMainCreate = await httpRequest(hubAUrl, "POST", "/api/v1/collab/delegations", {
    token: state.zhangsanHubToken,
    headers: enterpriseHeaders(entId),
    body: {
      receiverUserId: h.corpA.members.lisi!.memberId,
      originOutcomeRef,
      purpose: "operating_report_cost_summary",
      goalSummary: "Compile Q4 operating cost summary",
      expectedDeliverable: "sanitized_cost_summary",
      projectId: state.projectReportId,
      requestedScope: {
        purposes: ["operating_report_cost_summary"],
        dataScopes: ["approved_cost_ledger", "dept_budget_summary"],
        deliverableTypes: ["sanitized_cost_summary"],
        allowedProjectIds: [state.projectReportId],
      },
      idempotencyKey: `del-main-${h.runId}`,
    },
  });
  const delId = delMainCreate.data?.delegation?.delegation_id as string;
  const acceptNarrow = await httpRequest(hubAUrl, "POST", `/api/v1/collab/delegations/${delId}/decision`, {
    token: state.lisiHubToken,
    headers: enterpriseHeaders(entId),
    body: {
      decision: "narrow_accept",
      narrowedScope: {
        purposes: ["operating_report_cost_summary"],
        dataScopes: ["approved_cost_ledger"],
        deliverableTypes: ["sanitized_cost_summary"],
        allowedProjectIds: [state.projectReportId],
      },
    },
  });
  // Verify minimal handover manifest auto-generated on first delegation
  const manifestRes = await httpRequest(
    hubAUrl,
    "GET",
    `/api/v1/collab/handover-manifests/${encodeURIComponent(originOutcomeRef)}`,
    { token: state.zhangsanHubToken, headers: enterpriseHeaders(entId) }
  );
  rec.assert(
    rejDecision.status === 200 &&
      rejDecision.data?.delegation?.status === "rejected" &&
      acceptNarrow.status === 200 &&
      (acceptNarrow.data?.delegation?.status === "accepted" ||
        acceptNarrow.data?.delegation?.status === "accepted_narrowed") &&
      manifestRes.status === 200 &&
      Boolean(manifestRes.data?.manifest),
    "Lisi can reject or narrow-accept delegation, and first delegation creates Minimal Handover Manifest",
    `rejectStatus=${rejDecision.data?.delegation?.status}, acceptStatus=${acceptNarrow.data?.delegation?.status}, manifestHTTP=${manifestRes.status}`
  );

  // 3. Lisi forwards to Wangwu preserving origin initiator Zhangsan; scope expansion -> 403
  const expandForward = await httpRequest(hubAUrl, "POST", `/api/v1/collab/delegations/${delId}/forward`, {
    token: state.lisiHubToken,
    headers: enterpriseHeaders(entId),
    body: {
      targetReceiverUserId: h.corpA.members.wangwu!.memberId,
      purpose: "operating_report_cost_summary",
      expectedDeliverable: "sanitized_cost_summary",
      requestedScope: {
        purposes: ["operating_report_cost_summary"],
        dataScopes: ["approved_cost_ledger", "raw_payroll_sheet"],
        deliverableTypes: ["sanitized_cost_summary"],
        allowedProjectIds: [state.projectReportId],
      },
      idempotencyKey: `fwd-expand-${h.runId}`,
    },
  });
  const validForward = await httpRequest(hubAUrl, "POST", `/api/v1/collab/delegations/${delId}/forward`, {
    token: state.lisiHubToken,
    headers: enterpriseHeaders(entId),
    body: {
      targetReceiverUserId: h.corpA.members.wangwu!.memberId,
      purpose: "operating_report_cost_summary",
      expectedDeliverable: "sanitized_cost_summary",
      requestedScope: {
        purposes: ["operating_report_cost_summary"],
        dataScopes: ["approved_cost_ledger"],
        deliverableTypes: ["sanitized_cost_summary"],
        allowedProjectIds: [state.projectReportId],
      },
      idempotencyKey: `fwd-ok-${h.runId}`,
    },
  });
  rec.assert(
    expandForward.status === 403 &&
      validForward.status === 201 &&
      validForward.data?.delegation?.origin_initiator_user_id === h.corpA.members.zhangsan!.memberId,
    "Origin-preserving forward blocks scope expansion (403) and preserves Zhangsan as origin initiator",
    `expandForwardHTTP=${expandForward.status}, validForwardHTTP=${validForward.status}, originInitiatorMatches=${validForward.data?.delegation?.origin_initiator_user_id === h.corpA.members.zhangsan!.memberId}`
  );

  // 4. Delivery privacy whitelist, idempotency, acceptance lock rejecting late receipt
  await httpRequest(hubAUrl, "POST", `/api/v1/collab/delegations/${delId}/start`, {
    token: state.lisiHubToken,
    headers: enterpriseHeaders(entId),
  });
  const dirtyDelivery = await httpRequest(hubAUrl, "POST", `/api/v1/collab/delegations/${delId}/deliveries`, {
    token: state.lisiHubToken,
    headers: enterpriseHeaders(entId),
    body: {
      deliveryVersion: 1,
      summary: "Here is raw payroll",
      privateChats: ["secret dm"],
      idempotencyKey: `dlv-dirty-${h.runId}`,
    },
  });
  const cleanDeliveryBody = {
    deliveryVersion: 1,
    summary: "Q4 operating cost total: 1.2M (sanitized summary)",
    disclosedDataScopes: ["approved_cost_ledger"],
    authorizedEvidenceRefs: [
      {
        refId: "ev-q4-01",
        label: "Approved Ledger Summary",
        kind: "approved_summary",
      },
    ],
    uncoveredGaps: [],
    idempotencyKey: `dlv-clean-${h.runId}`,
  };
  const dlv1 = await httpRequest(hubAUrl, "POST", `/api/v1/collab/delegations/${delId}/deliveries`, {
    token: state.lisiHubToken,
    headers: enterpriseHeaders(entId),
    body: cleanDeliveryBody,
  });
  const dlv2 = await httpRequest(hubAUrl, "POST", `/api/v1/collab/delegations/${delId}/deliveries`, {
    token: state.lisiHubToken,
    headers: enterpriseHeaders(entId),
    body: cleanDeliveryBody,
  });
  const acceptRes = await httpRequest(hubAUrl, "POST", `/api/v1/collab/delegations/${delId}/acceptance`, {
    token: state.zhangsanHubToken,
    headers: enterpriseHeaders(entId),
    body: { decision: "approve", deliveryVersion: 1, comment: "Verified sanitized deliverable" },
  });
  const lateDelivery = await httpRequest(hubAUrl, "POST", `/api/v1/collab/delegations/${delId}/deliveries`, {
    token: state.lisiHubToken,
    headers: enterpriseHeaders(entId),
    body: {
      deliveryVersion: 2,
      summary: "Late overwritten payload",
      disclosedDataScopes: ["approved_cost_ledger"],
      authorizedEvidenceRefs: [],
      uncoveredGaps: [],
      idempotencyKey: `dlv-late-${h.runId}`,
    },
  });
  rec.assert(
    dirtyDelivery.status === 403 &&
      dlv1.status === 201 &&
      dlv2.status === 200 &&
      dlv2.data?.idempotentReplay === true &&
      acceptRes.status === 200 &&
      (acceptRes.data?.delegation?.status === "verified_accepted" ||
        acceptRes.data?.delegation?.status === "accepted_locked") &&
      (lateDelivery.status === 409 || lateDelivery.data?.lateReceiptNotice === true),
    "Delivery blocks private fields (403), deduplicates retries, and acceptance lock prevents late overwrite",
    `dirtyHTTP=${dirtyDelivery.status}, dlv1=${dlv1.status}, dlv2Replay=${dlv2.data?.idempotentReplay}, accept=${acceptRes.data?.delegation?.status}, lateHTTP=${lateDelivery.status} (lateNotice=${lateDelivery.data?.lateReceiptNotice})`
  );

  // 5. Guest isolation: guest cannot create delegations or forward
  const guestDelegate = await httpRequest(hubAUrl, "POST", "/api/v1/collab/delegations", {
    token: state.guestHubToken,
    headers: enterpriseHeaders(entId),
    body: {
      receiverUserId: h.corpA.members.lisi!.memberId,
      originOutcomeRef: `outcome://corp-a/guest-attempt-${h.runId}`,
      purpose: "guest_probe",
      goalSummary: "Guest trying to delegate",
      expectedDeliverable: "summary",
      projectId: state.projectReportId,
      requestedScope: {
        purposes: ["guest_probe"],
        dataScopes: ["approved_cost_ledger"],
        deliverableTypes: ["summary"],
        allowedProjectIds: [state.projectReportId],
      },
      idempotencyKey: `del-guest-${h.runId}`,
    },
  });
  rec.assert(
    guestDelegate.status === 403,
    "External Guest is blocked from initiating cross-employee delegations (403)",
    `guestDelegateHTTP=${guestDelegate.status}`
  );

  // 6. REAL Cross-Repo Test: emp_zhangsan /api/enterprise/collab/directory -> Hub-A 005
  const empDirRes = await httpRequest(
    h.procs.empZhangsan.url,
    "GET",
    `/api/enterprise/collab/directory?projectId=${state.projectReportId}`,
    {
      token: state.zhangsanEmpAuth.token ?? undefined,
      cookie: state.zhangsanEmpAuth.cookie ?? undefined,
      headers: mainEnterpriseHeaders(),
    }
  );
  if (empDirRes.status === 200 && Array.isArray(empDirRes.data?.entries)) {
    rec.assert(
      true,
      "emp_zhangsan EnterpriseHubCollabClient queries Hub-A /api/v1/collab/directory",
      `HTTP 200, entries=${empDirRes.data.entries.length}`
    );
  } else {
    rec.record(
      "emp_zhangsan EnterpriseHubCollabClient queries Hub-A /api/v1/collab/directory",
      false,
      `REAL CROSS-REPO FAILURE: emp_zhangsan GET /api/enterprise/collab/directory returned HTTP ${empDirRes.status} (${empDirRes.rawText.slice(0, 220)})`,
      {
        id: "MISMATCH-004",
        severity: "HIGH",
        scenarioId: 7,
        title: "Main Server EnterpriseHubCollabClient has multiple route/method/query/auth mismatches against Hub 005 /api/v1/collab/*",
        mainRepoLocation: "apps/server/src/services/enterprise-hub-collab-client.ts:402-675",
        hubRepoLocation: "Hub 005 public collaboration contract (/api/v1/collab/*)",
        evidence: `emp_zhangsan GET /api/enterprise/collab/directory failed with HTTP ${empDirRes.status}: ${empDirRes.rawText.slice(0, 200)}. Confirmed protocol divergences: (1) Main sends Bearer hubInstanceToken + x-enterprise-id instead of Hub session or X-Hub-Internal-Token + X-OutcomeGo-Enterprise-Id; (2) Main calls /deliver vs Hub /deliveries; (3) Main calls /progress, GET /channels, GET /auto-accept-policy, PUT /auto-accept-rules, /revocations/abort-ack, /events which differ from Hub 005 routes (/start, POST /auto-accept-rules); (4) query params q vs search, afterSequence vs afterSeq.`,
        suggestedFix: "Align EnterpriseHubCollabClient paths, methods, query params, and auth headers with Hub 005 routes (or add matching server-to-Hub internal auth support in Hub 005 collab/routes.ts).",
      }
    );
  }
}
