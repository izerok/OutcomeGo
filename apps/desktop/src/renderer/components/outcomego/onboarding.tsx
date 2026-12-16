import type { ClientSnapshot, CreateBotInput } from "@outcomego/contracts";
import { findInferenceProviderPreset } from "@outcomego/contracts/inference-presets";
import { BOT_AVATAR_COLORS } from "@outcomego/contracts/bot-avatar";
import { ROBOT_AVATAR_SHAPES, type RobotAvatarShape } from "@outcomego/contracts/robot-avatar";
import type { TranscriptionSettings } from "@outcomego/contracts/transcription";
import {
  RECOMMENDED_SEARCH_PROVIDER,
  SEARCH_PROVIDER_LIST,
  type WebProvidersView,
} from "@outcomego/contracts/web-search";
import {
  Check,
  ChevronsUpDown,
  CircleAlert,
  Clock,
  Copy,
  Minus,
  Shuffle,
  Sparkles,
} from "lucide-react";
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../client/outcomego-api";
import { changeServer, isEnterpriseSpace } from "../../client/auth";
import { isHostedWebMode } from "../../client/runtime-url";
import { useModelSetup } from "../../hooks/use-model-setup";
import { useI18n } from "../../lib/i18n";
import { providerName } from "../../lib/provider-names";
import {
  keyCheckMessage,
  offlineMessage,
  requestErrorMessage,
  withDeadline,
} from "../../lib/request-errors";
import { requestRuntimeRefresh } from "../../lib/runtime-refresh";
import {
  HOSTED_TRANSCRIPTION_ENDPOINTS,
  HOSTED_TRANSCRIPTION_MODELS,
} from "../../lib/transcription-providers";
import { webProviderIcon } from "../../lib/web-provider-icons";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu";
import { LoadingOrb } from "../ui/loading-orb";
import { AppIcon, CustomProviderIcon } from "./setup/app-icons";
import { FreeModelsDialog, type FreeModelOffer } from "./setup/free-models";
import { ModelPicker, modelOption } from "./setup/model-picker";
import { OpenCodeFreeTermsDialog } from "./setup/opencode-terms-dialog";
import { OpenAIMark, ProviderMark, ProviderTile } from "./setup/provider-marks";
import { changeScreen } from "./setup/screen-transition";
import {
  SetupCode,
  SetupLayout,
  SetupLink,
  SetupOption,
  SetupPrimary,
  SetupSuccessMark,
  SetupSwap,
  useCopied,
  useSetupKeyboard,
} from "./setup/setup-layout";
import { type CheckState, TopologyVisual } from "./setup/topology";
import {
  BotAvatarBadge,
  BotVisual,
  BrowserVisual,
  ChatVisual,
  KeyVisual,
  ProvidersVisual,
  SearchVisual,
  VoiceVisual,
} from "./setup/visuals";

const AddProviderDialog = lazy(() =>
  import("./settings/add-provider-dialog").then((module) => ({ default: module.AddProviderDialog }))
);

type Runtime = ClientSnapshot["runtime"];
type Bot = ClientSnapshot["bots"][number];
type ModelSetup = ReturnType<typeof useModelSetup>;
type Screen =
  | "health"
  | "model"
  | "method"
  | "connect"
  | "key"
  | "select-model"
  | "test"
  | "search"
  | "voice"
  | "bot";
export type FirstBotProfile = Required<
  Pick<CreateBotInput, "clientRequestId" | "name" | "icon" | "color" | "description">
>;

const STAGE: Record<Screen, number> = {
  health: 0,
  model: 1,
  method: 1,
  connect: 1,
  key: 1,
  "select-model": 1,
  test: 1,
  search: 2,
  voice: 3,
  bot: 4,
};

const SERVER_CHECKS = [
  { key: "server", label: "Server", detail: "Answers your apps" },
  { key: "database", label: "Database", detail: "Keeps your chats and bots" },
  { key: "queue", label: "Task queue", detail: "Runs work in the background" },
  { key: "computer", label: "Bot computer", detail: "Gives bots a browser and files" },
] as const;

type AuthType = "oauth" | "api_key";

// ChatGPT and Claude each connect two ways: signing in with the plan people pay for, or a
// key for the maker's API (see MethodScreen).
const PLANS = {
  chatgpt: {
    name: "ChatGPT",
    tile: "openai",
    methods: [
      {
        providerId: "openai-codex",
        authType: "oauth",
        title: "Sign in with ChatGPT",
        detail: "Uses your ChatGPT Plus or Pro plan",
      },
      {
        providerId: "openai",
        authType: "api_key",
        title: "Use an OpenAI API key",
        detail: "Pay per use with a key from platform.openai.com",
      },
    ],
  },
  claude: {
    name: "Claude",
    tile: "anthropic",
    methods: [
      {
        providerId: "claude-code",
        authType: "oauth",
        title: "Sign in with Claude",
        detail: "Uses your Claude Pro or Max plan",
      },
      {
        providerId: "anthropic",
        authType: "api_key",
        title: "Use an Anthropic API key",
        detail: "Pay per use with a key from console.anthropic.com",
      },
    ],
  },
} as const;
type Plan = keyof typeof PLANS;

// Where each key-based provider hands out keys, and how its keys start.
const KEYS: Record<string, { keysUrl: string; prefix: string; placeholder?: string }> = {
  openai: { keysUrl: "https://platform.openai.com/api-keys", prefix: "sk-" },
  anthropic: { keysUrl: "https://console.anthropic.com/settings/keys", prefix: "sk-ant-" },
  openrouter: { keysUrl: "https://openrouter.ai/keys", prefix: "sk-or-" },
  opencode: { keysUrl: "https://opencode.ai/auth", prefix: "", placeholder: "public" },
};

// The names people know: plans by their apps, APIs by their makers.
const NAMES: Record<string, string> = {
  "openai-codex": "ChatGPT",
  "claude-code": "Claude",
  "google-ai-ultra": "Google AI Ultra",
  openai: "OpenAI",
  anthropic: "Anthropic",
  openrouter: "OpenRouter",
  opencode: "OpenCode Zen",
};

const ROLES = [
  {
    id: "general",
    label: "General helper",
    description: "Helps with research, writing, and everyday tasks on the web.",
    greeting: "I can research, write, and take care of tasks on the web. What's first?",
  },
  {
    id: "research",
    label: "Researcher",
    description: "Finds, compares, and summarizes information from the web, with sources.",
    greeting:
      "I find, compare, and summarize what's out there, with sources. What should we dig into?",
  },
  {
    id: "inbox",
    label: "Inbox assistant",
    description: "Sorts email, drafts replies for your review, and tracks follow-ups.",
    greeting:
      "I'll sort your email and draft replies for you to check. Want to connect your inbox?",
  },
  {
    id: "writer",
    label: "Writer",
    description: "Drafts and edits documents, posts, and messages in your voice.",
    greeting:
      "I draft and polish documents, posts, and messages in your voice. What are we writing?",
  },
  {
    id: "ops",
    label: "Operations",
    description: "Handles recurring admin work like reports, spreadsheets, and checklists.",
    greeting:
      "I handle the recurring admin: reports, spreadsheets, checklists. What's on your plate?",
  },
] as const;

const BOT_NAMES = ["Atlas", "Nova", "Juniper", "Pixel", "Sage", "Orbit"] as const;
const AVATAR_COLORS = BOT_AVATAR_COLORS.filter(
  (color) => color !== "#242424" && color !== "#878787"
);

const pick = <T,>(values: readonly T[]): T =>
  values[Math.floor(Math.random() * values.length)] as T;
const randomAvatar = () => ({
  shape: pick(ROBOT_AVATAR_SHAPES) as RobotAvatarShape,
  color: pick(AVATAR_COLORS),
});

// Named from the server's provider list, not the provider loaded last.
const providerTitle = (id: string, setup: ModelSetup) =>
  NAMES[id] ?? providerName(id, setup.data?.providers.find((provider) => provider.id === id)?.name);

const openExternal = (url: string) => window.open(url, "_blank", "noopener,noreferrer");

/** True once `active` has stayed true for `ms`: long enough to say it's still going. */
function useTakingLong(active: boolean, ms = 20_000) {
  const [long, setLong] = useState(false);
  useEffect(() => {
    setLong(false);
    if (!active) return;
    const timer = window.setTimeout(() => setLong(true), ms);
    return () => window.clearTimeout(timer);
  }, [active, ms]);
  return active && long;
}

// Screens that run by themselves or start a sign-in; Back never replays them.
const TRANSIENT: ReadonlySet<Screen> = new Set(["health", "connect", "test"]);

type Frame = {
  stage: number;
  screenKey: string;
  direction: "forward" | "back";
  onBack?: () => void;
};

/** First run after sign-in: server check, AI model, web search, voice notes, and a first bot. */
export function Onboarding({
  runtime,
  bots,
  onCreateBot,
  onOpenBot,
  onFinish,
}: {
  runtime: Runtime;
  /** The server's bots, kept current, so one made on another device during setup shows up. */
  bots: readonly Bot[];
  /** Resolves once the bot exists; a rejection keeps the wizard open to retry. */
  onCreateBot: (profile: FirstBotProfile) => Promise<void>;
  /** Opens a bot that already exists (one just made on another device) and closes setup. */
  onOpenBot: (bot: Bot) => Promise<void>;
  onFinish: () => void;
}) {
  const enterprise = isEnterpriseSpace();
  const setup = useModelSetup();
  // The bots the server had when setup opened. Whether it had any is decided then: the bot
  // created on the last screen must not switch that screen to "You're all set" while it is
  // being made. Bots that turn up later are shown to the bot screen as arrivals.
  const [initialBots] = useState(() => new Set(bots.map((bot) => bot.id)));
  const arrivals = useMemo(
    () => bots.filter((bot) => !initialBots.has(bot.id)),
    [bots, initialBots]
  );
  const [screen, setScreen] = useState<Screen>("health");
  const [history, setHistory] = useState<Screen[]>([]);
  const [direction, setDirection] = useState<"forward" | "back">("forward");
  const [providerChoice, setProviderChoice] = useState("openai-codex");
  const [freeOffer, setFreeOffer] = useState<FreeModelOffer>();
  const [plan, setPlan] = useState<Plan>("chatgpt");
  // An OpenAI key can also turn on voice notes; it stays in memory for this run only.
  const openAIKey = useRef<string | null>(null);
  const voiceConfigured = runtime.transcription === "configured";
  // The server's web providers, read up front so a server that already searches skips that step.
  const [webProviders, setWebProviders] = useState<WebProvidersView | null>(null);
  useEffect(() => {
    if (enterprise) return;
    let active = true;
    api
      .webProviders()
      .then((view) => active && setWebProviders(view))
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [enterprise]);
  const searchConfigured = Boolean(webProviders?.search.selected);

  // Every screen change runs as a view transition (see setup/screen-transition.ts). The
  // update lands a frame later, so a repeat request for the same screen is dropped.
  const leaving = useRef<Screen | null>(null);
  const go = (next: Screen, before?: () => void) => {
    if (leaving.current === next) return;
    leaving.current = next;
    changeScreen(() => {
      leaving.current = null;
      before?.();
      setDirection("forward");
      setHistory((previous) => {
        const kept = TRANSIENT.has(screen) ? previous : [...previous, screen];
        // Going to a screen already in the history rewinds to it instead of looping.
        const index = kept.lastIndexOf(next);
        return index >= 0 ? kept.slice(0, index) : kept;
      });
      setScreen(next);
    });
  };
  const back = () => {
    const previous = history.at(-1);
    if (!previous) return;
    setup.cancelSignIn();
    changeScreen(() => {
      setDirection("back");
      setHistory((entries) => entries.slice(0, -1));
      setScreen(previous);
    }, "back");
  };
  const afterSearch = () => go(enterprise || voiceConfigured ? "bot" : "voice");
  // A passing test closes the model steps, so Back from here returns to the model choice.
  const afterModel = () =>
    go(searchConfigured ? (enterprise || voiceConfigured ? "bot" : "voice") : "search", () =>
      setHistory((previous) =>
        previous.filter((entry) => entry !== "key" && entry !== "method" && entry !== "select-model")
      )
    );
  const connectWith = (providerId: string, authType: AuthType, offer?: FreeModelOffer) =>
    go(authType === "api_key" ? "key" : "connect", () => {
      setProviderChoice(providerId);
      setFreeOffer(offer);
    });

  useSetupKeyboard(history.length ? back : undefined);

  const frame: Frame = {
    stage: STAGE[screen],
    screenKey: screen,
    direction,
    onBack: history.length ? back : undefined,
  };
  if (screen === "health") {
    return (
      <HealthScreen
        frame={frame}
        onContinue={() => (enterprise ? go("bot") : go("model"))}
      />
    );
  }
  if (enterprise && (screen === "model" || screen === "method" || screen === "connect" || screen === "key" || screen === "select-model" || screen === "test" || screen === "search" || screen === "voice")) {
    return (
      <BotScreen
        arrivals={arrivals}
        frame={frame}
        hasBots={initialBots.size > 0}
        onCreateBot={onCreateBot}
        onFinish={onFinish}
        onOpenBot={onOpenBot}
      />
    );
  }
  if (screen === "model") {
    return (
      <ModelScreen
        frame={frame}
        onChoose={connectWith}
        onChoosePlan={(next) => go("method", () => setPlan(next))}
        onProviderAdded={() => go("select-model", () => setFreeOffer(undefined))}
        onKeep={afterModel}
        onSignInAgain={(providerId) => go("connect", () => setProviderChoice(providerId))}
        onSkip={onFinish}
        setup={setup}
      />
    );
  }
  if (screen === "method") {
    return <MethodScreen frame={frame} onChoose={connectWith} plan={plan} />;
  }
  if (screen === "connect") {
    return (
      <ConnectScreen
        frame={frame}
        onConnected={() => go("test")}
        providerId={providerChoice}
        setup={setup}
      />
    );
  }
  if (screen === "key") {
    const chooseModel =
      !freeOffer &&
      (providerChoice === "opencode" ||
        Boolean(setup.data?.providers.some((provider) => provider.id === providerChoice && provider.custom)));
    return (
      <KeyScreen
        chooseModel={chooseModel}
        frame={frame}
        freeOffer={freeOffer}
        onConnected={(key) => {
          openAIKey.current = providerChoice === "openai" ? key : null;
          go(chooseModel ? "select-model" : "test");
        }}
        providerId={providerChoice}
        setup={setup}
      />
    );
  }
  if (screen === "select-model") {
    return <SelectModelScreen frame={frame} onTest={() => go("test")} setup={setup} />;
  }
  if (screen === "test") {
    return (
      <TestScreen
        frame={frame}
        freeOffer={freeOffer}
        onChooseAnother={() => go("model")}
        onContinue={afterModel}
        onSignInAgain={() => go("connect", () => setProviderChoice(setup.providerId))}
        setup={setup}
        showPicker={history.at(-1) !== "select-model"}
      />
    );
  }
  if (screen === "search") {
    return (
      <SearchScreen
        frame={frame}
        initial={webProviders}
        onDone={(view) => {
          setWebProviders(view);
          afterSearch();
        }}
        onSkip={afterSearch}
      />
    );
  }
  if (screen === "voice") {
    return (
      <VoiceScreen
        frame={frame}
        onDone={() => go("bot")}
        onSkip={() => go("bot")}
        openAIKey={openAIKey.current}
      />
    );
  }
  return (
    <BotScreen
      arrivals={arrivals}
      frame={frame}
      hasBots={initialBots.size > 0}
      onCreateBot={onCreateBot}
      onFinish={onFinish}
      onOpenBot={onOpenBot}
    />
  );
}

/**
 * The server check as it first looks, before anything is known: what the first-run frame
 * shows while the app reloads after sign-in and loads the server (first-run-shell.tsx). The
 * real check then picks up from it without moving. With a `problem` the server couldn't be
 * loaded: the check says so and Check again runs `onRetry`.
 */
export function ServerCheckPreview({
  problem = null,
  awaitingEnterpriseInstance = false,
  onRetry,
  retrying = false,
}: {
  problem?: string | null;
  awaitingEnterpriseInstance?: boolean;
  onRetry?: () => void;
  retrying?: boolean;
}) {
  return (
    <HealthScreen
      awaitingEnterpriseInstance={awaitingEnterpriseInstance}
      frame={{ stage: 0, screenKey: "health", direction: "forward" }}
      onContinue={() => {}}
      onRetry={onRetry}
      preview
      problem={problem}
      retrying={retrying}
    />
  );
}

// How long one look at the server may take before it counts as no answer.
const HEALTH_DEADLINE_MS = 10_000;
const UNREACHABLE =
  "Check that your server is on and that this computer is online. We'll keep trying.";

const ENTERPRISE_SERVER_CHECKS = [
  { key: "server", label: "Employee instance", detail: "Routed and governed by Enterprise Hub" },
  { key: "database", label: "Dedicated database", detail: "Isolated storage for chats and bots" },
  { key: "queue", label: "Task queue", detail: "Runs work in the background" },
  { key: "computer", label: "Dedicated cloud computer", detail: "Isolated browser, files, and terminal" },
] as const;

const ENTERPRISE_PROVISIONING_CHECKS = [
  {
    key: "hub",
    label: "Enterprise Hub",
    detail: "Connected and signed in",
  },
  {
    key: "instance",
    label: "Employee instance",
    detail: "Waiting for your administrator to assign one",
  },
  {
    key: "computer",
    label: "Bot computer",
    detail: "Available once your employee instance is assigned",
  },
  {
    key: "models",
    label: "Enterprise models",
    detail: "Managed centrally by your administrator",
  },
] as const;

function HealthScreen({
  frame,
  onContinue,
  preview = false,
  problem = null,
  awaitingEnterpriseInstance = false,
  onRetry,
  retrying = false,
}: {
  frame: Frame;
  onContinue: () => void;
  /** Rows wait with spinners; nothing is checked yet (see ServerCheckPreview). */
  preview?: boolean;
  /** Why the server couldn't be loaded, shown in place of the check. */
  problem?: string | null;
  /** True when Enterprise Hub is reachable and authenticated, but no employee instance is assigned yet. */
  awaitingEnterpriseInstance?: boolean;
  onRetry?: () => void;
  retrying?: boolean;
}) {
  const { t } = useI18n();
  const enterprise = isEnterpriseSpace();
  const [revealed, setRevealed] = useState(0);
  const [stuck, setStuck] = useState(false);
  const [attempt, setAttempt] = useState(0);
  // The server's own answer, asked for on arrival and every few seconds until everything is
  // up. The app's copy can be stale (this computer may have just gone offline), and a
  // request that fails counts as not ready.
  const [answer, setAnswer] = useState<{ runtime: Runtime } | { unreachable: true } | null>(null);
  const runtime = answer && "runtime" in answer ? answer.runtime : null;
  const unreachable = Boolean(problem) || Boolean(answer && "unreachable" in answer);
  // The server reports "degraded" when any part is down, but it answered, so its own row passes.
  const ready = SERVER_CHECKS.map(
    (check) => runtime !== null && (check.key === "server" || runtime[check.key] === "ready")
  );
  const allReady = ready.every(Boolean);
  const done = allReady && revealed >= SERVER_CHECKS.length;

  // Rows tick one after another so the check reads as work being done.
  useEffect(() => {
    if (preview || revealed >= SERVER_CHECKS.length) return;
    const timer = window.setTimeout(() => setRevealed((count) => count + 1), 320);
    return () => window.clearTimeout(timer);
  }, [preview, revealed]);

  useEffect(() => {
    if (preview || allReady) return;
    let active = true;
    let next: number | undefined;
    const look = async () => {
      try {
        const view = await withDeadline((signal) => api.runtime(signal), HEALTH_DEADLINE_MS);
        if (active) setAnswer({ runtime: view.runtime });
      } catch {
        if (active) setAnswer({ unreachable: true });
      }
      if (active) next = window.setTimeout(look, 3_000);
    };
    void look();
    // Check again gets a shorter wait: the slow first start is already over.
    const giveUp = window.setTimeout(() => setStuck(true), attempt ? 6_000 : 15_000);
    return () => {
      active = false;
      window.clearTimeout(next);
      window.clearTimeout(giveUp);
    };
  }, [allReady, attempt, preview]);

  // The rest of the app catches up with what the check just saw.
  useEffect(() => {
    if (allReady) requestRuntimeRefresh();
  }, [allReady]);

  const failing = Boolean(problem) || (stuck && !allReady);
  const lost = !awaitingEnterpriseInstance && failing && unreachable;
  const checkItems = awaitingEnterpriseInstance
    ? ENTERPRISE_PROVISIONING_CHECKS
    : enterprise
      ? ENTERPRISE_SERVER_CHECKS
      : SERVER_CHECKS;
  const states: CheckState[] = awaitingEnterpriseInstance
    ? ["ready", "waiting", "blocked", "blocked"]
    : SERVER_CHECKS.map((_, index): CheckState => {
        // Nothing is known about the parts behind a server that doesn't answer.
        if (lost) return index === 0 ? "failed" : "blocked";
        if (index >= revealed) return "pending";
        return ready[index] ? "ready" : failing ? "failed" : "pending";
      });
  // The title already says the server can't be reached; the body says what to check.
  const lostBody = problem && problem !== offlineMessage() ? problem : t(UNREACHABLE);
  return (
    <SetupLayout
      {...frame}
      body={
        awaitingEnterpriseInstance ? (
          lostBody
        ) : lost ? (
          lostBody
        ) : failing ? (
          enterprise ? (
            t("Contact your enterprise administrator if this persists.")
          ) : (
            <>
              {t("Run")} <code>outcomego doctor</code> {t("on your server to see why.")}
            </>
          )
        ) : done ? (
          enterprise
            ? t("Your enterprise workspace is ready. Models and web access are managed by Enterprise Hub.")
            : t("Your server is ready for bots.")
        ) : (
          t("This takes a few seconds.")
        )
      }
      footer={
        failing ? (
          <>
            <SetupPrimary busy={retrying}>{t("Check again")}</SetupPrimary>
            {lost || awaitingEnterpriseInstance || preview ? null : (
              <SetupLink onClick={onContinue}>{t("Continue anyway")}</SetupLink>
            )}
            {(lost || awaitingEnterpriseInstance) && !isHostedWebMode() ? (
              <SetupLink onClick={() => void changeServer()}>
                {t("Use a different server")}
              </SetupLink>
            ) : null}
          </>
        ) : done ? (
          <SetupPrimary>{t("Start exploring")}</SetupPrimary>
        ) : null
      }
      onSubmit={
        done
          ? onContinue
          : !failing
            ? undefined
            : preview
              ? onRetry
              : () => {
                  setStuck(false);
                  setAttempt((count) => count + 1);
                }
      }
      title={
        awaitingEnterpriseInstance
          ? t("Waiting for your employee instance")
          : done
            ? t("All systems go")
            : lost
              ? t("Can't reach your server")
              : failing
                ? t("Something isn't running yet")
                : t("Checking your server")
      }
      tone={failing && !awaitingEnterpriseInstance ? "error" : undefined}
      visual={
        <TopologyVisual
          enterprise={enterprise}
          enterpriseUnassigned={awaitingEnterpriseInstance}
          states={states}
          unreachable={lost}
        />
      }
    >
      <ul className="setup-check-list">
        {checkItems.map((check, index) => (
          <li data-state={states[index]} key={check.key}>
            <span className="setup-check-icon">
              {states[index] === "ready" ? (
                <Check aria-hidden="true" className="size-3.5" strokeWidth={3} />
              ) : states[index] === "waiting" ? (
                <Clock aria-hidden="true" className="size-3.5" />
              ) : states[index] === "failed" ? (
                <CircleAlert aria-hidden="true" className="size-3.5" />
              ) : states[index] === "blocked" ? (
                <Minus aria-hidden="true" className="size-3.5" />
              ) : (
                <LoadingOrb aria-hidden size={14} />
              )}
            </span>
            <span>
              <strong>{t(check.label)}</strong>
              <small>{t(check.detail)}</small>
            </span>
          </li>
        ))}
      </ul>
    </SetupLayout>
  );
}

function ModelScreen({
  frame,
  setup,
  onChoose,
  onChoosePlan,
  onProviderAdded,
  onKeep,
  onSignInAgain,
  onSkip,
}: {
  frame: Frame;
  setup: ModelSetup;
  onChoose: (providerId: string, authType: AuthType, offer?: FreeModelOffer) => void;
  onChoosePlan: (plan: Plan) => void;
  onProviderAdded: () => void;
  onKeep: () => void;
  onSignInAgain: (providerId: string) => void;
  onSkip: () => void;
}) {
  const { t } = useI18n();
  const [changing, setChanging] = useState(false);
  const [dialog, setDialog] = useState<"custom" | "free" | "opencode-terms" | null>(null);
  // A model picked here is saved and tested again before Keep it.
  const [picked, setPicked] = useState(false);
  const [retest, setRetest] = useState(false);
  const tested = useRef(false);
  const saved = setup.data?.inference.modelId ? setup.data.inference : null;
  const slow = useTakingLong(Boolean(saved) && !changing && setup.test.status === "running");

  // A model saved earlier (for example by the CLI) gets one real test first.
  useEffect(() => {
    if (tested.current || !saved || setup.busy || setup.test.status !== "idle") return;
    tested.current = true;
    // Back from another provider restores the saved provider's catalog and selection too.
    void setup.selectProvider(saved.providerId).then(() => setup.runTest(saved.providerId));
  }, [saved, setup]);

  useEffect(() => {
    if (!retest || setup.busy) return;
    setRetest(false);
    void setup.apply();
  }, [retest, setup]);

  // Settings first load during the server check; if a part was still down then, load again.
  // A load still running when this screen opens is current, so its failure shows as is.
  const reloaded = useRef(setup.busy === "load");
  useEffect(() => {
    if (setup.data || setup.busy || reloaded.current) return;
    reloaded.current = true;
    void setup.reload();
  }, [setup]);

  const hasOpenCode = Boolean(
    setup.data?.providers.some((provider) => provider.id === "opencode")
  );
  const others = (setup.data?.providers ?? []).filter(
    (provider) =>
      provider.id === "openrouter" ||
      provider.id === "opencode" ||
      provider.id === "google-ai-ultra" ||
      !NAMES[provider.id]
  );
  // Asked for a different AI while the saved one works: Back (or Esc) keeps it after all.
  const keepSaved =
    saved && changing && setup.test.status === "passed" && !frame.onBack
      ? () => changeScreen(() => setChanging(false), "back")
      : undefined;
  useSetupKeyboard(keepSaved);

  if (!setup.data) {
    const failed = Boolean(setup.error) && !setup.busy && reloaded.current;
    return (
      <SetupLayout
        {...frame}
        body={failed ? setup.error : t("Loading your server's AI settings…")}
        footer={
          failed ? (
            <>
              <SetupPrimary>{t("Try again")}</SetupPrimary>
              <SetupLink onClick={onSkip}>
                {t("Skip for now — bots can't reply until you connect one")}
              </SetupLink>
            </>
          ) : null
        }
        onSubmit={() => void setup.reload()}
        title={failed ? t("Couldn't load your AI settings") : t("Checking your AI")}
        visual={<ProvidersVisual />}
      />
    );
  }

  if (saved && !changing) {
    const test = setup.test;
    const name = providerTitle(saved.providerId, setup);
    const modelName = setup.selectedModel
      ? modelOption(setup.selectedModel, "").name
      : saved.modelId;
    const testing = test.status === "running" || test.status === "idle" || retest;
    // The saved provider's models, in its catalog's order; picking one tests it.
    const picker =
      setup.data.models.length > 1 && setup.providerId === saved.providerId ? (
        <>
          <span className="setup-label">{t("Model")}</span>
          <ModelPicker
            disabled={testing || Boolean(setup.busy)}
            models={setup.data.models}
            onChange={(modelId) => {
              setup.selectModel(modelId);
              setPicked(true);
              setRetest(true);
            }}
            providerName={name}
            value={setup.modelId}
          />
        </>
      ) : null;

    // The check failed: the failure, with Try again. Choosing another AI is there too, but
    // only when asked for: a blip, a restart or a rate limit passes.
    if (test.status === "failed" && !retest) {
      const plan = setup.data.providers
        .find((provider) => provider.id === saved.providerId)
        ?.authMethods.some((method) => method.type === "oauth");
      return (
        <SetupLayout
          {...frame}
          body={test.error}
          footer={
            <>
              <SetupPrimary>{t("Try again")}</SetupPrimary>
              {plan ? (
                <SetupLink onClick={() => onSignInAgain(saved.providerId)}>
                  {t("Sign in to {provider} again", { provider: name })}
                </SetupLink>
              ) : null}
              <SetupLink onClick={() => changeScreen(() => setChanging(true))}>
                {t("Choose a different AI")}
              </SetupLink>
            </>
          }
          // A model picked here that couldn't be saved is saved again; otherwise the saved
          // one is tested again.
          onSubmit={() => (setup.changed ? setRetest(true) : void setup.runTest())}
          title={t("That didn't work")}
          tone="error"
          visual={
            <ChatVisual
              error={t("No reply")}
              modelName={modelName}
              phase="failed"
              providerId={saved.providerId}
              providerName={name}
            />
          }
        >
          {picker}
        </SetupLayout>
      );
    }

    return (
      <SetupLayout
        {...frame}
        body={
          !testing
            ? t("{provider} · {model} is connected and replying.", {
                provider: name,
                model: modelName,
              })
            : slow
              ? t("Still waiting for {model} to answer. Some take up to a minute.", {
                  model: modelName,
                })
              : picked
                ? t("Sending a short test message to {model}…", { model: modelName })
                : t("Checking the AI your server already uses…")
        }
        footer={
          <>
            <SetupPrimary busy={testing}>{t("Keep it")}</SetupPrimary>
            <SetupLink onClick={() => changeScreen(() => setChanging(true))}>
              {t("Use a different AI")}
            </SetupLink>
          </>
        }
        onSubmit={() => test.status === "passed" && !retest && onKeep()}
        title={!testing ? t("You're already connected") : t("Checking your AI")}
        visual={
          <ChatVisual
            latencyMs={test.status === "passed" ? test.latencyMs : undefined}
            modelName={modelName}
            phase={testing ? "testing" : "passed"}
            providerId={saved.providerId}
            providerName={name}
          />
        }
      >
        {picker}
      </SetupLayout>
    );
  }

  return (
    <SetupLayout
      {...frame}
      body={t("Connect ChatGPT, Claude, or your own provider, or start with a free model.")}
      footer={
        keepSaved ? null : (
          <SetupLink onClick={onSkip}>
            {t("Skip for now — bots can't reply until you connect one")}
          </SetupLink>
        )
      }
      onBack={frame.onBack ?? keepSaved}
      title={t("Choose your bots' AI")}
      visual={<ProvidersVisual />}
    >
      <SetupOption
        detail={t("Your ChatGPT plan or an OpenAI API key")}
        icon={<AppIcon app="chatgpt" size={40} />}
        onClick={() => onChoosePlan("chatgpt")}
        title="ChatGPT"
      />
      <SetupOption
        detail={t("Your Claude plan or an Anthropic API key")}
        icon={<AppIcon app="claude" size={40} />}
        onClick={() => onChoosePlan("claude")}
        title="Claude"
      />
      <SetupOption
        detail={t("Connect your own API endpoint")}
        icon={<CustomProviderIcon size={40} />}
        onClick={() => setDialog("custom")}
        title="Add a custom provider"
      />
      <SetupOption
        detail={t("Explore free API tiers and their usage limits")}
        icon={<Sparkles aria-hidden="true" className="setup-free-glyph size-5" />}
        onClick={() => setDialog("free")}
        title="Free and limited-use models"
      />
      {others.length ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button className="setup-link inline-flex items-center gap-1 self-start" type="button">
              {t("More providers")} <ChevronsUpDown aria-hidden="true" className="size-3" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            {others.map((provider) => (
              <DropdownMenuItem
                key={provider.id}
                onSelect={() => {
                  if (provider.id === "opencode") {
                    setDialog("opencode-terms");
                  } else {
                    onChoose(provider.id, provider.authMethods[0]?.type ?? "api_key");
                  }
                }}
              >
                {provider.poweredBy === "pi"
                  ? t("{provider} (Pi Agent)", { provider: provider.name })
                  : provider.name}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
      {dialog === "custom" ? (
        <Suspense fallback={null}>
          <AddProviderDialog
            open
            onOpenChange={(open) => {
              if (!open) setDialog(null);
            }}
            onAdd={async (input, apiKey) => {
              const result = await setup.addProvider(input, apiKey);
              if ("providerId" in result) onProviderAdded();
              return result;
            }}
          />
        </Suspense>
      ) : null}
      {dialog === "free" ? (
        <FreeModelsDialog
          onChoose={(offer) => {
            setDialog(null);
            onChoose(offer.providerId, "api_key", offer);
          }}
          onChooseOpenCode={hasOpenCode ? () => setDialog("opencode-terms") : undefined}
          onClose={() => setDialog(null)}
        />
      ) : null}
      {dialog === "opencode-terms" ? (
        <OpenCodeFreeTermsDialog
          onAccept={() => {
            setDialog(null);
            onChoose("opencode", "api_key");
          }}
          onClose={() => setDialog(null)}
        />
      ) : null}
    </SetupLayout>
  );
}

/** ChatGPT and Claude: sign in with the plan, or use a key for the maker's API. */
function MethodScreen({
  frame,
  plan,
  onChoose,
}: {
  frame: Frame;
  plan: Plan;
  onChoose: (providerId: string, authType: AuthType) => void;
}) {
  const { t } = useI18n();
  const { name, tile, methods } = PLANS[plan];
  return (
    <SetupLayout
      {...frame}
      body={t("Sign in with the {provider} plan you already pay for, or use an API key.", {
        provider: name,
      })}
      title={t("Connect {provider}", { provider: name })}
      visual={<ProvidersVisual focus={plan} />}
    >
      {methods.map((method) => (
        <SetupOption
          detail={t(method.detail)}
          icon={
            method.authType === "oauth" ? (
              <AppIcon app={plan} size={40} />
            ) : (
              <ProviderTile provider={tile} size={40} />
            )
          }
          key={method.providerId}
          onClick={() => onChoose(method.providerId, method.authType)}
          title={t(method.title)}
        />
      ))}
    </SetupLayout>
  );
}

function ConnectScreen({
  frame,
  setup,
  providerId,
  onConnected,
}: {
  frame: Frame;
  setup: ModelSetup;
  providerId: string;
  onConnected: () => void;
}) {
  const { t } = useI18n();
  const started = useRef(false);
  const copied = useRef<string | null>(null);
  const [value, setValue] = useState("");
  // Only the sign-in this screen started counts. One left over from an earlier attempt
  // (say, a "connected" one whose test then failed) must not skip the sign-in.
  const [ownId, setOwnId] = useState<string | null>(null);
  const session = setup.authSession?.id === ownId ? setup.authSession : null;
  const name = providerTitle(providerId, setup);
  const connectedRef = useRef(onConnected);
  connectedRef.current = onConnected;
  const [codeCopied, copyCode] = useCopied();
  const [linkCopied, copyLink] = useCopied();

  useEffect(() => {
    void setup.selectProvider(providerId);
  }, [providerId]);

  const start = () => {
    started.current = true;
    setOwnId(null);
    setValue("");
    const oauth = setup.provider?.authMethods.some((method) => method.type === "oauth");
    void setup
      .cancelSignIn()
      .then(() => setup.connect(oauth ? "oauth" : undefined))
      .then((next) => setOwnId(next?.id ?? null));
  };

  // Start the sign-in once this provider's details are loaded.
  useEffect(() => {
    if (started.current || setup.provider?.id !== providerId || setup.busy) return;
    start();
  }, [providerId, setup]);

  // A device code is copied right away so it can be pasted on the sign-in page.
  useEffect(() => {
    const code = session?.deviceCode?.userCode;
    if (!code || copied.current === code) return;
    copied.current = code;
    void navigator.clipboard?.writeText(code).catch(() => {});
  }, [session?.deviceCode?.userCode]);

  const connected = session?.status === "connected" && setup.provider?.connected;
  useEffect(() => {
    if (!connected) return;
    const timer = window.setTimeout(() => connectedRef.current(), 900);
    return () => window.clearTimeout(timer);
  }, [connected]);

  const prompt = session?.prompt;
  const waitingForBrowser = setup.capture === "waiting" && Boolean(session?.authorizationUrl);
  const pasting = prompt?.type === "manual_code" && !waitingForBrowser;
  const poweredByPi =
    setup.provider?.poweredBy === "pi" || providerId === "google-ai-ultra";
  const notices = session?.notices ?? [];
  const attributionBanner =
    poweredByPi || notices.length > 0 ? (
      <div className="space-y-1.5 text-[12px] text-foreground-secondary">
        {poweredByPi ? (
          <div>
            {t("This sign-in and model access is provided by the built-in Pi Agent, not OutcomeGo.")}
          </div>
        ) : null}
        {notices.map((notice, index) => (
          <div key={`${index}-${notice.message}`}>
            <span>{notice.message}</span>
            {(notice.links ?? []).map((link) => (
              <button
                className="ml-1.5 inline-flex items-center gap-0.5 text-foreground underline underline-offset-2"
                key={link.url}
                onClick={() => openExternal(link.url)}
                type="button"
              >
                {link.label}
              </button>
            ))}
          </div>
        ))}
      </div>
    ) : null;
  const visual = (
    <BrowserVisual
      code={session?.deviceCode?.userCode}
      paste={pasting}
      provider={name}
      providerId={providerId}
      signedIn={Boolean(connected)}
    />
  );
  if (connected) {
    return (
      <SetupLayout
        {...frame}
        body={t("{provider} is connected. Next, a quick test.", { provider: name })}
        title={t("Signed in")}
        visual={visual}
      >
        <SetupSuccessMark />
      </SetupLayout>
    );
  }
  if (
    session?.status === "failed" ||
    session?.status === "cancelled" ||
    (setup.error && !session && !setup.busy)
  ) {
    return (
      <SetupLayout
        {...frame}
        body={session?.error || setup.error || t("The sign-in was cancelled.")}
        footer={<SetupPrimary>{t("Try again")}</SetupPrimary>}
        onSubmit={start}
        title={t("That didn't work")}
        tone="error"
        visual={visual}
      />
    );
  }
  if (session?.deviceCode) {
    const { userCode, verificationUri } = session.deviceCode;
    return (
      <SetupLayout
        {...frame}
        body={t(
          "Open the sign-in page and type this code. It's already copied. We'll continue automatically."
        )}
        footer={
          <>
            <SetupPrimary>{t("Open sign-in page")}</SetupPrimary>
            <SetupLink onClick={() => copyCode(userCode)}>
              <SetupSwap
                active={codeCopied}
                off={
                  <>
                    <Copy aria-hidden="true" className="inline size-3.5" /> {t("Copy code again")}
                  </>
                }
                on={
                  <>
                    <Check aria-hidden="true" className="inline size-3.5" /> {t("Copied")}
                  </>
                }
              />
            </SetupLink>
          </>
        }
        onSubmit={() => openExternal(verificationUri)}
        title={t("Enter this code to sign in")}
        visual={visual}
      >
        <SetupCode code={userCode} />
      </SetupLayout>
    );
  }
  if (prompt && prompt.type !== "select" && !(prompt.type === "manual_code" && waitingForBrowser)) {
    return (
      <SetupLayout
        {...frame}
        body={
          prompt.type === "manual_code"
            ? `${setup.captureMessage ?? ""} ${t("After you sign in, copy the address your browser lands on and paste it here.")}`.trim()
            : prompt.message
        }
        footer={
          <>
            <SetupPrimary busy={setup.busy === "respond"} disabled={!value.trim()}>
              {t("Continue")}
            </SetupPrimary>
            {session?.authorizationUrl ? (
              <SetupLink onClick={() => openExternal(session.authorizationUrl!)}>
                {t("Open the sign-in page")}
              </SetupLink>
            ) : null}
          </>
        }
        onSubmit={() => void setup.respond(prompt.id, value.trim())}
        title={t("Finish signing in in your browser")}
        visual={visual}
      >
        {attributionBanner}
        <input
          aria-label={prompt.message}
          autoComplete="off"
          // biome-ignore lint/a11y/noAutofocus: Pasting the address is the only thing left to do.
          autoFocus
          className="setup-input"
          onChange={(event) => setValue(event.target.value)}
          placeholder={
            prompt.type === "manual_code"
              ? t("Paste the address from your browser")
              : prompt.message
          }
          type={prompt.type === "secret" ? "password" : "text"}
          value={value}
        />
      </SetupLayout>
    );
  }
  return (
    <SetupLayout
      {...frame}
      body={
        waitingForBrowser
          ? t("We'll bring you back here automatically.")
          : t("Opening {provider} sign-in…", { provider: name })
      }
      footer={
        waitingForBrowser && session?.authorizationUrl ? (
          <div className="setup-row">
            <button
              className="setup-secondary"
              onClick={() => openExternal(session.authorizationUrl!)}
              type="button"
            >
              {t("Open it again")}
            </button>
            <button
              className="setup-secondary"
              onClick={() => copyLink(session.authorizationUrl!)}
              type="button"
            >
              <SetupSwap active={linkCopied} off={t("Copy link")} on={t("Copied")} />
            </button>
          </div>
        ) : null
      }
      title={
        waitingForBrowser
          ? t("Finish signing in in your browser")
          : t("Connecting {provider}", { provider: name })
      }
      visual={visual}
    >
      {attributionBanner}
      <p className="setup-note">
        <span className="mr-1.5 inline-flex align-[-2px]">
          <LoadingOrb aria-hidden size={14} />
        </span>
        {waitingForBrowser
          ? t("Waiting for {provider}…", { provider: name })
          : t("Starting sign-in…")}
      </p>
    </SetupLayout>
  );
}

function KeyScreen({
  chooseModel,
  frame,
  freeOffer,
  setup,
  providerId,
  onConnected,
}: {
  chooseModel: boolean;
  frame: Frame;
  freeOffer?: FreeModelOffer;
  setup: ModelSetup;
  providerId: string;
  onConnected: (key: string) => void;
}) {
  const { t } = useI18n();
  const [key, setKey] = useState("");
  // One per Connect; a newer one (or a new key) makes an older one's late answers stale.
  const [request, setRequest] = useState<{ id: number; key: string } | null>(null);
  const [step, setStep] = useState<"connecting" | "checking" | "testing">("connecting");
  const [rejected, setRejected] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const requests = useRef(0);
  const answered = useRef<string | null>(null);
  const started = useRef<number | null>(null);
  const checked = useRef<number | null>(null);
  const preset = freeOffer && findInferenceProviderPreset(providerId);
  const keysUrl = preset?.keysUrl ?? KEYS[providerId]?.keysUrl;
  const prefix = KEYS[providerId]?.prefix ?? "";
  const keyPlaceholder = KEYS[providerId]?.placeholder;
  const label = freeOffer ? t(freeOffer.name) : providerTitle(providerId, setup);
  const session = setup.authSession;
  const connectedRef = useRef(onConnected);
  connectedRef.current = onConnected;

  // Load the provider, then start one key sign-in per Connect. A sign-in that can't start
  // shows its error rather than being retried.
  useEffect(() => {
    if (!request || setup.busy || started.current === request.id) return;
    if (setup.provider?.id !== providerId) {
      void setup.selectProvider(providerId);
    } else {
      started.current = request.id;
      setStep("connecting");
      void setup.connect("api_key");
    }
  }, [request, setup]);

  // The provider asks for the key as a prompt; answer it with what was pasted.
  useEffect(() => {
    const prompt = session?.prompt;
    if (!request || !prompt || prompt.type !== "secret" || answered.current === prompt.id) return;
    answered.current = prompt.id;
    void setup.respond(prompt.id, request.key);
  }, [request, session?.prompt?.id]);

  // A connected key is checked before going on: the provider must list its models for it,
  // and then answer a real test message. A key it refuses stays here with the reason.
  // biome-ignore lint/correctness/useExhaustiveDependencies: Runs once per connected request.
  useEffect(() => {
    if (!request || session?.status !== "connected" || checked.current === request.id) return;
    checked.current = request.id;
    const current = () => mounted.current && requests.current === request.id;
    const refuse = (message: string) => {
      setRejected(message);
      setRequest(null);
    };
    void (async () => {
      setStep("checking");
      const loaded = await setup.loadProvider(providerId);
      if (!current()) return;
      if ("error" in loaded) return refuse(loaded.error);
      if (freeOffer) return connectedRef.current(request.key);
      const row = loaded.data.providers.find((provider) => provider.id === providerId);
      const message = row?.modelMessage ?? "";
      if (chooseModel && !/\b(401|403)\b/.test(message)) return connectedRef.current(request.key);
      if (!loaded.data.models.length || !loaded.selection.modelId) {
        // A key the provider refused isn't left saved on the server.
        void api.disconnectInferenceProvider(providerId).catch(() => {});
        return refuse(keyCheckMessage(message, label));
      }
      setStep("testing");
      const outcome = await setup.apply(loaded.selection);
      if (!current()) return;
      if (outcome.status === "failed" && outcome.rejected) {
        return refuse(keyCheckMessage("401", label));
      }
      // Passed, or failed for a reason the next screen offers to try again.
      connectedRef.current(request.key);
    })();
  }, [request, session?.status]);

  const failure = request
    ? session?.status === "failed"
      ? keyCheckMessage(session.error ?? "", label)
      : (setup.error ?? null)
    : rejected;
  const busy = adding || (Boolean(request) && !failure);
  const progress =
    step === "connecting"
      ? t("Connecting to {provider}…", { provider: label })
      : step === "checking"
        ? t("Checking your key with {provider}…", { provider: label })
        : t("Sending a test message to {model}…", {
            model: setup.selectedModel ? modelOption(setup.selectedModel, label).name : label,
          });
  return (
    <SetupLayout
      {...frame}
      body={
        freeOffer
          ? t("Your server will test {model} with this key.", { model: t(freeOffer.model) })
          : providerId === "opencode"
            ? t(
                "Enter public to use free models without an account, or paste your own OpenCode API key. Your server checks it with OpenCode Zen, then keeps it there."
              )
            : t("Your server checks it with {provider}, then keeps it there.", { provider: label })
      }
      footer={
        <>
          <SetupPrimary busy={busy} disabled={!key.trim()}>
            {t("Connect")}
          </SetupPrimary>
          {keysUrl ? (
            <SetupLink onClick={() => openExternal(keysUrl)}>
              {t("Get a key from {provider}", { provider: label })}
            </SetupLink>
          ) : null}
        </>
      }
      onSubmit={() => {
        const value = key.trim();
        if (!value || busy) return;
        answered.current = null;
        setRejected(null);
        const baseUrl = preset?.endpoints["openai-completions"];
        if (preset && baseUrl && !setup.data?.providers.some((provider) => provider.id === providerId)) {
          setAdding(true);
          void setup.addProvider(
            { presetId: preset.id, name: preset.name, api: "openai-completions", baseUrl },
            value
          ).then((result) => {
            if (!mounted.current) return;
            setAdding(false);
            if ("error" in result) setRejected(result.error);
            else connectedRef.current(value);
          });
          return;
        }
        // Stops any earlier attempt on the server; the server allows one per provider.
        void setup.cancelSignIn();
        requests.current += 1;
        setRequest({ id: requests.current, key: value });
      }}
      title={
        providerId === "openrouter"
          ? t("Paste your OpenRouter key")
          : providerId === "opencode"
            ? t("Enter your OpenCode Zen key")
            : t("Paste your {provider} API key", { provider: label })
      }
      visual={<KeyVisual prefix={prefix} provider={label} providerId={providerId} />}
    >
      <input
        aria-invalid={Boolean(failure)}
        aria-label={t("API key")}
        autoComplete="off"
        // biome-ignore lint/a11y/noAutofocus: The key field is the only input on this screen.
        autoFocus
        className="setup-input"
        onChange={(event) => {
          setKey(event.target.value);
          setRejected(null);
          requests.current += 1;
          setRequest(null);
        }}
        placeholder={keyPlaceholder ?? (prefix ? `${prefix}…` : t("API key"))}
        readOnly={busy}
        spellCheck={false}
        type={providerId === "opencode" && (!key || "public".startsWith(key)) ? "text" : "password"}
        value={key}
      />
      {freeOffer ? <p className="setup-note">{t(freeOffer.limits)}</p> : null}
      {failure ? (
        <p className="setup-note" data-tone="error" role="alert">
          {failure}
        </p>
      ) : busy ? (
        <p className="setup-note">
          <span className="mr-1.5 inline-flex align-[-2px]">
            <LoadingOrb aria-hidden size={14} />
          </span>
          {progress}
        </p>
      ) : null}
    </SetupLayout>
  );
}

function SelectModelScreen({
  frame,
  onTest,
  setup,
}: {
  frame: Frame;
  onTest: () => void;
  setup: ModelSetup;
}) {
  const { t } = useI18n();
  const [loadError, setLoadError] = useState<string | null>(null);
  const name = providerTitle(setup.providerId, setup);
  const models = setup.data?.models ?? [];
  const catalogError = models.length ? null : t(
    setup.provider?.modelMessage ?? "This account doesn't offer any chat models."
  );
  const error = loadError ?? catalogError;
  const busy = Boolean(setup.busy);
  const refresh = async () => {
    if (busy) return;
    setLoadError(null);
    const result = await setup.loadProvider(setup.providerId);
    if ("error" in result) setLoadError(result.error);
  };
  const test = () => {
    if (busy || error || !setup.selectedModel) return;
    setup.selectModel(setup.selectedModel.modelId);
    onTest();
  };

  return (
    <SetupLayout
      {...frame}
      body={busy ? t("Loading models from {provider}…", { provider: name }) : error ?? name}
      footer={
        error ? (
          <SetupPrimary busy={busy}>{t("Try again")}</SetupPrimary>
        ) : (
          <>
            <SetupPrimary busy={busy} disabled={!setup.selectedModel}>
              {t("Test model")}
            </SetupPrimary>
            <SetupLink disabled={busy} onClick={() => void refresh()}>
              {t("Refresh models")}
            </SetupLink>
          </>
        )
      }
      onSubmit={error ? () => void refresh() : test}
      title={!busy && error ? t("Couldn't load models") : t("Choose a model")}
      tone={!busy && error ? "error" : undefined}
      visual={<ProvidersVisual />}
    >
      {!error ? (
        <ModelPicker
          disabled={busy}
          models={models}
          onChange={setup.selectModel}
          providerName={name}
          value={setup.selectedModel?.modelId ?? ""}
        />
      ) : null}
    </SetupLayout>
  );
}

function TestScreen({
  frame,
  freeOffer,
  setup,
  onContinue,
  onChooseAnother,
  onSignInAgain,
  showPicker,
}: {
  frame: Frame;
  freeOffer?: FreeModelOffer;
  setup: ModelSetup;
  onContinue: () => void;
  onChooseAnother: () => void;
  onSignInAgain: () => void;
  showPicker: boolean;
}) {
  const { t } = useI18n();
  const offeredModel =
    freeOffer &&
    setup.data?.models.find(
      (model) => model.providerId === freeOffer.providerId && model.modelId === freeOffer.modelId
    );
  const modelId = freeOffer ? offeredModel?.modelId : setup.modelId;
  // A key arrives already tested (see KeyScreen); a sign-in still needs its test.
  const [pending, setPending] = useState(() => setup.test.status === "idle" || setup.changed);

  // Save the provider's default model and send the real test as soon as the screen
  // opens, and again whenever a different model is picked.
  useEffect(() => {
    if (!pending || setup.busy || !modelId) return;
    setPending(false);
    void setup.apply(offeredModel && {
      providerId: offeredModel.providerId,
      modelId: offeredModel.modelId,
      reasoning: offeredModel.defaultReasoningLevel,
    });
  }, [modelId, offeredModel, pending, setup]);

  const test = setup.test;
  // Try again shows the test running at once, not the old failure until the save is done.
  const retrying = pending || setup.busy === "save";
  const slow = useTakingLong(test.status === "running" || retrying);
  // "OpenRouter: Auto Router" reads as "Auto Router"; the maker shows in the picker.
  const modelName = freeOffer
    ? t(freeOffer.model)
    : setup.selectedModel ? modelOption(setup.selectedModel, "").name : setup.modelId;
  const noModels = !modelId && !setup.busy && Boolean(setup.data);
  // Picking a model tests it; after a failed test, picking another is the usual fix.
  const picker =
    showPicker && !freeOffer && setup.data && setup.data.models.length > 1 ? (
      <>
        <span className="setup-label">{t("Model")}</span>
        <ModelPicker
          disabled={retrying || test.status === "running"}
          models={setup.data.models}
          onChange={(modelId) => {
            setup.selectModel(modelId);
            setPending(true);
          }}
          providerName={providerTitle(setup.providerId, setup)}
          value={setup.modelId}
        />
      </>
    ) : null;
  if (noModels || (test.status === "failed" && !retrying)) {
    // No model list usually means the provider refused the key or sign-in.
    const message = noModels ? (setup.provider?.modelMessage ?? "") : "";
    const rejected = /\b(401|403)\b/.test(message);
    const name = providerTitle(setup.providerId, setup);
    const body =
      test.status === "failed"
        ? test.error
        : noModels && freeOffer
          ? t("{model} isn't available on this account. Check the provider's dashboard or choose another model.", { model: modelName })
          : rejected
            ? t("{provider} didn't accept that. Check your key or sign in again.", { provider: name })
            : message || t("This account doesn't offer any chat models.");
    // A plan sign-in can expire; signing in again is the usual fix.
    const signsIn =
      setup.provider?.authType !== "api_key" &&
      Boolean(setup.provider?.authMethods.some((method) => method.type === "oauth"));
    return (
      <SetupLayout
        {...frame}
        body={body}
        footer={
          <>
            <SetupPrimary>{t("Try again")}</SetupPrimary>
            {signsIn ? (
              <SetupLink onClick={onSignInAgain}>
                {t("Sign in to {provider} again", { provider: name })}
              </SetupLink>
            ) : null}
            <SetupLink onClick={onChooseAnother}>{t("Choose a different AI")}</SetupLink>
          </>
        }
        onSubmit={noModels ? (frame.onBack ?? onChooseAnother) : () => setPending(true)}
        title={t("That didn't work")}
        tone="error"
        visual={
          <ChatVisual
            error={t("No reply")}
            modelName={modelName || name}
            phase="failed"
            providerId={setup.providerId}
            providerName={name}
          />
        }
      >
        {picker}
      </SetupLayout>
    );
  }
  const passed = test.status === "passed" && !retrying;
  return (
    <SetupLayout
      {...frame}
      body={
        passed
          ? t("{model} answered your server's test message.", { model: modelName })
          : slow
            ? t("Still waiting for {model} to answer. Some take up to a minute.", {
                model: modelName || t("your AI"),
              })
            : t("Sending a short test message to {model}…", { model: modelName || t("your AI") })
      }
      celebrate={passed}
      footer={<SetupPrimary busy={!passed}>{t("Continue")}</SetupPrimary>}
      onSubmit={() => passed && onContinue()}
      title={passed ? t("It works!") : t("Let's make sure it works")}
      visual={
        <ChatVisual
          celebrate={passed}
          latencyMs={test.status === "passed" ? test.latencyMs : undefined}
          modelName={modelName}
          phase={passed ? "passed" : "testing"}
          providerId={setup.providerId}
          providerName={providerTitle(setup.providerId, setup)}
        />
      }
    >
      {picker}
    </SetupLayout>
  );
}

const searchInfo = (id: string) =>
  SEARCH_PROVIDER_LIST.find((provider) => provider.id === id) ?? SEARCH_PROVIDER_LIST[0];

/**
 * Web search: one provider, recommended first, checked with a real search before it counts.
 * A key that fails its check leaves search off, so bots never claim a search they can't run.
 */
function SearchScreen({
  frame,
  initial,
  onDone,
  onSkip,
}: {
  frame: Frame;
  initial: WebProvidersView | null;
  onDone: (view: WebProvidersView) => void;
  onSkip: () => void;
}) {
  const { t } = useI18n();
  const [view, setView] = useState(initial);
  const [providerId, setProviderId] = useState<string>(RECOMMENDED_SEARCH_PROVIDER);
  const [key, setKey] = useState("");
  const [state, setState] = useState<"idle" | "saving" | "done">("idle");
  const [error, setError] = useState<string | null>(null);
  const info = searchInfo(providerId);
  const doneRef = useRef(onDone);
  doneRef.current = onDone;

  const skipRef = useRef(onSkip);
  skipRef.current = onSkip;

  useEffect(() => {
    if (view) return;
    let active = true;
    api
      .webProviders()
      .then((next) => active && setView(next))
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [view]);

  // Search turned out to be set up already (the first read hadn't answered): nothing to ask.
  const alreadyOn = state === "idle" && Boolean(view?.search.selected);
  useEffect(() => {
    if (alreadyOn) skipRef.current();
  }, [alreadyOn]);

  useEffect(() => {
    if (state !== "done" || !view) return;
    const timer = window.setTimeout(() => doneRef.current(view), 1_000);
    return () => window.clearTimeout(timer);
  }, [state, view]);

  const turnOn = async () => {
    const apiKey = key.trim();
    if (!apiKey || state !== "idle") return;
    setState("saving");
    setError(null);
    let saved = false;
    try {
      // The key is checked before the provider is chosen, so search never runs on a refused key.
      await api.updateWebProviders({ search: { providers: { [info.id]: { apiKey } } } });
      saved = true;
      const checked = await api.checkWebProvider({ tool: "search", provider: info.id });
      const check = checked.search.providers[info.id]?.check;
      if (check?.status !== "passed") {
        throw new Error(
          check?.message || t("{provider} didn't accept that key.", { provider: info.name })
        );
      }
      setView(await api.updateWebProviders({ search: { selected: info.id } }));
      setState("done");
    } catch (cause) {
      // A refused key is removed, like a refused model key; search stays off.
      if (saved) {
        await api
          .updateWebProviders({ search: { providers: { [info.id]: { apiKey: null } } } })
          .then(setView)
          .catch(() => {});
      }
      setError(requestErrorMessage(cause, t("Couldn't turn on web search. Try again.")));
      setState("idle");
    }
  };

  const icon = webProviderIcon(info.brand);
  return (
    <SetupLayout
      {...frame}
      body={
        state === "done"
          ? t("Bots search the web with {provider}. You can change it in Settings → Providers.", {
              provider: info.name,
            })
          : providerId === RECOMMENDED_SEARCH_PROVIDER
            ? t(
                "Bots look things up with a search service. {provider} gives the most accurate results; paste its API key to turn it on.",
                { provider: info.name }
              )
            : t(
                "Bots look things up with a search service. Paste your {provider} API key to turn it on.",
                { provider: info.name }
              )
      }
      footer={
        state === "done" ? null : (
          <>
            <SetupPrimary busy={state === "saving"} disabled={!key.trim()}>
              {t("Turn on web search")}
            </SetupPrimary>
            {info.setupUrl ? (
              <SetupLink onClick={() => openExternal(info.setupUrl!)}>
                {t("Get a key from {provider}", { provider: info.name })}
              </SetupLink>
            ) : null}
          </>
        )
      }
      onSkip={state === "done" ? undefined : onSkip}
      onSubmit={() => void turnOn()}
      title={state === "done" ? t("Web search is on") : t("Let your bots search the web")}
      visual={
        <SearchVisual
          on={state === "done"}
          providerIcon={icon}
          providerName={state === "done" ? info.name : t("Not set up yet")}
        />
      }
    >
      {state === "done" ? (
        <SetupSuccessMark />
      ) : (
        <>
          <DropdownMenu>
            <DropdownMenuTrigger asChild disabled={state === "saving"}>
              <button
                aria-label={t("Search provider: {provider}", { provider: info.name })}
                className="setup-option"
                type="button"
              >
                <span className="setup-option-icon">
                  {icon ? <img alt="" className="setup-search-tile" src={icon} /> : null}
                </span>
                <span className="setup-option-text">
                  <strong>
                    {info.name}
                    {info.id === RECOMMENDED_SEARCH_PROVIDER ? (
                      <span className="setup-tag">{t("Recommended")}</span>
                    ) : null}
                  </strong>
                  <span>{info.description}</span>
                </span>
                <ChevronsUpDown aria-hidden="true" className="size-4" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              className="w-[var(--radix-dropdown-menu-trigger-width)]"
            >
              {SEARCH_PROVIDER_LIST.map((provider) => (
                <DropdownMenuItem
                  key={provider.id}
                  onSelect={() => {
                    if (provider.id === providerId) return;
                    // A key belongs to one service.
                    setProviderId(provider.id);
                    setKey("");
                    setError(null);
                  }}
                >
                  {provider.name}
                  {provider.id === RECOMMENDED_SEARCH_PROVIDER ? ` · ${t("Recommended")}` : ""}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
          <input
            aria-invalid={Boolean(error)}
            aria-label={t("{provider} API key", { provider: info.name })}
            autoComplete="off"
            className="setup-input"
            onChange={(event) => {
              setKey(event.target.value);
              setError(null);
            }}
            placeholder={t("{provider} API key", { provider: info.name })}
            readOnly={state === "saving"}
            spellCheck={false}
            type="password"
            value={key}
          />
          {error ? (
            <p className="setup-note" data-tone="error" role="alert">
              {error}
            </p>
          ) : state === "saving" ? (
            <p className="setup-note">
              <span className="mr-1.5 inline-flex align-[-2px]">
                <LoadingOrb aria-hidden size={14} />
              </span>
              {t("Running a test search with {provider}…", { provider: info.name })}
            </p>
          ) : null}
        </>
      )}
    </SetupLayout>
  );
}

function VoiceScreen({
  frame,
  openAIKey,
  onDone,
  onSkip,
}: {
  frame: Frame;
  openAIKey: string | null;
  onDone: () => void;
  onSkip: () => void;
}) {
  const { t } = useI18n();
  const [useSameKey, setUseSameKey] = useState(Boolean(openAIKey));
  const [provider, setProvider] = useState<"openai" | "deepgram">("openai");
  const [key, setKey] = useState("");
  const [state, setState] = useState<"idle" | "saving" | "done">("idle");
  const [error, setError] = useState<string | null>(null);
  const doneRef = useRef(onDone);
  doneRef.current = onDone;

  useEffect(() => {
    if (state !== "done") return;
    const timer = window.setTimeout(() => doneRef.current(), 1_000);
    return () => window.clearTimeout(timer);
  }, [state]);

  const turnOn = async () => {
    const chosen: TranscriptionSettings["provider"] = useSameKey ? "openai" : provider;
    const apiKey = useSameKey ? openAIKey : key.trim();
    if (!apiKey) return;
    setState("saving");
    setError(null);
    const settings = {
      provider: chosen,
      baseUrl: HOSTED_TRANSCRIPTION_ENDPOINTS[chosen] ?? "",
      model: HOSTED_TRANSCRIPTION_MODELS[chosen] ?? "",
      language: "",
    };
    let saved = false;
    try {
      await api.updateTranscriptionSettings({ ...settings, enabled: true, apiKey });
      saved = true;
      const check = await api.checkTranscription();
      if (check.level === "fail") {
        throw new Error(check.detail || t("That key didn't work."));
      }
      requestRuntimeRefresh();
      setState("done");
    } catch (cause) {
      // A failed check, including a request error, must leave voice notes off.
      if (saved) {
        await api
          .updateTranscriptionSettings({ ...settings, enabled: false, apiKey: null })
          .catch(() => {});
        requestRuntimeRefresh();
      }
      setError(requestErrorMessage(cause, t("Couldn't turn on voice notes. Try again.")));
      setState("idle");
    }
  };

  return (
    <SetupLayout
      {...frame}
      body={
        state === "done"
          ? t("Use the microphone in any chat.")
          : t(
              "Record a message and your server turns it into text. Needs an OpenAI or Deepgram key."
            )
      }
      footer={
        state === "done" ? null : (
          <SetupPrimary busy={state === "saving"} disabled={!useSameKey && !key.trim()}>
            {t("Turn on voice notes")}
          </SetupPrimary>
        )
      }
      onSkip={state === "done" ? undefined : onSkip}
      onSubmit={() => void turnOn()}
      title={state === "done" ? t("Voice notes are on") : t("Talk instead of type?")}
      visual={<VoiceVisual />}
    >
      {state === "done" ? (
        <SetupSuccessMark />
      ) : (
        <>
          {openAIKey ? (
            <SetupOption
              detail={useSameKey ? t("Selected") : t("One tap, nothing to paste")}
              icon={<OpenAIMark size={20} />}
              onClick={() => setUseSameKey(!useSameKey)}
              selected={useSameKey}
              title={t("Use the same OpenAI key")}
            />
          ) : null}
          {useSameKey ? null : (
            <>
              <div aria-label={t("Voice provider")} className="setup-segmented" role="radiogroup">
                {(["openai", "deepgram"] as const).map((option) => (
                  <button
                    aria-checked={provider === option}
                    key={option}
                    onClick={() => {
                      if (option === provider) return;
                      // A key belongs to one service, as on iOS.
                      setProvider(option);
                      setKey("");
                      setError(null);
                    }}
                    role="radio"
                    type="button"
                  >
                    <ProviderMark id={option} />
                    {option === "openai" ? "OpenAI" : "Deepgram"}
                  </button>
                ))}
              </div>
              <input
                aria-invalid={Boolean(error)}
                aria-label={t("Voice API key")}
                autoComplete="off"
                className="setup-input"
                onChange={(event) => setKey(event.target.value)}
                placeholder={provider === "openai" ? t("OpenAI API key") : t("Deepgram API key")}
                type="password"
                value={key}
              />
            </>
          )}
          {error ? (
            <p className="setup-note" data-tone="error" role="alert">
              {error}
            </p>
          ) : null}
        </>
      )}
    </SetupLayout>
  );
}

// A bot as the server stores it, to tell this screen's own bot from one made elsewhere.
const profileKey = (bot: Pick<Bot, "name" | "icon" | "color" | "description">) =>
  [bot.name.trim(), bot.icon, bot.color.toLowerCase(), bot.description.trim()].join("\u0000");

function BotScreen({
  frame,
  hasBots,
  arrivals,
  onCreateBot,
  onOpenBot,
  onFinish,
}: {
  frame: Frame;
  hasBots: boolean;
  /** Bots that appeared on the server after setup opened. */
  arrivals: readonly Bot[];
  onCreateBot: (profile: FirstBotProfile) => Promise<void>;
  onOpenBot: (bot: Bot) => Promise<void>;
  onFinish: () => void;
}) {
  const { t } = useI18n();
  const [avatar, setAvatar] = useState(randomAvatar);
  const [name, setName] = useState<string>(() => pick(BOT_NAMES));
  const [roleId, setRoleId] = useState<(typeof ROLES)[number]["id"]>("general");
  const [creating, setCreating] = useState(false);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const role = useMemo(() => ROLES.find((option) => option.id === roleId) ?? ROLES[0], [roleId]);
  const displayName = name.trim() || t("New Bot");
  const profile = {
    name: displayName,
    icon: avatar.shape,
    color: avatar.color,
    description: role.description,
  };
  // One request ID per profile: pressing Create again after an answer was lost repeats the
  // same request, so the server returns the bot it already made instead of making another.
  // A new name, look or job is a new request.
  const key = profileKey(profile);
  const request = useRef({ key: "", id: "" });
  if (request.current.key !== key) request.current = { key, id: crypto.randomUUID() };
  // What this screen sent, so its own bot (even one whose answer was lost) is never taken
  // for one made on another device, and the other devices' bots already answered for.
  const sent = useRef(new Set<string>());
  const [answered, setAnswered] = useState<ReadonlySet<string>>(() => new Set());
  // While a create is running nothing new is offered: it may be this screen's own bot.
  const elsewhere = creating
    ? undefined
    : arrivals.find((bot) => !answered.has(bot.id) && !sent.current.has(profileKey(bot)));

  // An arrival changes the offered action. A failed create (or opening a different
  // arrival) must not leave its error on the new bot's screen.
  useEffect(() => setError(null), [elsewhere?.id]);

  // Setup finishes only once the bot exists; a failure stays here so it can be retried.
  const create = async () => {
    if (creating || opening) return;
    setCreating(true);
    setError(null);
    setAnswered(new Set(arrivals.map((bot) => bot.id)));
    sent.current.add(key);
    try {
      await onCreateBot({ clientRequestId: request.current.id, ...profile });
    } catch (cause) {
      setError(requestErrorMessage(cause, t("Couldn't create the bot. Try again.")));
      setCreating(false);
    }
  };
  const open = async (bot: Bot) => {
    if (creating || opening) return;
    setOpening(true);
    setError(null);
    try {
      await onOpenBot(bot);
    } catch (cause) {
      setError(
        requestErrorMessage(cause, t("Couldn't open {name}. Try again.", { name: bot.name }))
      );
      setOpening(false);
    }
  };

  // Another device made a bot while this one was setting up: offer it, or make ours too.
  if (elsewhere && !hasBots) {
    const theirRole = ROLES.find((option) => option.description === elsewhere.description);
    const shape = (ROBOT_AVATAR_SHAPES as readonly string[]).includes(elsewhere.icon)
      ? (elsewhere.icon as RobotAvatarShape)
      : "chip";
    return (
      <SetupLayout
        {...frame}
        body={t("{name} was just created on another device.", { name: elsewhere.name })}
        footer={
          <>
            <SetupPrimary busy={opening}>{t("Open it")}</SetupPrimary>
            <SetupLink onClick={() => void create()}>{t("Create mine too")}</SetupLink>
          </>
        }
        onSubmit={() => void open(elsewhere)}
        title={t("{name} is already here", { name: elsewhere.name })}
        visual={
          <BotVisual
            color={elsewhere.color}
            greeting={t("Hi, I'm {name}. {greeting}", {
              name: elsewhere.name,
              greeting: theirRole ? t(theirRole.greeting) : t("What should we work on?"),
            })}
            name={elsewhere.name}
            role={theirRole ? t(theirRole.label) : t("On your team")}
            shape={shape}
          />
        }
      >
        {error ? (
          <p className="setup-note" data-tone="error" role="alert">
            {error}
          </p>
        ) : null}
      </SetupLayout>
    );
  }

  if (hasBots) {
    return (
      <SetupLayout
        {...frame}
        body={t("Your server and AI are ready. Your bots are waiting.")}
        footer={<SetupPrimary>{t("Open OutcomeGo")}</SetupPrimary>}
        onSubmit={onFinish}
        title={t("You're all set")}
        visual={
          <BotVisual
            color="#10b972"
            greeting={t("Welcome back. What should we work on?")}
            name={t("Your team")}
            role={t("Ready when you are")}
            shape="chip"
          />
        }
      >
        <SetupSuccessMark />
      </SetupLayout>
    );
  }
  return (
    <SetupLayout
      {...frame}
      body={t("Give it a name and a job. You can change these anytime.")}
      footer={
        <SetupPrimary busy={creating}>{t("Create {name}", { name: displayName })}</SetupPrimary>
      }
      onSubmit={() => void create()}
      title={t("Create your first bot")}
      visual={
        <BotVisual
          color={avatar.color}
          greeting={t("Hi, I'm {name}. {greeting}", {
            name: displayName,
            greeting: t(role.greeting),
          })}
          name={displayName}
          role={t(role.label)}
          shape={avatar.shape}
        />
      }
    >
      <span className="setup-label">{t("Name")}</span>
      <div className="setup-row">
        {/* Below 860 px the preview is hidden, so the look shows here instead. */}
        <BotAvatarBadge color={avatar.color} shape={avatar.shape} />
        <input
          aria-label={t("Bot name")}
          className="setup-input"
          maxLength={120}
          onChange={(event) => setName(event.target.value)}
          readOnly={creating}
          value={name}
        />
        <button
          aria-label={t("New look: shuffle the look")}
          className="setup-secondary"
          onClick={() => setAvatar(randomAvatar())}
          style={{ flex: "0 0 auto", height: 46 }}
          type="button"
        >
          <Shuffle aria-hidden="true" className="size-4" /> {t("New look")}
        </button>
      </div>
      <span className="setup-label">{t("Job")}</span>
      <div aria-label={t("Job")} className="setup-chips" role="radiogroup">
        {ROLES.map((option) => (
          <button
            aria-checked={roleId === option.id}
            key={option.id}
            onClick={() => setRoleId(option.id)}
            role="radio"
            type="button"
          >
            {t(option.label)}
          </button>
        ))}
      </div>
      {error ? (
        <p className="setup-note" data-tone="error" role="alert">
          {error}
        </p>
      ) : null}
    </SetupLayout>
  );
}
