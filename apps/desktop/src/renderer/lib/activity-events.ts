import type { ProductEvent } from "@outcomego/contracts";
import { shouldRefreshActivityForTopic } from "./activity-panel";

const listeners = new Set<() => void>();
const healthListeners = new Set<(healthy: boolean) => void>();
let streamHealthy = false;

/** Subscribe to live activity changes; returns the unsubscribe function. */
export const subscribeActivityRefresh = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/**
 * Whether the product-event stream is currently connected. Activity
 * surfaces poll (3s) only while this is false; once the stream is back,
 * events alone drive updates and polling stops.
 */
export const isActivityStreamHealthy = (): boolean => streamHealthy;

export const setActivityStreamHealthy = (healthy: boolean) => {
  if (streamHealthy === healthy) return;
  streamHealthy = healthy;
  for (const listener of healthListeners) listener(healthy);
};

export const subscribeActivityStreamHealth = (listener: (healthy: boolean) => void) => {
  healthListeners.add(listener);
  return () => {
    healthListeners.delete(listener);
  };
};

/**
 * Fan one product event out to the activity panel surfaces (floating card
 * summary, right column, open task drawer). Called from the desktop event
 * stream alongside the memory/outcome refreshers; a reconnect (no event)
 * also refreshes, so anything missed while disconnected is caught up.
 */
export const refreshActivityViews = (event?: ProductEvent) => {
  if (event && !shouldRefreshActivityForTopic(event.topic)) return;
  for (const listener of listeners) listener();
};
