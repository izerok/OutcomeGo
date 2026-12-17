import type { BotView, ChannelView, UpdateBotInput } from "@outcomego/contracts";
import {
  GEMINI_VOICE_DEFAULTS,
  type VoiceRouteKind,
  type VoiceSettingsView,
} from "@outcomego/contracts/voice";
import { type GroupCoordinationInput, groupMemberLimit } from "@outcomego/product-core/selection";
import { CircleHelp, History, Plus, Share, Trash2, X } from "lucide-react";
import {
  lazy,
  memo,
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { isEnterpriseSpace } from "../../client/auth";
import { api } from "../../client/outcomego-api";
import { botTemplateRecipe, downloadBotTemplate } from "../../lib/bot-template";
import { cn } from "../../lib/cn";
import { useI18n } from "../../lib/i18n";
import { identityDraftConflict } from "../../lib/identity-conflict";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { ButtonPrimitive } from "../ui/button-primitive";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";
import { BotPendingSection } from "./activity-panel";
import { BotAvatar } from "./avatar";
import { CoordinatedBadge, CoordinatorBadge, GroupCoordinationFields } from "./group-coordination";
import type { ActivitySection } from "./section-accordion";
import { BotComputerSetting } from "./settings/bot-computer-select";
import { BotImageGenerationSetting } from "./settings/bot-image-generation-setting";
import { ModelOverrideSelect } from "./settings/model-override-select";

const AvatarPicker = lazy(() =>
  import("./avatar-picker").then((module) => ({ default: module.AvatarPicker }))
);
const BotScreen = lazy(() =>
  import("./bot-screen").then((module) => ({ default: module.BotScreen }))
);
const IdentityHistoryDialog = lazy(() =>
  import("./identity-history-dialog").then((module) => ({ default: module.IdentityHistoryDialog }))
);
const RoutineEditor = lazy(() =>
  import("./routine-panel").then((module) => ({ default: module.RoutineEditor }))
);
const ChannelLibrary = lazy(() =>
  import("./channel-library").then((module) => ({ default: module.ChannelLibrary }))
);
const RoutinesSummary = lazy(() =>
  import("./routine-summary").then((module) => ({ default: module.RoutinesSummary }))
);
const GroupAvatarEditor = lazy(() =>
  import("./group-avatar-editor").then((module) => ({ default: module.GroupAvatarEditor }))
);
const BotProviderVoiceSelect = lazy(() =>
  import("./settings/volcengine-voice-select").then((module) => ({
    default: module.BotProviderVoiceSelect,
  }))
);

interface BotVoicePickerState {
  hidden: boolean;
  ttsKind: VoiceRouteKind;
  defaultVoiceId: string;
}

const DEFAULT_BOT_VOICE_BY_TTS_KIND: Record<VoiceRouteKind, string> = {
  volcengine: "zh_female_vv_uranus_bigtts",
  deepgram: "aura-2-thalia-en",
  gemini: GEMINI_VOICE_DEFAULTS.voice,
  managed: "zf_001",
  compatible: "default",
};

function botVoicePickerStateFromSettings(settings: VoiceSettingsView): BotVoicePickerState {
  if (settings.workspaceScope === "enterprise") {
    return { hidden: true, ttsKind: settings.defaultProvider, defaultVoiceId: "" };
  }
  const ttsKind: VoiceRouteKind =
    settings.effectiveRoute?.tts.kind ?? settings.routing?.tts.kind ?? settings.defaultProvider;
  const defaultVoiceId =
    settings.effectiveRoute?.tts.voice ||
    settings.routing?.tts.voice ||
    (ttsKind !== "gemini" && settings.voice) ||
    DEFAULT_BOT_VOICE_BY_TTS_KIND[ttsKind];
  return { hidden: false, ttsKind, defaultVoiceId };
}

type InspectorMode = "summary" | "settings" | "routine";

interface ProfileDraft {
  name: string;
  title: string;
  description: string;
  voice: string;
  icon: string;
  color: string;
}

const draftOf = (bot: BotView): ProfileDraft => ({
  name: bot.name,
  title: bot.title,
  description: bot.description,
  voice: bot.voice,
  icon: bot.icon,
  color: bot.color,
});

/** Bot actions that live in the sidebar's menu too; Settings reuses the same handlers. */
export type BotSettingsAction = "delete";

const settingsAction =
  "flex h-9 w-full items-center gap-2 rounded-[9px] px-2 text-left text-[13px] outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring/25 disabled:pointer-events-none disabled:opacity-45";

function FieldLabel({
  children,
  htmlFor,
  tip,
}: {
  children: ReactNode;
  htmlFor?: string;
  tip?: string;
}) {
  const { t } = useI18n();
  return (
    <div className="flex items-center gap-1.5 pl-2">
      <Label
        className="text-[12px] font-normal leading-[18px] text-muted-foreground"
        htmlFor={htmlFor}
      >
        {children}
      </Label>
      {tip ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              aria-label={`${t("Information")} ${typeof children === "string" ? children : ""}`}
              className="inline-flex size-4 items-center justify-center rounded-full text-muted-foreground/70 outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
              type="button"
            >
              <CircleHelp aria-hidden="true" className="!size-2.5 shrink-0" strokeWidth={1.6} />
            </button>
          </TooltipTrigger>
          <TooltipContent align="start">{t(tip)}</TooltipContent>
        </Tooltip>
      ) : null}
    </div>
  );
}

function BotSettings({
  bot,
  active,
  onUpdate,
  onOpenRoutine,
  onAction,
}: {
  bot: BotView;
  active: boolean;
  onUpdate: (input: UpdateBotInput) => Promise<BotView>;
  onOpenRoutine: (routineId: string | null) => void;
  onAction?: (action: BotSettingsAction) => void;
}) {
  const { t } = useI18n();
  const [exporting, setExporting] = useState(false);
  const [exportFailed, setExportFailed] = useState(false);
  const [savingNotifications, setSavingNotifications] = useState(false);
  // Voice IDs are TTS-provider-specific, so the picker follows the server's active TTS route
  // and is hidden completely in enterprise workspaces.
  const [voicePicker, setVoicePicker] = useState<BotVoicePickerState | null>(null);
  useEffect(() => {
    let cancelled = false;
    api.voice
      .settings()
      .then((settings) => {
        if (cancelled) return;
        setVoicePicker(botVoicePickerStateFromSettings(settings));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);
  const shareTemplate = async () => {
    setExporting(true);
    setExportFailed(false);
    try {
      downloadBotTemplate(botTemplateRecipe(bot, await api.routines(bot.id, "bot")));
    } catch {
      setExportFailed(true);
    } finally {
      setExporting(false);
    }
  };
  const [draft, setDraft] = useState(() => draftOf(bot));
  const [saveState, setSaveState] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const [identityDraft, setIdentityDraft] = useState<string | null>(null);
  const [identityBase, setIdentityBase] = useState(bot.instructions);
  const [identityHistory, setIdentityHistory] = useState(false);
  const [identityRestored, setIdentityRestored] = useState<{
    base: string;
    content: string;
  } | null>(null);
  const identityCurrent =
    identityRestored?.base === bot.instructions ? identityRestored.content : bot.instructions;
  const identityConflict = identityDraftConflict(identityDraft, identityBase, identityCurrent);
  useEffect(() => {
    setIdentityRestored((restored) =>
      restored && restored.base !== bot.instructions ? null : restored
    );
  }, [bot.instructions]);
  const [identitySaveState, setIdentitySaveState] = useState<"idle" | "saving" | "error">("idle");
  const draftRef = useRef(draft);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const revision = useRef(0);
  const updateRef = useRef(onUpdate);
  updateRef.current = onUpdate;

  const persist = useCallback(
    async (next: ProfileDraft, includeAvatar = false) => {
      const requestRevision = ++revision.current;
      setSaveState("saving");
      try {
        await onUpdate({
          ...(next.name.trim() ? { name: next.name.trim() } : {}),
          title: next.title,
          description: next.description,
          voice: next.voice,
          ...(includeAvatar ? { icon: next.icon, color: next.color } : {}),
        });
        if (requestRevision === revision.current) setSaveState("saved");
      } catch {
        if (requestRevision === revision.current) setSaveState("error");
      }
    },
    [onUpdate]
  );

  const queue = useCallback(
    (next: ProfileDraft, immediate = false, includeAvatar = false) => {
      draftRef.current = next;
      setDraft(next);
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
      if (immediate) void persist(next, includeAvatar);
      else {
        timer.current = setTimeout(() => {
          timer.current = null;
          void persist(draftRef.current);
        }, 400);
      }
    },
    [persist]
  );

  const flush = () => {
    if (!timer.current) return;
    clearTimeout(timer.current);
    timer.current = null;
    void persist(draftRef.current);
  };

  const saveIdentity = async (overwrite = false) => {
    if (
      identityDraft === null ||
      identityDraft === identityCurrent ||
      (identityConflict && !overwrite) ||
      identitySaveState === "saving"
    )
      return;
    setIdentitySaveState("saving");
    try {
      const updated = await onUpdate({ identityRecognition: identityDraft });
      if (updated.instructions !== identityDraft) {
        setIdentitySaveState("error");
        return;
      }
      setIdentityDraft(null);
      setIdentityRestored({ base: bot.instructions, content: updated.instructions });
      setIdentitySaveState("idle");
    } catch {
      setIdentitySaveState("error");
    }
  };

  useEffect(
    () => () => {
      revision.current += 1;
      if (!timer.current) return;
      clearTimeout(timer.current);
      timer.current = null;
      const next = draftRef.current;
      void updateRef
        .current({
          ...(next.name.trim() ? { name: next.name.trim() } : {}),
          title: next.title,
          description: next.description,
          voice: next.voice,
        })
        .catch(() => undefined);
    },
    []
  );

  return (
    <div className="flex size-full flex-col overflow-y-auto px-4 pb-5 pt-[70px]">
      <div className="flex justify-center">
        {bot.hasAvatar ? (
          // A custom avatar is the bot's real identity; the glyph picker would not change it.
          <BotAvatar bot={bot} size="lg" mode="still" />
        ) : (
          <Suspense
            fallback={
              <div aria-label={t("Loading avatar options")} className="size-[76px]" role="status" />
            }
          >
            <AvatarPicker
              botId={bot.id}
              color={draft.color}
              icon={draft.icon}
              onChange={(next) => queue({ ...draft, ...next }, true, true)}
            />
          </Suspense>
        )}
      </div>
      <div className="mt-3 grid gap-3">
        <h3 className="mt-1 border-t border-border/60 px-2 pt-2 text-[13px] font-semibold first:mt-0 first:border-t-0 first:pt-0">
          {t("Profile")}
        </h3>
        <div className="grid gap-[2px]">
          <Label
            className="pl-2 text-[12px] font-normal leading-[18px] text-muted-foreground"
            htmlFor={`settings-name-${bot.id}`}
          >
            {t("Name")}
          </Label>
          <Input
            aria-label={t("Bot name")}
            className="h-9 rounded-[7px] border-[#d9d9d9] px-2.5 text-[14px] shadow-none focus-visible:border-ring dark:focus-visible:border-ring focus-visible:ring-0 dark:border-[#292929] dark:bg-transparent"
            id={`settings-name-${bot.id}`}
            onBlur={() => {
              if (!draftRef.current.name.trim()) {
                const restored = { ...draftRef.current, name: bot.name };
                draftRef.current = restored;
                setDraft(restored);
              }
              flush();
            }}
            onChange={(event) => queue({ ...draft, name: event.target.value })}
            placeholder={t("Bob")}
            value={draft.name}
          />
        </div>
        <div className="grid gap-[2px]">
          <Label
            className="pl-2 text-[12px] font-normal leading-[18px] text-muted-foreground"
            htmlFor={`settings-title-${bot.id}`}
          >
            {t("Label (optional)")}
          </Label>
          <Input
            aria-label={t("Bot label")}
            className="h-9 rounded-[7px] border-[#d9d9d9] px-2.5 text-[14px] shadow-none focus-visible:border-ring dark:focus-visible:border-ring focus-visible:ring-0 dark:border-[#292929] dark:bg-transparent"
            id={`settings-title-${bot.id}`}
            maxLength={120}
            onBlur={flush}
            onChange={(event) => queue({ ...draft, title: event.target.value })}
            placeholder={t("Research, marketing, admin")}
            value={draft.title}
          />
        </div>
        <div className="grid gap-[2px]">
          <FieldLabel
            htmlFor={`settings-description-${bot.id}`}
            tip="Describe what this bot specializes in so the Outcome planner assigns matching work."
          >
            {t("Description")}
          </FieldLabel>
          <Textarea
            aria-label={t("Bot description")}
            className="min-h-20 resize-none rounded-[7px] border-[#d9d9d9] px-2.5 py-2 text-[14px] shadow-none focus-visible:border-ring dark:focus-visible:border-ring focus-visible:ring-0 dark:border-[#292929] dark:bg-transparent"
            id={`settings-description-${bot.id}`}
            maxLength={2_000}
            onBlur={flush}
            onChange={(event) => queue({ ...draft, description: event.target.value })}
            placeholder={t("What this Bot is for")}
            value={draft.description}
          />
        </div>
        <div className="grid gap-[2px]">
          <div className="flex items-center justify-between gap-2 pr-1">
            <FieldLabel
              htmlFor={`settings-identity-${bot.id}`}
              tip="The bot’s role and standing instructions for how it works."
            >
              {t("Identity recognition")}
            </FieldLabel>
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  aria-label={t("Change history")}
                  className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
                  onClick={() => setIdentityHistory(true)}
                  type="button"
                >
                  <History aria-hidden="true" className="!size-3.5" strokeWidth={1.7} />
                </button>
              </TooltipTrigger>
              <TooltipContent>{t("Change history")}</TooltipContent>
            </Tooltip>
          </div>
          <Textarea
            className="min-h-32 resize-y rounded-[7px] border-[#d9d9d9] px-2.5 py-2 text-[14px] shadow-none focus-visible:border-ring dark:focus-visible:border-ring dark:border-[#292929] dark:bg-transparent"
            disabled={identitySaveState === "saving"}
            id={`settings-identity-${bot.id}`}
            maxLength={20_000}
            onChange={(event) => {
              if (identityDraft === null) setIdentityBase(identityCurrent);
              setIdentityDraft(event.target.value === identityCurrent ? null : event.target.value);
              setIdentitySaveState("idle");
            }}
            value={identityDraft ?? identityCurrent}
          />
          {identityHistory && (
            <Suspense fallback={null}>
              <IdentityHistoryDialog
                bot={{ id: bot.id, instructions: identityCurrent }}
                open={identityHistory}
                onOpenChange={setIdentityHistory}
                onRestored={(updated) =>
                  setIdentityRestored({ base: bot.instructions, content: updated.instructions })
                }
              />
            </Suspense>
          )}
          {identityConflict ? (
            <div className="space-y-1">
              <p role="alert" className="text-xs text-destructive">
                {t("The bot just updated its identity. Keep your draft or use the latest version.")}
              </p>
              <div className="flex justify-end gap-2">
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={identitySaveState === "saving"}
                  onClick={() => {
                    setIdentityDraft(null);
                    setIdentitySaveState("idle");
                  }}
                >
                  {t("Discard draft")}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  loading={identitySaveState === "saving"}
                  onClick={() => void saveIdentity(true)}
                >
                  {t("Overwrite")}
                </Button>
              </div>
            </div>
          ) : (
            identityDraft !== null &&
            identityDraft !== identityCurrent && (
              <Button
                className="justify-self-end"
                loading={identitySaveState === "saving"}
                onClick={() => void saveIdentity()}
                size="sm"
                type="button"
                variant="outline"
              >
                {t("Save")}
              </Button>
            )
          )}
          {identitySaveState === "error" && (
            <p className="text-xs text-destructive" role="alert">
              {t("Could not save. Your draft is still here.")}
            </p>
          )}
        </div>
        {voicePicker?.hidden ? null : (
          <div className="grid gap-[2px]">
            <FieldLabel
              htmlFor={`settings-voice-${bot.id}`}
              tip="Overrides the server voice for this bot’s realtime replies. Applies from the next call."
            >
              {t("Conversation voice")}
            </FieldLabel>
            {voicePicker &&
            (voicePicker.ttsKind === "volcengine" ||
              voicePicker.ttsKind === "deepgram" ||
              voicePicker.ttsKind === "gemini" ||
              voicePicker.ttsKind === "managed") ? (
              <Suspense
                fallback={
                  <div aria-label={t("Loading voice options")} className="h-9" role="status" />
                }
              >
                <BotProviderVoiceSelect
                  automaticLabel="Server default"
                  defaultVoiceId={voicePicker.defaultVoiceId}
                  onChange={(voice) => queue({ ...draft, voice }, true)}
                  triggerClassName="h-9 w-full rounded-[7px] border border-[#d9d9d9] px-2.5 text-[14px] shadow-none focus-visible:border-ring dark:border-[#292929]"
                  ttsKind={voicePicker.ttsKind}
                  value={draft.voice}
                />
              </Suspense>
            ) : (
              <Input
                aria-label={t("Conversation voice")}
                className="h-9 rounded-[7px] border-[#d9d9d9] px-2.5 text-[14px] shadow-none focus-visible:border-ring dark:focus-visible:border-ring focus-visible:ring-0 dark:border-[#292929] dark:bg-transparent"
                id={`settings-voice-${bot.id}`}
                maxLength={200}
                onBlur={flush}
                onChange={(event) => queue({ ...draft, voice: event.target.value })}
                placeholder={t("Leave blank to use the server default")}
                value={draft.voice}
              />
            )}
          </div>
        )}
        <div className="flex items-center justify-between gap-3 py-2 pr-2">
          <Label
            className="pl-2 text-[12px] font-normal leading-[18px] text-muted-foreground"
            htmlFor={`bot-notifications-${bot.id}`}
          >
            {t("Notifications")}
          </Label>
          <Switch
            id={`bot-notifications-${bot.id}`}
            checked={bot.notificationsEnabled}
            disabled={savingNotifications}
            onCheckedChange={async (notificationsEnabled) => {
              setSavingNotifications(true);
              try {
                await onUpdate({ notificationsEnabled });
              } catch {
                return;
              } finally {
                setSavingNotifications(false);
              }
            }}
          />
        </div>
        {!isEnterpriseSpace() && (
          <>
            <h3 className="mt-1 border-t border-border/60 px-2 pt-2 text-[13px] font-semibold first:mt-0 first:border-t-0 first:pt-0">
              {t("Model")}
            </h3>
            <div className="grid min-w-0 gap-1.5">
              <FieldLabel tip="Choose a dedicated model suited to this bot's role, or clear to follow global settings.">
                {t("Model")}
              </FieldLabel>
              <ModelOverrideSelect
                ariaLabel={t("Bot model")}
                className="w-full"
                defaultLabel={t("Use global model")}
                value={bot.model ?? null}
                effectiveModel={bot.effectiveModel ?? null}
                fallbackWarning={
                  bot.inferenceFallback
                    ? t("Configured model is unavailable; falling back cleanly.")
                    : null
                }
                onChange={async (model) => {
                  await onUpdate({ model });
                }}
              />
            </div>
          </>
        )}
        <BotComputerSetting
          assignedComputerId={bot.assignedComputerId ?? null}
          onChange={async (assignedComputerId) => {
            await onUpdate({ assignedComputerId });
          }}
        />
        <BotImageGenerationSetting
          active={active}
          enabled={bot.imageGenerationEnabled}
          onUpdate={onUpdate}
        />
        {saveState === "error" && (
          <p className="text-xs text-destructive">
            {t("Could not save. Your draft is still here.")}
          </p>
        )}
      </div>
      <h3 className="mt-3 border-t border-border/60 px-2 pt-2 text-[13px] font-semibold">
        {t("Automation")}
      </h3>
      <Suspense
        fallback={<div aria-label={t("Loading routines")} className="mt-6 h-16" role="status" />}
      >
        <RoutinesSummary
          active={active}
          embedded
          onOpen={onOpenRoutine}
          ownerId={bot.id}
          ownerKind="bot"
        />
      </Suspense>
      <div className="mt-4 grid gap-0.5 border-t border-black/[0.065] pt-3 dark:border-white/[0.07]">
        <button
          className={settingsAction}
          disabled={exporting}
          onClick={() => void shareTemplate()}
          type="button"
        >
          <Share className="size-4 text-foreground-secondary" strokeWidth={1.7} />
          {exporting ? t("Preparing template…") : t("Share as template")}
        </button>
        {exportFailed && (
          <p className="px-2 text-xs text-destructive" role="alert">
            {t("Could not prepare the template. Try again.")}
          </p>
        )}
        {onAction ? (
          <>
            <button
              className={`${settingsAction} text-destructive`}
              onClick={() => onAction("delete")}
              type="button"
            >
              <Trash2 className="size-4" strokeWidth={1.7} />
              {t("Delete bot")}
            </button>
          </>
        ) : null}
      </div>
    </div>
  );
}

function goalStatusLabel(status: string): string {
  switch (status) {
    case "drafting":
      return "Drafting";
    case "active":
      return "In progress";
    case "paused":
      return "Paused";
    case "complete":
      return "Complete";
    case "stopped":
      return "Stopped";
    default:
      return status;
  }
}

function GroupSettings({
  botById,
  channel,
  onSetAvatar,
  onSetNotificationMute,
  onUpdate,
}: {
  botById: ReadonlyMap<string, BotView>;
  channel: ChannelView;
  onSetAvatar: (pngBase64: string | null) => Promise<void>;
  onSetNotificationMute: (muted: boolean) => Promise<unknown>;
  onUpdate: (name: string, description: string) => Promise<ChannelView>;
}) {
  const { t } = useI18n();
  const [draft, setDraft] = useState(() => ({
    name: channel.name,
    description: channel.description,
  }));
  const [saveState, setSaveState] = useState<"idle" | "saving" | "error">("idle");
  const isGroup = channel.kind === "group";
  const [coordination, setCoordination] = useState<GroupCoordinationInput>(() => ({
    groupMode: channel.groupMode ?? "relay",
    coordinatorBotId: channel.coordinatorBotId ?? null,
    wakePolicy: channel.wakePolicy ?? "chief_first",
  }));
  const [goalDraft, setGoalDraft] = useState({ title: "", criteria: "" });
  const [goalBaseline, setGoalBaseline] = useState({ title: "", criteria: "" });
  const [goalStatus, setGoalStatus] = useState<string | null>(null);
  const [coordinationSave, setCoordinationSave] = useState<"idle" | "saving" | "error">("idle");
  const memberBots = useMemo(
    () =>
      channel.members
        .slice()
        .sort((a, b) => a.ordinal - b.ordinal)
        .map((member) => botById.get(member.botId))
        .filter((bot): bot is BotView => Boolean(bot)),
    [botById, channel.members]
  );

  // The channel view carries mode/coordinator/policy; the goal itself lives on
  // the task board, so prefill the editor from there.
  useEffect(() => {
    setCoordination({
      groupMode: channel.groupMode ?? "relay",
      coordinatorBotId: channel.coordinatorBotId ?? null,
      wakePolicy: channel.wakePolicy ?? "chief_first",
    });
    setCoordinationSave("idle");
  }, [channel.coordinatorBotId, channel.groupMode, channel.id, channel.wakePolicy]);

  useEffect(() => {
    if (!isGroup) return;
    const controller = new AbortController();
    void api
      .groupTasks(channel.id, false, controller.signal)
      .then((board) => {
        if (controller.signal.aborted) return;
        const goal = board.goal;
        const next = { title: goal?.title ?? "", criteria: goal?.criteria ?? "" };
        setGoalDraft(next);
        setGoalBaseline(next);
        setGoalStatus(goal?.status ?? null);
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [channel.id, isGroup]);

  const saveCoordination = async () => {
    setCoordinationSave("saving");
    try {
      const coordinatorBotId =
        coordination.groupMode === "coordinated"
          ? coordination.coordinatorBotId &&
            memberBots.some((member) => member.id === coordination.coordinatorBotId)
            ? coordination.coordinatorBotId
            : (memberBots[0]?.id ?? null)
          : null;
      await api.updateGroupCoordination(channel.id, {
        groupMode: coordination.groupMode,
        coordinatorBotId,
        wakePolicy: coordination.wakePolicy,
        ...(goalDraft.title !== goalBaseline.title ? { goalTitle: goalDraft.title } : {}),
        ...(goalDraft.criteria !== goalBaseline.criteria
          ? { goalCriteria: goalDraft.criteria }
          : {}),
      });
      setCoordination((current) => ({ ...current, coordinatorBotId }));
      setGoalBaseline(goalDraft);
      setCoordinationSave("idle");
    } catch {
      setCoordinationSave("error");
    }
  };
  const [savingMute, setSavingMute] = useState(false);
  const draftRef = useRef(draft);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const revision = useRef(0);
  const updateRef = useRef(onUpdate);
  updateRef.current = onUpdate;

  useEffect(() => {
    const next = { name: channel.name, description: channel.description };
    draftRef.current = next;
    setDraft(next);
    setSaveState("idle");
  }, [channel.description, channel.name]);

  const persist = useCallback(
    async (next: typeof draft) => {
      const requestRevision = ++revision.current;
      setSaveState("saving");
      try {
        await onUpdate(next.name.trim() || "New Group", next.description);
        if (requestRevision === revision.current) setSaveState("idle");
      } catch {
        if (requestRevision === revision.current) setSaveState("error");
      }
    },
    [onUpdate]
  );

  const queue = useCallback(
    (next: typeof draft) => {
      draftRef.current = next;
      setDraft(next);
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => {
        timer.current = null;
        void persist(draftRef.current);
      }, 400);
    },
    [persist]
  );
  const flush = () => {
    if (!timer.current) return;
    clearTimeout(timer.current);
    timer.current = null;
    void persist(draftRef.current);
  };

  useEffect(
    () => () => {
      revision.current += 1;
      if (!timer.current) return;
      clearTimeout(timer.current);
      timer.current = null;
      const next = draftRef.current;
      void updateRef
        .current(next.name.trim() || "New Group", next.description)
        .catch(() => undefined);
    },
    []
  );

  return (
    <div className="flex size-full flex-col overflow-y-auto px-4 pb-5 pt-[70px]">
      <Suspense fallback={<div aria-label={t("Loading group avatar")} className="h-[76px]" />}>
        <GroupAvatarEditor botById={botById} channel={channel} onSave={onSetAvatar} />
      </Suspense>
      <div className="mt-8 grid gap-2">
        <div className="grid gap-[2px]">
          <Label
            className="pl-2 text-[12px] font-normal leading-[18px] text-muted-foreground"
            htmlFor={`group-settings-name-${channel.id}`}
          >
            {t("Name")}
          </Label>
          <Input
            className="h-9 rounded-[7px] border-[#d9d9d9] px-2.5 text-[14px] shadow-none focus-visible:border-ring dark:focus-visible:border-ring focus-visible:ring-0 dark:border-[#292929] dark:bg-transparent"
            id={`group-settings-name-${channel.id}`}
            maxLength={80}
            onBlur={flush}
            onChange={(event) => queue({ ...draft, name: event.target.value })}
            value={draft.name}
          />
        </div>
        <div className="grid gap-[2px]">
          <Label
            className="pl-2 text-[12px] font-normal leading-[18px] text-muted-foreground"
            htmlFor={`group-settings-description-${channel.id}`}
          >
            {t("Description")}
          </Label>
          <Textarea
            className="min-h-20 resize-none rounded-[7px] border-[#d9d9d9] px-2.5 py-2 text-[14px] shadow-none focus-visible:border-ring dark:focus-visible:border-ring focus-visible:ring-0 dark:border-[#292929] dark:bg-transparent"
            id={`group-settings-description-${channel.id}`}
            maxLength={2_000}
            onBlur={flush}
            onChange={(event) => queue({ ...draft, description: event.target.value })}
            placeholder={t("What this conversation is for")}
            value={draft.description}
          />
        </div>
        {saveState === "error" && (
          <p className="text-xs text-destructive">
            {t("Could not save. Your draft is still here.")}
          </p>
        )}
        {isGroup && (
          <section aria-label={t("Group coordination")} className="mt-4 grid gap-3 px-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[12px] font-medium text-foreground">
                {t("Group coordination")}
              </span>
              {coordination.groupMode === "coordinated" && <CoordinatedBadge />}
            </div>
            <GroupCoordinationFields
              disabled={coordinationSave === "saving"}
              members={memberBots}
              onChange={setCoordination}
              value={coordination}
            />
            <div className="grid gap-[2px]">
              <Label
                className="text-[12px] font-normal leading-[18px] text-muted-foreground"
                htmlFor={`group-goal-title-${channel.id}`}
              >
                {t("Goal")}
                {goalStatus ? (
                  <span className="ml-2 rounded-[4px] bg-subtle px-1.5 py-px text-[11px] text-foreground-secondary">
                    {t(goalStatusLabel(goalStatus))}
                  </span>
                ) : null}
              </Label>
              <Input
                className="h-9 rounded-[7px] border-input px-2.5 text-[14px] shadow-none focus-visible:ring-2 focus-visible:ring-ring/35"
                id={`group-goal-title-${channel.id}`}
                maxLength={200}
                onChange={(event) =>
                  setGoalDraft((current) => ({ ...current, title: event.target.value }))
                }
                placeholder={t("What this group must achieve")}
                value={goalDraft.title}
              />
            </div>
            <div className="grid gap-[2px]">
              <Label
                className="text-[12px] font-normal leading-[18px] text-muted-foreground"
                htmlFor={`group-goal-criteria-${channel.id}`}
              >
                {t("Acceptance criteria")}
              </Label>
              <Textarea
                className="min-h-20 resize-none rounded-[7px] border-input px-2.5 py-2 text-[14px] shadow-none focus-visible:ring-2 focus-visible:ring-ring/35"
                id={`group-goal-criteria-${channel.id}`}
                maxLength={4_000}
                onChange={(event) =>
                  setGoalDraft((current) => ({ ...current, criteria: event.target.value }))
                }
                placeholder={t("How the coordinator judges the work done")}
                value={goalDraft.criteria}
              />
            </div>
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              <Button
                className="h-9 w-full sm:w-auto"
                disabled={
                  coordinationSave === "saving" ||
                  (coordination.groupMode === "coordinated" && memberBots.length === 0)
                }
                onClick={() => void saveCoordination()}
                type="button"
              >
                {coordinationSave === "saving" ? t("Saving…") : t("Save coordination")}
              </Button>
              {coordinationSave === "error" && (
                <p className="text-xs text-destructive">
                  {t("Could not save coordination. Check your connection and try again.")}
                </p>
              )}
            </div>
          </section>
        )}
        {channel.kind === "group" && (
          <div className="flex items-center justify-between gap-3 px-2 py-2">
            <Label htmlFor={`group-notification-mute-${channel.id}`}>{t("Do Not Disturb")}</Label>
            <Switch
              id={`group-notification-mute-${channel.id}`}
              checked={channel.notificationsMuted === true}
              disabled={savingMute}
              onCheckedChange={async (muted) => {
                setSavingMute(true);
                try {
                  await onSetNotificationMute(muted);
                } catch {
                  return;
                } finally {
                  setSavingMute(false);
                }
              }}
            />
          </div>
        )}
      </div>
    </div>
  );
}

export const Inspector = memo(function Inspector({
  channel,
  computerHandoff,
  botById,
  active,
  screenEnabled,
  mode,
  onEnableScreen,
  onFinishComputerHandoff,
  onModeChange,
  onUpdateBot,
  onRetryBot,
  onOutcomeGo,
  onSetGroupAvatar,
  onSetGroupNotificationMute,
  onSetMembers,
  onUpdateGroupProfile,
  onBotAction,
  routineOpenRequest,
  pendingFocusNonce,
}: {
  channel: ChannelView;
  computerHandoff?: { botId: string; messageId: string } | null;
  botById: ReadonlyMap<string, BotView>;
  active: boolean;
  screenEnabled: boolean;
  mode: InspectorMode;
  onEnableScreen: (botId: string) => void;
  onFinishComputerHandoff?: () => void;
  onModeChange: (mode: InspectorMode) => void;
  onUpdateBot: (botId: string, input: UpdateBotInput) => Promise<BotView>;
  onRetryBot: (botId: string) => Promise<void>;
  onOutcomeGo: (botId: string) => void;
  onSetGroupAvatar: (channelId: string, pngBase64: string | null) => Promise<void>;
  onSetGroupNotificationMute: (channelId: string, muted: boolean) => Promise<unknown>;
  onSetMembers: (channelId: string, botIds: string[]) => Promise<void>;
  onUpdateGroupProfile: (
    channelId: string,
    name: string,
    description: string
  ) => Promise<ChannelView>;
  routineOpenRequest?: { routineId: string; nonce: number } | null;
  /** Bumped when something asks to show the bot's "needs you" block. */
  pendingFocusNonce?: number;
  onBotAction?: (bot: BotView, action: BotSettingsAction) => void;
}) {
  const { t } = useI18n();
  const members = useMemo(
    () =>
      channel.members
        .slice()
        .sort((a, b) => a.ordinal - b.ordinal)
        .map((member) => botById.get(member.botId))
        .filter((bot): bot is BotView => Boolean(bot)),
    [botById, channel.members]
  );
  const bot = channel.kind === "bot_dm" ? members[0] : undefined;
  const [selectedRoutineId, setSelectedRoutineId] = useState<string | null>(null);
  const [summaryTab, setSummaryTab] = useState<"summary" | "library">("summary");
  // Which of 待处理 / 例程 / 运行日志 is open; they fold against each other.
  // Closing the run log puts the page back the way it was before it opened.
  const [activity, setActivity] = useState<{
    open: ActivitySection | null;
    beforeLog: ActivitySection | null;
  }>({ open: "routines", beforeLog: "routines" });
  const activitySection = activity.open;
  const setActivitySection = useCallback((next: ActivitySection | null) => {
    setActivity((current) => {
      if (next === "log" && current.open !== "log") return { open: "log", beforeLog: current.open };
      if (next === null && current.open === "log")
        return { open: current.beforeLog, beforeLog: current.beforeLog };
      return { open: next, beforeLog: current.beforeLog };
    });
  }, []);
  const [memberMutationPending, setMemberMutationPending] = useState(false);
  const [memberMutationError, setMemberMutationError] = useState<string | null>(null);
  const [removeMemberTarget, setRemoveMemberTarget] = useState<BotView | null>(null);
  const memberIds = useMemo(() => members.map((member) => member.id), [members]);
  const memberIdSet = useMemo(() => new Set(memberIds), [memberIds]);
  const addableMembers = useMemo(
    () =>
      [...botById.values()].filter(
        (candidate) => candidate.status === "active" && !memberIdSet.has(candidate.id)
      ),
    [botById, memberIdSet]
  );
  const setMembers = useCallback(
    async (nextMemberIds: string[], failureMessage: string) => {
      setMemberMutationPending(true);
      setMemberMutationError(null);
      try {
        await onSetMembers(channel.id, nextMemberIds);
        return true;
      } catch {
        setMemberMutationError(failureMessage);
        return false;
      } finally {
        setMemberMutationPending(false);
      }
    },
    [channel.id, onSetMembers]
  );
  useEffect(() => {
    setMemberMutationPending(false);
    setMemberMutationError(null);
    setRemoveMemberTarget(null);
    setSummaryTab("summary");
    setActivity({ open: "routines", beforeLog: "routines" });
  }, [channel.id]);
  useEffect(() => {
    if (!pendingFocusNonce) return;
    setSummaryTab("summary");
    setActivitySection("pending");
  }, [pendingFocusNonce, setActivitySection]);
  useEffect(() => {
    if (routineOpenRequest) setSelectedRoutineId(routineOpenRequest.routineId);
  }, [routineOpenRequest]);

  if (bot && mode === "settings") {
    return (
      <aside aria-label={t("Settings")} className="size-full bg-background">
        <BotSettings
          active={active}
          bot={bot}
          onAction={onBotAction ? (action) => onBotAction(bot, action) : undefined}
          onOpenRoutine={(routineId) => {
            setSelectedRoutineId(routineId);
            onModeChange("routine");
          }}
          onUpdate={(input) => onUpdateBot(bot.id, input)}
        />
      </aside>
    );
  }

  if (!bot && mode === "settings") {
    return (
      <aside aria-label={t("Settings")} className="size-full bg-background">
        <GroupSettings
          botById={botById}
          channel={channel}
          key={channel.id}
          onSetAvatar={(pngBase64) => onSetGroupAvatar(channel.id, pngBase64)}
          onSetNotificationMute={(muted) => onSetGroupNotificationMute(channel.id, muted)}
          onUpdate={(name, description) => onUpdateGroupProfile(channel.id, name, description)}
        />
      </aside>
    );
  }

  if (mode === "routine") {
    return (
      <aside className="size-full bg-background">
        <Suspense
          fallback={
            <div aria-label={t("Loading routine editor")} className="size-full" role="status" />
          }
        >
          <RoutineEditor
            active={active}
            ownerId={bot?.id ?? channel.id}
            ownerKind={bot ? "bot" : "group"}
            onDeleted={() => {
              setSelectedRoutineId(null);
              onModeChange("summary");
            }}
            routineId={selectedRoutineId}
          />
        </Suspense>
      </aside>
    );
  }

  return (
    <aside
      className={cn(
        "flex size-full flex-col overflow-y-auto bg-background px-4 pt-11",
        bot ? "pb-2" : "pb-5"
      )}
    >
      {bot ? (
        <Suspense
          fallback={
            <div aria-label={t("Loading bot details")} className="size-full" role="status" />
          }
        >
          <section aria-label={t("Computer preview")}>
            <BotScreen
              active={active}
              bot={bot}
              enabled={screenEnabled}
              handoff={computerHandoff}
              onEnable={() => onEnableScreen(bot.id)}
              onHandoffFinished={onFinishComputerHandoff}
              onRetry={() => onRetryBot(bot.id)}
            />
            <div className="mt-2 text-center text-[12px] leading-4 text-muted-foreground">
              {bot.status === "provisioning"
                ? t("Starting {name}'s screen…", { name: bot.name })
                : t("{name}'s screen", { name: bot.name })}
            </div>
          </section>
          <div
            aria-label={t("Bot details")}
            className="mt-4 flex items-center gap-1 rounded-[9px] bg-black/[0.045] p-1 dark:bg-white/[0.07]"
            role="tablist"
          >
            <ButtonPrimitive
              aria-selected={summaryTab === "summary"}
              className="h-8 flex-1 rounded-[7px] text-[12px] data-[state=active]:bg-background"
              data-state={summaryTab === "summary" ? "active" : "inactive"}
              onClick={() => setSummaryTab("summary")}
              role="tab"
              type="button"
            >
              {t("Activity")}
            </ButtonPrimitive>
            <ButtonPrimitive
              aria-selected={summaryTab === "library"}
              className="h-8 flex-1 rounded-[7px] text-[12px] data-[state=active]:bg-background"
              data-state={summaryTab === "library" ? "active" : "inactive"}
              onClick={() => setSummaryTab("library")}
              role="tab"
              type="button"
            >
              {t("Library")}
            </ButtonPrimitive>
          </div>
          {summaryTab === "library" ? (
            <Suspense
              fallback={
                <div aria-label={t("Loading Library")} className="mt-4 h-16" role="status" />
              }
            >
              <ChannelLibrary active={active} channelId={channel.id} />
            </Suspense>
          ) : (
            <div className="mt-3 flex min-h-[200px] flex-1 flex-col gap-1">
              <BotPendingSection
                bot={bot}
                onSectionChange={setActivitySection}
                openSection={activitySection}
              />
              <RoutinesSummary
                active={active}
                ownerId={bot.id}
                ownerKind="bot"
                onOpen={(routineId) => {
                  setSelectedRoutineId(routineId);
                  onModeChange("routine");
                }}
                section={{
                  open: activitySection === "routines",
                  onToggle: () =>
                    setActivitySection(activitySection === "routines" ? null : "routines"),
                }}
              />
            </div>
          )}
        </Suspense>
      ) : (
        <>
          <section aria-label={t("Members")} className="sand-group-members-section">
            <div className="flex flex-wrap items-center gap-2 px-2 text-[12px] leading-5 text-foreground-secondary">
              <span>{t("Members")}</span>
              <span>
                {members.length}/{groupMemberLimit(channel.groupMode)}
              </span>
              {channel.groupMode === "coordinated" && <CoordinatedBadge />}
            </div>
            <div className="mt-1">
              {members.map((member) => (
                <div
                  className="sand-group-member-row group flex h-10 items-center rounded-[9px] px-1 hover:bg-accent"
                  key={member.id}
                >
                  <button
                    aria-label={t("Open {name}'s chat", { name: member.name })}
                    className="sand-group-member-open flex min-w-0 flex-1 items-center gap-2.5 rounded-[8px] px-1.5 py-1 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/35"
                    onClick={() => onOutcomeGo(member.id)}
                    type="button"
                  >
                    <BotAvatar bot={member} size="sm" />
                    <span className="sand-group-member-name min-w-0 flex-1 truncate text-[13px]">
                      {member.name}
                    </span>
                    {channel.groupMode === "coordinated" &&
                      channel.coordinatorBotId === member.id && <CoordinatorBadge />}
                  </button>
                  <button
                    aria-label={t("Remove {name}", { name: member.name })}
                    className="mr-1 grid size-6 shrink-0 place-items-center rounded-[7px] text-foreground-secondary opacity-0 outline-none transition-opacity hover:bg-black/[0.055] hover:text-foreground focus:opacity-100 focus-visible:ring-2 focus-visible:ring-ring/35 group-hover:opacity-100 disabled:pointer-events-none dark:hover:bg-white/[0.08]"
                    disabled={members.length <= 1 || memberMutationPending}
                    onClick={() => setRemoveMemberTarget(member)}
                    type="button"
                  >
                    <X className="size-3.5" />
                  </button>
                </div>
              ))}
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button
                    className="sand-group-member-add-row sand-group-member-add mt-0.5 flex h-9 w-full items-center gap-2 rounded-[9px] px-2 text-left text-[13px] text-foreground-secondary outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/35 disabled:pointer-events-none disabled:opacity-45"
                    disabled={
                      members.length >= groupMemberLimit(channel.groupMode) ||
                      addableMembers.length === 0 ||
                      memberMutationPending
                    }
                    type="button"
                  >
                    <Plus className="size-4" strokeWidth={1.7} />
                    <span>{t("Add Member")}</span>
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  align="start"
                  className="max-h-[300px] w-[260px] overflow-y-auto rounded-[12px] p-1.5"
                >
                  {addableMembers.map((candidate) => (
                    <DropdownMenuItem
                      className="h-10 gap-2.5 rounded-[9px] px-2 text-[13px]"
                      disabled={memberMutationPending}
                      key={candidate.id}
                      onSelect={() =>
                        void setMembers(
                          [...memberIds, candidate.id],
                          t("Adding failed. Check your connection and try again.")
                        )
                      }
                    >
                      <BotAvatar bot={candidate} size="sm" mode="idle" />
                      <span className="min-w-0 flex-1 truncate">{candidate.name}</span>
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
            {memberMutationError && (
              <p className="mt-1 px-2 text-[11px] text-destructive">{memberMutationError}</p>
            )}
          </section>
          <Suspense
            fallback={<div aria-label={t("Loading group routines")} className="mt-4 h-16" />}
          >
            <RoutinesSummary
              active={active}
              ownerId={channel.id}
              ownerKind="group"
              onOpen={(routineId) => {
                setSelectedRoutineId(routineId);
                onModeChange("routine");
              }}
            />
          </Suspense>
          <AlertDialog
            onOpenChange={(open) => !open && setRemoveMemberTarget(null)}
            open={Boolean(removeMemberTarget)}
          >
            <AlertDialogContent aria-describedby={undefined}>
              <AlertDialogHeader>
                <AlertDialogTitle>
                  {t("Remove {name} from this conversation?", {
                    name: removeMemberTarget?.name ?? "",
                  })}
                </AlertDialogTitle>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>{t("Cancel")}</AlertDialogCancel>
                <AlertDialogAction
                  disabled={memberMutationPending}
                  onClick={(event) => {
                    event.preventDefault();
                    const targetId = removeMemberTarget?.id;
                    if (!targetId || memberIds.length <= 1) return;
                    void setMembers(
                      memberIds.filter((id) => id !== targetId),
                      t("Removing failed. Check your connection and try again.")
                    ).then((updated) => {
                      if (updated) setRemoveMemberTarget(null);
                    });
                  }}
                >
                  {memberMutationPending ? t("Removing…") : t("Remove")}
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </>
      )}
    </aside>
  );
});
