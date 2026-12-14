import { describe, expect, test } from "bun:test";
import {
  outcomeNotificationPayload,
  type DesktopNotificationTarget,
} from "@outcomego/contracts/notification-content";
import {
  createWebNotificationController,
  type BrowserNotificationConstructor,
  type BrowserNotificationInstance,
} from "../src/renderer/lib/web-notifications";

const createFakeEnv = (options: {
  secure?: boolean;
  permission?: NotificationPermission;
  requestResult?: NotificationPermission;
} = {}) => {
  let permission: NotificationPermission = options.permission ?? "default";
  const created: Array<{
    title: string;
    options?: NotificationOptions;
    closed: boolean;
    instance: BrowserNotificationInstance;
  }> = [];
  let focused = 0;
  const deepLinks: string[] = [];

  class FakeNotification implements BrowserNotificationInstance {
    static get permission(): NotificationPermission {
      return permission;
    }
    static async requestPermission(): Promise<NotificationPermission> {
      permission = options.requestResult ?? "granted";
      return permission;
    }

    onclick: ((this: unknown, event: unknown) => unknown) | null = null;
    onclose: ((this: unknown, event: unknown) => unknown) | null = null;
    private record: (typeof created)[number];

    constructor(title: string, init?: NotificationOptions) {
      this.record = { title, options: init, closed: false, instance: this };
      created.push(this.record);
    }

    close() {
      this.record.closed = true;
      this.onclose?.call(this, {});
    }
  }

  return {
    created,
    deepLinks,
    get focused() {
      return focused;
    },
    setPermission(next: NotificationPermission) {
      permission = next;
    },
    env: {
      isSecureContext: () => options.secure ?? true,
      notificationCtor: () => FakeNotification as unknown as BrowserNotificationConstructor,
      focusWindow: () => {
        focused += 1;
      },
      dispatchDeepLink: (url: string) => {
        deepLinks.push(url);
      },
    },
  };
};

describe("web notification controller", () => {
  test("reports insecure context on plain HTTP LAN origins", () => {
    const fake = createFakeEnv({ secure: false, permission: "default" });
    const controller = createWebNotificationController(fake.env);
    expect(controller.getPermission()).toBe("insecure");
    expect(controller.canDeliver()).toBe(false);
  });

  test("requests browser permission and notifies permission subscribers", async () => {
    const fake = createFakeEnv({ secure: true, permission: "default", requestResult: "granted" });
    const controller = createWebNotificationController(fake.env);
    let changes = 0;
    const unsubscribe = controller.subscribePermission(() => {
      changes += 1;
    });

    expect(controller.getPermission()).toBe("default");
    expect(await controller.requestPermission()).toBe("granted");
    expect(controller.canDeliver()).toBe(true);
    expect(changes).toBe(1);
    unsubscribe();
  });

  test("suppresses baseline alerts on first sync, delivers new unread alerts, and jumps on click", () => {
    const fake = createFakeEnv({ secure: true, permission: "granted" });
    const controller = createWebNotificationController(fake.env);
    const clicked: DesktopNotificationTarget[] = [];
    controller.onNotificationClick((target) => clicked.push(target));

    // Initial baseline sync must not fire notifications for historical unread messages.
    controller.sync({
      cursor: "1",
      channels: [
        {
          channelId: "ch-1",
          lastReadSequence: "5",
          lastReadNotificationSequence: "5",
          notificationCursor: "6",
          activityUnreadCount: 1,
          unreadCount: 1,
          notifications: [
            {
              notificationSequence: "6",
              channelId: "ch-1",
              botId: "bot-1",
              kind: "message",
              messageSequence: "6",
              messageId: "msg-6",
              title: "Alpha",
              body: "Old unread message",
            },
          ],
        },
      ],
    });
    expect(fake.created).toHaveLength(0);

    // Subsequent sync fires only the newly arrived unread notification.
    controller.sync({
      cursor: "2",
      channels: [
        {
          channelId: "ch-1",
          lastReadSequence: "5",
          lastReadNotificationSequence: "5",
          notificationCursor: "7",
          activityUnreadCount: 2,
          unreadCount: 2,
          notifications: [
            {
              notificationSequence: "6",
              channelId: "ch-1",
              botId: "bot-1",
              kind: "message",
              messageSequence: "6",
              messageId: "msg-6",
              title: "Alpha",
              body: "Old unread message",
            },
            {
              notificationSequence: "7",
              channelId: "ch-1",
              botId: "bot-1",
              kind: "message",
              messageSequence: "7",
              messageId: "msg-7",
              title: "Alpha",
              body: "Fresh reply from bot",
            },
          ],
        },
      ],
    });
    expect(fake.created).toHaveLength(1);
    expect(fake.created[0]?.title).toBe("Alpha");
    expect(fake.created[0]?.options?.body).toBe("Fresh reply from bot");

    // Clicking focuses the browser tab and forwards the notification target.
    fake.created[0]!.instance.onclick?.({});
    expect(fake.focused).toBe(1);
    expect(fake.created[0]?.closed).toBe(true);
    expect(clicked).toEqual([
      {
        channelId: "ch-1",
        messageId: "msg-7",
        messageSequence: "7",
        threadMessageId: undefined,
      },
    ]);
  });

  test("suppresses alerts for the focused visible channel and closes open alerts on read", () => {
    const fake = createFakeEnv({ secure: true, permission: "granted" });
    const controller = createWebNotificationController(fake.env);

    controller.sync({ cursor: "1", channels: [] });
    controller.setVisibleChannel("ch-active");

    controller.sync({
      cursor: "2",
      channels: [
        {
          channelId: "ch-active",
          lastReadSequence: "1",
          lastReadNotificationSequence: "1",
          notificationCursor: "2",
          activityUnreadCount: 1,
          unreadCount: 1,
          notifications: [
            {
              notificationSequence: "2",
              channelId: "ch-active",
              botId: "bot-1",
              kind: "message",
              messageSequence: "2",
              messageId: "msg-2",
              title: "Active Bot",
              body: "Should be suppressed while focused",
            },
          ],
        },
        {
          channelId: "ch-other",
          lastReadSequence: "1",
          lastReadNotificationSequence: "1",
          notificationCursor: "3",
          activityUnreadCount: 1,
          unreadCount: 1,
          notifications: [
            {
              notificationSequence: "3",
              channelId: "ch-other",
              botId: "bot-2",
              kind: "message",
              messageSequence: "3",
              messageId: "msg-3",
              title: "Other Bot",
              body: "Should alert",
            },
          ],
        },
      ],
    });

    expect(fake.created).toHaveLength(1);
    expect(fake.created[0]?.title).toBe("Other Bot");

    controller.read({
      channelId: "ch-other",
      lastReadSequence: "3",
      lastReadNotificationSequence: "3",
    });
    expect(fake.created[0]?.closed).toBe(true);
  });

  test("delivers new outcome notifications after baseline and dispatches deep links on click", () => {
    const fake = createFakeEnv({ secure: true, permission: "granted" });
    const controller = createWebNotificationController(fake.env);

    const existing = outcomeNotificationPayload({
      type: "outcome.decision.required",
      factKey: "outcome:1:decision:1",
      outcomeId: "outcome-1",
      decisionId: "decision-1",
      botId: "bot-1",
      channelId: "ch-1",
      contractRevision: 1,
    });
    const fresh = outcomeNotificationPayload({
      type: "outcome.accepted",
      factKey: "outcome:2:accepted",
      outcomeId: "outcome-2",
      botId: "bot-1",
      channelId: "ch-1",
      contractRevision: 1,
    });

    controller.syncOutcomeNotifications([existing]);
    expect(fake.created).toHaveLength(0);

    controller.syncOutcomeNotifications([existing, fresh]);
    expect(fake.created).toHaveLength(1);
    expect(fake.created[0]?.title).toBe(fresh.title);

    fake.created[0]!.instance.onclick?.({});
    expect(fake.focused).toBe(1);
    expect(fake.deepLinks).toEqual([fresh.deepLink]);
  });
});
