import type { ChannelView, ClientSnapshot } from "@outcomego/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { getActivePartitionHash, isEnterpriseSpace } from "../client/auth";
import { API_BASE } from "../client/http";
import { api } from "../client/outcomego-api";
import { activeAgentIdForChannel, restoredActiveChannelId } from "../lib/channel-selection";
import { measureUntilNextPaint } from "../lib/performance";
import {
  readPartitionedStorageItem,
  removePartitionedStorageItem,
  writePartitionedStorageItem,
} from "../lib/space-partition";

const LEGACY_SELECTED_CHANNEL_KEY = `outcomego:selected-channel:${API_BASE}`;
const readSelectedChannel = (): string | null =>
  readPartitionedStorageItem(
    globalThis.localStorage,
    getActivePartitionHash(),
    "selected-channel",
    LEGACY_SELECTED_CHANNEL_KEY,
    !isEnterpriseSpace()
  );
const writeSelectedChannel = (id: string | null): void => {
  const partitionHash = getActivePartitionHash();
  if (id) writePartitionedStorageItem(globalThis.localStorage, partitionHash, "selected-channel", id);
  else removePartitionedStorageItem(globalThis.localStorage, partitionHash, "selected-channel");
};

export function useChannelSelection(
  snapshot: ClientSnapshot | null,
  channelById: ReadonlyMap<string, ChannelView>
) {
  const [selectedId, setSelectedIdState] = useState<string | null>(readSelectedChannel);
  const selectedIdRef = useRef(selectedId);
  const selectionRevision = useRef(0);
  const restoredActiveAgent = useRef(false);

  const applySelectedId = useCallback(
    (id: string | null, syncActiveAgent: boolean) => {
      const current = selectedIdRef.current;
      if (id && current && current !== id) {
        measureUntilNextPaint("view.channel-switch", { from: current, to: id });
      }
      selectedIdRef.current = id;
      setSelectedIdState(id);
      writeSelectedChannel(id);
      const activeAgentId = activeAgentIdForChannel(id ? channelById.get(id) : undefined);
      if (syncActiveAgent && activeAgentId) {
        void api.setActiveAgent(activeAgentId).catch(() => undefined);
      }
    },
    [channelById]
  );
  const setSelectedId = useCallback(
    (id: string | null) => {
      selectionRevision.current += 1;
      applySelectedId(id, true);
    },
    [applySelectedId]
  );

  useEffect(() => {
    if (!snapshot || restoredActiveAgent.current) return;
    let cancelled = false;
    const selectionRevisionAtRequest = selectionRevision.current;
    void api
      .activeAgent()
      .then(({ activeAgentId }) => {
        if (cancelled) return;
        restoredActiveAgent.current = true;
        applySelectedId(
          restoredActiveChannelId({
            activeAgentId,
            channels: snapshot.channels,
            currentSelectedId: selectedIdRef.current,
            selectionRevisionAtRequest,
            currentSelectionRevision: selectionRevision.current,
          }),
          false
        );
      })
      .catch(() => {
        restoredActiveAgent.current = true;
      });
    return () => {
      cancelled = true;
    };
  }, [applySelectedId, snapshot]);

  useEffect(() => {
    if (!snapshot) return;
    if (selectedId && channelById.has(selectedId)) return;
    applySelectedId(
      snapshot.channels.find((channel) => channel.kind === "bot_dm")?.id ??
        snapshot.channels[0]?.id ??
        null,
      restoredActiveAgent.current
    );
  }, [applySelectedId, channelById, selectedId, snapshot]);

  return { selectedId, setSelectedId };
}
