import { createPrismaClient } from "@outcomego/db/client";
import { betterAuth } from "better-auth";
import { prismaAdapter } from "better-auth/adapters/prisma";
import { bearer, username } from "better-auth/plugins";
import { SERVER_ORIGIN_HEADER } from "./auth-request";

const secret = process.env.OUTCOMEGO_AUTH_SECRET;
const baseURL = process.env.OUTCOMEGO_AUTH_URL || "http://127.0.0.1:8787";
const staticTrustedOrigins = (() => {
  const origins = new Set<string>([new URL(baseURL).origin]);
  const publicUrl = process.env.OUTCOMEGO_PUBLIC_URL?.trim();
  if (publicUrl) {
    try {
      origins.add(new URL(publicUrl).origin);
    } catch {
      // Ignore malformed OUTCOMEGO_PUBLIC_URL; baseURL remains trusted.
    }
  }
  return [...origins];
})();

if (!secret || secret.length < 32) {
  throw new Error("OUTCOMEGO_AUTH_SECRET must contain at least 32 characters");
}

export const authPrisma = createPrismaClient();

export const auth = betterAuth({
  appName: "OutcomeGo",
  secret,
  baseURL,
  basePath: "/api/auth",
  trustedOrigins: (request) => {
    const serverOrigin = request?.headers.get(SERVER_ORIGIN_HEADER)?.trim();
    if (!serverOrigin) return staticTrustedOrigins;
    try {
      const normalized = new URL(serverOrigin).origin;
      return staticTrustedOrigins.includes(normalized)
        ? staticTrustedOrigins
        : [...staticTrustedOrigins, normalized];
    } catch {
      return staticTrustedOrigins;
    }
  },
  advanced: {
    disableOriginCheck: false,
    ipAddress: { ipAddressHeaders: ["x-outcomego-client-ip"] },
    useSecureCookies: baseURL.startsWith("https://"),
  },
  rateLimit: {
    // Keep Better Auth's limiter active in local development as well as production.
    // Its sign-in rule permits three attempts per ten-second window.
    enabled: true,
    storage: "memory",
  },
  session: {
    // Explicit sliding policy: a trusted desktop or phone stays signed in for a week,
    // while active sessions are refreshed daily. Credential changes still revoke all sessions.
    expiresIn: 60 * 60 * 24 * 7,
    updateAge: 60 * 60 * 24,
  },
  database: prismaAdapter(authPrisma, { provider: "postgresql" }),
  emailAndPassword: {
    enabled: true,
    disableSignUp: true,
    minPasswordLength: 8,
    maxPasswordLength: 128,
  },
  disabledPaths: [
    "/sign-up/email",
    "/sign-in/email",
    "/request-password-reset",
    "/reset-password",
    "/change-password",
    "/set-password",
    "/change-email",
    "/delete-user",
    "/update-user",
    "/is-username-available",
  ],
  plugins: [
    username({
      minUsernameLength: 3,
      maxUsernameLength: 30,
      displayUsername: false,
      // Sign-in only looks the name up, in any case; the rules apply when a username is set
      // (owner-credentials.ts), so a mistyped name gets the usual wrong-credentials answer.
      usernameValidator: () => true,
    }),
    bearer({ requireSignature: true }),
  ],
});

export type OutcomeGoSession = typeof auth.$Infer.Session;
