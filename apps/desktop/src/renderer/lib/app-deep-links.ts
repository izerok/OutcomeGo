import {
  APP_SETTINGS_ANCHORS,
  parseEnterpriseInviteUrl,
  type EnterpriseInviteTarget,
} from "@outcomego/contracts/app-deep-links";
import { parseDesktopOutcomeLink, type DesktopOutcomeTarget } from "./outcome-target";

export const SETTINGS_ANCHORS = APP_SETTINGS_ANCHORS;

export type SettingsAnchor = (typeof SETTINGS_ANCHORS)[number];
export type SettingsView =
  | "general"
  | "keyboard"
  | "model"
  | "goals"
  | "voice"
  | "server"
  | "cloud-computers"
  | "providers"
  | "updates";
export const OUTCOMEGO_DEEP_LINK_EVENT = "outcomego:deep-link";

const settingsAnchorSet = new Set<string>(SETTINGS_ANCHORS);
const ENTERPRISE_BLOCKED_SETTINGS_ANCHORS = new Set<SettingsAnchor>([
  "inference-provider",
  "inference-model",
  "inference-reasoning",
  "web-search-provider",
  "web-fetch-provider",
]);

export const isEnterpriseBlockedSettingsAnchor = (anchor: SettingsAnchor): boolean =>
  ENTERPRISE_BLOCKED_SETTINGS_ANCHORS.has(anchor);

const viewByAnchor: Record<SettingsAnchor, SettingsView> = {
  language: "general",
  theme: "general",
  microphone: "general",
  computers: "cloud-computers",
  "browser-network": "cloud-computers",
  "plugin-webhook-base-url": "server",
  "inference-provider": "model",
  "inference-model": "model",
  "inference-reasoning": "model",
  "update-status": "updates",
  "update-channel": "updates",
  "server-update": "updates",
  "tailscale-https": "server",
  "local-services": "server",
  "automatic-updates": "updates",
  "web-search-provider": "providers",
  "web-fetch-provider": "providers",
  "goal-management": "goals",
  "goal-roles": "goals",
  "goal-schedule": "goals",
  "goal-activity": "goals",
  "goal-todo": "goals",
  "goal-auto-accept": "goals",
  "goal-calendar": "goals",
};

export type OutcomeGoDeepLink =
  | { kind: "settings"; anchor: SettingsAnchor }
  | { kind: "plugin"; pluginId: string }
  | { kind: "outcome"; target: DesktopOutcomeTarget }
  | { kind: "enterprise-join"; target: EnterpriseInviteTarget };

export const settingsViewForAnchor = (anchor: SettingsAnchor): SettingsView => viewByAnchor[anchor];

export const parseOutcomeGoDeepLink = (value: string): OutcomeGoDeepLink | null => {
  const outcome = parseDesktopOutcomeLink(value);
  if (outcome) return { kind: "outcome", target: outcome };
  const enterpriseInvite = parseEnterpriseInviteUrl(value);
  if (enterpriseInvite) return { kind: "enterprise-join", target: enterpriseInvite };
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "outcomego:" || url.hostname !== "app") return null;

  const id = url.searchParams.get("id")?.trim() ?? "";
  if (url.pathname === "/v1/settings") {
    return settingsAnchorSet.has(id) ? { kind: "settings", anchor: id as SettingsAnchor } : null;
  }
  if (
    url.pathname === "/v1/plugin/add" &&
    id.length > 0 &&
    id.length <= 160 &&
    /^[A-Za-z0-9][A-Za-z0-9._:@/+-]*$/.test(id)
  ) {
    return { kind: "plugin", pluginId: id };
  }
  return null;
};
