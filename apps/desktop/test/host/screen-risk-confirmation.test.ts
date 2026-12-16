import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HostScreenActionInput } from "@outcomego/contracts/host-screen";
import { createComputerSettingsStore } from "../../src/main/computer-settings";
import type { ScreenAccessibilityElementInfo } from "../../src/main/host/screen/backend";
import {
  awaitConfirmationWithTimeout,
  type ScreenActionConfirmer,
  type ScreenConfirmationRequest,
} from "../../src/main/host/screen/confirmation";
import { ScreenController } from "../../src/main/host/screen/controller";
import { FakeScreenBackend } from "../../src/main/host/screen/fake-backend";
import { createHostScreenLogger, type HostScreenLogEntry } from "../../src/main/host/screen/log";
import {
  assessHighRiskAction,
  DEFAULT_HIGH_RISK_RULE_CONFIG,
  normalizeHighRiskRuleConfig,
  type HighRiskCategory,
} from "../../src/main/host/screen/risk-guard";

interface RiskChecklistCase {
  name: string;
  action: HostScreenActionInput;
  element?: ScreenAccessibilityElementInfo | null;
  expectedCategory: HighRiskCategory | null;
}

/**
 * Checklist of high-risk actions that MUST be caught (false-negative prevention / 漏判清单).
 */
const FALSE_NEGATIVE_CHECKLIST: readonly RiskChecklistCase[] = [
  // --- Send ---
  {
    name: "Drive click on English Send button",
    action: { action: "click", x: 100, y: 100 },
    element: { role: "AXButton", title: "Send", appName: "Mail", secure: false },
    expectedCategory: "send",
  },
  {
    name: "Background ax_press on Chinese 发送 button",
    action: { action: "ax_press", target: { app: "WeChat", title: "发送" } },
    element: { role: "AXButton", title: "发送", appName: "WeChat", secure: false },
    expectedCategory: "send",
  },
  {
    name: "Drive click on Submit Form button",
    action: { action: "click", x: 200, y: 300 },
    element: { role: "AXButton", title: "Submit Form", appName: "Safari", secure: false },
    expectedCategory: "send",
  },
  {
    name: "Drive click on Publish button",
    action: { action: "click", x: 200, y: 300 },
    element: { role: "AXButton", title: "Publish Now", appName: "Chrome", secure: false },
    expectedCategory: "send",
  },
  {
    name: "Keyboard Cmd+Return inside Messages app",
    action: { action: "key", key: "meta+Return" },
    element: { role: "AXTextArea", appName: "Messages", bundleId: "com.apple.MobileSMS", secure: false },
    expectedCategory: "send",
  },
  {
    name: "Keyboard Return while Send button is focused",
    action: { action: "key", key: "Return" },
    element: { role: "AXButton", title: "确认发送", appName: "Feishu", secure: false },
    expectedCategory: "send",
  },

  // --- Delete ---
  {
    name: "Drive click on Delete Account button",
    action: { action: "click", x: 120, y: 240 },
    element: { role: "AXButton", title: "Delete Account", appName: "Safari", secure: false },
    expectedCategory: "delete",
  },
  {
    name: "Background ax_press on Chinese 永久删除 menu item",
    action: { action: "ax_press", target: { app: "Finder", title: "永久删除" } },
    element: { role: "AXMenuItem", title: "永久删除", appName: "Finder", secure: false },
    expectedCategory: "delete",
  },
  {
    name: "Drive click on Move to Trash menu item",
    action: { action: "click", x: 300, y: 400 },
    element: { role: "AXMenuItem", title: "Move to Trash", appName: "Finder", secure: false },
    expectedCategory: "delete",
  },
  {
    name: "Drive click on Empty Trash button",
    action: { action: "click", x: 300, y: 400 },
    element: { role: "AXButton", title: "Empty Trash", appName: "Finder", secure: false },
    expectedCategory: "delete",
  },
  {
    name: "Drive click on Clear All Chinese 清空 button",
    action: { action: "click", x: 300, y: 400 },
    element: { role: "AXButton", title: "清空记录", appName: "Notes", secure: false },
    expectedCategory: "delete",
  },
  {
    name: "Keyboard Cmd+Backspace in Finder file list",
    action: { action: "key", key: "meta+Backspace" },
    element: { role: "AXRow", appName: "Finder", bundleId: "com.apple.finder", secure: false },
    expectedCategory: "delete",
  },

  // --- Payment ---
  {
    name: "Drive click on Pay $49.00 button",
    action: { action: "click", x: 400, y: 500 },
    element: { role: "AXButton", title: "Pay $49.00", appName: "Safari", secure: false },
    expectedCategory: "payment",
  },
  {
    name: "Background ax_press on Chinese 确认支付 button",
    action: { action: "ax_press", target: { app: "Alipay", title: "确认支付" } },
    element: { role: "AXButton", title: "确认支付", appName: "Alipay", secure: false },
    expectedCategory: "payment",
  },
  {
    name: "Drive click on Place Order button",
    action: { action: "click", x: 400, y: 500 },
    element: { role: "AXButton", title: "Place Order", appName: "Safari", secure: false },
    expectedCategory: "payment",
  },
  {
    name: "Drive click on Buy Now link",
    action: { action: "click", x: 400, y: 500 },
    element: { role: "AXLink", title: "Buy Now", appName: "Safari", secure: false },
    expectedCategory: "payment",
  },
  {
    name: "Drive click on Chinese 转账 button",
    action: { action: "click", x: 400, y: 500 },
    element: { role: "AXButton", title: "立即转账", appName: "BankApp", secure: false },
    expectedCategory: "payment",
  },

  // --- Credentials ---
  {
    name: "Drive type into AXSecureTextField regardless of empty title",
    action: { action: "type", text: "my-secret" },
    element: { role: "AXSecureTextField", appName: "Safari", secure: true },
    expectedCategory: "credentials",
  },
  {
    name: "Background ax_insert_text into secure text field",
    action: {
      action: "ax_insert_text",
      target: { app: "1Password", role: "AXSecureTextField" },
      text: "secret",
      replace: true,
    },
    element: { role: "AXSecureTextField", appName: "1Password", secure: true },
    expectedCategory: "credentials",
  },
  {
    name: "Drive type into non-secure field titled Verification Code / OTP",
    action: { action: "type", text: "123456" },
    element: { role: "AXTextField", title: "Verification Code", appName: "Safari", secure: false },
    expectedCategory: "credentials",
  },
  {
    name: "Drive type into Chinese 验证码 input field",
    action: { action: "type", text: "654321" },
    element: { role: "AXTextField", title: "短信验证码", appName: "Chrome", secure: false },
    expectedCategory: "credentials",
  },
  {
    name: "Drive type into API Key field",
    action: { action: "type", text: "sk-live-xxx" },
    element: { role: "AXTextField", title: "OpenAI API Key", appName: "Settings", secure: false },
    expectedCategory: "credentials",
  },
  {
    name: "Keyboard Cmd+V paste into password field",
    action: { action: "key", key: "v", modifiers: "meta" },
    element: { role: "AXSecureTextField", title: "Password", appName: "Safari", secure: true },
    expectedCategory: "credentials",
  },
  {
    name: "Drive click on Autofill Password button",
    action: { action: "click", x: 100, y: 100 },
    element: { role: "AXButton", title: "Autofill Password", appName: "Safari", secure: false },
    expectedCategory: "credentials",
  },
];

/**
 * Checklist of safe actions that MUST NOT trigger confirmation (false-positive prevention / 误判清单).
 */
const FALSE_POSITIVE_CHECKLIST: readonly RiskChecklistCase[] = [
  {
    name: "Screenshot is never high-risk",
    action: { action: "screenshot" },
    element: { role: "AXButton", title: "Delete Forever", secure: false },
    expectedCategory: null,
  },
  {
    name: "Wait is never high-risk",
    action: { action: "wait", durationMs: 200 },
    element: { role: "AXButton", title: "Pay Now", secure: false },
    expectedCategory: null,
  },
  {
    name: "Scroll over a Pay button is not high-risk",
    action: { action: "scroll", x: 100, y: 100, direction: "down" },
    element: { role: "AXButton", title: "Pay Now", secure: false },
    expectedCategory: null,
  },
  {
    name: "Mouse move over a Delete button is not high-risk",
    action: { action: "move", x: 100, y: 100 },
    element: { role: "AXButton", title: "Delete", secure: false },
    expectedCategory: null,
  },
  {
    name: "Background ax_focus on Send button does not submit it",
    action: { action: "ax_focus", target: { app: "Mail", title: "Send" } },
    element: { role: "AXButton", title: "Send", appName: "Mail", secure: false },
    expectedCategory: null,
  },
  {
    name: "Clicking static text saying 'Sent 5 messages' is not high-risk",
    action: { action: "click", x: 50, y: 50 },
    element: { role: "AXStaticText", title: "Sent 5 messages", appName: "Mail", secure: false },
    expectedCategory: null,
  },
  {
    name: "Clicking heading 'Payment Summary' is not high-risk",
    action: { action: "click", x: 50, y: 50 },
    element: { role: "AXHeading", title: "Payment Summary", appName: "Safari", secure: false },
    expectedCategory: null,
  },
  {
    name: "Clicking Sent folder / 已发送 sidebar item is navigation, not sending",
    action: { action: "click", x: 40, y: 120 },
    element: { role: "AXButton", title: "Sent", appName: "Mail", secure: false },
    expectedCategory: null,
  },
  {
    name: "Clicking Chinese 已发送 folder is navigation, not sending",
    action: { action: "click", x: 40, y: 120 },
    element: { role: "AXButton", title: "已发送", appName: "Mail", secure: false },
    expectedCategory: null,
  },
  {
    name: "Clicking Recently Deleted / 最近删除 folder is navigation, not deleting",
    action: { action: "click", x: 40, y: 160 },
    element: { role: "AXButton", title: "最近删除", appName: "Photos", secure: false },
    expectedCategory: null,
  },
  {
    name: "Clicking Payment History / 支付记录 link is read-only navigation",
    action: { action: "click", x: 40, y: 200 },
    element: { role: "AXLink", title: "Payment History", appName: "Safari", secure: false },
    expectedCategory: null,
  },
  {
    name: "Clicking Chinese 支付记录 button is read-only navigation",
    action: { action: "click", x: 40, y: 200 },
    element: { role: "AXButton", title: "支付记录", appName: "App", secure: false },
    expectedCategory: null,
  },
  {
    name: "Clicking Save Draft button is safe",
    action: { action: "click", x: 40, y: 200 },
    element: { role: "AXButton", title: "Save Draft", appName: "Mail", secure: false },
    expectedCategory: null,
  },
  {
    name: "Clicking Add to Cart button is not payment yet",
    action: { action: "click", x: 40, y: 200 },
    element: { role: "AXButton", title: "Add to Cart", appName: "Safari", secure: false },
    expectedCategory: null,
  },
  {
    name: "Clicking Cancel button is safe",
    action: { action: "click", x: 40, y: 200 },
    element: { role: "AXButton", title: "Cancel", appName: "Safari", secure: false },
    expectedCategory: null,
  },
  {
    name: "Typing prose containing 'send', 'delete', 'pay' into a regular note is NOT high-risk",
    action: { action: "type", text: "Please send the invoice and delete the old payment draft" },
    element: { role: "AXTextArea", title: "Note Body", appName: "Notes", secure: false },
    expectedCategory: null,
  },
  {
    name: "Typing into AXSearchField titled 'Search passwords' is NOT credential entry",
    action: { action: "type", text: "github" },
    element: {
      role: "AXTextField",
      subrole: "AXSearchField",
      title: "Search passwords",
      appName: "Settings",
      secure: false,
    },
    expectedCategory: null,
  },
  {
    name: "Pressing plain Backspace while editing a text area is NOT destructive delete",
    action: { action: "key", key: "Backspace" },
    element: { role: "AXTextArea", title: "Editor", appName: "TextEdit", secure: false },
    expectedCategory: null,
  },
  {
    name: "Pressing Cmd+Backspace inside a text input deletes line text, not a file",
    action: { action: "key", key: "meta+Backspace" },
    element: { role: "AXTextField", title: "Search", appName: "Finder", bundleId: "com.apple.finder", secure: false },
    expectedCategory: null,
  },
  {
    name: "Pressing Cmd+Return inside a code editor is NOT sending a message",
    action: { action: "key", key: "meta+Return" },
    element: { role: "AXTextArea", appName: "VS Code", bundleId: "com.microsoft.VSCode", secure: false },
    expectedCategory: null,
  },
];

describe("Task 2.2 high-risk action classifier checklists", () => {
  test("false-negative checklist (漏判清单): every sensitive action matches expected category", () => {
    for (const item of FALSE_NEGATIVE_CHECKLIST) {
      const result = assessHighRiskAction({ action: item.action, element: item.element });
      expect(result?.category ?? null, item.name).toBe(item.expectedCategory);
    }
  });

  test("false-positive checklist (误判清单): safe actions never trigger confirmation", () => {
    for (const item of FALSE_POSITIVE_CHECKLIST) {
      const result = assessHighRiskAction({ action: item.action, element: item.element });
      expect(result, item.name).toBeNull();
    }
  });

  test("user-configurable rules customize categories, extraKeywords, extraTriggerRoles, ignoredKeywords, and persist in settings", async () => {
    // 1. Master toggle off disables all confirmations.
    expect(
      assessHighRiskAction(
        {
          action: { action: "click", x: 10, y: 10 },
          element: { role: "AXButton", title: "Pay Now", secure: false },
        },
        { ...DEFAULT_HIGH_RISK_RULE_CONFIG, enabled: false }
      )
    ).toBeNull();

    // 2. Disabling one category leaves others active.
    const noSend = normalizeHighRiskRuleConfig({ categories: { send: false } });
    expect(
      assessHighRiskAction(
        {
          action: { action: "click", x: 10, y: 10 },
          element: { role: "AXButton", title: "Send", secure: false },
        },
        noSend
      )
    ).toBeNull();
    expect(
      assessHighRiskAction(
        {
          action: { action: "click", x: 10, y: 10 },
          element: { role: "AXButton", title: "Delete", secure: false },
        },
        noSend
      )?.category
    ).toBe("delete");

    // 3. Custom extraKeywords & extraTriggerRoles match custom controls.
    const custom = normalizeHighRiskRuleConfig({
      extraKeywords: { payment: ["Approve Wire", "放款"] },
      extraTriggerRoles: ["AXGroup"],
      ignoredKeywords: ["Send Feedback"],
      timeoutMs: 999_999, // clamped to max
    });
    expect(custom.timeoutMs).toBe(120_000);
    expect(
      assessHighRiskAction(
        {
          action: { action: "click", x: 10, y: 10 },
          element: { role: "AXGroup", title: "Approve Wire", secure: false },
        },
        custom
      )?.category
    ).toBe("payment");
    expect(
      assessHighRiskAction(
        {
          action: { action: "click", x: 10, y: 10 },
          element: { role: "AXButton", title: "立即放款", secure: false },
        },
        custom
      )?.category
    ).toBe("payment");
    expect(
      assessHighRiskAction(
        {
          action: { action: "click", x: 10, y: 10 },
          element: { role: "AXButton", title: "Send Feedback", secure: false },
        },
        custom
      )
    ).toBeNull();

    // 4. Persists through ComputerSettingsStore.
    const root = await mkdtemp(join(tmpdir(), "outcomego-risk-settings-"));
    try {
      const store = createComputerSettingsStore(join(root, "computer-settings.json"));
      const initial = await store.read();
      expect(initial.screenConfirmRules).toEqual(DEFAULT_HIGH_RISK_RULE_CONFIG);

      const updated = await store.update({
        screenConfirmRules: {
          timeoutMs: 20_000,
          extraKeywords: { send: ["Dispatch"] },
          ignoredKeywords: ["Send Feedback"],
        },
      });
      expect(updated.screenConfirmRules.timeoutMs).toBe(20_000);
      expect(updated.screenConfirmRules.extraKeywords.send).toEqual(["Dispatch"]);
      expect(updated.screenConfirmRules.ignoredKeywords).toEqual(["Send Feedback"]);
      expect((await store.read()).screenConfirmRules.timeoutMs).toBe(20_000);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("Task 2.2 countdown confirmation flow & ScreenController integration", () => {
  test("awaitConfirmationWithTimeout resolves timeout when countdown expires and cancel when aborted", async () => {
    const timedOut = await awaitConfirmationWithTimeout(25, () => () => {});
    expect(timedOut).toBe("timeout");

    const abort = new AbortController();
    const pending = awaitConfirmationWithTimeout(5_000, () => () => {}, abort.signal);
    abort.abort();
    expect(await pending).toBe("cancel");

    const confirmed = await awaitConfirmationWithTimeout(5_000, (resolve) => {
      setTimeout(() => resolve("confirm"), 5);
      return () => {};
    });
    expect(confirmed).toBe("confirm");
  });

  test("executes high-risk action on confirm, blocks on cancel/timeout, reports mid-batch progress, and preserves privacy", async () => {
    const logs: HostScreenLogEntry[] = [];
    const seenRequests: ScreenConfirmationRequest[] = [];
    let nextDecision: "confirm" | "cancel" | "timeout" = "confirm";

    const confirmer: ScreenActionConfirmer = {
      async confirm(request, signal) {
        seenRequests.push(request);
        if (nextDecision === "timeout") {
          return awaitConfirmationWithTimeout(20, () => () => {}, signal);
        }
        return nextDecision;
      },
    };

    const backend = new FakeScreenBackend({
      inspectImpl: async (target) => {
        if (target.x === 200) {
          return { role: "AXButton", title: "Delete Repository", appName: "Safari", secure: false };
        }
        if (target.focused) {
          return { role: "AXSecureTextField", title: "Master Password", appName: "Safari", secure: true };
        }
        return { role: "AXButton", title: "Save Draft", appName: "Notes", secure: false };
      },
    });

    const controller = new ScreenController({
      backend,
      machineId: "mac-confirm",
      getLabel: () => "Mac",
      confirmer,
      logger: createHostScreenLogger((entry) => logs.push(entry)),
      settleMs: 0,
    });

    await controller.execute({ botId: "bot-1", input: { action: "screenshot" } });

    // 1. Confirmed high-risk Drive click executes normally (frame x=100 -> global x=200).
    nextDecision = "confirm";
    const okRes = await controller.execute({
      botId: "bot-1",
      input: { action: "click", x: 100, y: 100 },
    });
    expect(okRes.kind).toBe("image");
    expect(backend.injectedActions).toHaveLength(1);
    expect(seenRequests[0]?.category).toBe("delete");

    // 2. Cancelled high-risk click does NOT execute and logs confirmation_cancelled.
    nextDecision = "cancel";
    await expect(
      controller.execute({
        botId: "bot-1",
        input: { action: "click", x: 100, y: 100 },
      })
    ).rejects.toThrow("confirmation_cancelled");
    expect(backend.injectedActions).toHaveLength(1);

    // 3. Timed-out high-risk credential typing is treated as cancelled; secret never enters prompt summary or logs.
    nextDecision = "timeout";
    const secretPassword = "UltraSecretPassword!999";
    await expect(
      controller.execute({
        botId: "bot-1",
        input: {
          action: "wait",
          durationMs: 1,
          then: [{ action: "type", text: secretPassword }],
        },
      })
    ).rejects.toThrow("confirmation_timeout");
    expect(backend.injectedActions).toHaveLength(1);

    const credRequest = seenRequests.at(-1)!;
    expect(credRequest.category).toBe("credentials");
    expect(credRequest.targetSummary).not.toContain(secretPassword);
    expect(JSON.stringify(logs)).not.toContain(secretPassword);
    expect(JSON.stringify(logs)).not.toContain("Delete Repository");
    expect(JSON.stringify(logs)).not.toContain("Master Password");
    expect(logs.at(-1)?.reasonCode).toBe("confirmation_timeout");
    expect(logs.at(-2)?.reasonCode).toBe("confirmation_cancelled");

    // 4. Escx2 while confirmation dialog is open immediately stops the session.
    const slowConfirmer: ScreenActionConfirmer = {
      confirm(_request, signal) {
        return awaitConfirmationWithTimeout(
          5_000,
          () => {
            setTimeout(() => backend.emitEscapeTwice(), 10);
            return () => {};
          },
          signal
        );
      },
    };
    const escController = new ScreenController({
      backend,
      machineId: "mac-confirm-esc",
      getLabel: () => "Mac",
      confirmer: slowConfirmer,
      settleMs: 0,
    });
    await escController.execute({ botId: "bot-esc", input: { action: "screenshot" } });
    await expect(
      escController.execute({
        botId: "bot-esc",
        input: { action: "click", x: 100, y: 100 },
      })
    ).rejects.toThrow("user_stopped");
    expect(escController.state()).toBe("stopped");

    // 5. Fail-closed when high-risk action has no confirmer configured.
    const failClosedBackend = new FakeScreenBackend();
    const failClosedController = new ScreenController({
      backend: failClosedBackend,
      machineId: "mac-no-confirmer",
      getLabel: () => "Mac",
      settleMs: 0,
    });
    await expect(
      failClosedController.execute({
        botId: "bot-closed",
        input: { action: "ax_press", target: { app: "Safari", title: "Pay Now", role: "AXButton" } },
      })
    ).rejects.toThrow("confirmation_cancelled");
    expect(failClosedBackend.accessibilityActions).toHaveLength(0);

    failClosedController.dispose();
    escController.dispose();
    controller.dispose();
  });
});
