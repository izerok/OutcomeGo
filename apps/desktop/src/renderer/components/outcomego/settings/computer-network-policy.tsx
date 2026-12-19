import {
  normalizeComputerNetworkAddress,
  normalizeComputerNetworkPort,
  type ComputerNetworkPolicyMode,
  type ComputerNetworkPolicyRule,
  type ComputerNetworkPolicyView,
} from "@outcomego/contracts/computer-network-policy";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../../client/outcomego-api";
import { useI18n } from "../../../lib/i18n";
import type { TranslationValues } from "../../../lib/i18n-catalog";
import { LoadingOrb } from "../../ui/loading-orb";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../../ui/dialog";
import {
  settingsInput,
  settingsPrimaryButton,
  settingsSecondaryButton,
  settingsSelect,
} from "./ui";

const MODE_DESCRIPTION: Record<ComputerNetworkPolicyMode, string> = {
  lan: "Allow private LAN TCP destinations. Public traffic still uses the managed exit.",
  allowlist: "Allow only the rules below and configured model endpoints.",
};

const runtimeLabel = (
  view: ComputerNetworkPolicyView | null,
  t: (value: string, values?: TranslationValues) => string
) => {
  if (!view) return t("Loading…");
  switch (view.runtime.state) {
    case "applied":
      return t("Applied revision {revision}", {
        revision: view.runtime.appliedRevision ?? "unknown",
      });
    case "applying":
      return t("Applying…");
    case "pending":
      return t("Waiting for Computer…");
    case "error":
      return view.runtime.error ?? t("Computer could not apply the policy");
    default:
      return t("Computer status unavailable");
  }
};

export function ComputerNetworkPolicyDialog({
  open,
  onOpenChange,
  computerId,
  computerName,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  computerId?: string | null;
  computerName?: string | null;
}) {
  const { t } = useI18n();
  const [view, setView] = useState<ComputerNetworkPolicyView | null>(null);
  const [mode, setMode] = useState<ComputerNetworkPolicyMode>("lan");
  const [rules, setRules] = useState<ComputerNetworkPolicyRule[]>([]);
  const [address, setAddress] = useState("");
  const [port, setPort] = useState("");
  const [label, setLabel] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const viewRef = useRef<ComputerNetworkPolicyView | null>(null);
  const refreshGenerationRef = useRef(0);
  const busyRef = useRef(false);
  const draftDirtyRef = useRef(false);

  const applyView = (next: ComputerNetworkPolicyView, syncDraft: boolean) => {
    viewRef.current = next;
    setView(next);
    if (syncDraft) {
      setMode(next.policy.mode);
      setRules(next.policy.rules);
      draftDirtyRef.current = false;
    }
  };

  const refresh = async (forceSync = false) => {
    if (busyRef.current && !forceSync) return;
    const generation = ++refreshGenerationRef.current;
    const next = await api.computerNetworkPolicy(computerId);
    if (generation !== refreshGenerationRef.current) return;

    const current = viewRef.current;
    if (current && next.policy.revision < current.policy.revision) return;
    if (forceSync || !draftDirtyRef.current || !current) {
      applyView(next, true);
      return;
    }

    const runtimeOnly = { ...next, policy: current.policy };
    viewRef.current = runtimeOnly;
    setView(runtimeOnly);
  };

  useEffect(() => {
    if (!open) return;
    let active = true;
    viewRef.current = null;
    setView(null);
    setError(null);
    draftDirtyRef.current = false;
    void refresh(true)
      .catch((cause) => active && setError(cause instanceof Error ? cause.message : t("Could not load the network policy")));
    return () => {
      active = false;
      refreshGenerationRef.current++;
    };
  }, [computerId, open, t]);

  useEffect(() => {
    if (!open || !view) return;
    const timer = setInterval(() => void refresh().catch(() => undefined), 2_000);
    return () => clearInterval(timer);
  }, [computerId, open, view?.policy.revision]);

  const editing = useMemo(
    () => (editingId ? rules.find((rule) => rule.id === editingId) ?? null : null),
    [editingId, rules]
  );

  const resetRuleForm = () => {
    setEditingId(null);
    setAddress("");
    setPort("");
    setLabel("");
  };

  const saveRule = () => {
    const nextAddress = normalizeComputerNetworkAddress(address);
    const nextPort = normalizeComputerNetworkPort(port);
    if (!nextAddress || nextPort === null) {
      setError(t("Enter a private IP address or subnet and a TCP port or ascending range from 1 to 65535."));
      return;
    }
    const nextRule: ComputerNetworkPolicyRule = {
      id: editing?.id ?? `rule-${Date.now()}`,
      address: nextAddress,
      port: nextPort,
      label: label.trim() || null,
    };
    const duplicate = rules.some(
      (rule) => rule.id !== nextRule.id &&
        normalizeComputerNetworkAddress(rule.address) === nextRule.address &&
        normalizeComputerNetworkPort(rule.port) === nextRule.port
    );
    if (duplicate) {
      setError(t("That address and port are already listed."));
      return;
    }
    draftDirtyRef.current = true;
    setRules((current) =>
      editing ? current.map((rule) => (rule.id === nextRule.id ? nextRule : rule)) : [...current, nextRule]
    );
    setError(null);
    resetRuleForm();
  };

  const save = async () => {
    if (!view || busy) return;
    if (mode === "allowlist" && rules.length === 0) {
      setError(t("Add at least one rule or choose another mode."));
      return;
    }
    refreshGenerationRef.current++;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const next = await api.updateComputerNetworkPolicy(
        {
          expectedRevision: view.policy.revision,
          mode,
          rules,
        },
        computerId
      );
      applyView(next, true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("Could not save the network policy"));
      await refresh(true).catch(() => undefined);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  return (
    <Dialog onOpenChange={(next) => !busy && onOpenChange(next)} open={open}>
      <DialogContent className="max-h-[82vh] max-w-[620px] gap-4 overflow-y-auto p-5">
        <DialogHeader>
          <DialogTitle className="text-[15px]">
            {computerName
              ? `${computerName} · ${t("Computer network policy")}`
              : t("Computer network policy")}
          </DialogTitle>
          <DialogDescription className="text-[12px] leading-4">
            {t("Manage the cloud computer’s private LAN firewall policy. Public traffic continues to use the managed exit.")}
          </DialogDescription>
        </DialogHeader>

        <div className="grid gap-3">
          <label className="grid gap-1.5">
            <span className="text-[12px] text-foreground-secondary">{t("Private network mode")}</span>
            <select
              aria-label={t("Private network mode")}
              className={`${settingsSelect} w-full`}
              disabled={busy}
              onChange={(event) => {
                draftDirtyRef.current = true;
                setMode(event.target.value as ComputerNetworkPolicyMode);
              }}
              value={mode}
            >
              <option value="lan">{t("LAN access")}</option>
              <option value="allowlist">{t("Allowlist")}</option>
            </select>
            <span className="text-[12px] leading-4 text-foreground-secondary">{t(MODE_DESCRIPTION[mode])}</span>
          </label>

          <div className="rounded-[10px] bg-black/[0.045] px-3 py-2 text-[12px] leading-4 dark:bg-white/[0.07]">
            <div className="flex items-center justify-between gap-3">
              <span>{t("Computer status")}</span>
              <span className="text-foreground-secondary">{runtimeLabel(view, t)}</span>
            </div>
            <div className="mt-1 flex items-center justify-between gap-3 text-foreground-secondary">
              <span>{t("Automatic model endpoint exceptions")}</span>
              <span>{view?.runtime.modelEndpointCount ?? "—"}</span>
            </div>
          </div>

          <div className="grid gap-2">
            <div className="flex items-center justify-between">
              <span className="text-[12px] text-foreground-secondary">{t("Manual TCP rules")}</span>
              <span className="text-[12px] text-foreground-tertiary">{rules.length}/128</span>
            </div>
            {rules.map((rule) => (
              <div className="flex items-center gap-2 rounded-[9px] bg-black/[0.04] px-2.5 py-2 text-[12px] dark:bg-white/[0.06]" key={rule.id}>
                <span className="min-w-0 flex-1 font-mono">
                  {rule.address} TCP {rule.port}
                  {rule.label ? <span className="ml-2 font-sans text-foreground-secondary">{rule.label}</span> : null}
                </span>
                <button className={settingsSecondaryButton} disabled={busy} onClick={() => {
                  setEditingId(rule.id);
                  setAddress(rule.address);
                  setPort(String(rule.port));
                  setLabel(rule.label ?? "");
                }} type="button">
                  {t("Edit")}
                </button>
                <button className={settingsSecondaryButton} disabled={busy} onClick={() => {
                  draftDirtyRef.current = true;
                  setRules((current) => current.filter((item) => item.id !== rule.id));
                }} type="button">
                  {t("Remove")}
                </button>
              </div>
            ))}
            <div className="grid grid-cols-[minmax(0,1fr)_150px] gap-2">
              <input aria-label={t("Private IP address or subnet")} className={`${settingsInput} font-mono`} disabled={busy} onChange={(event) => setAddress(event.target.value)} placeholder="10.0.0.0/24" value={address} />
              <input aria-label={t("TCP port or range")} className={`${settingsInput} font-mono`} disabled={busy} onChange={(event) => setPort(event.target.value)} placeholder="8000-8100" value={port} />
            </div>
            <span className="text-[11px] leading-4 text-foreground-secondary">{t("Address accepts a private IP or subnet; port accepts a single port or an inclusive range.")}</span>
            <div className="flex gap-2">
              <input aria-label={t("Rule label")} className={`${settingsInput} min-w-0 flex-1`} disabled={busy} onChange={(event) => setLabel(event.target.value)} placeholder={t("Optional label")} value={label} />
              <button className={settingsSecondaryButton} disabled={busy} onClick={saveRule} type="button">
                {editing ? t("Update rule") : t("Add rule")}
              </button>
              {editing ? <button className={settingsSecondaryButton} disabled={busy} onClick={resetRuleForm} type="button">{t("Cancel")}</button> : null}
            </div>
          </div>

          {error ? <div className="text-[12px] text-red-600 dark:text-red-400" role="alert">{error}</div> : null}
        </div>

        <DialogFooter className="mt-1 flex-row justify-end gap-2">
          <button className={settingsSecondaryButton} disabled={busy} onClick={() => onOpenChange(false)} type="button">{t("Close")}</button>
          <button className={settingsPrimaryButton} disabled={!view || busy} onClick={() => void save()} type="button">
            {busy ? <LoadingOrb aria-hidden size={14} /> : null}
            {busy ? t("Saving…") : t("Apply policy")}
          </button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
