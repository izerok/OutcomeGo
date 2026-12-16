/** Settings rows the apps open from an outcomego://app/v1/settings?id=<anchor> link. */
export const APP_SETTINGS_ANCHORS = [
  "language",
  "theme",
  "microphone",
  "computers",
  "browser-network",
  "plugin-webhook-base-url",
  "inference-provider",
  "inference-model",
  "inference-reasoning",
  "update-status",
  "update-channel",
  "server-update",
  "tailscale-https",
  "local-services",
  "automatic-updates",
  "web-search-provider",
  "web-fetch-provider",
  // Goal management page and its groups (specs/004.10). Mobile has no such page and does not open settings links.
  "goal-management",
  "goal-roles",
  "goal-schedule",
  "goal-activity",
  "goal-todo",
  "goal-auto-accept",
  "goal-calendar",
] as const;

/** Outcome links contain object identity only; callers load content after authentication. */
export const outcomeDeepLink = (outcomeId: string): string =>
  `outcomego://app/v1/outcomes?id=${encodeURIComponent(outcomeId)}`;
export const outcomeDecisionDeepLink = (decisionId: string): string =>
  `outcomego://app/v1/outcomes/decision?id=${encodeURIComponent(decisionId)}`;
export const parseOutcomeDeepLink = (value: string): { outcomeId?: string; decisionId?: string } | null => {
  try {
    const link = new URL(value);
    if (link.protocol !== "outcomego:" || link.hostname !== "app" || link.username || link.port || link.hash || [...link.searchParams.keys()].some(key => key !== "id")) return null;
    const id = link.searchParams.get("id");
    if (!id || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id) || link.searchParams.getAll("id").length !== 1) return null;
    if (link.pathname === "/v1/outcomes") return { outcomeId: id };
    if (link.pathname === "/v1/outcomes/decision") return { decisionId: id };
    return null;
  } catch { return null; }
};

export interface EnterpriseInviteTarget {
  hubUrl: string;
  inviteToken?: string;
  expectedEnterpriseName?: string;
  source: "deep_link" | "web_link";
}

const normalizeEnterpriseHubUrl = (raw: string): string | null => {
  try {
    const parsed = new URL(raw.trim());
    if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || parsed.username || parsed.password || parsed.hash) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
};

export const enterpriseJoinDeepLink = (target: {
  hubUrl: string;
  inviteToken?: string;
  expectedEnterpriseName?: string;
}): string => {
  const normalizedHub = normalizeEnterpriseHubUrl(target.hubUrl);
  if (!normalizedHub) throw new Error("Invalid enterprise Hub URL");
  const params = new URLSearchParams();
  params.set("hub", normalizedHub);
  if (target.inviteToken?.trim()) params.set("invite", target.inviteToken.trim());
  if (target.expectedEnterpriseName?.trim()) {
    params.set("enterpriseName", target.expectedEnterpriseName.trim());
  }
  return `outcomego://app/v1/enterprise/join?${params.toString()}`;
};

/**
 * Parses an enterprise invite link from either `outcomego://app/v1/enterprise/join?hub=...&invite=...`
 * or an `https://.../enterprise/join?invite=...` URL. Rejects embedded credentials and invalid schemes.
 */
export const parseEnterpriseInviteUrl = (value: string): EnterpriseInviteTarget | null => {
  try {
    const link = new URL(value.trim());
    if (link.username || link.password || link.hash) return null;

    if (link.protocol === "outcomego:") {
      if (link.hostname !== "app" || link.port || link.pathname !== "/v1/enterprise/join") {
        return null;
      }
      const allowedParams = new Set(["hub", "invite", "enterpriseName"]);
      if ([...link.searchParams.keys()].some((key) => !allowedParams.has(key))) return null;
      const hubs = link.searchParams.getAll("hub");
      if (hubs.length !== 1 || !hubs[0]) return null;
      const hubUrl = normalizeEnterpriseHubUrl(hubs[0]);
      if (!hubUrl) return null;
      const invites = link.searchParams.getAll("invite");
      if (invites.length > 1) return null;
      const names = link.searchParams.getAll("enterpriseName");
      if (names.length > 1) return null;
      const inviteToken = invites[0]?.trim() || undefined;
      if (invites.length === 1 && !inviteToken) return null;
      const expectedEnterpriseName = names[0]?.trim() || undefined;
      return {
        hubUrl,
        ...(inviteToken ? { inviteToken } : {}),
        ...(expectedEnterpriseName ? { expectedEnterpriseName } : {}),
        source: "deep_link",
      };
    }

    if (link.protocol === "https:" || link.protocol === "http:") {
      if (link.pathname !== "/enterprise/join" && link.pathname !== "/v1/enterprise/join") {
        return null;
      }
      const hubUrl = normalizeEnterpriseHubUrl(link.origin);
      if (!hubUrl) return null;
      const invites = link.searchParams.getAll("invite");
      if (invites.length > 1) return null;
      const names = link.searchParams.getAll("enterpriseName");
      if (names.length > 1) return null;
      const inviteToken = invites[0]?.trim() || undefined;
      if (invites.length === 1 && !inviteToken) return null;
      const expectedEnterpriseName = names[0]?.trim() || undefined;
      return {
        hubUrl,
        ...(inviteToken ? { inviteToken } : {}),
        ...(expectedEnterpriseName ? { expectedEnterpriseName } : {}),
        source: "web_link",
      };
    }

    return null;
  } catch {
    return null;
  }
};
