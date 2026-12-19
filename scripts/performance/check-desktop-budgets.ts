import { expectedReleaseArtifactKinds } from "./desktop-build-measurement-utils";

const workspaceRootUrl = new URL("../..", import.meta.url);
const workspaceRoot =
  process.platform === "win32"
    ? decodeURIComponent(workspaceRootUrl.pathname)
        .replace(/^\/([A-Za-z]:)/, "$1")
        .replace(/\//g, "\\")
    : decodeURIComponent(workspaceRootUrl.pathname);
const output = await Bun.$`bun scripts/performance/measure-desktop-build.ts`
  .cwd(workspaceRoot)
  .text();

const result = JSON.parse(output) as {
  electron: {
    files: Array<{ path: string; bytes: number; gzipBytes: number }>;
    bytes: number;
    gzipBytes: number;
  };
  renderer: {
    workspaceStartup: { bytes: number } | null;
    bytes: number;
    gzipBytes: number;
    buildMetadata: { bytes: number };
    byExtension: { css: { bytes: number } };
    lazyClosures: Record<
      string,
      {
        bytes: number;
        isDynamicEntry: boolean;
        nonDynamicSources: string[];
      } | null
    > | null;
    lazyBoundaryAudit: {
      coveredSources: string[];
      dynamicSources: string[];
      nestedDynamicGroups: Record<
        "mermaidDiagrams" | "shikiLanguages",
        {
          bytes: number;
          entries: number;
          largest: { bytes: number; source: string } | null;
          missingEntries: string[];
          startupEntries: string[];
        } | null
      >;
      shikiLanguageEntries: number;
      shikiThemeEntries: number;
      uncoveredDynamicSources: string[];
    } | null;
    violations: {
      sourceMaps: string[];
      wasm: string[];
    };
    startup: { bytes: number; files: Array<{ path: string; bytes: number }> };
  };
  package: {
    platform: NodeJS.Platform;
    arch: string;
    releaseArtifacts: Array<{
      bytes: number;
      kind: "appImage" | "asar" | "dmg" | "nsis" | "zip";
      mtimeMs: number;
      path: string;
    }>;
    asarCandidates: string[];
    newestBuildMtimeMs: number;
    asarBytes: number | null;
    asarMtimeMs: number | null;
    zipBytes: number | null;
    zipMtimeMs: number | null;
    dmgBytes: number | null;
    dmgMtimeMs: number | null;
    zipAsarVerification: {
      embeddedPath: string | null;
      verified: boolean;
      error: string | null;
    } | null;
    asar: {
      headerBytes: number;
      files: number;
      buildComparison: {
        expected: number;
        matched: number;
        missing: string[];
        changed: string[];
        unexpected: string[];
      };
      violations: Record<string, string[]>;
    } | null;
  };
};

const failures: string[] = [];
const requirePackage =
  process.argv.includes("--release") || process.env.OUTCOMEGO_REQUIRE_PACKAGE === "1";
const atMost = (label: string, actual: number, maximum: number) => {
  if (actual > maximum) failures.push(`${label}: ${actual} > ${maximum}`);
};
const entry = result.renderer.startup.files
  .filter((file) => file.path.endsWith(".js") && !file.path.includes("rolldown-runtime"))
  .sort((left, right) => right.bytes - left.bytes)[0];
if (!entry) failures.push("entry JavaScript was not found in index.html");
else atMost("entry bytes", entry.bytes, 800_000);
atMost("startup bytes", result.renderer.startup.bytes, 1_200_000);
if (!result.renderer.workspaceStartup) failures.push("Workspace startup closure is missing");
// noVNC's new dynamic boundary changes shared chunk layout: 1,205,086 bytes
// versus 1,192,236 in the previous desktop. The 187 KB RFB client stays lazy.
// Current main (69b13a34) measures 1,216,024 bytes after composer motion;
// the shared Model/Voice notes settings bring it to 1,216,277 bytes.
// Settings → Computer's Update Bot's Computer card with Stop brings it to 1,217,389.
// Settings → Timezone and the device time zone report bring it to 1,218,399.
// Messages settings and its permissions dialog (#165) bring it to 1,221,328; the Settings
// cleanup (#187) and the open-chat reply fix (#191), 1,224,485.
// November 3: update notices/recovery and attachment previews measure 1,244,722
// after durable-delivery imports capabilities directly. Keep the contracts barrel's
// tool definitions and Effect runtime out: that regression measures 1,700,685.
// v0.0.13: contextual send failures, account controls and settings styling measure
// 1,248,419 bytes. The settings Select stays outside pages that do not use it.
// v0.0.14: delivery/loading UI and shared resource ownership measure 1,258,168.
// Automatic lifecycle chunking avoids a React initialization cycle in built entries.
// The provider icon catalog and the bilingual settings shell are part of the authenticated startup
// path. The current build measures 1,378,575 bytes; keep a small margin for generated chunk data.
// v0.1.0-beta.17 adds the desktop plugin translation catalog and ScreenBot bridge; the
// measured workspace startup closure is 1,457,413 bytes.
// v0.1.3 adds +224 translation strings and macOS local-network diagnostics while keeping Schema and IdentityHistoryDialog lazy: 1,611,595 bytes measured.
// v0.1.8 adds CalDAV and Google AI Ultra localization strings: 1,617,509 bytes measured.
// v0.1.9 adds Web hosted mode, browser Notification controls, and plugin clickable links: 1,625,271 bytes measured.
// v0.2.0 adds enterprise workspace, personal model usage, unified voice settings, space switcher, custom MCP JSON import, and 8 notification channel plugins: 1,787,314 bytes measured.
// v0.2.1 activity, group coordination and voice controls measure 1,881,052 bytes.
else atMost("signed-in workspace startup bytes", result.renderer.workspaceStartup.bytes, 1_895_000);
const startupCssBytes = result.renderer.startup.files
  .filter((file) => file.path.endsWith(".css"))
  .reduce((total, file) => total + file.bytes, 0);
// The shadcn shell and modular responsive sidebar bring the complete startup
// stylesheet to 177,306 bytes. Retain narrow headroom while keeping established
// navigation available at startup.
// v0.0.13 adds sidebar, pending-message and settings styles: 181,253 bytes.
// v0.0.14 delivery/loading styles and background animation controls: 183,131.
// The provider picker and settings controls add 36 bytes to the measured startup stylesheet.
// v0.1.0-beta.17 adds the desktop detail, library, and ScreenBot styles; the measured
// startup stylesheet is 226,840 bytes.
// v0.2.0 adds enterprise workspace, model usage, cloud computers, and redesigned server picker styles: 240,218 bytes measured.
// v0.2.2 adds Safari 16.4 CSS lowering, mobile Web dvh/safe-area fixes, and device management styles: 246,516 bytes measured.
atMost("startup CSS bytes", startupCssBytes, 250_000);
// September 16: worker isolation and the complete memory/plugin/settings UI
// measure 15.90 MB / 3.887 MB gzip. Account for the worker's separate runtime;
// retain the existing entry, CSS and grammar-total ceilings.
// The on-demand noVNC client adds ~270 KB / 90 KB gzip, including license notices.
// It must remain outside both startup closures and has its own limits below.
// +15 KB (2026-10) for the first-run sign-in and setup wizard (lazy) and the restored
// model and transcription settings. Measured total: 16,256,908 bytes.
// +19 KB (2026-10) for the setup screens' motion (view transitions, step pictures, the
// "It works!" moment; all lazy). Measured total: 16,282,593 bytes; 16,291,269 with the
// motion review (overlapping screen changes, kept pictures, and setup's frame on the boot
// screen while signing in reloads the app). +28 KB for spring motion, the living stage, the
// first bot's landing, and the official provider icons: measured 16,318,802 bytes;
// 16,333,358 with the server check's live topology and the searchable model picker;
// 16,341,410 with setup's chaos fixes (time limits, plain-words errors and retries, the
// other-device bot, the signed-out step); 16,346,448 with the sign-in-or-key step for ChatGPT
// and Claude, checked keys, and the model select.
// October 20: thinking-orb loaders and the voice note glow add 72 KB / 28 KB gzip on demand.
// With them and the server gauges: 16,425,283 bytes.
// Main at 69b13a34 measures 16,448,915 after auto-review settings and composer
// motion. The dedicated Model/Voice notes pages add 5,358 bytes (16,454,273 total).
// Setup's web search step adds 6,667 bytes (16,460,940 total). Main at 7ae74a08 measures
// 16,461,074; the Update Bot's Computer card with Stop adds 3,458 (16,464,532 total).
// Settings → Timezone adds 3,901 (16,468,433 total). Messages on the desktop (#165) and the
// Settings cleanup (#187) bring it to 16,485,550.
// November 3: update progress/recovery, device networking, saved-key controls and
// attachment previews measure 16,523,942 after the capabilities import fix.
// v0.0.13 measures 16,529,321 bytes after isolating SettingsSelectContent.
// v0.0.14 resource/cache ownership and delivery UI: 16,542,075 after safe chunking.
// The provider catalog and model settings add 382 KB to the renderer bundle in this release.
// v0.1.0-beta.17 adds the desktop plugin translation catalog, ScreenBot bridge, and
// Bot Library entry points. The measured renderer is 18,180,863 bytes.
// v0.1.3 adds Spec 014 memory/identity controls, Spec 005.7 DSH-WEB UI, todo picker/prep, and local-network diagnostics: 19,096,690 bytes measured.
// v0.1.6 adds the CodexHost and SiYuan plugin UI, the Windows fixed-partition selector and
// plugin Agent icon badges: 19,166,873 bytes measured on the release build.
// v0.1.8 adds CalDAV sync & ICS subscription UI plus Google AI Ultra onboarding/model settings: 19,186,274 bytes measured.
// v0.1.9 adds Web hosted mode, browser Notification settings, upcoming schedule merge, and plugin clickable links: 19,203,439 bytes measured.
// v0.2.0 adds enterprise workspace, personal model usage, Gemini Live & local voice, multi-cloud computers, custom MCP JSON import, and 8 notification channel plugins: 19,587,060 bytes measured.
// v0.2.2 adds Bark plugin catalog, refactored enterprise template & plugin governance UI, cascaded voice settings, and device cleanup UI: 19,762,288 bytes measured.
atMost("renderer bytes", result.renderer.bytes, 19_850_000);
// +10 KB (2026-09) for Settings → Providers and its provider logos (~9 KB gzip).
// Measured total with the former saved-login screen: 4,016,715 bytes.
// The first-run wizard and settings measure 4,022,126 bytes gzip (2026-10); with the
// setup screens' motion, 4,028,383; with spring motion, the landing and the official
// provider icons, 4,041,683; with the topology and the model picker, 4,046,893; with the
// chaos fixes, 4,050,224; with the sign-in-or-key step and the model select, 4,051,639; with
// the thinking-orb loaders, the voice note glow and the server gauges, 4,083,231.
// Current main measures 4,089,620 gzip; Model/Voice notes settings: 4,092,502; main at
// 7ae74a08 (web search setup, Stop), 4,093,841; the Update Bot's Computer card, 4,095,467;
// Settings → Timezone, 4,096,699; Messages and the Settings cleanup, 4,101,637.
// The same November feature baseline measures 4,113,699 gzip bytes.
// The same v0.0.13 build measures 4,116,499 gzip bytes.
// Resource ownership and background lifecycle controls measure 4,118,074 gzip
// bytes. Allow 2 KB for worker retirement, blob leases and shared activity hooks.
// The same v0.0.14 build measures 4,121,192 gzip bytes, including chunk metadata.
// v0.1.0-beta.17's plugin translation catalog and ScreenBot support measure 4,709,063 gzip bytes.
// v0.1.3 measured renderer gzip bytes: 5,044,280.
// The v0.1.6 plugin and Windows deployment additions measure 5,070,160 gzip bytes.
// v0.1.9 measures 5,083,692 gzip bytes.
// v0.2.0 measures 5,189,986 gzip bytes.
atMost("renderer gzip bytes", result.renderer.gzipBytes, 5_250_000);
atMost("build-analysis metadata bytes", result.renderer.buildMetadata.bytes, 256_000);
// October 1 release baseline, including the native launcher and current tool
// contracts: 2,447,064 bytes with pinned Bun 1.4.2. The same sources with Bun
// 1.3.8 are 10,758 bytes larger. Retain the individual bundle limits below
// and less than 1% aggregate headroom for this measured feature baseline.
// Spec 012 adds 53,388 bytes over the same-toolchain baseline (2,645,316 → 2,698,704).
// Account only for the bundled CLI, IPC and lazy deploy/tray delta; the prior overage remains visible.
// v0.2.1 measures 3,079,752 JS bytes including the on-demand screen validator.
const nativeHelperBudgets = new Map([
  ["dock-drag.exe", { platform: "win32", maximum: 1_850_000 }],
  ["file-open.exe", { platform: "win32", maximum: 2_050_000 }],
  ["screen-input", { platform: "darwin", maximum: 520_000 }],
  ["screenbot-keys", { platform: "darwin", maximum: 450_000 }],
]);
const nativeHelpers = result.electron.files.filter((file) => nativeHelperBudgets.has(file.path));
atMost(
  "Electron runtime bytes excluding native helpers",
  result.electron.bytes - nativeHelpers.reduce((total, file) => total + file.bytes, 0),
  3_100_000
);
const electronFileBudget = (path: string, maximum: number) => {
  const file = result.electron.files.find((candidate) => candidate.path === path);
  if (!file) failures.push(`Electron runtime file is missing: ${path}`);
  else atMost(`Electron ${path} bytes`, file.bytes, maximum);
};
for (const [path, { platform, maximum }] of nativeHelperBudgets) {
  if (nativeHelpers.some((file) => file.path === path) ||
      (requirePackage && result.package.platform === platform)) {
    electronFileBudget(path, maximum);
  }
}
// v0.1.3 adds macOS local-network permission check and IPC handlers: 182,431 bytes measured.
// v0.2.2 adds hardware-fingerprint machineId derivation and loopback bridge port probing: 220,382 bytes measured.
electronFileBudget("main.js", 225_000);
const screenChunks = result.electron.files.filter(file => /^chunks\/host-screen(?:-[^.]+)?\.js$/.test(file.path));
if (screenChunks.length !== 1) failures.push("Expected exactly one lazy screen validator chunk");
else atMost("Electron screen validator chunk bytes", screenChunks[0]!.bytes, 520_000);
const updaterChunks = result.electron.files.filter(file => /^chunks\/main(?:-[^.]+)?\.js$/.test(file.path));
if (updaterChunks.length !== 1) failures.push("Expected exactly one Electron updater chunk");
else atMost("Electron updater chunk bytes", updaterChunks[0]!.bytes, 600_000);
// Spec 012 adds 395 bytes for the deploy, local service and preferences bridges (10,405 → 10,800).
electronFileBudget("preload.cjs", 12_500);
// AwaitShell adds the bounded RE2 engine and durable job/environment receipts.
// Measured unminified utility: 280,140 bytes; retain the total Electron ceiling.
electronFileBudget("host-utility.js", 285_000);
electronFileBudget("outcomego-cli.js", 1_600_000);
if (result.renderer.violations.sourceMaps.length > 0) {
  failures.push(
    `renderer source maps: ${result.renderer.violations.sourceMaps.slice(0, 5).join(", ")}`
  );
}
if (result.renderer.violations.wasm.length > 0) {
  failures.push(`renderer WASM: ${result.renderer.violations.wasm.slice(0, 5).join(", ")}`);
}

const lazyBudgets: Record<string, number> = {
  // v0.1.9 adds Web hosted mode, browser Notification integration, and upcoming schedule merge: 803,229 bytes measured.
  workspace: 860_000,
  workspaceApi: 100,
  botAvatar: 100,
  botMemory: 32_000,
  identityHistory: 15_000,
  richMessage: 94_000,
  threadTray: 10_000,
  outcomeWorkspace: 196_000,
  outcomeDetail: 152_000,
  outcomeAsset: 31_000,
  outcomeRouteView: 175_000,
  outcomeChatCard: 185_000,
  chatGoals: 185_000,
  // Adding safari16.4 to build.target emits ~1.35 KB of Safari CSS lowering/prefixes in outcome-ui.css: 72,565 bytes measured.
  outcomeExecutionCard: 76_000,
  outcomeExecutionToolRow: 8_000,
  pluginAgentBadge: 50_000,
  groupTasksBottomSheet: 12_300,
  workThreadNavigation: 10_000,
  attachmentStage: 38_000,
  // v0.1.8 adds CalDAV sync account management in Settings -> Goals: 79,306 bytes measured.
  settingsGoals: 84_000,
  // The goal page's animated posters for every role: their words, pictures and the shared carousel
  // and setup styles (138,470 bytes measured). Loads only while the guide is open on the Dashboard.
  goalShowcase: 145_000,
  // The card pointing at Outcome and Go (5,587 bytes measured). Loads only until a client has seen it.
  outcomeGoGuide: 7_000,
  goIntake: 9_000,
  outcomeCalendar: 137_000,
  outcomeCalendarFilters: 12_000,
  // v0.1.8 adds the on-demand ICS calendar subscriptions dialog: 19,371 bytes measured.
  outcomeCalendarSubscriptions: 24_000,
  // Document Library loads on demand when the Library tab is opened (152,435 bytes measured in v0.1.3).
  outcomeLibrary: 155_000,
  settingsKeyboard: 19_000,
  settingsBotDock: 11_000,
  settingsTimeZone: 16_000,
  vncViewer: 7_500,
  // Durable draft review loads only for its message type, including its journal.
  externalDraft: 40_000,
  imessageDraft: 30_000,
  largeCode: 600_000,
  // Sign-in recovery (Start again, session-mismatch guidance) and plugin setup
  // secrets for Bot processes bring the measured October closure to 51,380 bytes.
  // The Settings cleanup's shared Select (#187) adds about 21.6 KB to each plugin closure:
  // 73,336, 46,419, 40,512 and 36,231.
  // v0.1.0-beta.17 plugin localization includes the generated per-plugin translation catalog:
  // 168,381 and 139,625 bytes for detail and connection configuration respectively.
  // v0.1.0-beta.19 adds WeChat/DingTalk account linking and external messaging controls:
  // 191,235 and 150,801 bytes after the avoidable contracts-barrel and static messaging imports
  // were removed. Keep headroom for the account-linking UI while preserving the boundary.
  // v0.1.6 adds the CodexHost and SiYuan plugin translation catalogs and forms:
  // 214,523 and 179,946 bytes measured.
  // Spec 005.10 Home Assistant plugin translation catalog adds ~6.5 KB:
  // 221,296 and 186,429 bytes measured.
  // v0.1.9 adds clickable setup/doc links and dashboardUrl shortcut in plugin details: 228,505 and 192,199 bytes measured.
  // v0.2.0 adds 8 notification channel plugin catalogs and custom MCP JSON import: 264,996 and 203,842 bytes measured.
  pluginDetail: 275_000,
  dingtalkSetup: 10_000,
  pluginConnection: 212_000,
  pluginNotificationSettings: 40_000,
  // Beta.19's external account diagnostics and delivery settings are loaded only when a
  // connection declares messaging; the complete measured closure, including plugin controls,
  // is 37,962 bytes.
  externalMessagingSettings: 45_000,
  // The OutcomeGo package name adds a small amount to the package studio's generated closure:
  // 40,936 bytes on the beta.15 build.
  pluginStudio: 42_000,
  privateSkills: 37_000,
  settingsMicrophone: 14_000,
  basicMarkdown: 600_000,
  advancedRich: 600_000,
  cjk: 600_000,
  code: 800_000,
  math: 1_050_000,
  mermaid: 1_300_000,
  emojiPanel: 350_000,
  a2aExchange: 5_000,
  asyncTasks: 20_000,
  desktopDialogs: 25_000,
  groupForm: 25_000,
  // v0.2.0 adds cloud computer isolation and enterprise metadata controls in the inspector: 323,595 bytes measured.
  inspector: 335_000,
  // Bot Library is loaded from the inspector and keeps file previews behind their own boundary.
  channelLibrary: 10_000,
  avatarPicker: 20_000,
  botScreen: 20_000,
  vncProtocol: 280_000,
  fileAttachment: 28_000,
  pdfPreview: 1_500_000,
  docxPreview: 550_000,
  spreadsheetPreview: 550_000,
  routineSummary: 40_000,
  // Thinking-orb loading indicators, fetched on first use so startup stays lean.
  loadingOrb: 28_000,
  // Main's compact voice glow and recording bar measure 59,665 bytes; still lazy.
  // v0.0.13 glow smoothing and transition state add 4,479 bytes: 64,144 total.
  voiceMemo: 68_000,
  routineEditor: 100_000,
  newBot: 20_000,
  // The first-run wizard with its shared layout, step pictures, provider marks, and
  // robot artwork. Loads only until setup finishes. Measured October closure: 76,968;
  // 81,925 after the QA fixes (retryable sign-ins, saves and bot creation, submit guards,
  // focus and alerts, the narrow-window avatar, "Copied" feedback); 99,904 with motion
  // (~14 KB of view-transition, step-picture and celebration CSS shared with sign-in,
  // the layout's transition helpers, and react-dom's flushSync); 103,828 with the motion
  // review (kept pictures, the gliding terminal highlight, the signed-in browser card,
  // cross-fading titles, and the server check's opening state for the first-run frame);
  // 127,494 with the cinematic pass: ~13 KB of CSS (spring easings, the living stage, depth
  // and parallax in screen changes, the robots' landing, the "It works!" sweep and burst,
  // and the first bot's landing in the app), ~8.7 KB of official ChatGPT and Claude app
  // icons (two 128 px WebP, inlined), and ~2 KB more of official provider marks;
  // 142,817 with the server check's live topology (~8.5 KB of component and CSS), the
  // searchable model picker for OpenRouter's catalog (~5 KB), and the OpenRouter card;
  // 146,262 with the chaos fixes (the saved model's Try again, fresh server checks with an
  // unreachable state, "still waiting" notes, and the other-device bot); 150,671 with the
  // sign-in-or-key step for ChatGPT and Claude, checked keys, and the model select (a
  // select-style trigger with a filtered list, also on "You're already connected");
  // 152,506 with the web search step (a recommended provider, its key and a real check);
  // 153,026 with the Settings cleanup. Beta.15 adds the shared provider icon catalog,
  // network exit controls, routine webhook copy, and the expanded provider picker assets:
  // 233,492 bytes measured. Keep the setup flow lazy with modest headroom.
  onboarding: 322_000,
  // Welcome, server address, and sign-in; loads only while signed out. Measured
  // October closure: 40,306; 44,595 after the QA fixes (cancellable connects, address
  // checks, and the shared layout's guards and styles); 61,766 with the setup screens'
  // shared motion CSS and transition helpers (see onboarding); 65,416 with the motion
  // review's shared layout and CSS; 66,735 with the cinematic pass's shared CSS (its own
  // pictures, the topology and the model picker live apart, with the setup screens);
  // 69,096 with the web search stage's shared tint and five-step progress.
  // v0.2.0 redesigns server selection with personal/enterprise segmented cards and space logos: 103,685 bytes measured.
  signIn: 110_000,
  // Spec 012: deploy form and progress share the setup layout; the local settings stay separate.
  // v0.1.6 adds the Windows fixed-partition picker and live disk measurements: 146,141 measured.
  localDeploy: 150_000,
  // The posters beside a running deployment: pictures, their CSS and their translations, with the
  // real app and model icons inlined (117,818 bytes measured, with the team's portraits and the
  // computer's desktop). Loads only once a deployment starts.
  localDeployShowcase: 123_000,
  settingsServerLocation: 67_000,
  // 40,608 with Messages (#165); 62,814 with the shared Select (#187). Beta.19's
  // external messaging boundary changes the shared plugin graph to 167,241 bytes.
  // v0.1.6 plugin Agent icons and the new plugin catalogs measure 178,407 bytes.
  // Spec 005.10 Home Assistant plugin translation catalog brings it to 184,861 bytes measured.
  // v0.1.9 adds clickable links and dashboardUrl shortcut in plugin settings: 190,577 bytes measured.
  // v0.2.0 adds custom MCP JSON batch import and 8 notification channel plugin catalogs: 202,448 bytes measured.
  pluginSettings: 210_000,
  pluginThisMac: 6_000,
  pluginSettingsDetail: 30_000,
  pluginManagement: 40_000,
  skillImport: 100_000,
  search: 100_000,
  groupAvatarEditor: 10_000,
  imageGenerationActivity: 5_000,
  // Model and Voice notes navigation with the shared Radix chunks: 42,789 bytes;
  // 46,297 with the Timezone page.
  // v0.1.9 adds Web hosted settings gating and browser notification permission controls: 54,130 bytes measured.
  settingsInitial: 58_000,
  // The Voice notes entry and microphone icon bring the settings shell to 10,728;
  // 11,132 with the Messages entry and the Settings cleanup.
  // Shared SettingsLink navigation (#199/#201) brings the closure to 11,557.
  // v0.0.13 shared control styles: 13,550, without the ~21 KB Select dependency.
  settingsShell: 19_000,
  settingsAbout: 70_000,
  // v0.2.0 integrates realtime voice, voice-message transcription, Gemini Live Voice, local voice models, and WAV preview playback: 778,645 and 265,238 bytes measured.
  settingsRealtimeVoice: 795_000,
  voiceSelect: 275_000,
  // Main already measures 33,930 with auto-review rules; 37,276 with Timezone.
  // v0.1.9 adds browser notification permission controls: 41,239 bytes measured.
  settingsGeneral: 45_000,
  // v0.2.0 introduces dedicated multi-cloud computer management cards and per-machine advanced settings: 38,602 bytes measured.
  settingsCloudComputers: 45_000,
  settingsComputer: 31_000,
  // Dedicated network priority controls, including their on-demand stylesheet.
  settingsNetwork: 25_000,
  // Provider sign-in, model selection and testing now load only on Settings → Model.
  // Includes onboarding's shared searchable picker and compact popover (53,386 bytes).
  // v0.0.13 styled controls and dropdown wrapper: 56,267 bytes.
  // v0.1.8 adds Google AI Ultra subscription controls and Pi Agent attribution: 156,289 bytes measured.
  // v0.2.0 adds personal space model usage summary card and four-dimensional detail modal: 181,461 bytes measured.
  settingsModel: 190_000,
  settingsImageGeneration: 47_000,
  // Activity and Remote access stay in Server; measured 10,389 after extraction.
  // Connected version/update navigation and the moved machine controls (#201/#211)
  // measure 17,312. Browser network settings retain their separate lazy boundary.
  // v0.0.13 shared control styles: 18,849 bytes; network and Select remain lazy.
  // The cloud computer firewall policy dialog is part of this measured lazy closure:
  // 32,667 bytes on the beta.18 candidate. Beta.19's narrow contracts import measures
  // 35,608 bytes; v0.1.3 plugin webhook base URL settings measure 41,678 bytes.
  settingsServer: 44_000,
  // v0.2.0 adds lazy enterprise collaboration hub and template center routes: 33,457 and 19,095 bytes measured.
  enterpriseCollabHub: 40_000,
  // v0.2.2 expands lazy enterprise template center with whitelist gating, skill selection, knowledge packages, and enterprise skill install/uninstall: 44,946 bytes measured.
  enterpriseTemplateCenter: 50_000,
  liveVoice: 800_000,
  // Search and Fetch pages with inlined 40 px WebP logos (~10 KB of the total).
  // Beta.15 adds the shared provider icon catalog, provider status controls, and
  // localized provider actions: 110,765 bytes measured. Keep this page lazy.
  settingsProviders: 115_000,
  // Shares lucide's triangle-alert chunk with Providers. The signed-out
  // compatibility guard brings the measured October release closure to 10,250 bytes.
  // Unified server updates with stages, idle confirmation and restart recovery
  // (#201) measure 17,768; this UI remains lazy.
  // v0.0.13 compact shared buttons/styles: 18,677 bytes.
  // November 10 update-message localization adds the server and desktop status catalog:
  // 27,699 bytes measured in the lazy closure. Keep this page lazy with modest headroom.
  settingsUpdates: 36_000,
  releaseNotesMarkdown: 485_000,
  // ScreenBot's signed-in bridge is loaded after authentication and measures 3,414 bytes.
  screenbotBridge: 5_000,
  // The full provider preset catalog is loaded only when the Add provider dialog opens.
  addProviderDialog: 650_000,
};
if (!result.renderer.lazyClosures) {
  failures.push("Vite manifest/lazy closures were not found; run a current desktop build");
} else {
  for (const [name, maximum] of Object.entries(lazyBudgets)) {
    const closure = result.renderer.lazyClosures[name];
    if (!closure) failures.push(`${name} lazy boundary was not found in the Vite manifest`);
    else {
      atMost(`${name} static lazy closure bytes`, closure.bytes, maximum);
      if (!closure.isDynamicEntry) {
        failures.push(
          `${name} is not a dynamic manifest entry: ${closure.nonDynamicSources.join(", ")}`
        );
      }
    }
  }
}
if (!result.renderer.lazyBoundaryAudit) {
  failures.push("Vite dynamic-boundary coverage audit was not found");
} else if (result.renderer.lazyBoundaryAudit.uncoveredDynamicSources.length > 0) {
  failures.push(
    `unbudgeted renderer dynamic entries: ${result.renderer.lazyBoundaryAudit.uncoveredDynamicSources.join(", ")}`
  );
}
if ((result.renderer.lazyBoundaryAudit?.shikiThemeEntries ?? 0) > 0) {
  failures.push(
    `Shiki theme registry entries: ${result.renderer.lazyBoundaryAudit?.shikiThemeEntries}`
  );
}
const nestedDynamicBudgets = {
  // The worker audit includes every transitive embedded grammar (Twig: 2.148 MB).
  shikiLanguages: { entries: 250, largest: 2_160_000, total: 8_000_000 },
  mermaidDiagrams: { entries: 50, largest: 2_100_000, total: 3_500_000 },
} as const;
for (const [name, maximum] of Object.entries(nestedDynamicBudgets)) {
  const group =
    result.renderer.lazyBoundaryAudit?.nestedDynamicGroups[
      name as keyof typeof nestedDynamicBudgets
    ];
  if (!group) {
    failures.push(`${name} nested dynamic payload audit was not found`);
    continue;
  }
  if (group.entries === 0) failures.push(`${name} has no demand-loaded entries`);
  atMost(`${name} nested dynamic entries`, group.entries, maximum.entries);
  atMost(`${name} total unique bytes`, group.bytes, maximum.total);
  if (!group.largest) failures.push(`${name} largest nested payload was not measured`);
  else atMost(`${name} largest static closure bytes`, group.largest.bytes, maximum.largest);
  if (group.missingEntries.length > 0) {
    failures.push(
      `${name} missing manifest entries: ${group.missingEntries.slice(0, 5).join(", ")}`
    );
  }
  if (group.startupEntries.length > 0) {
    failures.push(`${name} leaked into startup: ${group.startupEntries.slice(0, 5).join(", ")}`);
  }
}

if (requirePackage && result.package.asarBytes !== null && result.package.asar) {
  atMost("ASAR bytes", result.package.asarBytes, 25 * 1024 * 1024);
  atMost("ASAR header bytes", result.package.asar.headerBytes, 256 * 1024);
  atMost("ASAR files", result.package.asar.files, 1_000);
  for (const [kind, paths] of Object.entries(result.package.asar.violations)) {
    if (paths.length > 0) failures.push(`${kind}: ${paths.slice(0, 5).join(", ")}`);
  }
}
if (requirePackage) {
  const artifactBudgets = {
    appImage: 160 * 1024 * 1024,
    dmg: 135 * 1024 * 1024,
    nsis: 160 * 1024 * 1024,
    zip: 130 * 1024 * 1024,
  } as const;
  for (const artifact of result.package.releaseArtifacts) {
    if (artifact.kind === "asar") continue;
    atMost(
      `${artifact.kind} artifact ${artifact.path}`,
      artifact.bytes,
      artifactBudgets[artifact.kind]
    );
  }
}

if (requirePackage) {
  if (result.package.asarCandidates.length !== 1) {
    failures.push(
      `exactly one packaged app.asar is required; found ${result.package.asarCandidates.length}`
    );
  }
  if (result.package.asarBytes === null || !result.package.asar) {
    failures.push("release app.asar is required");
  }
  for (const kind of expectedReleaseArtifactKinds(result.package.platform)) {
    if (!result.package.releaseArtifacts.some((artifact) => artifact.kind === kind)) {
      failures.push(`${kind} release artifact is required on ${result.package.platform}`);
    }
  }
  if (
    result.package.platform === "darwin" &&
    result.package.releaseArtifacts.some((artifact) => artifact.kind === "zip") &&
    !result.package.zipAsarVerification?.verified
  ) {
    failures.push(
      `ZIP embedded app.asar was not verified: ${result.package.zipAsarVerification?.error ?? "verification unavailable"}`
    );
  }
  if (
    result.package.asarMtimeMs !== null &&
    result.package.asarMtimeMs < result.package.newestBuildMtimeMs
  ) {
    failures.push("release app.asar predates the current desktop build");
  }
  if (result.package.asarMtimeMs !== null) {
    for (const artifact of result.package.releaseArtifacts) {
      if (artifact.kind !== "asar" && artifact.mtimeMs < result.package.asarMtimeMs) {
        failures.push(`${artifact.path} predates app.asar`);
      }
    }
  }
  const comparison = result.package.asar?.buildComparison;
  if (comparison) {
    if (comparison.matched !== comparison.expected) {
      failures.push(
        `packaged build content: ${comparison.matched}/${comparison.expected} current files match`
      );
    }
    if (comparison.missing.length > 0) {
      failures.push(`package missing: ${comparison.missing.slice(0, 5).join(", ")}`);
    }
    if (comparison.changed.length > 0) {
      failures.push(`package changed: ${comparison.changed.slice(0, 5).join(", ")}`);
    }
    if (comparison.unexpected.length > 0) {
      failures.push(`stale package files: ${comparison.unexpected.slice(0, 5).join(", ")}`);
    }
  }
}

if (failures.length > 0) {
  console.error(
    `Desktop performance budgets failed:\n${failures.map((item) => `- ${item}`).join("\n")}`
  );
  process.exit(1);
}
console.log(
  `Desktop performance budgets pass (entry ${entry?.bytes ?? "n/a"} B, startup ${result.renderer.startup.bytes} B, renderer ${result.renderer.bytes} B, ASAR ${requirePackage ? `${result.package.asarBytes ?? "missing"} B` : "not checked; use the release gate"}).`
);
