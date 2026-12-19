import type { UpdateBotInput } from "@outcomego/contracts";
import { useEffect, useState } from "react";
import { isEnterpriseSpace } from "../../../client/auth";
import { api } from "../../../client/outcomego-api";
import { useI18n } from "../../../lib/i18n";
import { requestErrorMessage, withDeadline } from "../../../lib/request-errors";
import { InteractiveSwitch } from "./ui";

export function BotImageGenerationSetting({ enabled, active, onUpdate, client = api }: {
  enabled: boolean | undefined;
  active: boolean;
  onUpdate: (input: UpdateBotInput) => Promise<unknown>;
  client?: Pick<typeof api, "imageGenerationSettings">;
}) {
  const { t } = useI18n();
  const enterprise = isEnterpriseSpace();
  const [configured, setConfigured] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    setConfigured(null);
    if (enterprise || !active || !enabled) return;
    let current = true;
    void withDeadline((signal) => client.imageGenerationSettings({ catalog: false }, signal))
      .then((saved) => { if (current) setConfigured(saved.model !== null); })
      .catch(() => {});
    return () => { current = false; };
  }, [active, client, enabled, enterprise]);

  if (enabled === undefined) return null;
  const update = async (checked: boolean) => {
    setBusy(true);
    setError(null);
    try {
      await onUpdate({ imageGenerationEnabled: checked });
    } catch (error) {
      setError(error);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="grid gap-1 px-2 pt-2">
      <div className="flex items-center justify-between gap-2 text-xs">
        {t("Image generation")}
        <InteractiveSwitch label="Image generation" checked={enabled} disabled={busy} onChange={(checked) => void update(checked)} />
      </div>
      {!enterprise && enabled && configured === false && <p className="text-xs text-muted-foreground">{t("Configure a generation model in Settings → Model first.")}</p>}
      {error != null && <p className="text-xs text-destructive" role="alert">{requestErrorMessage(error, t("Could not save image generation settings."))}</p>}
    </div>
  );
}
