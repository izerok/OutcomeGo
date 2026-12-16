import {
  NOTIFICATION_HEARTBEAT_MS,
  type NotificationPresenceInput,
} from "@outcomego/contracts/notification-presence";

export interface DesktopActivity {
  active: boolean;
  idleSeconds: number;
}

export type DesktopNotificationPlatform = "macos" | "windows";

/**
 * Hosted web reports "web" so the Devices page can tell a browser tab from
 * the desktop app. The contracts platform enum does not include "web" yet
 * (server stream owns that change); the wire value is sent truthfully
 * rather than borrowing "macos"/"windows", which would fake the platform.
 */
export type PresencePlatform = DesktopNotificationPlatform | "web";
export type PresenceInput = Omit<NotificationPresenceInput, "platform"> & {
  platform: PresencePlatform;
};

/** Each mount has its own lease. Releases outrank any heartbeat already in flight. */
export function startNotificationPresence(options: {
  platform: PresencePlatform;
  activity: () => Promise<DesktopActivity>;
  send: (input: PresenceInput) => Promise<unknown>;
  release: (input: PresenceInput) => void;
  subscribe: (changed: () => void) => () => void;
  intervalMs?: number;
}) {
  const clientId = crypto.randomUUID();
  let sequence = 0;
  let stopped = false;
  const report = async () => {
    // Allocate before reading native state: a late sample must not win a newer transition.
    const revision = ++sequence;
    try {
      const activity = await options.activity();
      if (stopped || revision !== sequence) return;
      await options.send({ clientId, sequence: revision, platform: options.platform, ...activity });
    } catch {
      /* Presence expires; it must never interrupt ordinary client sync. */
    }
  };
  const unsubscribe = options.subscribe(() => void report());
  const timer = setInterval(() => void report(), options.intervalMs ?? NOTIFICATION_HEARTBEAT_MS);
  void report();
  return () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    unsubscribe();
    options.release({ clientId, sequence: ++sequence, platform: options.platform, active: false });
  };
}
