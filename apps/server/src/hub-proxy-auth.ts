import { createPublicKey, verify as cryptoVerify } from "node:crypto";
import type { ServerSpaceConfig } from "./space-mode";

export interface VerifiedHubProxyIdentity {
  enterpriseId: string;
  memberId: string;
  sessionId: string;
  authVersion: number;
  memberType: string;
  traceId: string;
  issuedAt: string;
}

export type HubProxyAuthResult =
  | { kind: "absent" }
  | { kind: "verified"; identity: VerifiedHubProxyIdentity }
  | { kind: "invalid"; reason: string };

interface CachedHubKey {
  publicKeyPem: string;
  fetchedAtMs: number;
}

const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;
const PUBLIC_KEY_CACHE_TTL_MS = 5 * 60 * 1000;

const publicKeyCache = new Map<string, CachedHubKey>();

const cacheKeyFor = (hubUrl: string, keyId: string | null): string =>
  `${hubUrl}::${keyId ?? "default"}`;

const resolvePublicKeyPem = async (
  space: ServerSpaceConfig,
  keyId: string | null,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch
): Promise<string | null> => {
  const configuredPem = env.OUTCOMEGO_HUB_PUBLIC_KEY_PEM?.trim();
  if (configuredPem) {
    return configuredPem.includes("\\n") ? configuredPem.replace(/\\n/g, "\n") : configuredPem;
  }

  if (!space.hubUrl) return null;
  const cacheKey = cacheKeyFor(space.hubUrl, keyId);
  const cached = publicKeyCache.get(cacheKey);
  if (cached && Date.now() - cached.fetchedAtMs < PUBLIC_KEY_CACHE_TTL_MS) {
    return cached.publicKeyPem;
  }

  try {
    const response = await fetchImpl(`${space.hubUrl}/api/v1/internal/signing-public-key`, {
      method: "GET",
      headers: {
        accept: "application/json",
        ...(space.hubInstanceToken ? { "x-hub-internal-token": space.hubInstanceToken } : {}),
      },
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) return null;
    const payload = (await response.json().catch(() => null)) as {
      keyId?: string;
      publicKeyPem?: string;
      keys?: Array<{ keyId?: string; publicKeyPem?: string }>;
    } | null;
    if (!payload) return null;

    let selectedPem: string | null = null;
    if (keyId && Array.isArray(payload.keys)) {
      const matched = payload.keys.find(
        (entry) => entry && entry.keyId === keyId && typeof entry.publicKeyPem === "string"
      );
      if (matched?.publicKeyPem) {
        selectedPem = matched.publicKeyPem;
      }
    }
    if (!selectedPem && typeof payload.publicKeyPem === "string" && payload.publicKeyPem.trim()) {
      if (!keyId || !payload.keyId || payload.keyId === keyId) {
        selectedPem = payload.publicKeyPem.trim();
      }
    }
    if (!selectedPem) return null;

    publicKeyCache.set(cacheKey, {
      publicKeyPem: selectedPem,
      fetchedAtMs: Date.now(),
    });
    return selectedPem;
  } catch {
    return null;
  }
};

export const clearHubProxyPublicKeyCache = (): void => {
  publicKeyCache.clear();
};

/**
 * Verifies Ed25519-signed Hub reverse-proxy identity headers in enterprise mode.
 * Personal mode always ignores Hub proxy headers and returns `{ kind: "absent" }`.
 */
export const verifyHubProxyRequest = async (
  request: Request,
  space: ServerSpaceConfig,
  options: { env?: NodeJS.ProcessEnv; fetchImpl?: typeof fetch; nowMs?: number } = {}
): Promise<HubProxyAuthResult> => {
  if (space.spaceKind !== "enterprise") {
    return { kind: "absent" };
  }

  const contextHeader = request.headers.get("x-outcomego-hub-context")?.trim() ?? "";
  const signatureHeader = request.headers.get("x-outcomego-hub-signature")?.trim() ?? "";
  if (!contextHeader && !signatureHeader) {
    return { kind: "absent" };
  }
  if (!contextHeader || !signatureHeader) {
    return { kind: "invalid", reason: "incomplete_hub_proxy_headers" };
  }

  const keyId = request.headers.get("x-outcomego-hub-key-id")?.trim() || null;
  const publicKeyPem = await resolvePublicKeyPem(
    space,
    keyId,
    options.env ?? process.env,
    options.fetchImpl ?? fetch
  );
  if (!publicKeyPem) {
    return { kind: "invalid", reason: "hub_public_key_unavailable" };
  }

  let signatureValid = false;
  try {
    const publicKey = createPublicKey(publicKeyPem);
    const sigBytes = Buffer.from(signatureHeader, "base64url");
    signatureValid = cryptoVerify(null, Buffer.from(contextHeader, "utf8"), publicKey, sigBytes);
  } catch {
    signatureValid = false;
  }
  if (!signatureValid) {
    return { kind: "invalid", reason: "hub_signature_invalid" };
  }

  let parsed: Record<string, unknown>;
  try {
    const decoded = Buffer.from(contextHeader, "base64url").toString("utf8");
    const candidate = JSON.parse(decoded) as unknown;
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
      return { kind: "invalid", reason: "hub_context_malformed" };
    }
    parsed = candidate as Record<string, unknown>;
  } catch {
    return { kind: "invalid", reason: "hub_context_malformed" };
  }

  const enterpriseId = typeof parsed.enterpriseId === "string" ? parsed.enterpriseId.trim() : "";
  const memberId = typeof parsed.memberId === "string" ? parsed.memberId.trim() : "";
  const sessionId = typeof parsed.sessionId === "string" ? parsed.sessionId.trim() : "";
  const authVersion = typeof parsed.authVersion === "number" ? parsed.authVersion : Number.NaN;
  const memberType = typeof parsed.memberType === "string" ? parsed.memberType.trim() : "MEMBER";
  const traceId = typeof parsed.traceId === "string" ? parsed.traceId.trim() : "";
  const issuedAt = typeof parsed.issuedAt === "string" ? parsed.issuedAt.trim() : "";

  if (!enterpriseId || !memberId || !sessionId || !Number.isFinite(authVersion) || !issuedAt) {
    return { kind: "invalid", reason: "hub_context_missing_fields" };
  }

  if (space.enterpriseId && enterpriseId !== space.enterpriseId) {
    return { kind: "invalid", reason: "hub_enterprise_mismatch" };
  }

  const headerEnterpriseId = request.headers.get("x-outcomego-enterprise-id")?.trim();
  if (headerEnterpriseId && headerEnterpriseId !== enterpriseId) {
    return { kind: "invalid", reason: "hub_enterprise_header_mismatch" };
  }

  const headerMemberId = request.headers.get("x-outcomego-member-id")?.trim();
  if (headerMemberId && headerMemberId !== memberId) {
    return { kind: "invalid", reason: "hub_member_header_mismatch" };
  }

  const issuedAtMs = Date.parse(issuedAt);
  const nowMs = options.nowMs ?? Date.now();
  if (!Number.isFinite(issuedAtMs) || Math.abs(nowMs - issuedAtMs) > MAX_CLOCK_SKEW_MS) {
    return { kind: "invalid", reason: "hub_context_expired" };
  }

  return {
    kind: "verified",
    identity: {
      enterpriseId,
      memberId,
      sessionId,
      authVersion,
      memberType,
      traceId,
      issuedAt,
    },
  };
};
