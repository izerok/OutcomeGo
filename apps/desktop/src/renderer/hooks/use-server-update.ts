import {
  compareOutcomeGoVersions,
  outcomeGoCompatibility,
} from "@outcomego/contracts/version-compatibility";
import { useEffect, useState } from "react";
import { translateCurrent } from "../lib/i18n-catalog";
import { isHostedWebMode } from "../client/runtime-url";
import { useServerUpdateStatus } from "./use-server-update-status";
import { api } from "../client/outcomego-api";

/**
 * The desktop release and the server stack it pins: the stack follows the desktop, so a newer
 * desktop release updates first and the server then updates to that version.
 */
export function useServerUpdate() {
  const hostedWeb = isHostedWebMode();
  const nativeClientVersion = hostedWeb ? null : (window.outcomego?.versions.app ?? "0.0.0");
  const [clientUpdate, setClientUpdate] = useState<OutcomeGoUpdateStatus | null>(null);
  const {
    status: server,
    loading: serverLoading,
    reconnecting: serverReconnecting,
    startedAt: serverStartedAt,
    observedAt: serverObservedAt,
    refresh: refreshServer,
    updateServer: requestServerUpdate,
  } = useServerUpdateStatus(nativeClientVersion);

  const clientVersion = hostedWeb
    ? (server?.currentVersion ?? "web")
    : (nativeClientVersion ?? "0.0.0");

  useEffect(() => {
    let active = true;
    window.outcomego?.updates
      .status()
      .then((value) => active && setClientUpdate(value))
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => window.outcomego?.updates.onClientProgress(setClientUpdate), []);

  const compatibility = hostedWeb
    ? ("compatible" as const)
    : outcomeGoCompatibility(
        clientVersion,
        server?.currentVersion ?? null,
        server?.apiProtocolVersion ?? null,
        {
          minimumClientVersion: server?.minimumClientVersion,
          maximumClientVersionExclusive: server?.maximumClientVersionExclusive,
          recommendedClientVersion: server?.recommendedClientVersion,
        }
      );
  // Compare with the installed desktop even if its update feed is unavailable.
  // A newer desktop release must not move the server ahead of this client.
  const serverTarget =
    compatibility === "server-update-required" ||
    (compatibility === "update-recommended" &&
      server?.currentVersion &&
      (compareOutcomeGoVersions(clientVersion, server.currentVersion) ?? 0) > 0)
      ? clientVersion
      : null;
  const serverNeedsUpdate =
    !serverLoading &&
    Boolean(server) &&
    (compatibility === "server-update-required" || serverTarget !== null);

  const updateServer = async () => {
    if (!serverTarget) throw new Error(translateCurrent("No newer server release is available."));
    await requestServerUpdate(serverTarget);
    await refreshServer();
  };

  const setServerUpdateChannel = async (channel: "stable" | "beta") => {
    await api.setUpdateChannel(channel);
    await Promise.all([
      window.outcomego?.updates.setChannel(channel),
      refreshServer(),
    ]);
  };

  return {
    clientVersion,
    clientUpdate,
    setClientUpdate,
    server,
    serverLoading,
    serverReconnecting,
    serverStartedAt,
    serverObservedAt,
    refreshServer,
    compatibility,
    serverTarget,
    serverNeedsUpdate,
    serverUpdating: server?.status === "updating",
    updateServer,
    serverUpdateChannel: server?.updateChannel ?? null,
    setServerUpdateChannel,
  };
}
