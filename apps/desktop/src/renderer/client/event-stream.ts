import {
  createLiveSyncController,
  type LiveSyncControllerOptions,
  shouldRefreshForEvent,
} from "@outcomego/client-core";
import { outcomeGoClient } from "./outcomego-api";
import { refreshActivityViews, setActivityStreamHealthy } from "../lib/activity-events";
import { refreshMemoryViews } from "../lib/memory-events";
import { refreshOutcomeViews } from "../lib/outcome-events";
import { handleOutcomeThreadEvent } from "../lib/outcome-thread";

export { shouldRefreshForEvent };

export const createDesktopLiveSyncController = (
  options: Omit<LiveSyncControllerOptions, "listen">
) =>
  createLiveSyncController({
    ...options,
    listen: async (cursor, eventHandlers, signal) => {
      try {
        await outcomeGoClient.listenForEvents(
          cursor,
          {
            ...eventHandlers,
            onOpen: () => {
              setActivityStreamHealthy(true);
              eventHandlers.onOpen?.();
              refreshActivityViews();
              refreshMemoryViews();
              refreshOutcomeViews();
            },
            onEvent: (event) => {
              if (event.topic === "notification.presence.changed")
                window.dispatchEvent(new Event("outcomego:notification-preferences-changed"));
              eventHandlers.onEvent(event);
              refreshActivityViews(event);
              refreshMemoryViews(event);
              refreshOutcomeViews(event);
              handleOutcomeThreadEvent(event);
            },
          },
          signal
        );
      } finally {
        // Stream ended or errored: activity surfaces fall back to 3s
        // polling until the reconnect's onOpen marks it healthy again.
        setActivityStreamHealthy(false);
      }
    },
  });
