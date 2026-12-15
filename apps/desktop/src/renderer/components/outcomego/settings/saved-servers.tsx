import { ArrowRightLeft, Check, Pencil, Plus, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import {
  beginAddServer,
  listSavedServers,
  removeSavedServer,
  renameSavedServer,
  switchToSavedServer,
} from "../../../client/auth";
import { isHostedWebMode } from "../../../client/runtime-url";
import { useI18n } from "../../../lib/i18n";
import { IconActionButton } from "./local-service/icon-action-button";
import { SectionLabel, SettingsGroup, settingsInput } from "./ui";

/**
 * Servers this device has signed in to, with one-tap switching. Switching
 * verifies the saved sign-in in the main process first; a dead token leaves
 * the current session untouched and offers prefilled re-login instead.
 */
export default function SavedServersSettings() {
  const { t } = useI18n();
  const [servers, setServers] = useState<SavedServerView[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameText, setRenameText] = useState("");
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      setServers(await listSavedServers());
    } catch {
      setError(t("Could not load your saved servers."));
    }
  }, [t]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  if (isHostedWebMode() || !window.outcomego?.auth?.listServers) return null;

  // Only the active entry is current: another account on the same server
  // must stay switchable and removable.
  const isCurrent = (server: SavedServerView) => server.active;
  const busy = busyId !== null;

  const switchTo = async (server: SavedServerView) => {
    if (busyId) return;
    setBusyId(server.id);
    setError(null);
    try {
      await switchToSavedServer(server);
    } catch (cause) {
      setBusyId(null);
      if (cause instanceof Error && cause.message.includes("saved-sign-in-expired")) {
        setError(
          t(
            "Your saved sign-in for {name} expired. Use Add server to sign in again; the address and username will be prefilled.",
            { name: server.name }
          )
        );
        void refresh();
      } else {
        setError(
          cause instanceof Error && cause.message
            ? cause.message
            : t("Could not connect to this OutcomeGo server")
        );
      }
    }
  };

  return (
    <section aria-label={t("Saved servers")} className="my-7">
      <SectionLabel>{t("Saved servers")}</SectionLabel>
      <SettingsGroup>
        {servers.map((server) => {
          const current = isCurrent(server);
          const expired = server.mode === "required" && !server.hasToken && !current;
          return (
            <div
              className="flex min-h-[54px] items-center justify-between gap-4 border-t border-black/[0.065] py-2.5 first:border-t-0 dark:border-white/[0.07]"
              key={server.id}
            >
              <div className="min-w-0 flex-1">
                {renamingId === server.id ? (
                  <form
                    className="flex items-center gap-2"
                    onSubmit={(event) => {
                      event.preventDefault();
                      if (busy) return;
                      setError(null);
                      void renameSavedServer(server.id, renameText)
                        .then((next) => {
                          setServers(next);
                          setRenamingId(null);
                        })
                        .catch(() => setError(t("Could not rename this server.")));
                    }}
                  >
                    <input
                      aria-label={t("Server name")}
                      className={`${settingsInput} flex-1`}
                      disabled={busy}
                      onChange={(event) => setRenameText(event.target.value)}
                      value={renameText}
                    />
                    <IconActionButton
                      disabled={busy}
                      icon={<Check size={13} />}
                      label={t("Save")}
                      type="submit"
                      variant="primary"
                    />
                  </form>
                ) : (
                  <>
                    <div className="flex items-center gap-2">
                      <span className="truncate text-[13px] font-medium text-foreground">
                        {server.name}
                      </span>
                      {current ? (
                        <span className="shrink-0 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] text-emerald-700 dark:text-emerald-400">
                          {t("Current server")}
                        </span>
                      ) : null}
                      {expired ? (
                        <span className="shrink-0 rounded-full bg-red-500/12 px-2 py-0.5 text-[11px] text-red-600 dark:text-red-400">
                          {t("Sign-in expired")}
                        </span>
                      ) : null}
                    </div>
                    <div className="mt-0.5 truncate text-[12px] text-foreground-secondary">
                      {server.baseUrl}
                      {server.username ? ` · ${server.username}` : ""}
                    </div>
                  </>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                {!current ? (
                  <IconActionButton
                    disabled={busyId !== null}
                    icon={<ArrowRightLeft size={14} />}
                    label={t("Switch to this server")}
                    onClick={() => void switchTo(server)}
                  />
                ) : null}
                <IconActionButton
                  disabled={busy}
                  icon={<Pencil size={13} />}
                  label={t("Rename server")}
                  onClick={() => {
                    setRenamingId(server.id);
                    setRenameText(server.name);
                  }}
                />
                {!current ? (
                  confirmRemoveId === server.id ? (
                    <IconActionButton
                      disabled={busy}
                      icon={<Trash2 size={13} />}
                      label={t("Confirm remove server")}
                      onClick={() => {
                        setError(null);
                        void removeSavedServer(server.id)
                          .then((next) => {
                            setServers(next);
                            setConfirmRemoveId(null);
                          })
                          .catch(() => setError(t("Could not remove this server.")));
                      }}
                      variant="danger"
                    />
                  ) : (
                    <IconActionButton
                      disabled={busy}
                      icon={<Trash2 size={13} />}
                      label={t("Remove server")}
                      onClick={() => setConfirmRemoveId(server.id)}
                    />
                  )
                ) : null}
              </div>
            </div>
          );
        })}
        <div className="flex min-h-[54px] items-center justify-between gap-4 border-t border-black/[0.065] py-2.5 first:border-t-0 dark:border-white/[0.07]">
          <div className="min-w-0 flex-1">
            <div className="text-[13px] font-medium text-foreground">{t("Add server")}</div>
            <div className="mt-0.5 text-[12px] text-foreground-secondary">
              {t("Sign in to another server; saved servers keep their sign-ins.")}
            </div>
          </div>
          <IconActionButton
            disabled={busy}
            icon={<Plus size={14} />}
            label={t("Add server")}
            onClick={() => beginAddServer()}
          />
        </div>
      </SettingsGroup>
      {error ? (
        <p className="mt-2 px-2 text-[12px] text-red-600 dark:text-red-400" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  );
}
