import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { PersonalEnterpriseTokenUsageView } from "@outcomego/contracts/model-governance";
import type { VoiceSettingsView } from "@outcomego/contracts/voice";
import { isEnterpriseBlockedSettingsAnchor } from "../src/renderer/lib/app-deep-links";
import {
  extractRunSideEffectSummaries,
  findPausedVerificationRun,
  mapVerificationActionToDecision,
} from "../src/renderer/components/outcomego/paused-verification-card";
import { formatEnterpriseTokenUsageDisplay } from "../src/renderer/components/outcomego/settings/enterprise-token-usage";
import { visibleSettingsNavigation } from "../src/renderer/components/outcomego/settings/navigation";
import { getVoiceSettingsUiCapabilities } from "../src/renderer/components/outcomego/settings/realtime-voice";

const sampleVoiceView = (overrides: Partial<VoiceSettingsView> = {}): VoiceSettingsView => ({
  enabled: true,
  defaultProvider: "volcengine",
  providers: {
    volcengine: {
      configured: true,
      stt: true,
      tts: true,
      baseUrl: "https://openspeech.bytedance.com",
      apiKeySuffix: "1234",
    },
    deepgram: {
      configured: false,
      stt: false,
      tts: false,
      baseUrl: "https://api.deepgram.com",
      apiKeySuffix: null,
    },
  },
  sttModel: "",
  ttsModel: "",
  voice: "",
  language: "zh-CN",
  narrationModel: "",
  capabilities: {
    splitSpeech: true,
    pauseOutput: true,
    pushToTalk: true,
    managedModels: true,
  },
  ...overrides,
});

describe("017.2 Enterprise model settings hiding across Desktop & Web", () => {
  test("replaces Model settings tab with Token usage in enterprise spaces while preserving personal spaces", () => {
    const personalDesktop = visibleSettingsNavigation(false, false);
    expect(personalDesktop.find((item) => item.id === "model")?.label).toBe("Model");

    const enterpriseDesktop = visibleSettingsNavigation(false, true);
    expect(enterpriseDesktop.find((item) => item.id === "model")?.label).toBe("Token usage");

    const enterpriseHosted = visibleSettingsNavigation(true, true);
    expect(enterpriseHosted.find((item) => item.id === "model")?.label).toBe("Token usage");
    expect(enterpriseHosted.some((item) => item.id === "keyboard" || item.id === "computer")).toBe(
      false
    );
  });

  test("blocks inference-* deep-link settings anchors in enterprise spaces", () => {
    expect(isEnterpriseBlockedSettingsAnchor("inference-provider")).toBe(true);
    expect(isEnterpriseBlockedSettingsAnchor("inference-model")).toBe(true);
    expect(isEnterpriseBlockedSettingsAnchor("inference-reasoning")).toBe(true);
    expect(isEnterpriseBlockedSettingsAnchor("theme")).toBe(false);
    expect(isEnterpriseBlockedSettingsAnchor("goal-roles")).toBe(false);
  });

  test("locks down realtime voice UI when active space is enterprise while keeping 002.2 personal local voice intact", () => {
    const personalUi = getVoiceSettingsUiCapabilities(sampleVoiceView(), "personal");
    expect(personalUi.isEnterprise).toBe(false);
    expect(personalUi.showModelControls).toBe(true);
    expect(personalUi.showRouting).toBe(true);
    expect(personalUi.showLocalModels).toBe(true);

    // Even if server omits workspaceScope, client enterprise space mode enforces full lock-down.
    const enterpriseUi = getVoiceSettingsUiCapabilities(sampleVoiceView(), "enterprise");
    expect(enterpriseUi.isEnterprise).toBe(true);
    expect(enterpriseUi.showEnterpriseNotice).toBe(true);
    expect(enterpriseUi.showModelControls).toBe(false);
    expect(enterpriseUi.showProviderAndCredentials).toBe(false);
    expect(enterpriseUi.showNarrationModel).toBe(false);
    expect(enterpriseUi.showRouting).toBe(false);
    expect(enterpriseUi.showLocalModels).toBe(false);
    expect(enterpriseUi.showChecksAndPreview).toBe(false);
  });

  test("enforces enterprise model hiding guards in every UI entry component", () => {
    const rendererRoot = resolve(import.meta.dir, "../src/renderer");
    const guardedFiles = [
      "components/outcomego/settings/model.tsx",
      "components/outcomego/settings/image-generation.tsx",
      "components/outcomego/settings/transcription.tsx",
      "components/outcomego/settings/realtime-voice.tsx",
      "components/outcomego/settings/outcome-role-settings.tsx",
      "components/outcomego/settings/bot-image-generation-setting.tsx",
      "components/outcomego/outcomes/thread/outcome-thread-panel.tsx",
      "components/outcomego/inspector.tsx",
      "components/outcomego/routine-panel.tsx",
      "components/outcomego/onboarding.tsx",
      "components/outcomego/model-status-banner.tsx",
    ];
    for (const rel of guardedFiles) {
      const source = readFileSync(resolve(rendererRoot, rel), "utf8");
      expect(source).toContain("isEnterpriseSpace");
    }
  });
});

describe("017.2 Read-only personal enterprise Token usage & manual verification decisions", () => {
  test("never coerces missing, unknown, updating, or not_applicable token counts to 0 and flags incomplete records", () => {
    const unknownView: PersonalEnterpriseTokenUsageView = {
      spaceMode: "enterprise",
      spaceId: "ent-1",
      status: "unknown",
      totalTokens: null,
      inputTokens: null,
      outputTokens: null,
      windowLabel: "current_period",
      updatedAt: null,
    };
    const unknownFormatted = formatEnterpriseTokenUsageDisplay(unknownView);
    expect(unknownFormatted.totalLabel).toBe("Unknown");
    expect(unknownFormatted.inputLabel).toBe("Unknown");
    expect(unknownFormatted.outputLabel).toBe("Unknown");
    expect(unknownFormatted.totalLabel).not.toBe("0");
    expect(unknownFormatted.hasIncompleteRecords).toBe(true);
    expect(unknownFormatted.statusNote).toBeTruthy();

    const updatingView: PersonalEnterpriseTokenUsageView = {
      spaceMode: "enterprise",
      spaceId: "ent-1",
      status: "updating",
      totalTokens: null,
      windowLabel: "current_period",
      updatedAt: null,
    };
    const updatingFormatted = formatEnterpriseTokenUsageDisplay(updatingView);
    expect(updatingFormatted.totalLabel).toBe("Updating…");
    expect(updatingFormatted.totalLabel).not.toBe("0");
    expect(updatingFormatted.hasIncompleteRecords).toBe(true);

    const notApplicableView: PersonalEnterpriseTokenUsageView = {
      spaceMode: "enterprise",
      spaceId: "ent-1",
      status: "not_applicable",
      totalTokens: null,
      windowLabel: "current_period",
      updatedAt: null,
    };
    expect(formatEnterpriseTokenUsageDisplay(notApplicableView).totalLabel).toBe("Not applicable");

    // Partial record (total ready, input null) -> input shows Unknown, incomplete flagged.
    const partialView: PersonalEnterpriseTokenUsageView = {
      spaceMode: "enterprise",
      spaceId: "ent-1",
      status: "ready",
      totalTokens: 4200,
      inputTokens: null,
      outputTokens: 1200,
      windowLabel: "last_30_days",
      updatedAt: "2026-12-15T10:00:00.000Z",
    };
    const partialFormatted = formatEnterpriseTokenUsageDisplay(partialView);
    expect(partialFormatted.totalLabel).toBe("4,200");
    expect(partialFormatted.inputLabel).toBe("Unknown");
    expect(partialFormatted.outputLabel).toBe("1,200");
    expect(partialFormatted.windowLabel).toBe("Last 30 days");
    expect(partialFormatted.hasIncompleteRecords).toBe(true);
    expect(partialFormatted.statusNote).toBeTruthy();

    // Legitimate zero when status === "ready" & totalTokens === 0 renders "0".
    const zeroView: PersonalEnterpriseTokenUsageView = {
      spaceMode: "enterprise",
      spaceId: "ent-1",
      status: "ready",
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      windowLabel: "current_period",
      updatedAt: "2026-12-15T10:00:00.000Z",
    };
    const zeroFormatted = formatEnterpriseTokenUsageDisplay(zeroView);
    expect(zeroFormatted.totalLabel).toBe("0");
    expect(zeroFormatted.hasIncompleteRecords).toBe(false);
    expect(zeroFormatted.statusNote).toBeNull();
  });

  test("maps paused_needs_verification user actions to canonical PauseVerificationDecision values", () => {
    expect(mapVerificationActionToDecision("mark_verified_and_continue")).toBe("verified_continue");
    expect(mapVerificationActionToDecision("confirm_no_effect_and_retry")).toBe("no_effect_retry");
    expect(mapVerificationActionToDecision("terminate")).toBe("terminate");
  });

  test("detects paused runs requiring external side-effect verification and mounts PausedVerificationCard in ChatPane", () => {
    const pausedRun = findPausedVerificationRun(
      undefined,
      [
        {
          id: "run-done",
          channelId: "ch-1",
          status: "completed",
          externalSideEffectState: "pending_verify",
        },
        {
          id: "run-other-channel",
          channelId: "ch-2",
          status: "failed",
          pauseReasonCode: "paused_needs_verification",
        },
        {
          id: "run-paused",
          channelId: "ch-1",
          status: "failed",
          pauseReasonCode: "paused_needs_verification",
          externalSideEffectState: "pending_verify",
          pauseSummary: {
            sideEffects: [
              {
                actionId: "act-1",
                actionType: "email.send",
                classification: "external_side_effect",
                targetSummary: "ops@corp.test",
                status: "pending",
                initiatedAt: "2026-12-15T10:00:00.000Z",
              },
            ],
          },
        },
      ],
      "ch-1"
    );
    expect(pausedRun?.id).toBe("run-paused");
    expect(extractRunSideEffectSummaries(pausedRun?.pauseSummary)).toEqual([
      {
        actionId: "act-1",
        actionType: "email.send",
        classification: "external_side_effect",
        targetSummary: "ops@corp.test",
        status: "pending",
        initiatedAt: "2026-12-15T10:00:00.000Z",
        resolvedAt: null,
      },
    ]);

    const chatPaneSource = readFileSync(
      resolve(import.meta.dir, "../src/renderer/components/outcomego/chat-pane.tsx"),
      "utf8"
    );
    expect(chatPaneSource).toContain("PausedVerificationCard");
    expect(chatPaneSource).toContain("resolvePausedRunVerification");
  });
});
