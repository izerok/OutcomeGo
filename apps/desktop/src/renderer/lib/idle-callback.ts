type IdleSchedulerHost = {
  requestIdleCallback?: typeof window.requestIdleCallback;
  cancelIdleCallback?: typeof window.cancelIdleCallback;
  setTimeout: typeof window.setTimeout;
  clearTimeout: typeof window.clearTimeout;
};

/**
 * Schedules background warm-up work after initial paint. Safari and iOS WebKit
 * do not ship `requestIdleCallback`, so fall back to a short timer there.
 */
export function scheduleIdle(
  callback: () => void,
  options?: IdleRequestOptions,
  host: IdleSchedulerHost = window
): () => void {
  if (typeof host.requestIdleCallback === "function") {
    const id = host.requestIdleCallback(() => callback(), options);
    return () => {
      host.cancelIdleCallback?.(id);
    };
  }
  const timer = host.setTimeout(callback, 1);
  return () => {
    host.clearTimeout(timer);
  };
}
