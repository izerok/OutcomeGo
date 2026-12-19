import { PluginSelect } from "./plugins/plugin-ui";
import type {
  DingTalkStatus,
  PluginCatalogItemView,
  PluginConnectionView,
  PluginInstallView,
  PluginSettingsView,
} from "@outcomego/contracts";
import type { ConfigValue } from "@outcomego/plugin-sdk";
import {
  maskMcpArgs,
  maskMcpServersJson,
  parseMcpServersJson,
} from "@outcomego/plugin-sdk/mcp-json";
import {
  GOOGLE_PLUGIN_KEYS,
  pluginAuthorization,
} from "@outcomego/product-core/plugin-authorization";
import { clientErrorMessage } from "@outcomego/product-core/redaction";
import { translateCurrent } from "../../lib/i18n-catalog";
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  ExternalLink,
  KeyRound,
  Plus,
  Search,
} from "lucide-react";
import { Accordion } from "radix-ui";
import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api } from "../../client/outcomego-api";
import { cn } from "../../lib/cn";
import { useI18n } from "../../lib/i18n";
import { localizePlugin, localizePluginConnection } from "../../lib/plugin-i18n";
import { tokenSetupValues } from "../../lib/plugin-setup-values";
import { AnimatedCollapse } from "../ui/animated-collapse";
import { LoadingOrb } from "../ui/loading-orb";
const URL_PATTERN = /(https?:\/\/[^\s<>()（）【】[\]{}"'，。；、！？]+)/g;
const TRAILING_URL_PUNCTUATION = /[.,;:!?]+$/;

function renderLinkedText(text: string): ReactNode {
  const parts = text.split(URL_PATTERN);
  if (parts.length === 1) return text;
  return parts.map((part, index) => {
    if (index % 2 === 0) return part;
    const trailing = part.match(TRAILING_URL_PUNCTUATION)?.[0] ?? "";
    const href = trailing ? part.slice(0, -trailing.length) : part;
    if (!/^https?:\/\/[^/\s]+/i.test(href)) return part;
    return (
      <span key={`${href}-${index}`}>
        <a
          className="inline-flex items-center gap-0.5 font-medium text-foreground underline decoration-foreground/30 underline-offset-2 hover:decoration-foreground"
          href={href}
          rel="noreferrer"
          target="_blank"
        >
          {href}
          <ExternalLink className="inline size-2.5 shrink-0" />
        </a>
        {trailing}
      </span>
    );
  });
}

const loadPluginSettingsDetail = () => import("./plugin-settings-detail");
const PluginAuthSelect = lazy(() =>
  loadPluginSettingsDetail().then((module) => ({ default: module.PluginAuthSelect }))
);

import { AddPluginAccount, PluginAccountRow } from "./plugins/plugin-accounts";
import { isDshWorkField, supportsDshWorkWebhook } from "./plugins/dsh-work-webhook";
import { DshPairing } from "./plugins/dsh-pairing";
import { DeviceLinkPanel } from "./plugins/device-link-panel";
import { ExternalBotChoice, useExternalBotChoice } from "./plugins/external-bot-choice";
import { PluginMark } from "./plugins/plugin-mark";
const DingTalkSetup = lazy(() =>
  import("./plugins/dingtalk-setup").then(({ DingTalkSetup: Component }) => ({ default: Component }))
);
const NotificationSettings = lazy(() =>
  import("./plugins/notification-settings").then((module) => ({
    default: module.NotificationSettings,
  }))
);

const ExternalMessagingSettings = lazy(() =>
  import("./plugins/external-messaging-settings").then((module) => ({
    default: module.ExternalMessagingSettings,
  }))
);

type MarketplacePage = "marketplace" | "installed" | "detail" | "custom" | "manage";
type OAuthCallbackSettings = {
  oauthCallbackMode: "auto" | "desktop" | "server" | "manual";
  oauthLoopbackPort: number;
};

const primaryButton =
  "inline-flex h-[26px] shrink-0 items-center justify-center gap-1.5 cursor-pointer rounded-full bg-black px-3 text-[13px] font-medium text-white outline-none transition-opacity duration-120 ease-out enabled:hover:opacity-80 focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2 disabled:cursor-wait disabled:bg-[#77777717] disabled:text-foreground disabled:opacity-60 dark:bg-white dark:text-black dark:disabled:bg-[#77777717] dark:disabled:text-foreground";
const secondaryButton =
  "inline-flex h-[26px] shrink-0 items-center justify-center gap-1.5 cursor-pointer rounded-full bg-[#77777717] px-3 text-[13px] text-foreground outline-none transition-colors duration-120 ease-out hover:bg-[#7777772b] focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2 disabled:cursor-wait disabled:opacity-45";

const errorMessage = (cause: unknown) =>
  translateCurrent(clientErrorMessage(cause, "Plugin operation failed"));

const installFor = (data: PluginSettingsView, pluginKey: string) =>
  data.installs.find((plugin) => plugin.pluginKey === pluginKey);

const catalogPluginForInstall = (install: PluginInstallView): PluginCatalogItemView => ({
  key: install.pluginKey,
  version: install.version,
  name: install.name,
  description: install.description,
  publisher: install.publisher,
  category: "MCP",
  featured: false,
  installed: true,
  components: [
    ...(install.hasSkills ? (["skills"] as const) : []),
    ...(install.connections.length ? (["mcp"] as const) : []),
  ],
  connections: install.connections.map((connection) => ({
    key: connection.connectorKey,
    name: connection.name,
    transport: connection.transport,
    auth: connection.auth,
    tools: connection.tools,
  })),
  skills: [],
  homepageUrl: null,
  sourceUrl: null,
  sourceRevision: null,
  logoUrl: null,
  setupFields: [],
  setup: null,
});

export interface CustomMcpInput {
  name: string;
  url?: string;
  command?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  headers?: Record<string, string>;
  auth: "none" | "token" | "oauth";
  alias: string;
}

export function CustomMcpView({
  busy,
  existingNames = [],
  onBack,
  onSubmit,
}: {
  busy: boolean;
  existingNames?: string[];
  onBack: () => void;
  onSubmit: (inputs: CustomMcpInput[]) => void;
}) {
  const { t } = useI18n();
  const [transport, setTransport] = useState<"http" | "stdio">("http");
  const [name, setName] = useState("");
  const [location, setLocation] = useState("");
  const [args, setArgs] = useState("[]");
  const [cwd, setCwd] = useState("");
  const [configuration, setConfiguration] = useState("");
  const [auth, setAuth] = useState<"none" | "token" | "oauth">("none");
  const [alias, setAlias] = useState("default");
  const [mode, setMode] = useState<"form" | "json">("form");
  const [jsonText, setJsonText] = useState("");
  const [overrides, setOverrides] = useState<
    Record<number, { selected?: boolean; name?: string }>
  >({});
  const [stdioAck, setStdioAck] = useState(false);
  const [copied, setCopied] = useState(false);
  const parsedJson = useMemo(
    () => parseMcpServersJson(jsonText, existingNames),
    [jsonText, existingNames]
  );
  const previewServers = parsedJson.servers.map((server, index) => ({
    ...server,
    name: overrides[index]?.name ?? server.name,
    selected: overrides[index]?.selected ?? server.selected,
  }));
  const selectedServers = previewServers.filter((server) => server.selected);
  const selectedNames = selectedServers.map((server) => server.name.trim().toLowerCase());
  const nameConflict =
    new Set(selectedNames).size !== selectedNames.length ||
    selectedNames.some((name) =>
      existingNames.some((existing) => existing.trim().toLowerCase() === name)
    );
  const jsonValid =
    selectedServers.length > 0 &&
    selectedServers.every((server) => server.name.trim().length >= 2) &&
    !nameConflict &&
    (!selectedServers.some((server) => server.transport === "stdio") || stdioAck);
  const field =
    "h-9 w-full rounded-[8px] border border-black/10 bg-black/[0.035] px-3 text-[13px] outline-none focus:border-black/20 dark:border-white/10 dark:bg-[#222] dark:focus:border-white/20";
  const parsedConfiguration = (() => {
    if (!configuration.trim()) return {};
    try {
      const value = JSON.parse(configuration) as unknown;
      if (!value || typeof value !== "object" || Array.isArray(value)) return null;
      const entries = Object.entries(value);
      if (!entries.every((entry): entry is [string, string] => typeof entry[1] === "string")) {
        return null;
      }
      return Object.fromEntries(entries);
    } catch {
      return null;
    }
  })();
  const parsedArgs = (() => {
    try {
      const value: unknown = JSON.parse(args);
      return Array.isArray(value) && value.every((entry) => typeof entry === "string")
        ? (value as string[])
        : null;
    } catch {
      return null;
    }
  })();
  const valid =
    name.trim().length >= 2 &&
    location.trim().length > 0 &&
    parsedConfiguration !== null &&
    (transport !== "stdio" || parsedArgs !== null);
  return (
    <form
      className="bot-scrollbar min-h-0 flex-1 overflow-y-auto px-8 pb-8 pt-2 max-sm:px-5"
      onSubmit={(event) => {
        event.preventDefault();
        if (mode === "json") {
          if (!jsonValid) return;
          onSubmit(
            selectedServers.map((server) => ({
              name: server.name.trim(),
              ...(server.transport === "http"
                ? { url: server.url, headers: server.headers }
                : {
                    command: server.command,
                    args: server.args,
                    cwd: server.cwd,
                    env: server.env,
                  }),
              auth: server.auth,
              alias: alias.trim() || "default",
            }))
          );
          return;
        }
        if (!valid) return;
        onSubmit([{
          name: name.trim(),
          ...(transport === "http"
            ? { url: location.trim() }
            : {
                command: location.trim(),
                args: parsedArgs ?? [],
                cwd: cwd.trim() || undefined,
              }),
          ...(transport === "stdio"
            ? { env: parsedConfiguration ?? undefined }
            : { headers: parsedConfiguration ?? undefined }),
          auth,
          alias: alias.trim() || "default",
        }]);
      }}
    >
      <div className="mb-6">
        <h2 tabIndex={-1} className="text-[16px] font-medium">
          {t("Add custom MCP")}
        </h2>
        <p className="mt-1 text-[12px] leading-5 text-foreground-secondary">
          {t("Connect a remote MCP server or run one on your Bot’s computer.")}
        </p>
      </div>
      <div className="mb-4 inline-flex rounded-[8px] bg-black/[0.06] p-0.5 dark:bg-black/30">
        {(
          [
            ["form", t("Form")],
            ["json", t("Paste JSON")],
          ] as const
        ).map(([value, label]) => (
          <button
            className={cn(
              "h-7 rounded-[6px] px-3 text-[12px]",
              mode === value && "bg-background shadow-sm"
            )}
            key={value}
            onClick={() => setMode(value)}
            type="button"
          >
            {label}
          </button>
        ))}
      </div>
      {mode === "json" ? (
        <div className="space-y-4 rounded-[14px] bg-[#77777717] p-4">
          <label className="block text-[12px] text-foreground-secondary">
            {t("MCP configuration JSON")}
            <textarea
              aria-label={t("MCP configuration JSON")}
              className={cn(field, "mt-1.5 h-44 resize-y py-2 font-mono text-[12px]")}
              onChange={(e) => {
                setJsonText(e.target.value);
                setOverrides({});
                setStdioAck(false);
                setCopied(false);
              }}
              placeholder={
                '{\n  "mcpServers": {\n    "example": { "url": "https://example.com/mcp" }\n  }\n}'
              }
              spellCheck={false}
              value={jsonText}
            />
          </label>
          <p className="text-[12px] leading-5 text-foreground-secondary">
            {t(
              "Paste an mcpServers configuration from another MCP client. Secret values are masked in the preview and stored with the connection, never in the plugin definition."
            )}
          </p>
          {parsedJson.errors.map((error) => (
            <p className="text-[12px] text-red-600 dark:text-red-400" key={error} role="alert">
              {error}
            </p>
          ))}
          {previewServers.map((server, index) => (
            <div
              className="min-w-0 rounded-[10px] bg-background/70 p-3 dark:bg-white/[0.04]"
              key={index}
            >
              <div className="flex items-center gap-2">
                <input
                  aria-label={t("Import {name}", { name: server.name })}
                  checked={server.selected}
                  onChange={(e) => {
                    // Adding another stdio server needs a fresh acknowledgement.
                    if (server.transport === "stdio" && e.target.checked) setStdioAck(false);
                    setOverrides((prev) => ({
                      ...prev,
                      [index]: { ...prev[index], selected: e.target.checked },
                    }));
                  }}
                  type="checkbox"
                />
                <input
                  aria-label={t("Name")}
                  className={cn(field, "h-8 min-w-0 flex-1")}
                  onChange={(e) =>
                    setOverrides((prev) => ({
                      ...prev,
                      [index]: { ...prev[index], name: e.target.value },
                    }))
                  }
                  value={server.name}
                />
                <span className="shrink-0 rounded-full bg-black/[0.06] px-2 py-0.5 text-[11px] dark:bg-white/10">
                  {server.transport === "http" ? t("Remote HTTP") : t("Local stdio")}
                </span>
              </div>
              <p className="mt-1.5 break-all font-mono text-[11px] text-foreground-secondary">
                {server.transport === "http"
                  ? server.url
                  : [server.command, ...maskMcpArgs(server.args)].join(" ")}
              </p>
              {(Object.keys(server.env).length > 0 || server.cwd) && (
                <p className="mt-1 text-[11px] text-foreground-secondary">
                  {Object.keys(server.env).length > 0 &&
                    `${t("Environment")}: ${Object.keys(server.env).join(", ")}`}
                  {server.cwd && ` · cwd: ${server.cwd}`}
                </p>
              )}
              {server.secretKeys.length > 0 && (
                <p className="mt-1 text-[11px] text-foreground-secondary">
                  {t("Secrets")}: {server.secretKeys.map((key) => `${key}=••••`).join(", ")}
                </p>
              )}
              {server.warnings.map((warning) => (
                <p className="mt-1 text-[11px] text-amber-700 dark:text-amber-300" key={warning}>
                  {warning}
                </p>
              ))}
            </div>
          ))}
          {nameConflict && selectedServers.length > 0 && (
            <p className="text-[12px] text-red-600 dark:text-red-400" role="alert">
              {t("Selected servers must have unique names that are not already installed.")}
            </p>
          )}
          {selectedServers.some((server) => server.transport === "stdio") && (
            <label className="flex items-start gap-2 text-[12px] leading-5 text-amber-700 dark:text-amber-300">
              <input
                checked={stdioAck}
                className="mt-1"
                onChange={(e) => setStdioAck(e.target.checked)}
                type="checkbox"
              />
              {t(
                "Local stdio servers run commands on your Bot's computer. Only import configurations you trust."
              )}
            </label>
          )}
          {previewServers.length > 0 && (
            <button
              className={secondaryButton}
              onClick={() => {
                void navigator.clipboard
                  ?.writeText(maskMcpServersJson(previewServers))
                  .then(() => setCopied(true));
              }}
              type="button"
            >
              {copied ? t("Copied masked JSON") : t("Copy masked JSON")}
            </button>
          )}
        </div>
      ) : (
      <div className="space-y-4 rounded-[14px] bg-[#77777717] p-4">
        <label className="block text-[12px] text-foreground-secondary">
          {t("Name")}
          <input
            className={cn(field, "mt-1.5")}
            onChange={(e) => setName(e.target.value)}
            value={name}
          />
        </label>
        <div>
          <div className="mb-1.5 text-[12px] text-foreground-secondary">{t("Transport")}</div>
          <div className="inline-flex rounded-[8px] bg-black/[0.06] p-0.5 dark:bg-black/30">
            {(["http", "stdio"] as const).map((value) => (
              <button
                className={cn(
                  "h-7 rounded-[6px] px-3 text-[12px]",
                  transport === value && "bg-background shadow-sm"
                )}
                key={value}
                onClick={() => setTransport(value)}
                type="button"
              >
                {value === "http" ? t("Remote HTTP") : t("Local stdio")}
              </button>
            ))}
          </div>
        </div>
        <label className="block text-[12px] text-foreground-secondary">
          {transport === "http" ? t("MCP URL") : t("Command")}
          <input
            className={cn(field, "mt-1.5 font-mono")}
            onChange={(e) => setLocation(e.target.value)}
            placeholder={transport === "http" ? "https://example.com/mcp" : "npx"}
            value={location}
          />
        </label>
        {transport === "stdio" ? (
          <>
            <label className="block text-[12px] text-foreground-secondary">
              {t("Arguments (JSON array)")}
              <input
                className={cn(field, "mt-1.5 font-mono")}
                onChange={(e) => setArgs(e.target.value)}
                placeholder={'["-y", "@modelcontextprotocol/server-filesystem", "/workspace"]'}
                value={args}
              />
            </label>
            <label className="block text-[12px] text-foreground-secondary">
              {t("Working directory on Bot computer")}
              <input
                className={cn(field, "mt-1.5 font-mono")}
                value={cwd}
                onChange={(event) => setCwd(event.target.value)}
                placeholder="/workspace"
              />
            </label>
            <label className="block text-[12px] text-foreground-secondary">
              {t("Environment JSON (optional)")}
              <textarea
                className={cn(field, "mt-1.5 h-20 resize-none py-2 font-mono")}
                onChange={(e) => setConfiguration(e.target.value)}
                placeholder={'{"API_KEY":"value"}'}
                value={configuration}
              />
            </label>
          </>
        ) : (
          <>
            <div className="text-[12px] text-foreground-secondary">
              <span>{t("Authentication")}</span>
              <Suspense
                fallback={
                  <span
                    aria-hidden="true"
                    className={cn(
                      field,
                      "mt-1.5 flex items-center text-foreground capitalize shadow-none"
                    )}
                  >
                    {auth}
                  </span>
                }
              >
                <PluginAuthSelect
                  className={cn(field, "mt-1.5 text-foreground shadow-none")}
                  onChange={setAuth}
                  value={auth}
                />
              </Suspense>
            </div>
            <label className="block text-[12px] text-foreground-secondary">
              {t("Headers JSON (optional)")}
              <textarea
                className={cn(field, "mt-1.5 h-20 resize-none py-2 font-mono")}
                onChange={(e) => setConfiguration(e.target.value)}
                placeholder={'{"X-API-Key":"value"}'}
                value={configuration}
              />
            </label>
          </>
        )}
        <label className="block text-[12px] text-foreground-secondary">
          {t("Account label")}
          <input
            className={cn(field, "mt-1.5")}
            onChange={(e) => setAlias(e.target.value)}
            value={alias}
          />
        </label>
      </div>
      )}
      <div className="sticky bottom-0 mt-5 flex justify-end gap-2 bg-background py-3">
        <button className={secondaryButton} onClick={onBack} type="button">
          {t("Cancel")}
        </button>
        <button
          className={primaryButton}
          disabled={busy || (mode === "json" ? !jsonValid : !valid)}
          type="submit"
        >
          {busy ? <LoadingOrb aria-hidden size={12} /> : <Plus className="size-3" />}{" "}
          {mode === "json"
            ? t("Import {count} servers", { count: selectedServers.length })
            : t("Add server")}
        </button>
      </div>
    </form>
  );
}

function DetailAccordion({
  children,
  summary,
  onOpenChange,
  open = false,
}: {
  children: React.ReactNode;
  summary: React.ReactNode;
  onOpenChange?: (open: boolean) => void;
  open?: boolean;
}) {
  const [expanded, setExpanded] = useState(open);
  return (
    <Accordion.Root
      type="single"
      collapsible
      value={expanded ? "content" : ""}
      onValueChange={(value) => {
        const nextOpen = value === "content";
        setExpanded(nextOpen);
        onOpenChange?.(nextOpen);
      }}
      className="plugin-management-card overflow-hidden"
    >
      <Accordion.Item value="content">
        <Accordion.Header>
          <Accordion.Trigger className="group flex min-h-[42px] w-full cursor-pointer items-center px-3.5 py-3 text-left text-[13px] font-normal leading-[18px] outline-none transition-colors duration-120 ease-out hover:bg-black/[0.08] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500 motion-reduce:transition-none dark:hover:bg-white/[0.08]">
            <span className="flex-1">{summary}</span>
            <ChevronDown className="size-3.5 text-foreground-tertiary transition-transform duration-200 ease-out group-data-[state=open]:rotate-180 motion-reduce:transition-none" />
          </Accordion.Trigger>
        </Accordion.Header>
        <Accordion.Content forceMount inert={!expanded} aria-hidden={!expanded}>
          <AnimatedCollapse open={expanded}>{children}</AnimatedCollapse>
        </Accordion.Content>
      </Accordion.Item>
    </Accordion.Root>
  );
}

function DetailBlock({
  children,
  count,
  label,
  summary,
  onOpenChange,
  open = false,
}: {
  children: React.ReactNode;
  count: number;
  label: string;
  summary?: string;
  onOpenChange?: (open: boolean) => void;
  open?: boolean;
}) {
  const { t } = useI18n();
  const singular =
    label === "Connectors"
      ? "connector"
      : label === "Skills"
        ? "skill"
        : label === "Accounts"
          ? "account"
          : "event";
  const countLabel =
    singular === "connector"
      ? t(count === 1 ? "{count} connector" : "{count} connectors", { count })
      : singular === "skill"
        ? t(count === 1 ? "{count} skill" : "{count} skills", { count })
        : singular === "account"
          ? t(count === 1 ? "{count} account" : "{count} accounts", { count })
          : t(count === 1 ? "{count} event" : "{count} events", { count });
  return (
    <section className="mt-6">
      <h3 className="mb-2 px-3.5 text-[13px] font-normal text-foreground-tertiary">{t(label)}</h3>
      <DetailAccordion summary={summary ?? countLabel} open={open} onOpenChange={onOpenChange}>
        {children}
      </DetailAccordion>
    </section>
  );
}

function SquareToggle({
  busy,
  checked,
  label,
  onClick,
}: {
  busy: boolean;
  checked: boolean;
  label: string;
  onClick: () => void;
}) {
  return (
    <button
      aria-label={label}
      aria-pressed={checked}
      className={cn(
        "grid size-5 cursor-pointer place-items-center rounded-[6px] border outline-none transition-colors duration-120 ease-out focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2 disabled:cursor-wait",
        checked
          ? "border-black bg-black text-white dark:border-white dark:bg-white dark:text-black"
          : "border-black/15 bg-background dark:border-white/20"
      )}
      disabled={busy}
      onClick={onClick}
      type="button"
    >
      {busy ? (
        <LoadingOrb aria-hidden inverse={checked} size={12} />
      ) : checked ? (
        <Check className="size-3" strokeWidth={2.6} />
      ) : null}
    </button>
  );
}

function PluginSetupCard({
  busy,
  connection,
  focusRequest,
  plugin,
  onAuthenticate,
  onConfigureOAuth,
  onConfigureToken,
  onConfigureValues,
  onDismiss,
  onRestart,
  onCancelLink,
}: {
  busy: boolean;
  connection: PluginConnectionView;
  focusRequest: number;
  plugin: PluginCatalogItemView;
  onRestart: () => void;
  onCancelLink: (sessionId: string) => void;
  onAuthenticate: () => void;
  onConfigureOAuth: (input: { clientId: string; clientSecret: string; scope: string }) => void;
  onConfigureToken: (token: string) => void;
  onConfigureValues: (values: Record<string, string>) => void;
  onDismiss: () => void;
}) {
  const { t } = useI18n();
  const setup = supportsDshWorkWebhook(connection) && plugin.setup
    ? { ...plugin.setup, fields: plugin.setup.fields.filter((field) => !isDshWorkField(field.key)) }
    : plugin.setup;
  const [values, setValues] = useState<Record<string, string>>({});
  const [copied, setCopied] = useState<string | null>(null);
  const sectionRef = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const section = sectionRef.current;
    if (!focusRequest || !section) return;
    const target =
      section.querySelector<HTMLElement>("input:required") ??
      section.querySelector<HTMLElement>("input") ??
      section.querySelector<HTMLElement>("[data-setup-action]:not(:disabled)") ??
      section;
    section.scrollIntoView({ block: "start", behavior: "instant" });
    target.scrollIntoView({ block: "nearest", behavior: "instant" });
    target.focus({ preventScroll: true });
  }, [focusRequest]);
  useEffect(() => {
    if (connection.configured) setValues({});
  }, [connection.id, connection.configured]);
  // Declared before any early return. A messaging account must be bound to a Bot before it is linked.
  const choice = useExternalBotChoice(connection.id, connection.status !== "ready");
  if (!setup || pluginAuthorization(connection)) return null;

  const ready = connection.status === "ready";
  // A messaging account shows its code only once its Bot is chosen; until then it asks for the Bot.
  const deviceLink =
    !ready && connection.deviceLink?.sessionId && choice.loaded && (!choice.supported || choice.bound)
      ? connection.deviceLink
      : null;
  const requiresHttps =
    connection.oauthCallbackMode === "manual" && connection.manualCallbackSupported === false;
  const missingRequired = setup.fields.some(
    (field) =>
      field.required &&
      !(field.preserveWhitespace ? values[field.key] : values[field.key]?.trim())
  );
  const copy = async (label: string, value: string) => {
    await navigator.clipboard.writeText(value);
    setCopied(label);
    window.setTimeout(() => setCopied(null), 1_500);
  };
  const submit = () => {
    if (!choice.supported) return proceed();
    // Bind first: a linked account with no Bot would receive messages with nowhere to send them.
    void choice.save().then((bound) => {
      if (bound) proceed();
    });
  };
  const proceed = () => {
    if (setup.kind === "token") {
      if (connection.configured) onAuthenticate();
      else {
        // Save the token together with any other setup fields, such as an MCP URL.
        const submitted = tokenSetupValues(setup.fields, values);
        if (submitted) onConfigureValues(submitted);
        else onConfigureToken(values.token?.trim() ?? "");
      }
      return;
    }
    if (setup.kind === "oauth_client" && (!connection.configured || Object.keys(values).length)) {
      onConfigureOAuth({
        clientId: values.clientId?.trim() ?? "",
        clientSecret: values.clientSecret ?? "",
        scope: values.scope?.trim() || setup.requiredScopes.join(" "),
      });
      return;
    }
    // A "none" setup still collects its declared fields; connecting before
    // saving them leaves the connector's placeholders unresolved.
    if (setup.kind === "none" && !connection.configured && setup.fields.length) {
      onConfigureValues(
        Object.fromEntries(
          setup.fields
            .filter((field) =>
              field.preserveWhitespace ? Boolean(values[field.key]) : Boolean(values[field.key]?.trim())
            )
            .map((field) => [
              field.key,
              field.secret || field.preserveWhitespace ? values[field.key]! : values[field.key]!.trim(),
            ])
        )
      );
      return;
    }
    onAuthenticate();
  };
  const actionLabel = ready
    ? t("Connected")
    : setup.kind === "token"
      ? connection.configured
        ? t("Reconnect")
        : t("Save token and connect")
      : setup.kind === "oauth_client"
        ? connection.configured
          ? t("Authorize account")
          : t("Save credentials and continue")
        : setup.kind === "none"
          ? t("Connect")
          : t("Continue to authorization");

  return (
    <section
      ref={sectionRef}
      tabIndex={-1}
      aria-label={setup.title}
      className={cn(
        "mt-5 overflow-hidden rounded-[12px] border",
        ready
          ? "border-emerald-500/20 bg-emerald-500/[0.045]"
          : "border-black/[0.07] bg-black/[0.025] dark:border-white/[0.08] dark:bg-white/[0.035]"
      )}
    >
      <div className="flex items-start gap-3 px-4 py-3.5">
        <span
          className={cn(
            "mt-0.5 grid size-7 shrink-0 place-items-center rounded-full",
            ready
              ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
              : "bg-black/[0.06] text-foreground-secondary dark:bg-white/[0.08]"
          )}
        >
          {ready ? (
            <Check className="size-3.5" strokeWidth={2.4} />
          ) : (
            <KeyRound className="size-3.5" />
          )}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-3">
            <div className="text-[12px] font-medium">
              {ready ? t("{name} is connected", { name: plugin.name }) : setup.title}
            </div>
            {setup.dashboardUrl || setup.documentationUrl ? (
              <div className="flex shrink-0 items-center gap-3">
                {setup.dashboardUrl ? (
                  <a
                    className="inline-flex shrink-0 items-center gap-1 text-[10px] font-medium text-foreground underline decoration-foreground/30 underline-offset-2 hover:decoration-foreground"
                    href={setup.dashboardUrl}
                    rel="noreferrer"
                    target="_blank"
                  >
                    {t("Open console")} <ExternalLink className="size-2.5" />
                  </a>
                ) : null}
                {setup.documentationUrl ? (
                  <a
                    className="inline-flex shrink-0 items-center gap-1 text-[10px] text-foreground-tertiary hover:text-foreground"
                    href={setup.documentationUrl}
                    rel="noreferrer"
                    target="_blank"
                  >
                    {t("Setup guide")} <ExternalLink className="size-2.5" />
                  </a>
                ) : null}
              </div>
            ) : null}
          </div>
          <p className="mt-0.5 text-[10.5px] leading-4 text-foreground-secondary">
            {ready
              ? t("{count} tools are available from this account.", {
                  count: connection.tools.length,
                })
              : renderLinkedText(setup.description)}
          </p>
        </div>
      </div>

      {!ready ? (
        <div className="border-t border-black/[0.055] px-4 py-4 dark:border-white/[0.07]">
          {setup.steps.length ? (
            <ol className="grid gap-2.5">
              {setup.steps.map((step, index) => (
                <li
                  className="flex gap-2.5 text-[10.5px] leading-4 text-foreground-secondary"
                  key={step}
                >
                  <span className="grid size-[18px] shrink-0 place-items-center rounded-full border border-black/10 text-[9px] font-medium text-foreground dark:border-white/15">
                    {index + 1}
                  </span>
                  <span>{renderLinkedText(step)}</span>
                </li>
              ))}
            </ol>
          ) : null}

          {requiresHttps ? (
            <p className="mt-3 text-[10px] leading-4 text-foreground-secondary">
              {t(
                "This provider requires an HTTPS OutcomeGo address. Configure Tailscale Serve or your own HTTPS domain before signing in. Callback paste is not supported."
              )}
            </p>
          ) : setup.kind === "oauth_client" && connection.oauthRedirectUrl ? (
            <div className="mt-3 rounded-[8px] border border-black/[0.06] bg-background px-3 py-2.5 dark:border-white/[0.08] dark:bg-black/15">
              <div className="flex items-center justify-between gap-3">
                <span className="text-[9.5px] font-medium uppercase tracking-[0.04em] text-foreground-tertiary">
                  {connection.oauthCallbackMode === "manual"
                    ? t("Manual callback URI")
                    : t("Authorized redirect URI")}
                </span>
                <button
                  className="inline-flex items-center gap-1 text-[9.5px] text-foreground-secondary hover:text-foreground"
                  onClick={() => void copy("callback", connection.oauthRedirectUrl ?? "")}
                  type="button"
                >
                  {copied === "callback" ? (
                    <Check className="size-3" />
                  ) : (
                    <Copy className="size-3" />
                  )}
                  {copied === "callback" ? t("Copied") : t("Copy")}
                </button>
              </div>
              <code className="mt-1 block select-all break-all text-[10px] text-foreground">
                {connection.oauthRedirectUrl}
              </code>
              {
                <p className="mt-2 text-[10px] leading-4 text-foreground-secondary">
                  {connection.oauthCallbackMode === "manual"
                    ? GOOGLE_PLUGIN_KEYS.includes(plugin.key)
                      ? t(
                          "Your server uses HTTP. For Google, create a Desktop app OAuth client. Approve access in your browser, then paste the complete callback URL into OutcomeGo on this device."
                        )
                      : t(
                          "Approve access in your browser, then paste the complete callback URL into OutcomeGo on this device, even if the localhost page cannot load."
                        )
                    : t(
                        "Register this exact URL with your provider’s Web application OAuth client. HTTPS sign-in returns automatically on desktop or iOS."
                      )}
                </p>
              }
            </div>
          ) : null}

          {setup.requiredScopes.length ? (
            <details className="animated-disclosure mt-3 text-[10px] text-foreground-secondary">
              <summary className="cursor-pointer select-none text-foreground-secondary">
                {t("Required provider scopes ({count})", { count: setup.requiredScopes.length })}
              </summary>
              <div className="mt-2 flex items-start gap-2 rounded-[8px] bg-black/[0.025] p-2.5 dark:bg-black/15">
                <code className="min-w-0 flex-1 whitespace-pre-wrap break-all leading-4">
                  {setup.requiredScopes.join("\n")}
                </code>
                <button
                  aria-label={t("Copy required scopes")}
                  className="grid size-6 shrink-0 place-items-center rounded-[6px] hover:bg-black/[0.05] dark:hover:bg-white/[0.06]"
                  onClick={() => void copy("scopes", setup.requiredScopes.join(" "))}
                  type="button"
                >
                  {copied === "scopes" ? <Check className="size-3" /> : <Copy className="size-3" />}
                </button>
              </div>
            </details>
          ) : null}

          {setup.fields.length && !connection.configured ? (
            <div className="mt-3 grid grid-cols-2 gap-2 max-sm:grid-cols-1">
              {setup.fields.map((field) => (
                <label className="space-y-1" key={field.key}>
                  <span className="block text-[10px] font-medium text-foreground-secondary">
                    {field.label}
                  </span>
                  <input
                    aria-label={field.label}
                    required={field.required}
                    className="h-8 w-full rounded-[7px] border border-black/[0.08] bg-background px-2.5 text-[10.5px] outline-none placeholder:text-foreground-tertiary focus:border-black/20 dark:border-white/10 dark:bg-[#1d1d1d] dark:focus:border-white/20"
                    onChange={(event) =>
                      setValues((current) => ({ ...current, [field.key]: event.target.value }))
                    }
                    placeholder={field.placeholder}
                    type={field.secret ? "password" : "text"}
                    value={values[field.key] ?? ""}
                  />
                  {field.helpText ? (
                    <span className="block text-[9.5px] leading-3.5 text-foreground-tertiary">
                      {renderLinkedText(field.helpText)}
                    </span>
                  ) : null}
                </label>
              ))}
            </div>
          ) : connection.configured && setup.fields.length ? (
            <div className="mt-3 text-[10px] text-foreground-secondary">
              {t("Settings saved.")}{" "}
              {connection.status === "ready"
                ? t("Connection verified.")
                : t("A successful connection is required to verify access.")}
            </div>
          ) : null}

          {deviceLink ? null : <ExternalBotChoice choice={choice} disabled={busy} />}
          {connection.statusMessage ? (
            <p className="mt-3 text-[10px] leading-4 text-foreground-tertiary">
              {connection.statusMessage}
            </p>
          ) : null}
          {deviceLink ? (
            <DeviceLinkPanel
              link={deviceLink}
              busy={busy}
              onNewCode={onRestart}
              onCancel={() => onCancelLink(deviceLink.sessionId)}
            />
          ) : (
            <>
              <button
                data-setup-action
                className={cn(primaryButton, "mt-3")}
                disabled={
                  busy ||
                  choice.saving ||
                  requiresHttps ||
                  (choice.supported && !choice.botId) ||
                  (!connection.configured && missingRequired)
                }
                onClick={submit}
                type="button"
              >
                {busy || choice.saving ? <LoadingOrb aria-hidden size={12} /> : null}
                {requiresHttps ? t("HTTPS required") : actionLabel}
              </button>
              <button
                className={cn(secondaryButton, "ml-2")}
                type="button"
                disabled={busy}
                onClick={onDismiss}
              >
                {t("Set up later")}
              </button>
            </>
          )}
        </div>
      ) : null}
    </section>
  );
}

function ConnectionSettingsRow({
  busy,
  connection,
  setup,
  onAuthenticate,
  onConfigureOAuth,
  onConfigureCallback,
  onConfigureToken,
  onConfigureValues,
  onInstructions,
  onRename,
  onRestart,
}: {
  busy: boolean;
  connection: PluginConnectionView;
  setup?: PluginCatalogItemView["setup"];
  onAuthenticate: () => void;
  onConfigureOAuth: (input: { clientId: string; clientSecret: string; scope: string }) => void;
  onConfigureCallback?: (input: OAuthCallbackSettings) => void;
  onConfigureToken: (token: string) => void;
  onConfigureValues?: (values: Record<string, string>) => void;
  onInstructions: (instructions: string) => void;
  onRename: (alias: string) => void;
  onRestart: () => void;
}) {
  const { t } = useI18n();
  const [alias, setAlias] = useState(connection.alias);
  const [instructions, setInstructions] = useState(connection.instructions);
  const [token, setToken] = useState("");
  const [setupFieldValues, setSetupFieldValues] = useState<Record<string, string>>({});
  const [configuredFields, setConfiguredFields] = useState<string[]>([]);
  const setupFields = supportsDshWorkWebhook(connection) ? setup?.fields.filter((field) => !isDshWorkField(field.key)) : setup?.fields;
  const [oauthClientId, setOauthClientId] = useState("");
  const [oauthClientSecret, setOauthClientSecret] = useState("");
  const [oauthScope, setOauthScope] = useState("");
  const [callbackMode, setCallbackMode] =
    useState<OAuthCallbackSettings["oauthCallbackMode"]>("auto");
  const [manualSupported, setManualSupported] = useState(true);
  useEffect(() => {
    let active = true;
    void api
      .pluginConfiguration(connection.id)
      .then((config) => {
        if (active) {
          setCallbackMode(config.oauthCallbackMode ?? "auto");
          setManualSupported(config.manualCallbackSupported !== false);
          setConfiguredFields([
            ...new Set([
              ...(config.configuredFields ?? []),
              ...Object.keys(config.values ?? {}),
              ...(config.configuredSecrets ?? []),
            ]),
          ]);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [connection.id, connection.revision]);
  const [callbackPort, setCallbackPort] = useState(connection.oauthLoopbackPort ?? 0);
  const field =
    "h-8 rounded-[7px] border border-black/[0.08] bg-background px-2 text-[10.5px] outline-none dark:border-white/10 dark:bg-[#1d1d1d]";
  useEffect(() => setAlias(connection.alias), [connection.alias]);
  useEffect(() => setInstructions(connection.instructions), [connection.instructions]);
  useEffect(() => {
    setCallbackPort(connection.oauthLoopbackPort ?? 0);
  }, [connection.oauthLoopbackPort]);
  return (
    <div className="border-t border-black/[0.055] px-3 py-3 first:border-t-0 dark:border-white/[0.065]">
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-[11.5px] font-medium">
          {connection.name} · {connection.alias}
        </span>
        <span className="text-[10px] capitalize text-foreground-tertiary">
          {connection.transport} · {connection.status.replace("_", " ")}
        </span>
        {connection.auth === "oauth" && connection.status !== "ready" ? (
          <button
            className={secondaryButton}
            disabled={busy}
            onClick={onAuthenticate}
            type="button"
          >
            {t("Authenticate")}
          </button>
        ) : null}
        <button className={secondaryButton} disabled={busy} onClick={onRestart} type="button">
          {t("Restart")}
        </button>
      </div>
      <div className="mt-3 grid grid-cols-[minmax(110px,0.7fr)_minmax(180px,1.4fr)_auto] gap-2 max-sm:grid-cols-1">
        <input
          aria-label={t("Account alias")}
          className={field}
          onChange={(e) => setAlias(e.target.value)}
          value={alias}
        />
        <input
          aria-label={t("Connector instructions")}
          className={field}
          onChange={(e) => setInstructions(e.target.value)}
          placeholder={t("Instructions, e.g. reply in threads")}
          value={instructions}
        />
        <div className="flex gap-1.5">
          <button
            className={secondaryButton}
            disabled={busy || alias.trim() === connection.alias}
            onClick={() => onRename(alias.trim())}
            type="button"
          >
            {t("Rename")}
          </button>
          <button
            className={secondaryButton}
            disabled={busy || instructions.trim() === connection.instructions}
            onClick={() => onInstructions(instructions)}
            type="button"
          >
            {t("Save")}
          </button>
        </div>
      </div>
      {setup?.kind === "none" && setupFields?.length && onConfigureValues ? (
        <form
          className="mt-3 rounded-[9px] bg-black/[0.035] p-3 dark:bg-black/20"
          onSubmit={(event) => {
            event.preventDefault();
            const submitted = Object.fromEntries(
              setupFields
                .filter((field) =>
                  field.preserveWhitespace
                    ? Boolean(setupFieldValues[field.key])
                    : Boolean(setupFieldValues[field.key]?.trim())
                )
                .map((field) => [
                  field.key,
                  field.secret || field.preserveWhitespace
                    ? setupFieldValues[field.key]!
                    : setupFieldValues[field.key]!.trim(),
                ])
            );
            if (!Object.keys(submitted).length) return;
            onConfigureValues(submitted);
            setSetupFieldValues({});
          }}
        >
          <div className="grid grid-cols-2 gap-2 max-sm:grid-cols-1">
            {setupFields.map((fieldItem) => {
              const saved = configuredFields.includes(fieldItem.key);
              return (
                <label className="space-y-1" key={fieldItem.key}>
                  <span className="block text-[10.5px] text-foreground-secondary">
                    {fieldItem.label} · {saved ? t("Saved") : t("Not set")}
                  </span>
                  <input
                    aria-label={fieldItem.label}
                    className={cn(field, "w-full")}
                    onChange={(event) =>
                      setSetupFieldValues((current) => ({
                        ...current,
                        [fieldItem.key]: event.target.value,
                      }))
                    }
                    placeholder={
                      saved ? t("Enter a new value to replace it") : (fieldItem.placeholder ?? "")
                    }
                    type={fieldItem.secret ? "password" : "text"}
                    value={setupFieldValues[fieldItem.key] ?? ""}
                  />
                  {fieldItem.helpText ? (
                    <span className="block text-[9.5px] leading-3.5 text-foreground-tertiary">
                      {fieldItem.helpText}
                    </span>
                  ) : null}
                </label>
              );
            })}
          </div>
          <button
            className={cn(secondaryButton, "mt-2")}
            disabled={
              busy ||
              !setupFields.some((fieldItem) =>
                fieldItem.preserveWhitespace
                  ? Boolean(setupFieldValues[fieldItem.key])
                  : Boolean(setupFieldValues[fieldItem.key]?.trim())
              )
            }
            type="submit"
          >
            {t("Save")}
          </button>
        </form>
      ) : null}
      {connection.auth === "token" && connection.status !== "ready" ? (
        <div className="mt-2 flex gap-2">
          <input
            aria-label={t("Bearer token")}
            className={cn(field, "min-w-0 flex-1 font-mono")}
            onChange={(e) => setToken(e.target.value)}
            placeholder={t("Bearer token")}
            type="password"
            value={token}
          />
          <button
            className={secondaryButton}
            disabled={busy || !token}
            onClick={() => onConfigureToken(token)}
            type="button"
          >
            {t("Save token")}
          </button>
        </div>
      ) : null}
      {connection.auth === "oauth" && onConfigureCallback ? (
        <div className="mt-3 grid gap-2 text-[10.5px]">
          <label className="grid gap-1">
            {t("Sign-in callback")}
            <PluginSelect
              className={field}
              label={t("Sign-in callback")}
              value={callbackMode}
              onChange={(value) =>
                setCallbackMode(value as OAuthCallbackSettings["oauthCallbackMode"])
              }
              options={[
                { value: "auto", label: t("Automatic (recommended)") },
                { value: "manual", label: t("Paste callback URL"), disabled: !manualSupported },
                { value: "desktop", label: t("Desktop listener (advanced)") },
                { value: "server", label: t("Server callback") },
              ]}
            />
          </label>
          {callbackMode === "desktop" && (
            <label className="grid gap-1">
              {t("Desktop callback port (0 = automatic)")}
              <input
                className={field}
                aria-label={t("Desktop callback port")}
                type="number"
                min={0}
                max={65535}
                value={callbackPort}
                onChange={(event) => setCallbackPort(Number(event.target.value))}
              />
            </label>
          )}
          <p className="text-foreground-secondary">
            {t(
              "Automatic uses HTTPS when your server has it, or callback paste for HTTP. For Google use a Web application client with HTTPS, or a Desktop app client for manual paste. Changing the method may require a new provider client."
            )}
          </p>
          {!manualSupported && (
            <p className="text-foreground-secondary">
              {t(
                "This provider requires an HTTPS server callback. Use Tailscale Serve or your own HTTPS domain."
              )}
            </p>
          )}
          <button
            className={cn(secondaryButton, "justify-self-start")}
            type="button"
            disabled={busy}
            onClick={() =>
              onConfigureCallback({
                oauthCallbackMode: callbackMode,
                oauthLoopbackPort: callbackPort,
              })
            }
          >
            {t("Save callback settings")}
          </button>
        </div>
      ) : null}
      {connection.auth === "oauth" && connection.status !== "ready" ? (
        <div className="mt-3 rounded-[9px] bg-black/[0.035] p-3 dark:bg-black/20">
          <div className="mb-2 text-[10.5px] leading-4 text-foreground-secondary">
            {connection.oauthCallbackMode === "manual"
              ? t(
                  "Manual sign-in uses a loopback callback. For Google, create a Desktop app client:"
                )
              : t("Current callback URL (save callback settings before registering it):")}
            <code className="mt-1 block select-all break-all text-[10px] text-foreground">
              {connection.oauthRedirectUrl}
            </code>
          </div>
          <div className="grid grid-cols-2 gap-2 max-sm:grid-cols-1">
            <input
              aria-label={t("OAuth client ID")}
              className={field}
              onChange={(event) => setOauthClientId(event.target.value)}
              placeholder={t("OAuth client ID")}
              value={oauthClientId}
            />
            <input
              aria-label={t("OAuth client secret")}
              className={field}
              onChange={(event) => setOauthClientSecret(event.target.value)}
              placeholder={t("OAuth client secret (optional)")}
              type="password"
              value={oauthClientSecret}
            />
            <input
              aria-label={t("OAuth scopes")}
              className={cn(field, "col-span-2 max-sm:col-span-1")}
              onChange={(event) => setOauthScope(event.target.value)}
              placeholder={t("Scopes (optional, space separated)")}
              value={oauthScope}
            />
          </div>
          <button
            className={cn(secondaryButton, "mt-2")}
            disabled={busy || !oauthClientId.trim()}
            onClick={() =>
              onConfigureOAuth({
                clientId: oauthClientId.trim(),
                clientSecret: oauthClientSecret,
                scope: oauthScope.trim(),
              })
            }
            type="button"
          >
            {t("Save client and authenticate")}
          </button>
        </div>
      ) : null}
    </div>
  );
}

export function PluginDetail({
  advancedSettings,
  busy,
  data,
  plugin: sourcePlugin,
  onAddAccount,
  onAuthenticate,
  onCancelAuthentication,
  onCancelDeviceLink,
  onConfigureToken,
  onConfigureOAuth,
  onConfigureCallback,
  onConfigureValues,
  onInstructions,
  onInstall,
  onRemoveAccount,
  onRename,
  onRemove,
  onRestart,
  onToggle,
  onUpdateEnvironment,
  onUseRecipe,
  onDingTalkStatusChange,
  onPaired,
}: {
  busy: string | null;
  data: PluginSettingsView;
  plugin: PluginCatalogItemView;
  onAddAccount: (connection: PluginConnectionView, alias: string, onCreated: () => void) => void;
  onAuthenticate: (connection: PluginConnectionView, force?: boolean) => void;
  onCancelAuthentication: (connection: PluginConnectionView) => void;
  onCancelDeviceLink: (connection: PluginConnectionView, sessionId: string) => void;
  onConfigureToken: (connection: PluginConnectionView, token: string) => void;
  onConfigureOAuth: (
    connection: PluginConnectionView,
    input: { clientId: string; clientSecret: string; scope: string }
  ) => void;
  onConfigureCallback?: (connection: PluginConnectionView, input: OAuthCallbackSettings) => void;
  onConfigureValues: (connection: PluginConnectionView, values: Record<string, string>) => void;
  onInstructions: (connection: PluginConnectionView, instructions: string) => void;
  onInstall: (plugin: PluginCatalogItemView, values?: Record<string, ConfigValue>) => void;
  onRemoveAccount: (connection: PluginConnectionView) => void;
  onRename: (connection: PluginConnectionView, alias: string) => Promise<boolean>;
  onRemove: (plugin: PluginCatalogItemView) => void;
  onRestart: (connection: PluginConnectionView) => void;
  onToggle: (connection: PluginConnectionView) => void;
  onUpdateEnvironment?: (
    plugin: PluginCatalogItemView,
    values: Record<string, string>
  ) => Promise<boolean>;
  advancedSettings?: React.ReactNode;
  onUseRecipe?: (prompt: string) => void;
  onDingTalkStatusChange?: (status: DingTalkStatus) => void;
  onPaired?: () => Promise<unknown>;
}) {
  const { locale, t } = useI18n();
  const plugin = localizePlugin(sourcePlugin, locale, t);
  const [setupValues, setSetupValues] = useState<Record<string, ConfigValue>>({});
  const [environmentValues, setEnvironmentValues] = useState<Record<string, string>>({});
  const [setupRequest, setSetupRequest] = useState<{ accountId: string; sequence: number } | null>(
    null
  );
  const [dismissedSetupIds, setDismissedSetupIds] = useState<string[]>([]);
  const install = installFor(data, plugin.key);
  const enterpriseBlocked =
    install?.enterpriseGovernance?.state === "revoked" ||
    install?.enterpriseGovernance?.state === "policy_unavailable";
  const setupFieldHasValue = (field: PluginCatalogItemView["setupFields"][number]) => {
    const value = setupValues[field.key] ?? field.default;
    if (field.type === "boolean") return value === true;
    if (field.enum && !field.enum.includes(value as ConfigValue)) return false;
    if (value === undefined || value === null) return false;
    return typeof value === "string" ? value.trim().length > 0 : true;
  };
  const connections = (install?.connections ?? []).map((connection) =>
    localizePluginConnection(connection, locale, t)
  );
  const setupConnection =
    connections.find((c) => c.id === setupRequest?.accountId && c.status !== "ready") ??
    connections.find(
      (c) =>
        !dismissedSetupIds.includes(c.id) &&
        c.status !== "ready" &&
        (!c.configured || plugin.setup?.kind === "none")
    );
  const recentActivity = data.activity
    .filter((entry) => entry.pluginKey === plugin.key)
    .slice(0, 8);
  const dshSetup = setupConnection && supportsDshWorkWebhook(setupConnection);
  const setupCard = !enterpriseBlocked && setupConnection && plugin.setup ? <PluginSetupCard
    key={setupConnection.id}
    busy={busy === setupConnection.id}
    connection={setupConnection}
    focusRequest={!dshSetup && setupRequest?.accountId === setupConnection.id ? setupRequest.sequence : 0}
    onAuthenticate={() => onAuthenticate(setupConnection)}
    onConfigureOAuth={input => onConfigureOAuth(setupConnection, input)}
    onConfigureToken={token => onConfigureToken(setupConnection, token)}
    onConfigureValues={values => onConfigureValues(setupConnection, values)}
    onDismiss={() => {
      setDismissedSetupIds(ids => [...ids, setupConnection.id]);
      setSetupRequest(null);
    }}
    onRestart={() => onRestart(setupConnection)}
    onCancelLink={sessionId => onCancelDeviceLink(setupConnection, sessionId)}
    plugin={plugin}
  /> : null;
  return (
    <div className="bot-scrollbar min-h-0 flex-1 overflow-y-auto px-8 pb-8 max-sm:px-5">
      <div className="group/plugin-heading flex items-center gap-3 pt-1">
        <PluginMark logoUrl={plugin.logoUrl} name={plugin.name} size="lg" />
        <div className="min-w-0 flex-1 pt-1">
          <h1 tabIndex={-1} className="flex items-center gap-1.5 text-[16px] font-medium">
            {plugin.name}
          </h1>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-[12px] text-foreground-secondary">
            <span>{plugin.publisher}</span>
            {plugin.sourceUrl || plugin.homepageUrl ? (
              <a
                className="inline-flex items-center gap-1 hover:text-foreground"
                href={plugin.sourceUrl ?? plugin.homepageUrl ?? undefined}
                rel="noreferrer"
                target="_blank"
              >
                {plugin.sourceUrl ? t("View Source") : t("Website")}{" "}
                <ExternalLink className="size-2.5" />
              </a>
            ) : null}
          </div>
        </div>
        {!install ? (
          <button
            className={cn(primaryButton, "h-9 px-4")}
            disabled={
              busy === plugin.key ||
              plugin.setupFields.some((field) => field.required && !setupFieldHasValue(field))
            }
            onClick={() => onInstall(plugin, setupValues)}
            type="button"
          >
            {busy === plugin.key ? <LoadingOrb aria-hidden size={12} /> : null}
            {t("Add")}
          </button>
        ) : (
          <button
            className={cn(secondaryButton, "h-9 px-4")}
            disabled={busy === plugin.key}
            onClick={() => onRemove(plugin)}
            type="button"
          >
            {t("Uninstall")}
          </button>
        )}
      </div>
      <p className="mt-4 max-w-[720px] text-[12px] leading-[18px] text-foreground-secondary">
        {plugin.description}
      </p>

      {enterpriseBlocked ? (
        <div
          role="alert"
          data-testid="enterprise-plugin-revoked-banner"
          className="mt-4 max-w-[720px] rounded-[10px] border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-[12px] leading-5 text-amber-800 dark:text-amber-200"
        >
          <div className="font-medium">
            {install?.enterpriseGovernance?.state === "policy_unavailable"
              ? "暂时无法连接企业 Hub 校验插件权限"
              : "企业权限已收回"}
          </div>
          <p className="mt-1">
            {install?.enterpriseGovernance?.reason ||
              "管理员已收回你所在部门对该插件的使用权限，已停止新操作与工具调用；本地历史凭据已保留，你可随时点击右上角「卸载」或断开/移除账号。"}
          </p>
        </div>
      ) : install?.enterpriseGovernance?.usageGuidelines ? (
        <div className="mt-3 max-w-[720px] rounded-[10px] bg-black/[0.03] px-3.5 py-2.5 text-[12px] leading-5 text-foreground-secondary dark:bg-white/[0.04]">
          <span className="font-medium text-foreground">企业使用规范：</span>
          {install.enterpriseGovernance.usageGuidelines}
        </div>
      ) : null}

      {install?.status === "installed" && !enterpriseBlocked && plugin.key === "dingtalk-workspace" ? (
        <Suspense fallback={null}>
          <DingTalkSetup onStatusChange={onDingTalkStatusChange} />
        </Suspense>
      ) : null}
      {plugin.usageTips?.length ? <section className="mt-6" aria-label={t("Usage tips")}>
        <h3 className="mb-2 text-[13px] font-medium">{t("Usage tips")}</h3>
        <p className="mb-3 text-[12px] text-foreground-secondary">{t("Choose a recipe to fill your Bot’s message box. Review and send it when ready.")}</p>
        <div className="grid gap-2 sm:grid-cols-2">{plugin.usageTips.map((tip) => <button key={tip.title} type="button"
          disabled={!install || !onUseRecipe || enterpriseBlocked} onClick={() => onUseRecipe?.(tip.prompt)}
          className="rounded-[10px] bg-foreground/[0.045] p-3 text-left hover:bg-foreground/[0.08] disabled:opacity-45">
          <span className="block text-[12px] font-medium">{tip.title}</span>
          <span className="mt-1 block text-[11px] leading-4 text-foreground-secondary">{tip.prompt}</span>
        </button>)}</div>
        {!onUseRecipe ? <p className="mt-2 text-[12px] text-foreground-secondary">{t("Create a Bot to use these recipes.")}</p> : null}
      </section> : null}

      {plugin.installationSteps?.length ? (
        <details
          className="animated-disclosure mt-4 text-[12px]"
          open={!install && plugin.setupFields.some((field) => field.required)}
        >
          <summary className="cursor-pointer">{t("Installation steps")}</summary>
          <ol className="mt-2 list-decimal space-y-1 pl-5">
            {plugin.installationSteps.map((step) => (
              <li key={step}>{renderLinkedText(step)}</li>
            ))}
          </ol>
        </details>
      ) : null}
      {!install && plugin.setup ? (
        <details className="animated-disclosure mt-3 text-[12px]">
          <summary className="cursor-pointer">
            {t("Provider setup: {title}", { title: plugin.setup.title })}
          </summary>
          <p className="mt-2">{renderLinkedText(plugin.setup.description)}</p>
          <ol className="mt-2 list-decimal space-y-1 pl-5">
            {plugin.setup.steps.map((step) => (
              <li key={step}>{renderLinkedText(step)}</li>
            ))}
          </ol>
          <div className="mt-2 flex flex-wrap items-center gap-3">
            {plugin.setup.dashboardUrl && (
              <a
                href={plugin.setup.dashboardUrl}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 underline"
              >
                {t("Open console")} <ExternalLink className="size-3" />
              </a>
            )}
            {plugin.setup.documentationUrl && (
              <a
                href={plugin.setup.documentationUrl}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 underline"
              >
                {t("Provider setup guide")} <ExternalLink className="size-3" />
              </a>
            )}
          </div>
        </details>
      ) : null}
      {!install && plugin.setupFields.length ? (
        <div className="mt-5 grid grid-cols-2 gap-2 rounded-[10px] bg-black/[0.035] p-3 dark:bg-white/[0.045] max-sm:grid-cols-1">
          {plugin.setupFields.map((field) => (
            <label className="space-y-1" key={field.key}>
              {field.type === "boolean" ? (
                <span className="flex items-center gap-2 text-[10.5px] text-foreground-secondary">
                  <input
                    checked={setupValues[field.key] === true}
                    onChange={(event) =>
                      setSetupValues((current) => ({ ...current, [field.key]: event.target.checked }))
                    }
                    type="checkbox"
                  />
                  {field.label}
                </span>
              ) : field.enum ? (
                <>
                  <span className="block text-[10.5px] text-foreground-secondary">{field.label}</span>
                  <select
                    className="h-8 w-full rounded-[7px] border border-black/[0.08] bg-background px-2.5 text-[11px] outline-none dark:border-white/[0.09]"
                    onChange={(event) => {
                      const selected = field.enum!.find((value) => String(value) === event.target.value);
                      if (selected !== undefined)
                        setSetupValues((current) => ({ ...current, [field.key]: selected }));
                    }}
                    value={String(setupValues[field.key] ?? field.default ?? "")}
                  >
                    <option value="">Choose…</option>
                    {field.enum.map((value) => (
                      <option key={String(value)} value={String(value)}>
                        {String(value)}
                      </option>
                    ))}
                  </select>
                </>
              ) : (
                <>
                  <span className="block text-[10.5px] text-foreground-secondary">{field.label}</span>
                  <input
                    className="h-8 w-full rounded-[7px] border border-black/[0.08] bg-background px-2.5 text-[11px] outline-none placeholder:text-foreground-tertiary dark:border-white/[0.09]"
                    onChange={(event) =>
                      setSetupValues((current) => ({ ...current, [field.key]: event.target.value }))
                    }
                    placeholder={field.placeholder}
                    type={field.secret ? "password" : "text"}
                    value={String(setupValues[field.key] ?? "")}
                  />
                </>
              )}
              {field.helpText ? (
                <span className="block text-[9.5px] leading-3.5 text-foreground-tertiary">
                  {field.helpText}
                </span>
              ) : null}
            </label>
          ))}
        </div>
      ) : null}
      {install && onUpdateEnvironment && plugin.setupFields.some((field) => field.environment) ? (
        <form
          className="mt-5 rounded-[10px] bg-black/[0.035] p-3 dark:bg-white/[0.045]"
          onSubmit={(event) => {
            event.preventDefault();
            const values = Object.fromEntries(
              Object.entries(environmentValues).filter(([, value]) => value.trim())
            );
            void onUpdateEnvironment(plugin, values).then((saved) => {
              if (saved) setEnvironmentValues({});
            });
          }}
        >
          <div className="grid grid-cols-2 gap-2 max-sm:grid-cols-1">
            {plugin.setupFields
              .filter((field) => field.environment)
              .map((field) => (
                <label className="space-y-1" key={field.key}>
                  <span className="block text-[10.5px] text-foreground-secondary">
                    {field.label} ·{" "}
                    {install.configuredEnvironment?.includes(field.environment!)
                      ? t("Saved")
                      : t("Not set")}
                  </span>
                  <input
                    className="h-8 w-full rounded-[7px] border border-black/[0.08] bg-background px-2.5 text-[11px] outline-none dark:border-white/[0.09]"
                    onChange={(event) =>
                      setEnvironmentValues((current) => ({
                        ...current,
                        [field.key]: event.target.value,
                      }))
                    }
                    placeholder={t("Enter a new value to replace it")}
                    type={field.secret ? "password" : "text"}
                    value={environmentValues[field.key] ?? ""}
                  />
                </label>
              ))}
          </div>
          <button
            className={cn(secondaryButton, "mt-2 h-8 px-3")}
            disabled={
              busy === plugin.key || !Object.values(environmentValues).some((value) => value.trim())
            }
            type="submit"
          >
            {t("Save")}
          </button>
        </form>
      ) : null}

      {connections.length ? (
        <section className="mt-8">
          <h3 className="mb-1.5 px-3.5 text-[13px] text-foreground-tertiary">{t("Accounts")}</h3>
          <div className="overflow-hidden rounded-[14px] bg-[#77777717]">
            {connections.map((connection) => (
              <PluginAccountRow
                key={connection.id}
                connection={connection}
                busy={busy === connection.id}
                onRename={(alias) => onRename(connection, alias)}
                onRemove={() => onRemoveAccount(connection)}
                onCancelAuthentication={() => onCancelAuthentication(connection)}
                onPaired={onPaired}
                onConnect={(force = false) => {
                  if (!connection.configured && plugin.setup) {
                    setSetupRequest((request) => ({
                      accountId: connection.id,
                      sequence: (request?.sequence ?? 0) + 1,
                    }));
                  } else if (connection.auth === "oauth") onAuthenticate(connection, force);
                  else onRestart(connection);
                }}
              >
                <ConnectionSettingsRow
                  busy={busy === connection.id}
                  connection={connection}
                  setup={plugin.setup}
                  onAuthenticate={() => onAuthenticate(connection)}
                  onConfigureOAuth={(input) => onConfigureOAuth(connection, input)}
                  onConfigureCallback={
                    onConfigureCallback
                      ? (input) => onConfigureCallback(connection, input)
                      : undefined
                  }
                  onConfigureToken={(token) => onConfigureToken(connection, token)}
                  onConfigureValues={(values) => onConfigureValues(connection, values)}
                  onInstructions={(instructions) => onInstructions(connection, instructions)}
                  onRename={(alias) => onRename(connection, alias)}
                  onRestart={() => onRestart(connection)}
                />
                {/* Renders nothing unless the plugin declares messaging. */}
                <Suspense fallback={null}>
                  <ExternalMessagingSettings connectionId={connection.id} refresh={async () => {}} />
                  <NotificationSettings key={connection.id} connectionId={connection.id} connectionStatus={connection.status} />
                </Suspense>
                {connection.status === "ready" && (
                  <button
                    type="button"
                    className="my-2 text-[12px] text-foreground-secondary hover:text-foreground"
                    onClick={() => onToggle(connection)}
                  >
                    {t("Disconnect")}
                  </button>
                )}
              </PluginAccountRow>
            ))}
            <AddPluginAccount
              allowEmptyAlias={plugin.key === "bitwarden"}
              connections={connections}
              busy={Boolean(busy)}
              onAdd={onAddAccount}
            />
          </div>
          {dshSetup && setupConnection ? <>
            <DshPairing key={setupConnection.id} id={setupConnection.id} busy={busy === setupConnection.id} onPaired={onPaired} />
            <details className="mt-3"><summary className="cursor-pointer text-[12px]">{t("Manual setup")}</summary>{setupCard}</details>
          </> : setupCard}
        </section>
      ) : null}
      {connections.some((connection) => connection.tools.length > 0) ? (
        <DetailBlock
          count={connections.reduce((count, connection) => count + connection.tools.length, 0)}
          label="Tools"
          summary={t("{count} tools available", {
            count: connections.reduce((count, connection) => count + connection.tools.length, 0),
          })}
        >
          {connections.flatMap((connection) =>
            connection.tools.map((tool) => (
              <div
                key={`${connection.id}:${tool.name}`}
                className="border-t border-foreground/[0.06] px-3.5 py-3"
              >
                <div className="flex items-center justify-between gap-3 text-[13px]">
                  <span className="break-all">{tool.name}</span>
                  {connections.length > 1 && (
                    <span className="shrink-0 text-[12px] text-foreground-secondary">
                      {connection.alias}
                    </span>
                  )}
                </div>
                <p className="mt-1 text-[12px] leading-5 text-foreground-secondary">
                  {tool.description}
                </p>
              </div>
            ))
          )}
        </DetailBlock>
      ) : null}
      {plugin.connections.length ? (
        <DetailBlock count={plugin.connections.length} label="Connectors">
          {plugin.connections.map((connection) => (
            <div
              key={connection.key}
              className="flex min-h-[42px] items-center justify-between gap-2 border-t border-black/[0.055] px-3.5 text-[13px] first:border-t-0 dark:border-white/[0.065]"
            >
              <span>{connection.name}</span>
              <span className="text-[12px] text-foreground-secondary">{t("Connector")}</span>
            </div>
          ))}
        </DetailBlock>
      ) : null}

      {plugin.skills.length ? (
        <DetailBlock count={plugin.skills.length} label="Skills">
          {[...plugin.skills]
            .sort((a, b) => a.name.localeCompare(b.name))
            .map((skill) => (
              <div
                className="flex min-h-[42px] items-center gap-2 border-t border-black/[0.055] px-3.5 first:border-t-0 dark:border-white/[0.065]"
                key={skill.name}
              >
                <span className="shrink-0 text-[13px]">{skill.name}</span>
                <span
                  className="min-w-0 flex-1 truncate text-[13px] text-foreground-tertiary"
                  title={skill.description}
                >
                  {skill.description}
                </span>
              </div>
            ))}
        </DetailBlock>
      ) : null}

      <section className="mt-6">
        <h3 className="mb-2 px-3.5 text-[13px] text-foreground-tertiary">{t("Information")}</h3>
        <dl className="plugin-management-card px-3.5 text-[13px]">
          <div className="flex min-h-[42px] items-center justify-between gap-3">
            <dt>{t("Publisher")}</dt>
            <dd className="text-foreground-secondary">{plugin.publisher}</dd>
          </div>
          <div className="flex min-h-[42px] items-center justify-between gap-3 border-t border-foreground/10">
            <dt>{t("Version")}</dt>
            <dd className="text-foreground-secondary">{install?.version ?? plugin.version}</dd>
          </div>
        </dl>
      </section>
      {install && advancedSettings ? (
        <section className="mt-6">
          <h3 className="mb-2 px-3.5 text-[13px] text-foreground-tertiary">{t("Settings")}</h3>
          <DetailAccordion summary={t("Advanced settings")}>
            <div className="border-t border-foreground/10 p-4">{advancedSettings}</div>
          </DetailAccordion>
        </section>
      ) : null}
      {recentActivity.length ? (
        <DetailBlock count={recentActivity.length} label="Activity" open={false}>
          {recentActivity.map((entry) => (
            <div
              className="flex min-h-10 items-center gap-3 border-t border-black/[0.055] px-3 text-[10.5px] first:border-t-0 dark:border-white/[0.065]"
              key={entry.id}
            >
              <span className="min-w-0 flex-1 truncate">{entry.summary}</span>
              <span className="text-foreground-tertiary">
                {new Date(entry.createdAt).toLocaleString()}
              </span>
            </div>
          ))}
        </DetailBlock>
      ) : null}
    </div>
  );
}
