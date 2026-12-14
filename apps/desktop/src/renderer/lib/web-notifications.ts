import {
  notificationIsRead,
  truncateNotificationText,
  type DesktopNotificationTarget,
  type NotificationReadState,
  type OutcomeNotificationPayload,
} from "@outcomego/contracts/notification-content";
import { OUTCOMEGO_DEEP_LINK_EVENT } from "./app-deep-links";
import type { DesktopNotificationSyncTarget, desktopNotificationSnapshot } from "./notifications";

export type WebNotificationPermissionState =
  | "granted"
  | "denied"
  | "default"
  | "insecure"
  | "unsupported";

export interface BrowserNotificationInstance {
  onclick: ((this: unknown, event: unknown) => unknown) | null;
  onclose?: ((this: unknown, event: unknown) => unknown) | null;
  close(): void;
}

export interface BrowserNotificationConstructor {
  readonly permission: NotificationPermission;
  requestPermission(): Promise<NotificationPermission>;
  new (title: string, options?: NotificationOptions): BrowserNotificationInstance;
}

export interface WebNotificationEnvironment {
  isSecureContext(): boolean;
  notificationCtor(): BrowserNotificationConstructor | null;
  focusWindow(): void;
  dispatchDeepLink(url: string): void;
}

type NotificationProjection = ReturnType<typeof desktopNotificationSnapshot>;

const MAX_SEEN_KEYS = 2_000;

const defaultEnvironment: WebNotificationEnvironment = {
  isSecureContext: () =>
    typeof window !== "undefined" ? window.isSecureContext !== false : false,
  notificationCtor: () => {
    if (typeof window === "undefined" || !("Notification" in window)) return null;
    return window.Notification as unknown as BrowserNotificationConstructor;
  },
  focusWindow: () => {
    if (typeof window !== "undefined") window.focus();
  },
  dispatchDeepLink: (url: string) => {
    if (typeof window === "undefined") return;
    window.dispatchEvent(new CustomEvent(OUTCOMEGO_DEEP_LINK_EVENT, { detail: { url } }));
  },
};

const maxSequence = (left: string | undefined, right: string | undefined): string => {
  const parse = (value: string | undefined) => (value && /^\d+$/.test(value) ? BigInt(value) : -1n);
  const a = parse(left);
  const b = parse(right);
  if (a < 0n && b < 0n) return "0";
  return (a >= b ? a : b).toString();
};

const trimSeenSet = (set: Set<string>) => {
  while (set.size > MAX_SEEN_KEYS) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
};

export const readWebNotificationPermission = (
  env: Pick<WebNotificationEnvironment, "isSecureContext" | "notificationCtor"> = defaultEnvironment
): WebNotificationPermissionState => {
  if (!env.isSecureContext()) return "insecure";
  const Ctor = env.notificationCtor();
  if (!Ctor) return "unsupported";
  if (Ctor.permission === "granted" || Ctor.permission === "denied") return Ctor.permission;
  return "default";
};

export interface WebNotificationController extends DesktopNotificationSyncTarget {
  getPermission(): WebNotificationPermissionState;
  subscribePermission(listener: () => void): () => void;
  requestPermission(): Promise<WebNotificationPermissionState>;
  canDeliver(): boolean;
  setVisibleChannel(channelId: string | null): void;
  read(state: NotificationReadState): void;
  syncOutcomeNotifications(items: readonly OutcomeNotificationPayload[]): void;
  onNotificationClick(listener: (target: DesktopNotificationTarget) => void): () => void;
}

export function createWebNotificationController(
  env: WebNotificationEnvironment = defaultEnvironment
): WebNotificationController {
  let permission = readWebNotificationPermission(env);
  let visibleChannelId: string | null = null;
  let initializedChannels = false;
  let initializedOutcomes = false;

  const permissionListeners = new Set<() => void>();
  const clickListeners = new Set<(target: DesktopNotificationTarget) => void>();
  const seenChannelAlerts = new Set<string>();
  const seenOutcomeAlerts = new Set<string>();
  const optimisticRead = new Map<string, NotificationReadState>();
  const activeByChannel = new Map<string, Set<BrowserNotificationInstance>>();
  const activeOutcome = new Map<string, BrowserNotificationInstance>();

  const publishPermission = (next: WebNotificationPermissionState) => {
    if (permission === next) return;
    permission = next;
    for (const listener of permissionListeners) listener();
  };

  const refreshPermission = (): WebNotificationPermissionState => {
    const next = readWebNotificationPermission(env);
    publishPermission(next);
    return next;
  };

  const closeChannelNotifications = (channelId: string) => {
    const open = activeByChannel.get(channelId);
    if (!open) return;
    activeByChannel.delete(channelId);
    for (const instance of open) {
      try {
        instance.close();
      } catch {
        // Ignore already-closed browser notification handles.
      }
    }
  };

  const closeAllNotifications = () => {
    for (const channelId of [...activeByChannel.keys()]) {
      closeChannelNotifications(channelId);
    }
    for (const instance of activeOutcome.values()) {
      try {
        instance.close();
      } catch {
        // Ignore already-closed browser notification handles.
      }
    }
    activeOutcome.clear();
  };

  const effectiveReadState = (channel: NotificationReadState): NotificationReadState => {
    const local = optimisticRead.get(channel.channelId);
    if (!local) return channel;
    return {
      channelId: channel.channelId,
      lastReadSequence: maxSequence(channel.lastReadSequence, local.lastReadSequence),
      lastReadNotificationSequence: maxSequence(
        channel.lastReadNotificationSequence,
        local.lastReadNotificationSequence
      ),
    };
  };

  const showChannelNotification = (
    alert: NotificationProjection["channels"][number]["notifications"][number]
  ) => {
    if (refreshPermission() !== "granted") return;
    const Ctor = env.notificationCtor();
    if (!Ctor) return;
    try {
      const instance = new Ctor(alert.title || "OutcomeGo", {
        body: truncateNotificationText(alert.body, 180),
        icon: alert.sender?.avatarDataUrl,
        tag: `outcomego:channel:${alert.channelId}:${alert.notificationSequence}`,
      });
      let bucket = activeByChannel.get(alert.channelId);
      if (!bucket) {
        bucket = new Set();
        activeByChannel.set(alert.channelId, bucket);
      }
      bucket.add(instance);
      const cleanup = () => {
        activeByChannel.get(alert.channelId)?.delete(instance);
      };
      instance.onclose = cleanup;
      instance.onclick = () => {
        env.focusWindow();
        try {
          instance.close();
        } catch {
          // Ignore close errors.
        }
        cleanup();
        const target: DesktopNotificationTarget = {
          channelId: alert.channelId,
          messageId: alert.messageId,
          messageSequence: alert.messageSequence,
          threadMessageId: alert.threadMessageId,
        };
        for (const listener of clickListeners) listener(target);
      };
    } catch {
      // Browser may reject Notification construction if permissions changed asynchronously.
    }
  };

  const showOutcomeNotification = (item: OutcomeNotificationPayload) => {
    if (refreshPermission() !== "granted") return;
    const Ctor = env.notificationCtor();
    if (!Ctor) return;
    try {
      const instance = new Ctor(item.title || "OutcomeGo", {
        body: truncateNotificationText(item.body, 180),
        tag: `outcomego:outcome:${item.factKey}`,
      });
      activeOutcome.set(item.factKey, instance);
      const cleanup = () => {
        if (activeOutcome.get(item.factKey) === instance) activeOutcome.delete(item.factKey);
      };
      instance.onclose = cleanup;
      instance.onclick = () => {
        env.focusWindow();
        try {
          instance.close();
        } catch {
          // Ignore close errors.
        }
        cleanup();
        if (item.deepLink) env.dispatchDeepLink(item.deepLink);
      };
    } catch {
      // Ignore browser notification construction errors.
    }
  };

  return {
    getPermission: () => refreshPermission(),

    subscribePermission: (listener) => {
      permissionListeners.add(listener);
      return () => {
        permissionListeners.delete(listener);
      };
    },

    requestPermission: async () => {
      const current = refreshPermission();
      if (current !== "default") return current;
      const Ctor = env.notificationCtor();
      if (!Ctor) return refreshPermission();
      try {
        const result = await Ctor.requestPermission();
        publishPermission(result === "granted" || result === "denied" ? result : "default");
      } catch {
        refreshPermission();
      }
      return permission;
    },

    canDeliver: () => refreshPermission() === "granted",

    setVisibleChannel: (channelId) => {
      visibleChannelId = channelId;
      if (channelId) closeChannelNotifications(channelId);
    },

    read: (state) => {
      const merged = effectiveReadState(state);
      optimisticRead.set(state.channelId, merged);
      closeChannelNotifications(state.channelId);
    },

    sync: (projection) => {
      if (!initializedChannels) {
        initializedChannels = true;
        for (const channel of projection.channels) {
          for (const alert of channel.notifications) {
            seenChannelAlerts.add(`${alert.channelId}:${alert.notificationSequence}`);
          }
        }
        trimSeenSet(seenChannelAlerts);
        return;
      }

      for (const channel of projection.channels) {
        const readState = effectiveReadState(channel);
        const channelFocused = visibleChannelId === channel.channelId;
        for (const alert of channel.notifications) {
          const key = `${alert.channelId}:${alert.notificationSequence}`;
          if (seenChannelAlerts.has(key)) continue;
          seenChannelAlerts.add(key);
          if (channelFocused || notificationIsRead(alert, readState)) continue;
          showChannelNotification(alert);
        }
      }
      trimSeenSet(seenChannelAlerts);
    },

    syncOutcomeNotifications: (items) => {
      if (!initializedOutcomes) {
        initializedOutcomes = true;
        for (const item of items) seenOutcomeAlerts.add(item.factKey);
        trimSeenSet(seenOutcomeAlerts);
        return;
      }

      const activeIds = new Set(items.map((item) => item.factKey));
      for (const [factKey, instance] of activeOutcome) {
        if (!activeIds.has(factKey)) {
          try {
            instance.close();
          } catch {
            // Ignore close errors.
          }
          activeOutcome.delete(factKey);
        }
      }

      for (const item of items) {
        if (seenOutcomeAlerts.has(item.factKey)) continue;
        seenOutcomeAlerts.add(item.factKey);
        showOutcomeNotification(item);
      }
      trimSeenSet(seenOutcomeAlerts);
    },

    clear: () => {
      initializedChannels = false;
      initializedOutcomes = false;
      visibleChannelId = null;
      seenChannelAlerts.clear();
      seenOutcomeAlerts.clear();
      optimisticRead.clear();
      closeAllNotifications();
    },

    onNotificationClick: (listener) => {
      clickListeners.add(listener);
      return () => {
        clickListeners.delete(listener);
      };
    },
  };
}

export const webNotifications = createWebNotificationController();
