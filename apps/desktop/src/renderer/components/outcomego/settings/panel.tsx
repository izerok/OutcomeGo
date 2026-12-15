import { X } from "lucide-react";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import {
  isEnterpriseBlockedSettingsAnchor,
  type SettingsAnchor,
  type SettingsView,
  settingsViewForAnchor,
} from "../../../lib/app-deep-links";
import { isEnterpriseSpace } from "../../../client/auth";
import { isHostedWebMode } from "../../../client/runtime-url";
import { cn } from "../../../lib/cn";
import { useI18n } from "../../../lib/i18n";
import { SettingsHeading } from "./heading";
import { visibleSettingsNavigation } from "./navigation";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "../../ui/dialog";

const loadGeneralSettings = () => import("./general");
const loadKeyboardSettings = () => import("./keyboard");
const loadComputerSettings = () => import("./computer");
const loadModelSettings = () => import("./model");
const loadGoalsSettings = () => import("./goals");
const loadVoiceSettings = () => import("./transcription");
const loadRealtimeVoiceSettings = () => import("./realtime-voice");
const loadServerSettings = () => import("./server");
const loadCloudComputersSettings = () => import("./cloud-computers");
const loadProvidersSettings = () => import("./providers");
const loadUpdatesSettings = () => import("./updates");

const GeneralSettings = lazy(loadGeneralSettings);
const KeyboardSettings = lazy(loadKeyboardSettings);
const ComputerSettings = lazy(loadComputerSettings);
const ModelSettings = lazy(loadModelSettings);
const GoalsSettings = lazy(loadGoalsSettings);
const VoiceSettings = lazy(loadVoiceSettings);
const RealtimeVoiceSettings = lazy(loadRealtimeVoiceSettings);
const ServerSettings = lazy(loadServerSettings);
const CloudComputersSettings = lazy(loadCloudComputersSettings);
const ProvidersSettings = lazy(loadProvidersSettings);
const UpdatesSettings = lazy(loadUpdatesSettings);

const sectionLoaders: Record<SettingsView, () => Promise<unknown>> = {
  general: loadGeneralSettings,
  keyboard: loadKeyboardSettings,
  computer: loadComputerSettings,
  model: loadModelSettings,
  goals: loadGoalsSettings,
  voice: loadVoiceSettings,
  "realtime-voice": loadRealtimeVoiceSettings,
  server: loadServerSettings,
  "cloud-computers": loadCloudComputersSettings,
  providers: loadProvidersSettings,
  updates: loadUpdatesSettings,
};

const sectionComponents = {
  general: GeneralSettings,
  keyboard: KeyboardSettings,
  computer: ComputerSettings,
  model: ModelSettings,
  goals: GoalsSettings,
  voice: VoiceSettings,
  "realtime-voice": RealtimeVoiceSettings,
  server: ServerSettings,
  "cloud-computers": CloudComputersSettings,
  providers: ProvidersSettings,
  updates: UpdatesSettings,
};

export function SettingsPanel({
  onOpenChange,
  open,
  target,
}: {
  onOpenChange: (open: boolean) => void;
  open: boolean;
  target?: { anchor: SettingsAnchor; nonce: number } | null;
}) {
  const { t } = useI18n();
  const enterprise = isEnterpriseSpace();
  const navigation = visibleSettingsNavigation(isHostedWebMode(), enterprise);
  const [view, setView] = useState<SettingsView>("general");
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (open && !target) setView("general");
  }, [open, target]);

  useEffect(() => {
    if (!open || !target) return;
    if (enterprise && isEnterpriseBlockedSettingsAnchor(target.anchor)) {
      setView("general");
      return;
    }
    const candidateView = settingsViewForAnchor(target.anchor);
    const nextView = navigation.some((item) => item.id === candidateView)
      ? candidateView
      : "general";
    setView(nextView);
    void sectionLoaders[nextView]();

    let frame = 0;
    let highlightTimer = 0;
    let attempts = 0;
    const revealTarget = () => {
      const row = Array.from(
        scrollRef.current?.querySelectorAll<HTMLElement>("[data-settings-anchor]") ?? []
      ).find((candidate) => candidate.dataset.settingsAnchor?.split(" ").includes(target.anchor));
      if (!row) {
        attempts += 1;
        if (attempts < 120) frame = window.requestAnimationFrame(revealTarget);
        return;
      }
      row.scrollIntoView({ block: "center" });
      row.classList.remove("settings-anchor-target");
      frame = window.requestAnimationFrame(() => row.classList.add("settings-anchor-target"));
      highlightTimer = window.setTimeout(
        () => row.classList.remove("settings-anchor-target"),
        1_800
      );
    };
    frame = window.requestAnimationFrame(revealTarget);
    return () => {
      window.cancelAnimationFrame(frame);
      window.clearTimeout(highlightTimer);
    };
  }, [open, target]);

  const ActiveSection = sectionComponents[view];

  return (
    <Dialog onOpenChange={onOpenChange} open={open}>
      <DialogContent
        onCloseAutoFocus={(event) => {
          const trigger = document.querySelector<HTMLElement>("[data-sidebar-account-trigger]");
          if (trigger) {
            event.preventDefault();
            trigger.focus();
          }
        }}
        className="grid h-[min(700px,calc(100vh-96px))] w-[min(900px,calc(100vw-40px))] max-w-none grid-cols-[198px_minmax(0,1fr)] gap-0 overflow-hidden rounded-[15px] border-black/10 bg-[#fcfcfc] p-0 shadow-[0_22px_70px_rgba(0,0,0,0.20)] dark:border-[#303030] dark:bg-[#070707] max-[512px]:grid-cols-1 max-[512px]:grid-rows-[auto_minmax(0,1fr)]"
        showCloseButton={false}
        surface="transparent"
      >
        <DialogTitle className="sr-only">{t("Settings")}</DialogTitle>
        <DialogDescription className="sr-only">
          {t("Configure OutcomeGo and application updates.")}
        </DialogDescription>
        <aside className="border-r-[0.5px] border-black/[0.07] bg-[#f7f7f7] px-3 pb-4 pt-4 dark:border-white/[0.07] dark:bg-[#111111] max-[512px]:border-b-[0.5px] max-[512px]:border-r-0 max-[512px]:py-2">
          <nav
            aria-label={t("Settings sections")}
            className="space-y-0.5 max-[512px]:grid max-[512px]:grid-cols-2 max-[512px]:gap-1 max-[512px]:space-y-0"
          >
            {navigation.map((item) => {
              const Icon = item.icon;
              const preload = () => void sectionLoaders[item.id]();
              return (
                <button
                  aria-current={view === item.id ? "page" : undefined}
                  className={cn(
                    "flex h-7 w-full items-center gap-2 rounded-[7px] px-2 text-left text-[13px] font-normal outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/35 max-[512px]:justify-center",
                    view === item.id ? "bg-selected" : "hover:bg-hover"
                  )}
                  key={item.id}
                  onClick={() => {
                    setView(item.id);
                    scrollRef.current?.scrollTo({ top: 0 });
                  }}
                  onFocus={preload}
                  onPointerEnter={preload}
                  type="button"
                >
                  <Icon className="size-[15px] shrink-0" strokeWidth={1.75} />
                  <span className="truncate">{t(item.label)}</span>
                </button>
              );
            })}
          </nav>
        </aside>

        <section className="relative min-h-0 min-w-0">
          <DialogClose asChild>
            <button
              aria-label={t("Close")}
              className="absolute right-2.5 top-2.5 z-10 grid size-8 place-items-center rounded-full text-foreground-tertiary outline-none transition-colors hover:bg-black/[0.045] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/35 dark:hover:bg-white/[0.06]"
              type="button"
            >
              <X className="size-4" strokeWidth={1.7} />
            </button>
          </DialogClose>
          <div
            className="bot-scrollbar h-full overflow-y-auto px-8 pb-8 pt-8 max-[512px]:px-6"
            ref={scrollRef}
          >
            {/* Providers renders its own heading, with a breadcrumb on its Search and Fetch pages. */}
            {view === "providers" ? null : (
              <SettingsHeading>
                {t(navigation.find((item) => item.id === view)?.label ?? "General")}
              </SettingsHeading>
            )}
            <Suspense fallback={null}>
              <ActiveSection />
            </Suspense>
          </div>
        </section>
      </DialogContent>
    </Dialog>
  );
}
