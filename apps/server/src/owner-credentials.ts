import { randomUUID } from "node:crypto";
import { hashPassword } from "better-auth/crypto";
import { authPrisma } from "./auth";
import { OwnerAlreadyExistsError, OwnerCredentialValidationError } from "./setup-route";
import { usernameKey, usernameProblem } from "./username";

export type OwnerCredentialOperation = "setup" | "update" | "reset" | "show";

export interface OwnerCredentialInput {
  operation: OwnerCredentialOperation;
  username?: string;
  password?: string;
}

const validUsername = (value: unknown): { username: string; name: string } => {
  if (typeof value !== "string") throw new OwnerCredentialValidationError("Enter a username.");
  const problem = usernameProblem(value);
  if (problem) throw new OwnerCredentialValidationError(problem);
  return { username: usernameKey(value), name: value.trim() };
};

const currentUsername = (
  owner: { username: string | null; name: string } | null
): { username: string; name: string } => {
  if (!owner?.username) throw new Error("OutcomeGo owner credentials have not been set up yet");
  return { username: owner.username, name: owner.name };
};

const validPassword = (value: unknown): string => {
  if (typeof value !== "string" || value.length < 8 || value.length > 128) {
    throw new OwnerCredentialValidationError("Password must be between 8 and 128 characters");
  }
  return value;
};

/** Whether any user (the owner) exists yet. */
export const ownerExists = async (): Promise<boolean> =>
  Boolean(await authPrisma.user.findFirst({ select: { id: true } }));

/**
 * Create-only owner setup for the first-boot HTTP endpoint. Unlike
 * setOwnerCredentials("setup") this never overwrites an existing account:
 * an advisory transaction lock serializes concurrent attempts and the
 * existence check happens inside the same transaction as the insert, so
 * exactly one caller can win and every later call fails with
 * OwnerAlreadyExistsError.
 */
export const setupOwnerIfNone = async (input: {
  username?: unknown;
  password?: unknown;
}): Promise<{ username: string }> => {
  const { username, name } = validUsername(input.username);
  const password = validPassword(input.password);
  // Hash before taking the lock so the critical section stays short.
  const passwordHash = await hashPassword(password);
  const userId = randomUUID();

  await authPrisma.$transaction(async (database) => {
    await database.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('outcomego-owner-setup'))`;
    const existing = await database.user.findFirst({ select: { id: true } });
    if (existing) throw new OwnerAlreadyExistsError();
    await database.user.create({
      data: {
        id: userId,
        name,
        username,
        email: `${username}@openteam.invalid`,
        emailVerified: true,
      },
    });
    await database.account.create({
      data: {
        id: randomUUID(),
        issuer: "local:credential",
        accountId: userId,
        providerId: "credential",
        userId,
        password: passwordHash,
      },
    });
  });

  return { username };
};

export const setOwnerCredentials = async (
  input: OwnerCredentialInput
): Promise<{ username: string }> => {
  if (input.operation === "show") {
    throw new Error("Owner credential show is read-only; use the command entry point");
  }
  const existing = await authPrisma.user.findFirst({ orderBy: { createdAt: "asc" } });
  if ((input.operation === "reset" || input.operation === "update") && !existing) {
    throw new Error("OutcomeGo owner credentials have not been set up yet");
  }
  if (
    input.operation === "update" &&
    input.username === undefined &&
    input.password === undefined
  ) {
    throw new Error("Owner credential update requires a username or password");
  }
  // Keeping the current username keeps how it was written, too.
  const { username, name } =
    input.operation === "setup" || input.username !== undefined
      ? validUsername(input.username)
      : currentUsername(existing);
  const password =
    input.operation === "setup" || input.operation === "reset" || input.password !== undefined
      ? validPassword(input.password)
      : undefined;
  const userId = existing?.id ?? randomUUID();
  const passwordHash = password === undefined ? undefined : await hashPassword(password);

  await authPrisma.$transaction(async (database) => {
    // A credential change invalidates every previously issued session.
    await database.session.deleteMany();
    await database.verification.deleteMany();

    if (existing) {
      await database.user.update({
        where: { id: userId },
        data: {
          name,
          username,
          email: `${username}@openteam.invalid`,
          emailVerified: true,
        },
      });
      await database.user.deleteMany({ where: { id: { not: userId } } });
    } else {
      await database.user.create({
        data: {
          id: userId,
          name,
          username,
          email: `${username}@openteam.invalid`,
          emailVerified: true,
        },
      });
    }

    if (passwordHash !== undefined) {
      await database.account.deleteMany();
      await database.account.create({
        data: {
          id: randomUUID(),
          issuer: "local:credential",
          accountId: userId,
          providerId: "credential",
          userId,
          password: passwordHash,
        },
      });
    }
  });

  return { username };
};

export const runOwnerCredentialCommand = async (): Promise<void> => {
  let input: OwnerCredentialInput;
  try {
    input = JSON.parse(await Bun.stdin.text()) as OwnerCredentialInput;
  } catch {
    throw new Error("Owner credential command expects JSON on stdin");
  }
  if (
    input.operation !== "setup" &&
    input.operation !== "update" &&
    input.operation !== "reset" &&
    input.operation !== "show"
  ) {
    throw new Error("Owner credential operation must be setup, update, reset, or show");
  }
  if (input.operation === "show") {
    const owner = await authPrisma.user.findFirst({ orderBy: { createdAt: "asc" } });
    if (!owner?.username) {
      throw new Error("OutcomeGo owner credentials have not been set up yet");
    }
    process.stdout.write(`${JSON.stringify({ username: owner.username })}\n`);
    return;
  }
  const result = await setOwnerCredentials(input);
  process.stdout.write(`${JSON.stringify(result)}\n`);
};
