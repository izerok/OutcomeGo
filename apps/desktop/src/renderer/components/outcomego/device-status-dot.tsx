import { useEffect, useState } from "react";
import { api } from "../../client/outcomego-api";
import { useWindowVisible } from "../../hooks/use-window-active";
import { cn } from "../../lib/cn";
import { useI18n } from "../../lib/i18n";

/**
 * Left-rail execution-node presence: green while any node is online, grey
 * when every node is offline (or none has enrolled yet). No count badge —
 * the Devices page carries the detail. Polls slowly and only while the
 * window is visible; a failed read keeps the last known state.
 */
export function DeviceStatusDot({ className }: { className?: string }) {
  const { t } = useI18n();
  const visible = useWindowVisible();
  const [anyOnline, setAnyOnline] = useState(false);
  useEffect(() => {
    if (!visible) return;
    let cancelled = false;
    const load = () => {
      void api.devices
        .list()
        .then((data) => {
          if (!cancelled)
            setAnyOnline(data.nodes.some((node) => node.online && node.enabled && !node.revoked));
        })
        .catch(() => {});
    };
    load();
    const timer = setInterval(load, 30_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [visible]);
  return (
    <span
      aria-label={anyOnline ? t("An execution node is online") : t("No execution node is online")}
      className={cn(
        "size-[7px] shrink-0 rounded-full",
        anyOnline ? "bg-emerald-500" : "bg-black/20 dark:bg-white/25",
        className
      )}
      data-device-status-dot={anyOnline ? "online" : "offline"}
      role="img"
      title={anyOnline ? t("An execution node is online") : t("No execution node is online")}
    />
  );
}
