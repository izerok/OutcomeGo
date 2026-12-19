import { TailscaleManager } from "./tailscale-manager";
import type { DesktopBrowserNetwork } from "./browser-network";
import { KeyboardShortcutStore } from "./keyboard-shortcuts";
import { FN_KEY } from "../renderer/lib/keyboard-shortcuts";
import { randomBytes } from "node:crypto";
import { resolveDesktopMachineIdentity } from "./host/machine-identity";
import { DesktopMachineEnrollment } from "./host/machine-enrollment";
import { MessagesAccess } from "./host/messages-access";
import { nativeCommand } from "./host/native-command";
import { existsSync } from "node:fs";
import { mkdtemp, open, readFile, rename, rm, unlink } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { extname, join } from "node:path";
import { compareOutcomeGoVersions } from "@outcomego/contracts/version-compatibility";
import { safeErrorMessage } from "@outcomego/product-core/redaction";
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  Notification,
  nativeImage,
  nativeTheme,
  net,
  protocol,
  powerMonitor,
  session,
  shell,
  systemPreferences,
} from "electron";
import type { AppUpdater } from "electron-updater";
import { withBotDockToggle, applicationMenuTemplate, type ApplicationMenuLocale } from "./application-menu";
import { DesktopScreenBot } from "./screenbot";
import { ScreenBotShortcutController, requestInputMonitoring } from "./screenbot-shortcut";
import { desktopSignIn, desktopSignOut, desktopTestServerConnection,
  desktopVerifyBootstrap,
} from "./auth-client";
import {
  LOCAL_NETWORK_SETTINGS_URL,
  requestLocalNetworkAccess,
} from "./local-network-permission";
import { createOutcomeGoClient } from "@outcomego/client-core";
import { DesktopPluginOAuth } from "./plugin-oauth";
import { ProviderSignInCallback } from "./provider-sign-in";
import { parseEnterpriseInviteUrl } from "@outcomego/contracts/app-deep-links";
import {
  DEFAULT_PERSONAL_PARTITION,
  DesktopAuthTokenStore,
  normalizePartitionHash,
  normalizeSavedServerBaseUrl,
  type AuthTokenPartitionMeta,
  type SavedServerMeta,
} from "./auth-token-store";
import { resolveControlToken } from "./control-token";
import {
  MAX_IMAGE_SAVE_BYTES,
  writeBytesFully,
  writeDataUrlToFileAtomically,
} from "./data-url-file";
import {
  discardDeliveryFiles,
  readDeliveryFile,
  stageDeliveryFile,
  sweepIncompleteDeliveryStages,
} from "./delivery-file-stage";
import { DurableSendJournalStore } from "./durable-send-journal-store";
import { startHostBridge } from "./host/bridge";
import { HostCapabilities } from "./host/capabilities";
import { ElectronScreenConfirmWindow } from "./host/screen/confirm-window";
import { ScreenController } from "./host/screen/controller";
import { ElectronScreenBackend } from "./host/screen/electron-capture";
import {
  DesktopScreenStreamClient,
  handleScreenEnrollmentConnectionChange,
  HostScreenFrameStream,
} from "./host/screen/frame-stream";
import { ElectronScreenControlOverlay } from "./host/screen/overlay";
import {
  resolveDevTargetApp,
  ScreenPermissionsCoordinator,
} from "./host/screen/permissions";
import { normalizeHighRiskRuleConfig } from "./host/screen/risk-guard";
import { NativeActionReceipts } from "./host/action-receipts";
import { isAddressInUseError } from "./host/bridge-listener";
import { HostJobManager } from "./host/job-manager";
import {
  compactNotificationId,
  DesktopNotificationManager,
  type DesktopNotificationSnapshot,
  outcomeNotificationGroupId,
  outcomeNotificationId,
  parseNotificationChannels,
  parseNotificationTarget,
  DesktopOutcomeNotificationManager,
  parseOutcomeNotifications,
  parseNotificationReadState,
} from "./notifications";
import { showNativeNotification } from "./native-notification";
import { parseDesktopOutcomeLink, type DesktopOutcomeTarget } from "../renderer/lib/outcome-target";
import {
  createComputerSettingsStore,
  type ComputerSettings,
  type ComputerSettingsStore,
} from "./computer-settings";
import { canManageLocalInstallation, resolveInstallDirectory, readManagedInstallation } from "./local-installation";
import { registerLocalDeployIpc } from "./local-deploy-ipc";
import {
  applyLoginItemSettings,
  BackgroundPreferences,
  isAutostartHiddenLaunch,
  shouldHideWindow,
  shouldStopOnQuit,
  supportsTray,
} from "./background-preferences";
import { detectSystemProxy } from "./system-proxy";
import { bindWindowActivity, windowIsActive, windowIsVisible } from "./window-activity";
import {
  classifyDesktopUpdateError,
  type DesktopUpdateSnapshot,
  type DesktopReleaseNotes,
  hasDesktopUpdateFeed,
  parseDesktopReleaseManifest,
  parseDesktopReleaseNotes,
  releaseTagForVersion,
} from "./update-status";
import { pinOutcomeGoUserDataPath } from "./user-data-path";

// Keep the pre-branding directory so auth, machine identity, settings, and durable journals survive the rename.
pinOutcomeGoUserDataPath(app);

let mainWindow: BrowserWindow | null = null;
const isMainWindowVisible = () => Boolean(mainWindow && windowIsVisible(mainWindow));
ipcMain.handle("outcomego:window-visibility", (event) => {
  if (!mainWindow || event.sender !== mainWindow.webContents)
    throw new Error("Window is unavailable");
  return isMainWindowVisible();
});
ipcMain.handle("outcomego:window-activity", (event) => {
  if (!mainWindow || event.sender !== mainWindow.webContents)
    throw new Error("Window is unavailable");
  return windowIsActive(mainWindow);
});
let authTokenStore: DesktopAuthTokenStore | null = null;
let computerSettings: ComputerSettingsStore | null = null;
let desktopNotifications: DesktopNotificationManager | null = null;
let outcomeNotifications: DesktopOutcomeNotificationManager | null = null;
let pendingOutcomeTarget: DesktopOutcomeTarget | null = null;
let pendingDeepLinkUrl: string | null = null;
const deliverDeepLink = (url: string) => {
  if (mainWindow && !mainWindow.webContents.isDestroyed() && !mainWindow.webContents.isLoading()) {
    mainWindow.webContents.send("outcomego:deep-link", url);
    return;
  }
  pendingDeepLinkUrl = url;
};
const handleExternalProtocolUrl = (raw: string): boolean => {
  const target = parseDesktopOutcomeLink(raw);
  if (target) {
    queueOutcomeTarget(target);
    return true;
  }
  if (parseEnterpriseInviteUrl(raw)?.source === "deep_link") {
    deliverDeepLink(raw);
    return true;
  }
  return false;
};
const queueOutcomeTarget = (target: DesktopOutcomeTarget) => {
  pendingOutcomeTarget = target;
  mainWindow?.webContents.send("outcomego:outcomes:target-available");
};
ipcMain.handle("outcomego:outcomes:take-pending", event => {
  if (!mainWindow || event.sender !== mainWindow.webContents) return null;
  const target = pendingOutcomeTarget; pendingOutcomeTarget = null; return target;
});
ipcMain.handle("outcomego:deep-link:take-pending", (event) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) return null;
  const url = pendingDeepLinkUrl;
  pendingDeepLinkUrl = null;
  return url;
});
ipcMain.on("outcomego:outcomes:notifications", (event, value: unknown) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) return;
  const parsed = parseOutcomeNotifications(value);
  if (parsed) outcomeNotifications?.sync(parsed);
});
let durableSendJournals: DurableSendJournalStore | null = null;
const activeNotifications = new Set<Notification>();
const activityNotifications = new Map<string, Notification>();
let isQuitting = false;
let backgroundPreferences: BackgroundPreferences | undefined;
let backgroundTray: ReturnType<typeof import("./tray").createTray> | undefined;
let showBackgroundNotice: (() => void) | undefined;
let hasStartedQuit = false;
let explicitQuit = false;
const quitFromMenu = () => { explicitQuit = true; app.quit(); };
const localMachine = { machineId: "", label: hostname(), hardwareFingerprint: null as string | null };
let machineEnrollment: DesktopMachineEnrollment | null = null;
let browserNetwork: DesktopBrowserNetwork | null = null;
let applicationMenuLocale: ApplicationMenuLocale = "en-US";
// Messages is macOS-only: other platforms report no Messages support at all.
const messagesAccess =
  process.platform === "darwin"
    ? new MessagesAccess(undefined, undefined, [
        ...new Set(
          [process.env.__CFBundleIdentifier, "dev.outcomego.desktop"].filter(
            (id): id is string => !!id
          )
        ),
      ])
    : null;
// Screen control is macOS-only in Phase 1. The native helper runs from app.asar.unpacked when packaged.
const screenInputHelperPath =
  process.platform === "darwin"
    ? join(
        import.meta.dirname.replace(/app\.asar(?=[\\/]|$)/, "app.asar.unpacked"),
        "screen-input"
      )
    : null;
const screenBackend =
  process.platform === "darwin"
    ? new ElectronScreenBackend({ helperPath: screenInputHelperPath })
    : null;
const screenPermissionsCoordinator = screenBackend
  ? new ScreenPermissionsCoordinator({
      readPermissions: () => screenBackend.permissions(),
      requestScreenRecording: () => screenBackend.requestScreenRecording(),
      requestAccessibilityPrompt: () => systemPreferences.isTrustedAccessibilityClient(true),
      openExternal: (url) => shell.openExternal(url),
      reportEnrollment: async () => {
        await machineEnrollment?.report();
      },
      devTargetApp: resolveDevTargetApp(app.isPackaged, process.execPath),
    })
  : null;
let screenControlOverlay: ElectronScreenControlOverlay | null = null;
let screenControlConfirmWindow: ElectronScreenConfirmWindow | null = null;
let screenStreamClient: DesktopScreenStreamClient | null = null;
let screenFrameStream: HostScreenFrameStream | null = null;
let screenController: ScreenController | null = null;
let enrollmentServerUrl: string | null = null;
let enrollmentPartitionKey: string | null = null;
const windowBackground = () => (nativeTheme.shouldUseDarkColors ? "#080808" : "#fbfbfb");
const releasePage = "https://github.com/jingyi0605/OutcomeGo/releases/latest";
const releaseApiBase = "https://api.github.com/repos/jingyi0605/OutcomeGo/releases";
// Builds without an update feed check the latest release and link to its download instead.
const desktopSelfUpdates = app.isPackaged && hasDesktopUpdateFeed(process.resourcesPath);

protocol.registerSchemesAsPrivileged([
  {
    scheme: "outcomego-staged",
    privileges: { standard: true, secure: true, supportFetchAPI: true },
  },
]);

let desktopUpdateSnapshot: DesktopUpdateSnapshot = {
  currentVersion: app.getVersion(),
  latestVersion: null,
  downloadUrl: releasePage,
  status: "idle",
  progress: null,
  message: null,
  failureKind: null,
  track: "stable",
};

let desktopUpdaterConfigured = false;
let desktopUpdaterPromise: Promise<AppUpdater> | null = null;
let desktopUpdateTimer: ReturnType<typeof setInterval> | null = null;
const publishDesktopUpdate = (next: Partial<DesktopUpdateSnapshot>) => {
  desktopUpdateSnapshot = { ...desktopUpdateSnapshot, ...next };
  mainWindow?.webContents.send("outcomego:desktop-update-progress", desktopUpdateSnapshot);
};

const loadDesktopUpdater = () => {
  desktopUpdaterPromise ??= import("electron-updater").then((module) => module.autoUpdater);
  return desktopUpdaterPromise;
};

const configureDesktopUpdater = async (): Promise<AppUpdater | null> => {
  if (!desktopSelfUpdates) return null;
  const autoUpdater = await loadDesktopUpdater();
  if (desktopUpdaterConfigured) return autoUpdater;
  desktopUpdaterConfigured = true;
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.disableWebInstaller = true;
  autoUpdater.on("checking-for-update", () =>
    publishDesktopUpdate({ status: "checking", progress: null, message: null, failureKind: null })
  );
  autoUpdater.on("update-available", (info) =>
    publishDesktopUpdate({
      status: "available",
      latestVersion: info.version,
      progress: null,
      message: null,
      failureKind: null,
    })
  );
  autoUpdater.on("update-not-available", (info) =>
    publishDesktopUpdate({
      status: "up-to-date",
      latestVersion: info.version,
      progress: null,
      message: "You’re up to date",
      failureKind: null,
    })
  );
  autoUpdater.on("download-progress", (progress) =>
    publishDesktopUpdate({
      status: "downloading",
      progress: Math.max(0, Math.min(100, progress.percent)),
      message: `Downloading ${Math.round(progress.percent)}%`,
      failureKind: null,
    })
  );
  autoUpdater.on("update-downloaded", (info) =>
    publishDesktopUpdate({
      status: "downloaded",
      latestVersion: info.version,
      progress: 100,
      message: "Restart OutcomeGo to finish installing the update",
      failureKind: null,
    })
  );
  autoUpdater.on("error", (error) => {
    const failure = classifyDesktopUpdateError(error, desktopUpdateSnapshot.status);
    publishDesktopUpdate({ status: "error", progress: null, ...failure });
  });
  return autoUpdater;
};

const scheduleDesktopUpdateChecks = () => {
  if (!app.isPackaged || desktopUpdateTimer) return;
  const check = () => {
    if (
      ["checking", "downloading", "downloaded", "installing"].includes(desktopUpdateSnapshot.status)
    ) {
      return;
    }
    void checkForDesktopUpdate().catch((error) =>
      console.warn("Automatic desktop update check failed", safeErrorMessage(error))
    );
  };
  const initial = setTimeout(check, 15_000);
  initial.unref?.();
  desktopUpdateTimer = setInterval(check, 6 * 60 * 60_000);
  desktopUpdateTimer.unref?.();
};

const bundledCliPath = app.isPackaged
  ? join(app.getAppPath(), "dist-electron", "outcomego-cli.js")
  : join(import.meta.dirname, "outcomego-cli.js");
const tailscaleManager = new TailscaleManager({
  cliPath: bundledCliPath,
  executablePath: process.execPath,
});
let localServices: ReturnType<typeof loadLocalServices> | undefined;
const loadLocalServices = async () => {
  const { LocalDeployManager, localServiceArguments } = await import("./local-deploy");
  return { manager: new LocalDeployManager({ directory: () => resolveInstallDirectory(), version: app.getVersion(), executablePath: process.execPath, bundledCli: bundledCliPath }), localServiceArguments };
};
const getLocalServices = () => localServices ??= loadLocalServices();
const getBackgroundPreferences = () => backgroundPreferences ??= new BackgroundPreferences(join(app.getPath("userData"), "background-preferences.json"));

const checkForDesktopUpdate = async (): Promise<DesktopUpdateSnapshot> => {
  publishDesktopUpdate({
    status: "checking",
    progress: null,
    message: null,
    failureKind: null,
  });
  const allowPrerelease = (await computerSettings?.read())?.updateChannel === "beta";
  try {
    if (desktopSelfUpdates) {
      const autoUpdater = await configureDesktopUpdater();
      if (!autoUpdater) throw new Error("The desktop update service is unavailable");
      autoUpdater.allowPrerelease = allowPrerelease;
      const result = await autoUpdater.checkForUpdates();
      if (!result) throw new Error("The desktop update service did not return a result");
      desktopUpdateSnapshot = {
        ...desktopUpdateSnapshot,
        latestVersion: result.updateInfo.version,
        status: result.isUpdateAvailable ? "available" : "up-to-date",
        message: result.isUpdateAvailable ? null : "You’re up to date",
        failureKind: null,
        track: allowPrerelease ? "beta" : "stable",
      };
      return desktopUpdateSnapshot;
    }
    // Non-feed (directory) builds: query GitHub API and respect channel.
    const baseUrl = process.env.OUTCOMEGO_UPDATE_MANIFEST_URL;
    const manifestUrl = baseUrl ?? (
      allowPrerelease
        ? "https://api.github.com/repos/jingyi0605/OutcomeGo/releases?per_page=10"
        : "https://api.github.com/repos/jingyi0605/OutcomeGo/releases/latest"
    );
    const response = await net.fetch(manifestUrl, {
      headers: { accept: "application/vnd.github+json", "user-agent": "OutcomeGo-Desktop" },
    });
    if (response.status === 404) {
      desktopUpdateSnapshot = {
        ...desktopUpdateSnapshot,
        latestVersion: null,
        status: "up-to-date",
        progress: null,
        message: "No published desktop release is available yet.",
        failureKind: null,
      };
      return desktopUpdateSnapshot;
    }
    if (!response.ok) throw new Error(`Update service returned ${response.status}`);
    const responseJson = await response.json();
    // The beta channel list endpoint returns an array; stable uses /releases/latest (object).
    const candidateManifest = Array.isArray(responseJson)
      ? (responseJson as unknown[]).find(
          (item) =>
            item &&
            typeof item === "object" &&
            !Array.isArray(item) &&
            (allowPrerelease || !(item as Record<string, unknown>).prerelease)
        ) ?? null
      : responseJson;
    const release = candidateManifest
      ? parseDesktopReleaseManifest(candidateManifest, releasePage)
      : null;
    const updateAvailable =
      release !== null && (compareOutcomeGoVersions(release.version, app.getVersion()) ?? 0) > 0;
    desktopUpdateSnapshot = {
      currentVersion: app.getVersion(),
      latestVersion: release?.version ?? null,
      downloadUrl: release?.downloadUrl ?? releasePage,
      status: updateAvailable ? "available" : "up-to-date",
      progress: null,
      message: updateAvailable
        ? `Desktop ${release!.version} is available. This copy can’t update itself, so download the new version to replace it.`
        : "You’re up to date",
      failureKind: null,
      track: allowPrerelease ? "beta" : "stable",
    };
  } catch (error) {
    const failure = classifyDesktopUpdateError(error, desktopUpdateSnapshot.status);
    desktopUpdateSnapshot = {
      ...desktopUpdateSnapshot,
      status: "error",
      progress: null,
      ...failure,
    };
  } finally {
    publishDesktopUpdate(desktopUpdateSnapshot);
  }
  return desktopUpdateSnapshot;
};

interface ImageContextMenuRequest {
  altText: string;
  sourceUrl: string;
  x: number;
  y: number;
  suggestedFilename?: string;
}

const imageExtensionFor = (sourceUrl: string) => {
  const mime = /^data:(image\/[^;,]+)/i.exec(sourceUrl)?.[1]?.toLowerCase();
  if (mime === "image/jpeg") return ".jpg";
  if (mime === "image/webp") return ".webp";
  if (mime === "image/gif") return ".gif";
  if (mime === "image/svg+xml") return ".svg";
  try {
    const extension = new URL(sourceUrl).pathname.match(/\.(png|jpe?g|webp|gif|svg)$/i)?.[0];
    if (extension) return extension.toLowerCase() === ".jpeg" ? ".jpg" : extension.toLowerCase();
  } catch {
    // Data URLs and malformed external URLs fall back to PNG.
  }
  return ".png";
};

const imageFilenameFor = (sourceUrl: string, altText: string) => {
  const candidate = altText || "image";
  const withoutControls = Array.from(candidate, (character) =>
    character.charCodeAt(0) < 32 ? "-" : character
  ).join("");
  const safe =
    withoutControls
      .replace(/[\\/:*?"<>|]/g, "-")
      .trim()
      .slice(0, 180) || "image";
  return /\.(png|jpe?g|webp|gif|svg)$/i.test(safe)
    ? safe
    : `${safe}${imageExtensionFor(sourceUrl)}`;
};

const saveRendererBlobTo = (window: BrowserWindow, sourceUrl: string, destination: string) =>
  new Promise<void>((resolve, reject) => {
    const session = window.webContents.session;
    const timeout = setTimeout(() => finish(new Error("Image download did not start")), 10_000);
    const finish = (error?: Error) => {
      clearTimeout(timeout);
      session.removeListener("will-download", onDownload);
      if (error) reject(error);
      else resolve();
    };
    const onDownload = (
      _event: Electron.Event,
      item: Electron.DownloadItem,
      webContents: Electron.WebContents
    ) => {
      if (webContents !== window.webContents || item.getURL() !== sourceUrl) return;
      item.setSavePath(destination);
      item.once("done", (_doneEvent, state) => {
        finish(state === "completed" ? undefined : new Error(`Image download ${state}`));
      });
    };
    session.on("will-download", onDownload);
    try {
      window.webContents.downloadURL(sourceUrl);
    } catch (error) {
      finish(error instanceof Error ? error : new Error(String(error)));
    }
  });

const saveImageTo = async (window: BrowserWindow, sourceUrl: string, destination: string) => {
  if (sourceUrl.startsWith("blob:")) {
    await saveRendererBlobTo(window, sourceUrl, destination);
    return;
  }
  if (sourceUrl.startsWith("data:")) {
    await writeDataUrlToFileAtomically(sourceUrl, destination, {
      maxBytes: MAX_IMAGE_SAVE_BYTES,
    });
    return;
  }
  const temporary = `${destination}.outcomego-${crypto.randomUUID()}.tmp`;
  const url = new URL(sourceUrl);
  const loopbackHttp =
    url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !loopbackHttp) throw new Error("Unsupported image URL");
  const response = await net.fetch(url.toString());
  if (!response.ok) throw new Error(`Image request failed (${response.status})`);
  if (!response.body) throw new Error("Image response was empty");
  const file = await open(temporary, "wx", 0o600);
  let bytesWritten = 0;
  try {
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      bytesWritten += chunk.byteLength;
      if (bytesWritten > MAX_IMAGE_SAVE_BYTES) throw new Error("Image exceeds 100 MiB");
      await writeBytesFully(file, chunk);
    }
    await file.close();
    await rename(temporary, destination);
  } catch (error) {
    await file.close().catch(() => undefined);
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
};

const showImageContextMenu = (window: BrowserWindow, request: ImageContextMenuRequest) => {
  const menu = Menu.buildFromTemplate([
    {
      label: "Copy image",
      click: () => window.webContents.copyImageAt(request.x, request.y),
    },
    {
      label: "Save image…",
      click: () => {
        void (async () => {
          const filename =
            request.suggestedFilename || imageFilenameFor(request.sourceUrl, request.altText);
          const result = await dialog.showSaveDialog(window, {
            defaultPath: join(app.getPath("downloads"), filename),
          });
          if (result.canceled || !result.filePath) return;
          try {
            await saveImageTo(window, request.sourceUrl, result.filePath);
          } catch (error) {
            await dialog.showMessageBox(window, {
              type: "error",
              title: "Couldn’t save image",
              message: "The image could not be saved.",
              detail: error instanceof Error ? error.message : String(error),
            });
          }
        })();
      },
    },
    {
      label: "Copy image address",
      click: () => clipboard.writeText(request.sourceUrl),
    },
  ]);
  menu.popup({ window });
};

ipcMain.handle("outcomego:files:download-all", async (event, value: unknown) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) {
    throw new Error("Downloads are unavailable");
  }
  const { downloadAllAssets } = await import("./open-asset");
  return downloadAllAssets(
    mainWindow,
    value,
    enrollmentServerUrl,
    async () => (await authTokenStore?.read())?.token
  );
});

const fileOpenHelper = join(import.meta.dirname.replace(/app\.asar(?=[\\/]|$)/, "app.asar.unpacked"), "file-open.exe");

ipcMain.handle("outcomego:files:applications", async (event, fileName: unknown) => {
  requireAuthSender(event);
  const { listAssetApplications } = await import("./open-asset");
  requireAuthSender(event);
  return listAssetApplications(fileName, fileOpenHelper);
});

ipcMain.handle("outcomego:files:open-with", async (event, value: unknown, selection: unknown) => {
  const window = requireAuthSender(event);
  const serverUrl = enrollmentServerUrl;
  const token = (await authTokenStore?.read())?.token;
  const sessionIsCurrent = async () => {
    const currentToken = (await authTokenStore?.read())?.token;
    requireAuthSender(event);
    return serverUrl === enrollmentServerUrl && token === currentToken;
  };

  const { openAssetWith, writeUniqueDownload } = await import("./open-asset");
  return openAssetWith(value, selection, window, serverUrl, fileOpenHelper, sessionIsCurrent,
    (directory, request) => writeUniqueDownload(directory, request.fileName, request.url, token));
});

const deliveryStageDirectory = (partitionHash?: string) => {
  const partition =
    normalizePartitionHash(partitionHash) ??
    authTokenStore?.getActivePartitionSync() ??
    DEFAULT_PERSONAL_PARTITION;
  return join(app.getPath("userData"), "durable-send-files", partition);
};
const requireDeliveryStageSender = (event: Electron.IpcMainInvokeEvent) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) {
    throw new Error("Delivery file staging is unavailable");
  }
};

ipcMain.handle("outcomego:files:stage-delivery", async (event, value: unknown) => {
  requireDeliveryStageSender(event);
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Delivery staging request is invalid");
  }
  const request = value as Record<string, unknown>;
  const bytes = request.bytes;
  if (
    typeof request.stagingId !== "string" ||
    !(bytes instanceof ArrayBuffer || ArrayBuffer.isView(bytes))
  ) {
    throw new Error("Delivery staging request is invalid");
  }
  await stageDeliveryFile(deliveryStageDirectory(), {
    stagingId: request.stagingId,
    bytes:
      bytes instanceof ArrayBuffer
        ? bytes
        : new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
  });
});

ipcMain.handle("outcomego:files:read-delivery-stage", async (event, stagingId: unknown) => {
  requireDeliveryStageSender(event);
  if (typeof stagingId !== "string") throw new Error("Delivery staging ID is invalid");
  return readDeliveryFile(deliveryStageDirectory(), stagingId);
});

ipcMain.handle("outcomego:files:discard-delivery-stages", async (event, stagingIds: unknown) => {
  requireDeliveryStageSender(event);
  if (
    !Array.isArray(stagingIds) ||
    stagingIds.length > 24 ||
    !stagingIds.every((value) => typeof value === "string")
  ) {
    throw new Error("Delivery staging IDs are invalid");
  }
  await discardDeliveryFiles(deliveryStageDirectory(), stagingIds);
});

const requireDurableSendJournals = (event: Electron.IpcMainInvokeEvent) => {
  requireDeliveryStageSender(event);
  durableSendJournals ??= new DurableSendJournalStore(
    join(app.getPath("userData"), "durable-send-journal")
  );
  return durableSendJournals;
};

ipcMain.handle("outcomego:delivery-journal:read", (event, scope: unknown) => {
  if (typeof scope !== "string") throw new Error("Delivery journal scope is invalid");
  return requireDurableSendJournals(event).read(scope);
});

ipcMain.handle("outcomego:delivery-journal:write", (event, value: unknown) => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Delivery journal write is invalid");
  }
  const request = value as Record<string, unknown>;
  if (typeof request.scope !== "string") throw new Error("Delivery journal scope is invalid");
  return requireDurableSendJournals(event).write(request.scope, request.journal);
});

ipcMain.handle("outcomego:updates:status", (event) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) {
    throw new Error("Update status is unavailable");
  }
  return desktopUpdateSnapshot;
});

const requireAuthTokenStore = (event: Electron.IpcMainInvokeEvent) => {
  if (
    !mainWindow ||
    event.sender !== mainWindow.webContents ||
    event.senderFrame !== mainWindow.webContents.mainFrame ||
    !authTokenStore
  ) {
    throw new Error("Secure authentication storage is unavailable");
  }
  return authTokenStore;
};

ipcMain.handle("outcomego:auth-token:read", (event, partitionHash?: unknown) => {
  const store = requireAuthTokenStore(event);
  return store.read(typeof partitionHash === "string" ? partitionHash : undefined);
});
ipcMain.handle(
  "outcomego:auth-token:write",
  (event, value: unknown, partitionHashOrMeta?: unknown, meta?: unknown) => {
    if (typeof value !== "string" || !value.trim() || value.length > 16 * 1024) {
      throw new Error("Authentication token is invalid");
    }
    const store = requireAuthTokenStore(event);
    // Two call shapes: (token, savedServerMeta) and
    // (token, partitionHash, partitionMeta). Meta that was sent but is
    // invalid must not degrade into an unattributed legacy token.
    const partitionHash =
      typeof partitionHashOrMeta === "string" ? partitionHashOrMeta : undefined;
    const rawMeta =
      partitionHashOrMeta && typeof partitionHashOrMeta === "object"
        ? partitionHashOrMeta
        : meta;
    const parsedSaved = savedServerMeta(rawMeta);
    const partitionMeta =
      rawMeta && typeof rawMeta === "object" && !Array.isArray(rawMeta)
        ? (rawMeta as AuthTokenPartitionMeta)
        : undefined;
    if (
      rawMeta !== undefined &&
      rawMeta !== null &&
      !parsedSaved &&
      !partitionHash &&
      !partitionMeta?.serverUrl
    ) {
      throw new Error("Saved server is invalid");
    }
    pluginOAuth.closeAll();
    const combined = { ...partitionMeta, ...parsedSaved } as
      | (SavedServerMeta & AuthTokenPartitionMeta)
      | undefined;
    return partitionHash
      ? store.write(value, partitionHash, combined)
      : store.write(value, combined);
  }
);
const retireAuthSideEffects = async () => {
  pluginOAuth.closeAll();
  providerSignIn.cancel();
  enrollmentServerUrl = null;
  enrollmentPartitionKey = null;
  backgroundTray?.refresh();
  await machineEnrollment?.stop();
};
ipcMain.handle("outcomego:auth-token:set-active-partition", async (event, partitionHash: unknown) => {
  const store = requireAuthTokenStore(event);
  const next = partitionHash === null ? null : typeof partitionHash === "string" ? partitionHash : undefined;
  if (next === undefined) throw new Error("Authentication partition key is invalid");
  const prev = store.getActivePartitionSync();
  const active = await store.setActivePartition(next);
  if (prev !== (active ?? DEFAULT_PERSONAL_PARTITION)) {
    await retireAuthSideEffects();
  }
  return active;
});
ipcMain.handle("outcomego:auth-token:clear", async (event, partitionHash?: unknown) => {
  const store = requireAuthTokenStore(event);
  const target = typeof partitionHash === "string" ? partitionHash : undefined;
  const active = store.getActivePartitionSync();
  if (!target || target === active || target === enrollmentPartitionKey) {
    await retireAuthSideEffects();
  }
  return store.clear(target);
});

const savedServerMeta = (value: unknown) => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  // http(s) only, bounded length, no embedded credentials/query/fragment;
  // the store re-normalizes, this rejects bad meta at the IPC boundary.
  const baseUrl = normalizeSavedServerBaseUrl(raw.baseUrl);
  if (!baseUrl) return undefined;
  const bounded = (field: unknown) =>
    typeof field === "string" && field.length <= 512 ? field : undefined;
  if (
    (raw.username !== undefined && bounded(raw.username) === undefined) ||
    (raw.userId !== undefined && bounded(raw.userId) === undefined)
  ) {
    return undefined;
  }
  return {
    baseUrl,
    username: bounded(raw.username),
    userId: bounded(raw.userId),
    mode: raw.mode === "disabled" ? ("disabled" as const) : ("required" as const),
  };
};

ipcMain.handle("outcomego:servers:list", (event, current: unknown) =>
  requireAuthTokenStore(event).listServers(savedServerMeta(current))
);
ipcMain.handle("outcomego:servers:remember", (event, meta: unknown) => {
  const parsed = savedServerMeta(meta);
  if (!parsed) throw new Error("Saved server is invalid");
  return requireAuthTokenStore(event).rememberServer(parsed);
});
// Activations serialize end to end (peek \u2192 verify \u2192 activate): a second
// switch queues behind the first instead of interleaving verification with
// the first switch's commit.
let serverActivationChain: Promise<unknown> = Promise.resolve();
ipcMain.handle("outcomego:servers:activate", (event, id: unknown) => {
  if (typeof id !== "string" || !id || id.length > 8192) {
    throw new Error("Saved server is invalid");
  }
  requireAuthTokenStore(event);
  const activation = serverActivationChain
    .catch(() => undefined)
    .then(async () => {
      const store = requireAuthTokenStore(event);
      const entry = await store.peekServer(id);
      if (!entry) throw new Error("Saved server was not found.");
      // Verify before replacing the live session: a dead token or unreachable
      // server must leave the current sign-in untouched.
      const check = await desktopVerifyBootstrap(entry.baseUrl, entry.token);
      if (!check.ok) {
        if (check.expired) await store.expireServer(id);
        throw new Error(check.expired ? "saved-sign-in-expired" : check.message);
      }
      const activated = await store.activateServer(id);
      // Retire the old session's side effects only once the switch has
      // committed; a failure here must not report the switch as failed.
      await retireAuthSideEffects().catch(() => undefined);
      return activated;
    });
  serverActivationChain = activation.catch(() => undefined);
  return activation;
});
ipcMain.handle("outcomego:servers:rename", (event, id: unknown, name: unknown) => {
  if (typeof id !== "string" || typeof name !== "string") {
    throw new Error("Saved server is invalid");
  }
  return requireAuthTokenStore(event).renameServer(id, name);
});
ipcMain.handle("outcomego:servers:remove", (event, id: unknown) => {
  if (typeof id !== "string" || !id) throw new Error("Saved server is invalid");
  return requireAuthTokenStore(event).removeServer(id);
});

const requireAuthSender = (event: Electron.IpcMainInvokeEvent) => {
  if (
    !mainWindow ||
    event.sender !== mainWindow.webContents ||
    event.senderFrame !== mainWindow.webContents.mainFrame
  ) {
    throw new Error("Authentication is unavailable");
  }
  return mainWindow;
};

const pluginOAuth = new DesktopPluginOAuth((result) => {
  if (mainWindow && !mainWindow.webContents.isDestroyed())
    mainWindow.webContents.send("outcomego:plugin-oauth:result", result);
});
ipcMain.handle(
  "outcomego:plugin-oauth:start",
  async (event, connectionId: unknown, force: unknown) => {
    requireAuthSender(event);
    if (
      typeof connectionId !== "string" ||
      !/^[a-zA-Z0-9-]{1,128}$/.test(connectionId) ||
      typeof force !== "boolean"
    )
      throw new Error("Invalid plugin sign-in request");
    const serverUrl = enrollmentServerUrl;
    if (!serverUrl) throw new Error("Connect to your OutcomeGo server before authorizing a plugin.");
    const generation = pluginOAuth.sessionGeneration;
    const token = (await requireAuthTokenStore(event).read()).token;
    if (enrollmentServerUrl !== serverUrl || generation !== pluginOAuth.sessionGeneration)
      throw new Error("The server or sign-in session changed. Try again.");
    const client = createOutcomeGoClient({
      baseUrl: serverUrl,
      getAuthToken: () => token,
      fetch: (input, init) =>
        net.fetch(input instanceof Request ? input.url : String(input), {
          ...init,
          signal: AbortSignal.timeout(45_000),
          redirect: "error",
        }),
    });
    return pluginOAuth.start(`${serverUrl}:${token ?? ""}`, connectionId, client, force);
  }
);
ipcMain.handle("outcomego:plugin-oauth:cancel", (event, connectionId: unknown, state: unknown) => {
  requireAuthSender(event);
  if (
    typeof connectionId !== "string" ||
    connectionId.length > 128 ||
    typeof state !== "string" ||
    state.length > 4096
  )
    throw new Error("Invalid plugin cancellation");
  return pluginOAuth.cancel(connectionId, state);
});
ipcMain.handle("outcomego:plugin-oauth:close", (event) => {
  requireAuthSender(event);
  pluginOAuth.closeAll();
});

// A server installed on this computer can be offered without typing its address.
ipcMain.handle("outcomego:local-server:detect", (event) => {
  requireAuthSender(event);
  const installation = readManagedInstallation();
  return installation
    ? {
        url: `http://127.0.0.1:${installation.apiPort}`,
        ...(installation.ownerUsername ? { username: installation.ownerUsername } : {}),
      }
    : null;
});

registerLocalDeployIpc({
  handle: ipcMain.handle.bind(ipcMain),
  requireAuthSender,
  load: getLocalServices,
  isSupported: () => supportsTray(process.platform),
  currentServer: () => enrollmentServerUrl ?? undefined,
  onProgress: (event, progress) => {
    const sender = event.sender;
    if (!sender.isDestroyed() && mainWindow?.webContents === sender && sender.mainFrame === event.senderFrame) {
      sender.send("outcomego:local-deploy:progress", progress);
    }
    if (progress.type === "stage" && progress.status === "started") {
      syncLocalTrayState({ state: "starting" });
    } else if (progress.type === "result" || progress.type === "error") {
      void refreshLocalTray();
    }
  },
  onServiceChanged: (state) => {
    void refreshLocalTray(state);
  },
  onAutostartChanged: (status) => {
    syncLocalTrayState({
      engineKind: status.engineKind,
      autostartEnabled: status.serviceEnabled,
      autostartSupported: status.serviceSupported,
    });
  },
  openLogsFolder: async (directory) => {
    await shell.openPath(directory);
  },
  detectSystemProxy: () =>
    detectSystemProxy({
      resolveProxy: (url) => session.defaultSession.resolveProxy(url),
    }),
});
ipcMain.handle("outcomego:background:get", (event, ...args: unknown[]) => {
  requireAuthSender(event);
  if (args.length) throw new Error("INVALID_INPUT");
  return getBackgroundPreferences().get();
});
ipcMain.handle("outcomego:background:set", async (event, ...args: unknown[]) => {
  requireAuthSender(event);
  const [value] = args;
  if (args.length !== 1) throw new Error("INVALID_INPUT");
  let patch: { stopServiceOnQuit?: boolean; launchAtLogin?: boolean; launchHidden?: boolean };
  if (typeof value === "boolean") {
    patch = { stopServiceOnQuit: value };
  } else if (value && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const allowed = new Set(["stopServiceOnQuit", "launchAtLogin", "launchHidden"]);
    if (
      Object.keys(obj).length === 0 ||
      Object.keys(obj).some((k) => !allowed.has(k) || typeof obj[k] !== "boolean")
    ) {
      throw new Error("INVALID_INPUT");
    }
    patch = obj as { stopServiceOnQuit?: boolean; launchAtLogin?: boolean; launchHidden?: boolean };
  } else {
    throw new Error("INVALID_INPUT");
  }
  const preferences = await getBackgroundPreferences().set(patch);
  if (patch.launchAtLogin !== undefined || patch.launchHidden !== undefined) {
    try {
      applyLoginItemSettings(app, preferences);
    } catch {}
  }
  backgroundTray?.refresh();
  return preferences;
});

const providerSignIn = new ProviderSignInCallback();
ipcMain.handle(
  "outcomego:provider-sign-in:capture",
  (event, authorizationUrl: unknown, redirectUri: unknown) => {
    requireAuthSender(event);
    if (
      typeof authorizationUrl !== "string" ||
      authorizationUrl.length > 16_384 ||
      typeof redirectUri !== "string" ||
      redirectUri.length > 2048
    )
      throw new Error("Invalid provider sign-in request");
    return providerSignIn.capture(authorizationUrl, redirectUri, (url) => shell.openExternal(url));
  }
);
ipcMain.handle("outcomego:provider-sign-in:cancel", (event) => {
  requireAuthSender(event);
  providerSignIn.cancel();
});

ipcMain.handle("outcomego:machine:connect", (event, serverUrl: unknown, partitionKey?: unknown) => {
  requireAuthSender(event);
  if (typeof serverUrl !== "string" || serverUrl.length > 8192)
    throw new Error("Invalid server URL");
  const url = new URL(serverUrl);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error("Invalid server URL");
  const nextServerUrl = url.href.replace(/\/$/, "");
  const nextPartition =
    typeof partitionKey === "string"
      ? normalizePartitionHash(partitionKey) ?? authTokenStore?.getActivePartitionSync() ?? DEFAULT_PERSONAL_PARTITION
      : authTokenStore?.getActivePartitionSync() ?? DEFAULT_PERSONAL_PARTITION;
  if (enrollmentServerUrl !== nextServerUrl || enrollmentPartitionKey !== nextPartition) {
    pluginOAuth.closeAll();
    providerSignIn.cancel();
    if (enrollmentPartitionKey !== nextPartition) void machineEnrollment?.stop();
  }
  enrollmentServerUrl = nextServerUrl;
  enrollmentPartitionKey = nextPartition;
  void refreshLocalTray();
  machineEnrollment?.configure(enrollmentServerUrl);
  return { machineId: localMachine.machineId };
});
ipcMain.handle("outcomego:machine:disconnect", async (event) => {
  requireAuthSender(event);
  enrollmentServerUrl = null;
  enrollmentPartitionKey = null;
  pluginOAuth.closeAll();
  providerSignIn.cancel();
  await machineEnrollment?.stop();
  return { ok: true };
});

ipcMain.handle("outcomego:machine:status", (event) => {
  requireAuthSender(event);
  return {
    machineId: localMachine.machineId,
    ...(machineEnrollment?.status() ?? { connected: false, configured: false, error: null }),
  };
});

ipcMain.handle("outcomego:auth:test-connection", async (event, serverUrl, options?: unknown) => {
  requireAuthSender(event);
  const { desktopTestServerConnection } = await import("./auth-client");
  const opts = options && typeof options === "object" && !Array.isArray(options)
    ? (options as { expectedSpace?: unknown; clientMetadata?: unknown })
    : undefined;
  return desktopTestServerConnection(serverUrl, {
    expectedSpace: opts?.expectedSpace === "enterprise" ? "enterprise" : "personal",
    clientVersion: app.getVersion(),
    ...(opts?.clientMetadata && typeof opts.clientMetadata === "object"
      ? {
          clientMetadata: opts.clientMetadata as NonNullable<
            Parameters<typeof desktopTestServerConnection>[1]
          >["clientMetadata"],
        }
      : {}),
  });
});
ipcMain.handle("outcomego:local-network:open-settings", async (event) => {
  requireAuthSender(event);
  if (process.platform === "darwin") {
    await shell.openExternal(LOCAL_NETWORK_SETTINGS_URL);
  } else {
    throw new Error("Open your system's network settings to manage local network access.");
  }
});
ipcMain.handle("outcomego:auth:sign-in", async (event, serverUrl, username, password, clientMetadata?: unknown) => {
  requireAuthSender(event);
  const { desktopSignIn } = await import("./auth-client");
  return desktopSignIn(
    serverUrl,
    username,
    password,
    clientMetadata && typeof clientMetadata === "object"
      ? (clientMetadata as Parameters<typeof desktopSignIn>[3])
      : { clientType: "desktop", clientVersion: app.getVersion() }
  );
});
ipcMain.handle("outcomego:auth:sign-out", async (event, serverUrl, token) => {
  requireAuthSender(event);
  const { desktopSignOut } = await import("./auth-client");
  return desktopSignOut(serverUrl, token, { clientType: "desktop", clientVersion: app.getVersion() });
});

ipcMain.handle("outcomego:updates:check", async (event) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) {
    throw new Error("Update status is unavailable");
  }
  return checkForDesktopUpdate();
});

ipcMain.handle("outcomego:updates:open-download", async (event) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) {
    throw new Error("Update status is unavailable");
  }
  if (desktopSelfUpdates) {
    const autoUpdater = await configureDesktopUpdater();
    if (!autoUpdater) throw new Error("The desktop update service is unavailable");
    if (desktopUpdateSnapshot.status !== "available") {
      throw new Error("Check for a desktop update before downloading it");
    }
    publishDesktopUpdate({
      status: "downloading",
      progress: 0,
      message: "Starting download",
      failureKind: null,
    });
    await autoUpdater.downloadUpdate();
    return;
  }
  await shell.openExternal(desktopUpdateSnapshot.downloadUrl || releasePage);
});

const releaseNotesCache = new Map<string, DesktopReleaseNotes>();

// The updater feed carries release notes as HTML, so read the Markdown source from the release itself.
ipcMain.handle("outcomego:updates:release-notes", async (event, version: unknown) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) {
    throw new Error("Update status is unavailable");
  }
  const tag = releaseTagForVersion(version);
  if (!tag) throw new Error("Invalid release version");
  const cached = releaseNotesCache.get(tag);
  if (cached) return cached;
  const response = await net.fetch(`${releaseApiBase}/tags/${tag}`, {
    headers: { accept: "application/vnd.github+json", "user-agent": "OutcomeGo-Desktop" },
  });
  // A release without a published page has no notes to show; do not cache it in case it appears later.
  if (response.status === 404) return { version: tag.slice(1), markdown: null, url: releasePage };
  if (!response.ok) throw new Error(`Update service returned ${response.status}`);
  const notes = parseDesktopReleaseNotes(await response.json(), tag.slice(1), releasePage);
  releaseNotesCache.set(tag, notes);
  return notes;
});

ipcMain.handle("outcomego:updates:install-client", async (event) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) {
    throw new Error("Desktop update installation is unavailable");
  }
  if (!desktopSelfUpdates || desktopUpdateSnapshot.status !== "downloaded") {
    throw new Error("Download the desktop update before installing it");
  }
  publishDesktopUpdate({
    status: "installing",
    message: "Restarting to install the update",
    failureKind: null,
  });
  const autoUpdater = await configureDesktopUpdater();
  if (!autoUpdater) throw new Error("The desktop update service is unavailable");
  // quitAndInstall closes every window without emitting before-quit. Without this, the macOS
  // close-to-hide handler cancels the close, so the app neither quits nor installs.
  isQuitting = true;
  mainWindow?.webContents.send("outcomego:notifications:activity-changed");
  autoUpdater.quitAndInstall(false, true);
});

ipcMain.handle("outcomego:updates:get-channel", async (event) => {
  if (!mainWindow || event.sender !== mainWindow.webContents)
    throw new Error("Update channel is unavailable");
  const settings = await computerSettings?.read();
  return settings?.updateChannel ?? "stable";
});

ipcMain.handle("outcomego:updates:set-channel", async (event, channel: unknown) => {
  if (!mainWindow || event.sender !== mainWindow.webContents)
    throw new Error("Update channel is unavailable");
  if (channel !== "stable" && channel !== "beta")
    throw new Error("Invalid update channel");
  if (!computerSettings) throw new Error("Computer settings are unavailable");
  const updated = await computerSettings.update({ updateChannel: channel });
  return updated.updateChannel;
});

ipcMain.handle("outcomego:tailscale", async (event, value) => {
  if (!mainWindow || event.sender !== mainWindow.webContents)
    throw new Error("Tailscale management is unavailable");
  return tailscaleManager.request(value);
});

const desktopNotificationSnapshot = (value: unknown): DesktopNotificationSnapshot | null => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as { cursor?: unknown; channels?: unknown };
  const channels = parseNotificationChannels(candidate.channels);
  if (channels === null) return null;
  if (
    candidate.cursor !== undefined &&
    (typeof candidate.cursor !== "string" || !/^\d+$/.test(candidate.cursor))
  ) {
    return null;
  }
  return { channels, ...(candidate.cursor ? { cursor: candidate.cursor } : {}) };
};

ipcMain.on("outcomego:notifications:sync", (event, request: unknown) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) return;
  const snapshot = desktopNotificationSnapshot(request);
  if (snapshot) desktopNotifications?.sync(snapshot);
});

ipcMain.on("outcomego:notifications:clear", (event) => {
  if (mainWindow && event.sender === mainWindow.webContents) { desktopNotifications?.clear(); outcomeNotifications?.clear(); }
});

ipcMain.on("outcomego:notifications:read", (event, request: unknown) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) return;
  const state = parseNotificationReadState(request);
  if (state) desktopNotifications?.markRead(state);
});

ipcMain.on("outcomego:notifications:visible-channel", (event, channelId: unknown) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) return;
  if (
    channelId !== null &&
    (typeof channelId !== "string" || !channelId.trim() || channelId.length > 512)
  ) {
    return;
  }
  desktopNotifications?.setVisibleChannel(channelId as string | null);
});

let notificationScreenLocked = false;
let notificationSuspended = false;
let notificationDeliveryFailed = false;
ipcMain.handle("outcomego:notifications:activity", (event) => {
  if (!mainWindow || event.sender !== mainWindow.webContents)
    throw new Error("Activity is unavailable");
  const idleSeconds = powerMonitor.getSystemIdleTime();
  return {
    idleSeconds,
    active:
      (process.platform === "darwin" || process.platform === "win32") &&
      !isQuitting &&
      !notificationScreenLocked &&
      !notificationSuspended &&
      !notificationDeliveryFailed &&
      powerMonitor.getSystemIdleState(300) !== "locked" &&
      Notification.isSupported() &&
      idleSeconds < 300,
  };
});

ipcMain.handle("outcomego:notifications:status", async (event) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) {
    throw new Error("Notification status is unavailable");
  }
  const supported = Notification.isSupported();
  const delivered =
    process.platform === "darwin" && supported
      ? await Notification.getHistory()
          .then((notifications) =>
            notifications.map((notification) => ({
              id: notification.id,
              title: notification.title,
              body: notification.body,
            }))
          )
          .catch(() => [])
      : [];
  return { supported, platform: process.platform, delivered };
});

ipcMain.handle("outcomego:notifications:open-settings", async (event) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) {
    throw new Error("Notification settings are unavailable");
  }
  if (process.platform === "darwin") {
    await shell.openExternal(
      "x-apple.systempreferences:com.apple.Notifications-Settings.extension"
    );
    return;
  }
  await shell.openExternal("ms-settings:notifications");
});

const requireMicrophoneWindow = (event: Electron.IpcMainInvokeEvent) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) {
    throw new Error("Microphone settings are unavailable");
  }
};

ipcMain.handle("outcomego:microphone:status", (event) => {
  requireMicrophoneWindow(event);
  const supported = process.platform === "darwin" || process.platform === "win32";
  return {
    permission: supported ? systemPreferences.getMediaAccessStatus("microphone") : "unknown",
    canOpenSettings: supported,
    canRequestPermission: process.platform === "darwin",
  };
});

ipcMain.handle("outcomego:microphone:request-permission", (event) => {
  requireMicrophoneWindow(event);
  if (process.platform !== "darwin") {
    throw new Error("Use system settings to allow microphone access.");
  }
  return systemPreferences.askForMediaAccess("microphone");
});

ipcMain.handle("outcomego:microphone:open-settings", async (event) => {
  requireMicrophoneWindow(event);
  if (process.platform === "darwin") {
    await shell.openExternal(
      "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone"
    );
  } else if (process.platform === "win32") {
    await shell.openExternal("ms-settings:privacy-microphone");
  } else {
    throw new Error("Open your system's microphone settings to manage access.");
  }
});

const requireComputerSettings = (event: Electron.IpcMainInvokeEvent) => {
  if (!mainWindow || event.sender !== mainWindow.webContents || !computerSettings) {
    throw new Error("Computer settings are unavailable");
  }
  return computerSettings;
};

const computerSettingsView = (settings: ComputerSettings) => ({
  ...settings,
  machine: { ...localMachine, label: settings.machineLabel ?? localMachine.label },
  messagesSupported: !!messagesAccess,
  screenControlSupported: !!screenBackend,
});
let computerClipboardActive = false;
ipcMain.on("outcomego:computer-clipboard-active", (event, active: unknown) => {
  if (event.sender === mainWindow?.webContents && typeof active === "boolean")
    computerClipboardActive = active;
});
ipcMain.handle("outcomego:computer-clipboard-read", (event) => {
  requireAuthSender(event);
  if (!computerClipboardActive) throw new Error("Focus the computer before using its clipboard.");
  const text = clipboard.readText();
  if (Buffer.byteLength(text, "utf8") > 4_000_000) throw new Error("Clipboard text is too large.");
  return text;
});
ipcMain.handle("outcomego:computer-clipboard-write", (event, text: unknown) => {
  requireAuthSender(event);
  if (!computerClipboardActive) throw new Error("Focus the computer before using its clipboard.");
  if (typeof text !== "string" || Buffer.byteLength(text, "utf8") > 4_000_000)
    throw new Error("Clipboard text is too large.");
  clipboard.writeText(text);
});
ipcMain.handle("outcomego:computer:get", async (event) =>
  computerSettingsView(await requireComputerSettings(event).read())
);
ipcMain.handle("outcomego:network:get", (event) => {
  requireAuthSender(event);
  return browserNetwork?.status() ?? null;
});
ipcMain.handle("outcomego:network:share", async (event, enabled: unknown) => {
  requireAuthSender(event);
  if (typeof enabled !== "boolean" || !browserNetwork)
    throw new Error("Invalid browser network permission");
  return browserNetwork.setAllowed(enabled);
});
ipcMain.handle("outcomego:computer:update", async (event, input: unknown) => {
  const record =
    input && typeof input === "object" && !Array.isArray(input)
      ? (input as Record<string, unknown>)
      : null;
  if (
    !record ||
    !Object.keys(record).length ||
    Object.keys(record).some(
      (key) =>
        key !== "machineLabel" &&
        key !== "messagesEnabled" &&
        key !== "screenControlEnabled" &&
        key !== "screenConfirmRules"
    )
  )
    throw new Error("Invalid computer settings");
  if (
    "machineLabel" in record &&
    (typeof record.machineLabel !== "string" || !record.machineLabel.trim())
  )
    throw new Error("A computer label is required");
  if (
    "messagesEnabled" in record &&
    (typeof record.messagesEnabled !== "boolean" || !messagesAccess)
  )
    throw new Error("Messages is available on a Mac only");
  if (
    "screenControlEnabled" in record &&
    (typeof record.screenControlEnabled !== "boolean" || !screenBackend)
  )
    throw new Error("Screen control is available on a Mac only");
  if (
    "screenConfirmRules" in record &&
    (!record.screenConfirmRules ||
      typeof record.screenConfirmRules !== "object" ||
      Array.isArray(record.screenConfirmRules) ||
      !screenBackend)
  )
    throw new Error("Invalid screen confirmation rules");
  const updated = await requireComputerSettings(event).update({
    ...(typeof record.machineLabel === "string" ? { machineLabel: record.machineLabel } : {}),
    ...(typeof record.messagesEnabled === "boolean"
      ? { messagesEnabled: record.messagesEnabled }
      : {}),
    ...(typeof record.screenControlEnabled === "boolean"
      ? { screenControlEnabled: record.screenControlEnabled }
      : {}),
    ...("screenConfirmRules" in record
      ? { screenConfirmRules: normalizeHighRiskRuleConfig(record.screenConfirmRules) }
      : {}),
  });
  if (record.screenControlEnabled === false) {
    screenController?.abortAll("screen_off");
  }
  await machineEnrollment?.report();
  return computerSettingsView(updated);
});
// app.getFileIcon crashes the main process on macOS 26 (a SIGTRAP in Chromium's thread pool),
// so the Messages icon is converted once with sips instead.
let messagesIconRequest: Promise<string | null> | undefined;
ipcMain.handle("outcomego:computer:messages-icon", async (event) => {
  requireAuthSender(event);
  if (!messagesAccess) return null;
  messagesIconRequest ??= (async () => {
    const directory = await mkdtemp(join(tmpdir(), "outcomego-messages-icon-"));
    try {
      const target = join(directory, "messages.png");
      await nativeCommand("/usr/bin/sips", [
        "-s",
        "format",
        "png",
        "-Z",
        "80",
        "/System/Applications/Messages.app/Contents/Resources/AppIcon.icns",
        "--out",
        target,
      ]);
      return `data:image/png;base64,${(await readFile(target)).toString("base64")}`;
    } catch {
      return null;
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  })();
  return messagesIconRequest;
});
ipcMain.handle("outcomego:computer:messages-permissions", async (event, request: unknown) => {
  requireAuthSender(event);
  if (!messagesAccess) return null;
  if (request === "fullDiskAccess") {
    await shell.openExternal(
      "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles"
    );
    return messagesAccess.permissions(0);
  }
  // macOS never asks twice: after a denial only System Settings can grant it.
  const current = await messagesAccess.permissions(0);
  if ((request === "automation" || request === "contacts") && current[request] === "denied") {
    await shell.openExternal(
      `x-apple.systempreferences:com.apple.preference.security?${request === "automation" ? "Privacy_Automation" : "Privacy_Contacts"}`
    );
    return messagesAccess.request(request);
  }
  if (request === "automation" || request === "contacts") {
    const permissions = await messagesAccess.request(request);
    await machineEnrollment?.report();
    return permissions;
  }
  return messagesAccess.permissions(0);
});
ipcMain.handle("outcomego:computer:screen-permissions", async (event, request: unknown) => {
  requireAuthSender(event);
  if (!screenPermissionsCoordinator) return null;
  return screenPermissionsCoordinator.handle(request);
});
const personalScreenSpace = () =>
  authTokenStore?.activeSpaceKind() === "personal" &&
  enrollmentPartitionKey === authTokenStore.getActivePartitionSync();

ipcMain.handle("outcomego:computer:voice-screen-machine", async (event) => {
  requireAuthSender(event);
  if (!screenBackend || !personalScreenSpace() || !machineEnrollment?.status().connected ||
      !(await computerSettings?.read())?.screenControlEnabled) return null;
  const permissions = await screenBackend.permissions();
  return permissions.accessibility && permissions.screenRecording ? localMachine.machineId : null;
});
ipcMain.handle("outcomego:computer:voice-screen-stop", async (event, voiceSessionId: string) => {
  requireAuthSender(event);
  await screenController?.voiceSession({ action: "stop", voiceSessionId });
});
ipcMain.handle("outcomego:computer:screen-state", (event) => {
  requireAuthSender(event);
  return screenController?.state() ?? "idle";
});
ipcMain.handle("outcomego:computer:screen-resume", (event) => {
  requireAuthSender(event);
  screenController?.resume();
  return screenController?.state() ?? "idle";
});
ipcMain.handle("outcomego:computer:screen-stop", (event) => {
  requireAuthSender(event);
  screenController?.stop();
  return screenController?.state() ?? "idle";
});

ipcMain.handle("outcomego:performance-snapshot", async (event) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) {
    throw new Error("Performance metrics are only available to the main window");
  }
  return {
    at: Date.now(),
    app: app.getAppMetrics(),
    main: await process.getProcessMemoryInfo(),
    gpu: app.getGPUFeatureStatus(),
  };
});

const createWindow = async () => {
  mainWindow = new BrowserWindow({
    show: false,
    width: 1470,
    height: 920,
    minWidth: 512,
    minHeight: 520,
    backgroundColor: windowBackground(),
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
    trafficLightPosition: { x: 16, y: 15 },
    webPreferences: {
      additionalArguments: [`--outcomego-app-version=${encodeURIComponent(app.getVersion())}`],
      preload: join(import.meta.dirname, "preload.cjs"),
      // Native completion and needs-input notifications depend on the renderer's
      // product-event stream even while the window is minimized.
      backgroundThrottling: false,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });

  let launchedHidden = false;
  try {
    const loginItem = supportsTray(process.platform) ? app.getLoginItemSettings() : null;
    launchedHidden = isAutostartHiddenLaunch(process.argv, Boolean(loginItem?.wasOpenedAsHidden));
  } catch {
    launchedHidden = isAutostartHiddenLaunch(process.argv, false);
  }
  mainWindow.once("ready-to-show", () => {
    if (!launchedHidden) mainWindow?.show();
  });
  const disposeWindowActivity = bindWindowActivity(mainWindow);
  mainWindow.on("close", (event) => {
    if (shouldHideWindow(process.platform, isQuitting)) {
      event.preventDefault();
      mainWindow?.hide();
      showBackgroundNotice?.();
    }
  });
  if (process.platform === "win32") mainWindow.on("session-end", () => { isQuitting = true; });
  // A reload or crash mid-recording in Settings must not leave the screenbot shortcut paused.
  // ...and nothing a ScreenBot asked of the old page (a send, a transcription) will be answered.
  mainWindow.webContents.on("did-start-loading", () => {
    screenBotShortcut.setRecording(false);
    if (recordingFn) {
      recordingFn = false;
      syncFnWatch();
    }
  });
  // Only a new document: subframe loads and in-page navigation keep the page (and its answers).
  mainWindow.webContents.on("did-start-navigation", (details) => {
    if (details.isMainFrame && !details.isSameDocument) {
      screenController?.endVoiceSessions();
      screenbot.abandonRequests();
    }
  });
  mainWindow.webContents.on("render-process-gone", () => {
    screenController?.endVoiceSessions();
    screenBotShortcut.setRecording(false);
    screenbot.abandonRequests();
    // The page that knew what to show is gone; the reloaded one publishes again.
    botDock.reset();
  });
  mainWindow.once("closed", () => {
    screenController?.endVoiceSessions();
    disposeWindowActivity();
    screenBotShortcut.setRecording(false);
    screenbot.closeOverlay();
    // Nothing is left to say once the main window has been destroyed.
    botDock.reset();
    pluginOAuth.closeAll();
    mainWindow = null;
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://")) void shell.openExternal(url);
    return { action: "deny" };
  });
  mainWindow.webContents.on("will-navigate", (event, url) => {
    const current = mainWindow?.webContents.getURL();
    if (current && url !== current) event.preventDefault();
  });
  mainWindow.webContents.on("context-menu", (_event, params) => {
    if (params.mediaType !== "image" || !params.hasImageContents || !params.srcURL) return;
    showImageContextMenu(mainWindow as BrowserWindow, {
      altText: params.altText,
      sourceUrl: params.srcURL,
      x: params.x,
      y: params.y,
      suggestedFilename: params.suggestedFilename,
    });
  });
  mainWindow.webContents.on("unresponsive", () =>
    console.warn("OutcomeGo renderer became unresponsive")
  );
  mainWindow.webContents.on("render-process-gone", (_event, details) =>
    console.error("OutcomeGo renderer process exited", details)
  );
  // Never expose the packaged preload bridge to an environment-selected page.
  // Development retains explicit remote/Tailscale renderer support by design.
  const rendererUrl = app.isPackaged ? undefined : process.env.OUTCOMEGO_RENDERER_URL;
  if (rendererUrl) await mainWindow.loadURL(rendererUrl);
  else await mainWindow.loadFile(join(import.meta.dirname, "..", "dist", "index.html"));
};

let hostBridge: Awaited<ReturnType<typeof startHostBridge>> | null = null;
const hostJobs = new HostJobManager();

const focusMainWindow = () => {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
};

// Development retains explicit remote/Tailscale renderer support, as for the main window.
const devRendererUrl = () => (app.isPackaged ? undefined : process.env.OUTCOMEGO_RENDERER_URL);
const screenbot = new DesktopScreenBot({
  preloadPath: join(import.meta.dirname, "screenbot-preload.cjs"),
  loadPage: async (window) => {
    const rendererUrl = devRendererUrl();
    if (rendererUrl)
      await window.loadURL(
        new URL(
          "screenbot.html",
          rendererUrl.endsWith("/") ? rendererUrl : `${rendererUrl}/`
        ).href
      );
    else await window.loadFile(join(import.meta.dirname, "..", "dist", "screenbot.html"));
  },
  mainWindow: () => mainWindow,
  focusMainWindow: () => focusMainWindow(),
  stageDelivery: (stagingId, bytes) =>
    stageDeliveryFile(deliveryStageDirectory(), { stagingId, bytes }),
  discardDelivery: (stagingId) => discardDeliveryFiles(deliveryStageDirectory(), [stagingId]),
});

// The native helpers run from app.asar.unpacked in packaged builds.
const nativeHelperDirectory = import.meta.dirname.replace(/app\.asar(?=[\\/]|$)/, "app.asar.unpacked");
const screenBotHelperPath =
  process.platform === "darwin" ? join(nativeHelperDirectory, "screenbot-keys") : null;

// Tells the floating Bot window a drag began in another application, so it can grow before the
// pointer reaches it. Windows builds it from native/windows-drag when Go is installed; without
// the file the window simply reacts once a drag reaches it.
const dockDragHelperPath = (() => {
  if (process.platform === "darwin") return screenBotHelperPath;
  if (process.platform !== "win32") return null;
  const helper = join(nativeHelperDirectory, "dock-drag.exe");
  return existsSync(helper) ? helper : null;
})();

// The floating Bot capsule: unread messages (red) and goals waiting on the owner (yellow).
const { DesktopBotDock } = await import("./bot-dock");
const botDock = new DesktopBotDock({
  preloadPath: join(import.meta.dirname, "botdock-preload.cjs"),
  dragHelperPath: dockDragHelperPath,
  // OUTCOMEGO_DOCK_DEBUG=1 logs what dragged items carry, to find why a source is not accepted.
  debugLogPath:
    process.env.OUTCOMEGO_DOCK_DEBUG === "1"
      ? join(app.getPath("userData"), "bot-dock-debug.log")
      : null,
  settingsPath: join(app.getPath("userData"), "bot-dock-settings.json"),
  loadPage: async (window, surface) => {
    const rendererUrl = devRendererUrl();
    if (rendererUrl) {
      const url = new URL("botdock.html", rendererUrl.endsWith("/") ? rendererUrl : `${rendererUrl}/`);
      url.searchParams.set("surface", surface);
      await window.loadURL(url.href);
    } else {
      await window.loadFile(join(import.meta.dirname, "..", "dist", "botdock.html"), {
        query: { surface },
      });
    }
  },
  mainWindow: () => mainWindow,
  focusMainWindow: () => focusMainWindow(),
  // The same navigation as a notification click: open the chat at its newest message.
  openChat: (channelId) => {
    focusMainWindow();
    mainWindow?.webContents.send("outcomego:notification-click", { channelId });
  },
  openGoals: () => {
    focusMainWindow();
    queueOutcomeTarget({});
  },
  stageDelivery: (stagingId, bytes) =>
    stageDeliveryFile(deliveryStageDirectory(), { stagingId, bytes }),
  discardDelivery: (stagingId) => discardDeliveryFiles(deliveryStageDirectory(), [stagingId]),
  locale: () => applicationMenuLocale,
  onEnabledChange: () => {
    mainWindow?.webContents.send("outcomego:botdock:enabled-changed", botDock.preferenceEnabled);
    rebuildApplicationMenu();
  },
});

const requireBotDockSettingsSender = (event: Electron.IpcMainInvokeEvent) => {
  if (event.sender !== mainWindow?.webContents) throw new Error("Bot dock settings are unavailable");
};

const checkBotDockAccessibility = (prompt: boolean) => {
  if (process.platform !== "darwin") return false;
  const trusted = systemPreferences.isTrustedAccessibilityClient(prompt);
  botDock.refreshGlobalDrag(trusted);
  return trusted;
};

ipcMain.handle("outcomego:accessibility:check", (event) => {
  requireBotDockSettingsSender(event);
  return checkBotDockAccessibility(false);
});

ipcMain.handle("outcomego:accessibility:request", (event) => {
  requireBotDockSettingsSender(event);
  return checkBotDockAccessibility(true);
});

ipcMain.handle("outcomego:accessibility:open-settings", async (event) => {
  requireBotDockSettingsSender(event);
  if (process.platform !== "darwin") return;
  await shell.openExternal("x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility");
});

ipcMain.handle("outcomego:botdock:get-enabled", (event) => {
  requireBotDockSettingsSender(event);
  return botDock.preferenceEnabled;
});

ipcMain.handle("outcomego:botdock:set-enabled", (event, enabled: unknown) => {
  requireBotDockSettingsSender(event);
  if (typeof enabled !== "boolean") throw new Error("Invalid bot dock setting");
  botDock.setEnabled(enabled);
});

const rebuildApplicationMenu = () => {
  const shortcut = screenBotShortcut.status().shortcut;
  const template = applicationMenuTemplate(
    process.platform,
    applicationMenuLocale,
    (action) => {
      if (action === "screenbot") {
        void screenbot.take();
        return;
      }
      focusMainWindow();
      mainWindow?.webContents.send("outcomego:app-menu", action);
      if (
        action === "updates" &&
        !["checking", "downloading", "downloaded", "installing"].includes(
          desktopUpdateSnapshot.status
        )
      ) {
        void checkForDesktopUpdate();
      }
    },
    (action, window) => {
      if (!computerClipboardActive || window !== mainWindow) return false;
      mainWindow?.webContents.send("outcomego:computer-clipboard", action);
      return true;
    },
    // A two-key chord can't be shown as a menu accelerator.
    shortcut.kind === "accelerator" ? shortcut.accelerator : null,
    keyboardShortcuts.get("settings")
  );
  if (supportsTray(process.platform)) {
    const appMenu = template[0];
    if (Array.isArray(appMenu?.submenu)) {
      appMenu.submenu = appMenu.submenu.map(item => item.role === "quit"
        ? { label: item.label ?? (applicationMenuLocale === "zh-CN" ? "退出 OutcomeGo" : "Quit OutcomeGo"), accelerator: "CommandOrControl+Q", click: quitFromMenu }
        : item);
    }
  }
  Menu.setApplicationMenu(
    Menu.buildFromTemplate(
      withBotDockToggle(template, applicationMenuLocale, botDock.enabled, (enabled) =>
        botDock.setEnabled(enabled)
      )
    )
  );
};

const currentScreenBotAccelerator = () => {
  const shortcut = screenBotShortcut.status().shortcut;
  return shortcut.kind === "accelerator" ? shortcut.accelerator : null;
};

// Rebindable app shortcuts (Settings › Keyboard). Every window follows them; the menu shows
// Settings', and dictation on Fn needs the native helper, which only main runs.
const keyboardShortcuts = new KeyboardShortcutStore({
  path: join(app.getPath("userData"), "keyboard-shortcuts.json"),
  platform: process.platform,
  screenBotAccelerator: () => currentScreenBotAccelerator(),
  onChange: (view) => {
    syncFnWatch(view.bindings.dictate);
    if (app.isReady()) rebuildApplicationMenu();
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) window.webContents.send("outcomego:shortcuts-changed", view);
    }
  },
});

// Fn is watched while dictation is bound to it, or while Settings records Dictate's shortcut
// (a page never sees Fn on its own, so main hears it and passes it on).
let recordingFn = false;
const syncFnWatch = (dictate = keyboardShortcuts.get("dictate")) =>
  screenBotShortcut.setWatchFn(dictate === FN_KEY || recordingFn);

const isOwnWindowSender = (event: Electron.IpcMainInvokeEvent) =>
  BrowserWindow.getAllWindows().some(
    (window) => !window.isDestroyed() && window.webContents === event.sender
  );

ipcMain.handle("outcomego:shortcuts:record-fn", (event, recording: unknown) => {
  if (!mainWindow || event.sender !== mainWindow.webContents)
    throw new Error("Shortcuts are unavailable");
  recordingFn = recording === true;
  syncFnWatch();
});
ipcMain.handle("outcomego:shortcuts:get", (event) => {
  if (!isOwnWindowSender(event)) throw new Error("Shortcuts are unavailable");
  return keyboardShortcuts.view();
});
ipcMain.handle("outcomego:shortcuts:set", (event, action: unknown, value: unknown) => {
  if (!mainWindow || event.sender !== mainWindow.webContents)
    throw new Error("Shortcuts are unavailable");
  return keyboardShortcuts.set(action, value);
});

/** Fn on its own ("fn-down", "fn-up", or "fn-cancel" when it turned into Fn+key): to the
 * window in front. Its composer dictates while Fn is held (or after a double press), and
 * Settings records it. */
const dictateFromFn = (event: string) => {
  const focused = BrowserWindow.getFocusedWindow();
  if (!focused || focused.isDestroyed()) return;
  focused.webContents.send(
    focused === mainWindow ? "outcomego:shortcut" : "screenbot:shortcut",
    event
  );
};

let lastShortcutMenu: string | null | undefined;
const screenBotShortcut = new ScreenBotShortcutController({
  platform: process.platform,
  settingsPath: join(app.getPath("userData"), "screenbot-settings.json"),
  helperPath: screenBotHelperPath,
  registerAccelerator: (accelerator, onPress) => globalShortcut.register(accelerator, onPress),
  unregisterAccelerator: (accelerator) => globalShortcut.unregister(accelerator),
  onTrigger: () => void screenbot.take(),
  onFn: (event) => dictateFromFn(event),
  onStatus: (status) => {
    const menuAccelerator =
      status.shortcut.kind === "accelerator" ? status.shortcut.accelerator : null;
    if (app.isReady() && menuAccelerator !== lastShortcutMenu) {
      lastShortcutMenu = menuAccelerator;
      rebuildApplicationMenu();
    }
    mainWindow?.webContents.send("outcomego:screenbot:shortcut-changed", status);
  },
});

const requireShortcutSender = (event: Electron.IpcMainInvokeEvent) => {
  if (!mainWindow || event.sender !== mainWindow.webContents)
    throw new Error("ScreenBot settings are unavailable");
};
ipcMain.handle("outcomego:screenbot:shortcut:get", (event) => {
  requireShortcutSender(event);
  return { ...screenBotShortcut.status(), platform: process.platform };
});
ipcMain.handle("outcomego:screenbot:shortcut:set", async (event, value: unknown) => {
  requireShortcutSender(event);
  // A global shortcut takes the key from the app too: not one of the app's own.
  const accelerator = (value as { kind?: unknown; accelerator?: unknown } | null)?.accelerator;
  if (typeof accelerator === "string") {
    const taken = keyboardShortcuts.conflictWith(accelerator);
    if (taken) throw new Error(taken);
  }
  return { ...(await screenBotShortcut.set(value)), platform: process.platform };
});
ipcMain.handle("outcomego:screenbot:shortcut:recording", (event, recording: unknown) => {
  requireShortcutSender(event);
  screenBotShortcut.setRecording(recording === true);
});
ipcMain.handle("outcomego:screenbot:shortcut:request-access", async (event) => {
  requireShortcutSender(event);
  if (!screenBotHelperPath) return false;
  const granted = await requestInputMonitoring(screenBotHelperPath);
  // The helper picks tap or polling when it starts, so a grant needs a fresh one.
  if (granted) screenBotShortcut.restartHelper();
  return granted;
});

// The first "Allow…" usually returns before the person has flipped the switch in System
// Settings. When they come back to the app, look again and move to the idle event tap.
let lastAccessCheck = 0;
app.on("browser-window-focus", () => {
  if (
    !screenBotHelperPath ||
    screenBotShortcut.status().mode !== "poll" ||
    Date.now() - lastAccessCheck < 5_000
  )
    return;
  lastAccessCheck = Date.now();
  void requestInputMonitoring(screenBotHelperPath, true).then((granted) => {
    if (granted && screenBotShortcut.status().mode === "poll") screenBotShortcut.restartHelper();
  });
});

ipcMain.handle("outcomego:application-menu-locale", (event, locale: unknown) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) {
    throw new Error("Window is unavailable");
  }
  if (locale !== "en-US" && locale !== "zh-CN") {
    throw new Error("Unsupported application menu locale");
  }
  applicationMenuLocale = locale;
  rebuildApplicationMenu();
  backgroundTray?.refresh();
  screenControlOverlay?.refreshLocale();
});

let trayState: import("../renderer/lib/local-deploy-contract").LocalServerStatus["stack"]["state"] = "not-installed";
let trayEngineKind: import("../renderer/lib/local-deploy-contract").EngineKind | null = null;
let trayAutostartEnabled = false;
let trayAutostartSupported = false;
let trayBusy = false;

const syncLocalTrayState = (patch: {
  state?: typeof trayState;
  engineKind?: typeof trayEngineKind;
  autostartEnabled?: boolean;
  autostartSupported?: boolean;
  markSynced?: boolean;
}) => {
  if (patch.state !== undefined) trayState = patch.state;
  if (patch.engineKind !== undefined) trayEngineKind = patch.engineKind;
  if (patch.autostartEnabled !== undefined) trayAutostartEnabled = patch.autostartEnabled;
  if (patch.autostartSupported !== undefined) trayAutostartSupported = patch.autostartSupported;
  if (patch.markSynced) backgroundTray?.markSynced();
  else backgroundTray?.refresh();
};

const refreshLocalTray = async (state?: typeof trayState) => {
  if (!backgroundTray || isQuitting) return;
  try {
    const { manager } = await getLocalServices();
    if (state !== undefined) {
      trayState = state;
    } else {
      const snapshot = await manager.status();
      trayState = snapshot.stack.state;
      const kind = snapshot.engine?.engine?.kind;
      if (kind === "managed-wsl" || kind === "managed-lima" || kind === "external") {
        trayEngineKind = kind;
        trayAutostartSupported = kind !== "external";
      }
    }
    if (enrollmentServerUrl && canManageLocalInstallation(enrollmentServerUrl, readManagedInstallation())) {
      const autostart = await manager.autostartStatus(enrollmentServerUrl).catch(() => null);
      if (autostart) {
        trayEngineKind = autostart.engineKind;
        trayAutostartSupported = autostart.serviceSupported;
        trayAutostartEnabled = autostart.serviceEnabled;
      }
    }
    backgroundTray.markSynced();
  } catch {}
};

const openLocalServiceSettings = () => {
  focusMainWindow();
  const url = "outcomego://app/v1/settings?id=local-services";
  if (mainWindow && !mainWindow.webContents.isDestroyed()) {
    if (mainWindow.webContents.isLoading()) {
      mainWindow.webContents.once("did-finish-load", () => {
        if (mainWindow && !mainWindow.webContents.isDestroyed()) {
          mainWindow.webContents.send("outcomego:deep-link", url);
        }
      });
    } else {
      mainWindow.webContents.send("outcomego:deep-link", url);
    }
  }
};

const startBackgroundServices = async () => {
  const platform = process.platform;
  if (platform !== "darwin" && platform !== "win32") return;
  const { createTray, warnOnClose } = await import("./tray");
  const preferences = getBackgroundPreferences();
  const refresh = () => refreshLocalTray();
  const operate = (action: "start" | "stop" | "restart") => {
    if (!enrollmentServerUrl || trayBusy) return;
    trayBusy = true;
    if (action === "start" || action === "restart") trayState = "starting";
    backgroundTray?.refresh();
    const runAction = () =>
      getLocalServices().then(({ manager }) =>
        action === "restart"
          ? manager.restart(undefined, enrollmentServerUrl ?? undefined)
          : manager.service(action, [], enrollmentServerUrl ?? undefined)
      );
    void runAction()
      .then((result) => {
        trayState = result.stack.state;
      })
      .catch(() => {
        trayState = "unhealthy";
      })
      .finally(() => {
        trayBusy = false;
        backgroundTray?.markSynced();
      });
  };
  const toggleAutostart = () => {
    if (!enrollmentServerUrl || trayBusy || !trayAutostartSupported) return;
    trayBusy = true;
    const nextEnabled = !trayAutostartEnabled;
    backgroundTray?.refresh();
    void getLocalServices()
      .then(({ manager }) => manager.setAutostart(nextEnabled, enrollmentServerUrl ?? undefined))
      .then((status) => {
        trayAutostartEnabled = status.serviceEnabled;
        trayAutostartSupported = status.serviceSupported;
        trayEngineKind = status.engineKind;
      })
      .catch(() => undefined)
      .finally(() => {
        trayBusy = false;
        backgroundTray?.markSynced();
      });
  };
  const openLogsFolder = () => {
    void getLocalServices()
      .then(({ manager }) => shell.openPath(manager.logsDirectory()))
      .catch(() => undefined);
  };
  backgroundTray = createTray({
    platform,
    assets: app.isPackaged ? join(process.resourcesPath, "tray") : join(app.getAppPath(), "../../packages/design-tokens/assets"),
    locale: () => applicationMenuLocale,
    state: () => ({
      local: Boolean(enrollmentServerUrl && canManageLocalInstallation(enrollmentServerUrl, readManagedInstallation())),
      state: trayState,
      busy: trayBusy,
      stopServiceOnQuit: preferences.view().stopServiceOnQuit,
      engineKind: trayEngineKind,
      autostartEnabled: trayAutostartEnabled,
      autostartSupported: trayAutostartSupported,
    }),
    refresh,
    actions: {
      open: focusMainWindow,
      manage: openLocalServiceSettings,
      start: () => operate("start"),
      stop: () => operate("stop"),
      restart: () => operate("restart"),
      autostart: toggleAutostart,
      "logs-folder": openLogsFolder,
      quit: quitFromMenu,
    },
  });
  let warningPending = false;
  showBackgroundNotice = () => {
    if (warningPending) return;
    warningPending = true;
    void preferences.get().then(async ({ warnedOnClose }) => {
      if (!warnedOnClose && warnOnClose(applicationMenuLocale, focusMainWindow)) await preferences.set({ warnedOnClose: true });
    }).catch(() => undefined).finally(() => { warningPending = false; });
  };
  powerMonitor.on("shutdown", () => { isQuitting = true; });
  const { manager } = await getLocalServices();
  const current = await manager.restore(() => enrollmentServerUrl ?? undefined, () => isQuitting);
  if (current) {
    const kind = current.engine?.engine?.kind;
    if (kind === "managed-wsl" || kind === "managed-lima" || kind === "external") {
      trayEngineKind = kind;
      trayAutostartSupported = kind !== "external";
    }
    await refreshLocalTray(current.stack.state);
  } else {
    await refreshLocalTray();
  }
};

// Development builds can run beside an installed app by design, but packaged launches should
// reuse the existing desktop instance instead of competing for its host bridge port.
const hasSingleInstanceLock = !app.isPackaged || app.requestSingleInstanceLock();

app.on("second-instance", (_event, argv) => {
  for (const argument of argv) handleExternalProtocolUrl(argument);
  focusMainWindow();
});
app.on("open-url", (event, url) => {
  if (!handleExternalProtocolUrl(url)) return;
  event.preventDefault();
  if (app.isReady()) focusMainWindow();
});
for (const argument of process.argv) handleExternalProtocolUrl(argument);
app.on("child-process-gone", (_event, details) =>
  console.error("OutcomeGo child process exited", details)
);

if (!hasSingleInstanceLock) {
  app.quit();
} else {
  void app
    .whenReady()
    .then(async () => {
      if (app.isPackaged) app.setAsDefaultProtocolClient("outcomego");
      if (process.platform === "darwin" && process.env.OUTCOMEGO_DISABLE_LOCAL_NETWORK_PROBE !== "1") {
        void requestLocalNetworkAccess();
      }
      rebuildApplicationMenu();
      const desktopIdentity = await resolveDesktopMachineIdentity({
        userDataPath: app.getPath("userData"),
        appDataPath: app.getPath("appData"),
        argv: process.argv,
      });
      localMachine.machineId = desktopIdentity.machineId;
      localMachine.hardwareFingerprint = desktopIdentity.hardwareFingerprint;
      authTokenStore = new DesktopAuthTokenStore(
        join(app.getPath("userData"), "auth-session.json")
      );
      const authStorageWarmup = authTokenStore.read().catch(() => null);
      await protocol.handle("outcomego-staged", async (request) => {
        try {
          const url = new URL(request.url);
          if (url.hostname !== "file") return new Response("Not found", { status: 404 });
          const id = url.pathname.replace(/^\//, "");
          const mimeType = url.searchParams.get("mime") ?? "application/octet-stream";
          if (!mimeType.startsWith("image/")) return new Response("Not found", { status: 404 });
          const bytes = await readDeliveryFile(deliveryStageDirectory(), id);
          return new Response(Uint8Array.from(bytes).buffer, {
            headers: { "content-type": mimeType, "cache-control": "no-store" },
          });
        } catch {
          return new Response("Not found", { status: 404 });
        }
      });
      computerSettings = createComputerSettingsStore(
        join(app.getPath("userData"), "computer-settings.json")
      );
      const activityChanged = () =>
        mainWindow?.webContents.send("outcomego:notifications:activity-changed");
      powerMonitor.on("lock-screen", () => {
        notificationScreenLocked = true;
        activityChanged();
      });
      powerMonitor.on("unlock-screen", () => {
        notificationScreenLocked = false;
        notificationDeliveryFailed = false;
        activityChanged();
      });
      // A sleeping computer goes offline at once, so bots move Messages and other work to one that's awake.
      powerMonitor.on("suspend", () => {
        notificationSuspended = true;
        activityChanged();
        void machineEnrollment?.stop();
      });
      powerMonitor.on("resume", () => {
        notificationSuspended = false;
        activityChanged();
        if (enrollmentServerUrl) machineEnrollment?.configure(enrollmentServerUrl);
      });
      powerMonitor.on("user-did-resign-active", () => {
        notificationScreenLocked = true;
        activityChanged();
      });
      powerMonitor.on("user-did-become-active", () => {
        notificationScreenLocked = false;
        activityChanged();
      });
      desktopNotifications = new DesktopNotificationManager({
        isFocused: () => mainWindow?.isFocused() ?? false,
        isSupported: () => Notification.isSupported(),
        onMessagesArrived: () => botDock.notifyMessageArrival(),
        setBadge: (label) => app.dock?.setBadge(label),
        dismiss: (id) => {
          const notificationId = compactNotificationId(id);
          try {
            activityNotifications.get(notificationId)?.close();
          } catch (error) {
            console.error(
              "OutcomeGo native notification dismiss error (chat)",
              safeErrorMessage(error)
            );
          } finally {
            activityNotifications.delete(notificationId);
          }
        },
        deliver: (notificationEvent) => {
          const debugNotifications = process.env.OUTCOMEGO_NOTIFICATION_DEBUG === "1";
          const notificationId = compactNotificationId(notificationEvent.notificationId);
          const groupId = compactNotificationId(
            notificationEvent.groupId ?? notificationEvent.channelId
          );
          let icon: Electron.NativeImage | undefined;
          if (notificationEvent.sender?.avatarDataUrl) {
            try {
              icon = nativeImage.createFromDataURL(notificationEvent.sender.avatarDataUrl);
            } catch (error) {
              console.error(
                "OutcomeGo native notification icon error (chat)",
                safeErrorMessage(error)
              );
            }
          }
          showNativeNotification({
            context: "chat",
            options: {
              id: notificationId,
              groupId,
              title: notificationEvent.title,
              body: notificationEvent.body,
              icon,
              silent: true,
            },
            configure: (notification) => {
              activeNotifications.add(notification);
              activityNotifications.set(notificationId, notification);
              const release = () => {
                activeNotifications.delete(notification);
                if (activityNotifications.get(notificationId) === notification) {
                  activityNotifications.delete(notificationId);
                }
              };
              notification.once("close", release);
              notification.once("show", () => {
                notificationDeliveryFailed = false;
                if (debugNotifications) {
                  console.info(
                    "OutcomeGo native notification shown",
                    notificationEvent.kind,
                    notificationEvent.title
                  );
                }
              });
              notification.once("failed", (_event, error) => {
                notificationDeliveryFailed = true;
                mainWindow?.webContents.send("outcomego:notifications:activity-changed");
                console.error("OutcomeGo native notification failed", error);
                release();
              });
              notification.on("click", () => {
                focusMainWindow();
                mainWindow?.webContents.send(
                  "outcomego:notification-click",
                  parseNotificationTarget(notificationEvent)
                );
              });
            },
            onError: (_error, notification) => {
              notificationDeliveryFailed = true;
              mainWindow?.webContents.send("outcomego:notifications:activity-changed");
              if (notification) {
                activeNotifications.delete(notification);
                if (activityNotifications.get(notificationId) === notification) {
                  activityNotifications.delete(notificationId);
                }
              }
            },
          });
        },
      });
      outcomeNotifications = new DesktopOutcomeNotificationManager({
        isFocused: () => mainWindow?.isFocused() ?? false,
        isSupported: () => Notification.isSupported(),
        dismiss: (id) => {
          const notificationId = outcomeNotificationId(id);
          try {
            activityNotifications.get(notificationId)?.close();
          } catch (error) {
            console.error(
              "OutcomeGo native notification dismiss error (outcome)",
              safeErrorMessage(error)
            );
          } finally {
            activityNotifications.delete(notificationId);
          }
        },
        deliver: (id, target) => {
          const notificationId = outcomeNotificationId(id);
          const groupId = outcomeNotificationGroupId(target.outcomeId);
          const chinese = applicationMenuLocale === "zh-CN";
          showNativeNotification({
            context: "outcome",
            options: {
              id: notificationId,
              groupId,
              title: target.category === "completed" ? chinese ? "Outcome 已完成" : "Outcome completed" : chinese ? "一个 Outcome 需要你处理" : "An Outcome needs your attention",
              body: target.category === "decision_pending" ? chinese ? "打开 OutcomeGo 决定下一步。" : "Open OutcomeGo to decide the next step."
                : target.category === "failed" ? chinese ? "打开 OutcomeGo 查看停止的原因。" : "Open OutcomeGo to see why it stopped."
                : target.category === "blocked" ? chinese ? "打开 OutcomeGo 查看阻塞的原因。" : "Open OutcomeGo to see what is blocking it."
                : chinese ? "打开 OutcomeGo 查看结果。" : "Open OutcomeGo to view the outcome.",
              silent: true,
            },
            configure: (notification) => {
              activeNotifications.add(notification);
              activityNotifications.set(notificationId, notification);
              const release = () => {
                activeNotifications.delete(notification);
                if (activityNotifications.get(notificationId) === notification) {
                  activityNotifications.delete(notificationId);
                }
              };
              notification.once("close", release);
              notification.once("failed", (_event, error) => {
                console.error(
                  "OutcomeGo native notification failed (outcome)",
                  safeErrorMessage(error)
                );
                release();
              });
              notification.on("click", () => {
                queueOutcomeTarget(target);
                focusMainWindow();
              });
            },
            onError: (_error, notification) => {
              if (notification) {
                activeNotifications.delete(notification);
                if (activityNotifications.get(notificationId) === notification) {
                  activityNotifications.delete(notificationId);
                }
              }
            },
          });
        },
      });
      await Promise.all([createWindow(), authStorageWarmup]);
      void startBackgroundServices().catch(error => console.error("OutcomeGo tray", safeErrorMessage(error)));
      await screenBotShortcut.start();
      await keyboardShortcuts.start();
      // Screenshots and attachments half-written when the app last stopped can't be sent.
      void sweepIncompleteDeliveryStages(deliveryStageDirectory()).catch(() => undefined);
      scheduleDesktopUpdateChecks();
      const token = resolveControlToken({
        environmentToken: process.env.OUTCOMEGO_CONTROL_TOKEN,
        cwd: process.cwd(),
        appPath: app.getAppPath(),
        executablePath: process.execPath,
        userDataPath: app.getPath("userData"),
      });
      const legacyBridge = token !== "local-compose-only-change-me";
      const bridgeToken = legacyBridge ? token : randomBytes(32).toString("base64url");
      const port = process.env.OUTCOMEGO_HOST_BRIDGE_PORT
        ? Number(process.env.OUTCOMEGO_HOST_BRIDGE_PORT)
        : legacyBridge
          ? 8791
          : 0;
      if (screenBackend) {
        screenControlOverlay = new ElectronScreenControlOverlay({
          preloadPath: join(import.meta.dirname, "screen-control-overlay-preload.cjs"),
          loadPage: async (window) => {
            const rendererUrl = devRendererUrl();
            if (rendererUrl) {
              await window.loadURL(
                new URL(
                  "screen-control-overlay.html",
                  rendererUrl.endsWith("/") ? rendererUrl : `${rendererUrl}/`
                ).href
              );
            } else {
              await window.loadFile(
                join(import.meta.dirname, "..", "dist", "screen-control-overlay.html")
              );
            }
          },
          locale: () => applicationMenuLocale,
          onStop: () => screenController?.terminate(),
          onResume: () => screenController?.resume(),
        });
        screenControlConfirmWindow = new ElectronScreenConfirmWindow({
          preloadPath: join(import.meta.dirname, "screen-control-confirm-preload.cjs"),
          loadPage: async (window) => {
            const rendererUrl = devRendererUrl();
            if (rendererUrl) {
              await window.loadURL(
                new URL(
                  "screen-control-confirm.html",
                  rendererUrl.endsWith("/") ? rendererUrl : `${rendererUrl}/`
                ).href
              );
            } else {
              await window.loadFile(
                join(import.meta.dirname, "..", "dist", "screen-control-confirm.html")
              );
            }
          },
          locale: () => applicationMenuLocale,
        });
        screenStreamClient = new DesktopScreenStreamClient({
          machineId: localMachine.machineId,
        });
        screenFrameStream = new HostScreenFrameStream({
          backend: screenBackend,
          sink: screenStreamClient,
          onVoicePermissionLost: () => screenController?.abortAll("screen_off"),
          isEnabled: async () => (await computerSettings!.read()).screenControlEnabled,
        });
        screenController = new ScreenController({
          backend: screenBackend,
          machineId: localMachine.machineId,
          getLabel: async () => (await computerSettings!.read()).machineLabel ?? localMachine.label,
          isEnabled: async () => (await computerSettings!.read()).screenControlEnabled,
          overlay: screenControlOverlay,
          frameStream: screenFrameStream,
          confirmer: screenControlConfirmWindow,
          getRiskRules: async () => (await computerSettings!.read()).screenConfirmRules,
          onStateChange: (state, reason) => {
            mainWindow?.webContents.send("outcomego:computer:screen-state-changed", state, reason);
          },
          onGrantMissing: () => {
            mainWindow?.webContents.send("outcomego:screen-grants-needed");
            if (process.platform === "darwin" && !mainWindow?.isFocused())
              app.dock?.bounce("informational");
          },
        });
      }
      const startBridge = (
        bridgePort: number,
        hostname = legacyBridge ? "0.0.0.0" : "127.0.0.1"
      ) =>
        startHostBridge({
          token: bridgeToken,
          port: bridgePort,
          hostname,
          terminalDir: join(app.getPath("userData"), "host-terminals"),
          computerSettings: computerSettings!,
          machineId: localMachine.machineId,
          machineLabel: localMachine.label,
          runJob: hostJobs.run,
          screen: screenController ? { controller: screenController, isPersonal: personalScreenSpace } : undefined,
          capabilities: new HostCapabilities(
            undefined,
            undefined,
            process.platform,
            new NativeActionReceipts(join(app.getPath("userData"), "native-action-receipts.json")),
            {
              enabled: async () => (await computerSettings!.read()).messagesEnabled,
              access: messagesAccess ?? undefined,
              onGrantMissing: () => {
                mainWindow?.webContents.send("outcomego:messages-grants-needed");
                if (process.platform === "darwin" && !mainWindow?.isFocused())
                  app.dock?.bounce("informational");
              },
            },
            screenController
              ? {
                  enabled: async () => (await computerSettings!.read()).screenControlEnabled,
                  controller: screenController,
                }
              : undefined
          ),
        });
      try {
        hostBridge = await startBridge(port);
      } catch (error) {
        if (!isAddressInUseError(error)) throw error;
        hostBridge = await startBridge(0, "127.0.0.1");
      }
      const address = hostBridge.address();
      if (!address || typeof address === "string")
        throw new Error("Local computer bridge did not start");
      machineEnrollment = new DesktopMachineEnrollment({
        machineId: localMachine.machineId,
        deviceKind: "desktop",
        hardwareFingerprint: localMachine.hardwareFingerprint,
        localUrl: `http://127.0.0.1:${address.port}`,
        localToken: bridgeToken,
        onConnection: (connection) => {
          void browserNetwork?.configure(connection);
          handleScreenEnrollmentConnectionChange(connection, {
            screenStreamClient,
            screenFrameStream,
            screenController,
          });
        },
        getToken: async () => (await authTokenStore!.read(enrollmentPartitionKey ?? undefined)).token,
        getIdentity: async () => {
          const settings = await computerSettings!.read();
          return {
            label: settings.machineLabel ?? localMachine.label,
            ...(messagesAccess
              ? {
                  messages: {
                    enabled: settings.messagesEnabled,
                    ...(await messagesAccess.permissions()),
                  },
                }
              : {}),
            ...(screenBackend
              ? {
                  screen: {
                    enabled: settings.screenControlEnabled,
                    ...await (async () => {
                      const permissions = await screenBackend.permissions();
                      screenPermissionsCoordinator?.noteReported(permissions);
                      return permissions;
                    })(),
                  },
                }
              : {}),
          };
        },
      });
      const { DesktopBrowserNetwork, NetworkConsentStore } = await import("./browser-network");
      browserNetwork = new DesktopBrowserNetwork(
        localMachine.machineId,
        new NetworkConsentStore(join(app.getPath("userData"), "browser-network-consent.json"))
      );
      powerMonitor.on("suspend", () => {
        browserNetwork?.setSuspended(true);
        screenController?.abortAll("system_suspend");
      });
      powerMonitor.on("resume", () => browserNetwork?.setSuspended(false));
      if (enrollmentServerUrl) machineEnrollment.configure(enrollmentServerUrl);

      app.on("activate", () => {
        if (BrowserWindow.getAllWindows().length === 0) void createWindow();
        else focusMainWindow();
      });
    })
    .catch((error) => {
      console.error("Failed to start OutcomeGo desktop", safeErrorMessage(error));
      app.quit();
    });
}

const flushRendererStorage = () => {
  try {
    if (app.isReady()) session?.defaultSession?.flushStorageData?.();
  } catch {
    // Best-effort flush before quitting.
  }
};

const quitOnSignal = () => {
  isQuitting = true;
  flushRendererStorage();
  app.quit();
};

process.once("SIGINT", quitOnSignal);
process.once("SIGTERM", quitOnSignal);

app.on("before-quit", (event) => {
  const server = enrollmentServerUrl;
  if (!isQuitting && explicitQuit && server && shouldStopOnQuit(explicitQuit,
    backgroundPreferences?.view().stopServiceOnQuit ?? false, canManageLocalInstallation(server, readManagedInstallation()))) {
    event.preventDefault();
    isQuitting = true;
    const timer = setTimeout(() => app.exit(), 30_000);
    void getLocalServices().then(({ manager }) => manager.service("stop", [], server))
      .catch(() => undefined).finally(() => { clearTimeout(timer); app.quit(); });
    return;
  }
  if (hasStartedQuit) return;
  hasStartedQuit = true;
  backgroundTray?.destroy();
  flushRendererStorage();
  pluginOAuth.closeAll();
  screenBotShortcut.dispose();
  screenbot.dispose();
  botDock.dispose();
  screenController?.dispose();
  screenFrameStream?.dispose();
  screenStreamClient?.stop("disposed");
  screenControlOverlay?.dispose();
  screenControlConfirmWindow?.dispose();
  screenBackend?.dispose();
  isQuitting = true;
  mainWindow?.webContents.send("outcomego:notifications:activity-changed");
  if (desktopUpdateTimer) clearInterval(desktopUpdateTimer);
  desktopUpdateTimer = null;
  desktopNotifications?.clear();
  void machineEnrollment?.stop();
  browserNetwork?.stop();
  hostBridge?.close();
  hostJobs.close();
});

nativeTheme.on("updated", () => mainWindow?.setBackgroundColor(windowBackground()));

app.on("window-all-closed", () => {
  if (!supportsTray(process.platform)) app.quit();
});
