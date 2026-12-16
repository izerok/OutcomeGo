import { isAbsolute, resolve, sep } from "node:path";

export class PathContainmentError extends Error {
  constructor(readonly path: string, message = "Path escapes the shared workspace root") {
    super(message);
    this.name = "PathContainmentError";
  }
}

export const resolveWorkspacePath = (input: string, workspaceRoot: string): string => {
  const root = resolve(workspaceRoot);
  const candidate = resolve(input);
  if (candidate !== root && !candidate.startsWith(`${root}${sep}`)) {
    throw new PathContainmentError(candidate);
  }
  return candidate;
};

/** Symbolic shared-workspace scope minted by Server's `computeDirectoryScope` for default shared computers. */
const SHARED_DEFAULT_SCOPE_PATTERN = /^default:[a-zA-Z0-9._-]+$/;

/**
 * Resolves a bot/task `directoryScope` and guarantees it remains contained inside `workspaceRoot`.
 */
export const resolveDirectoryScopeRoot = (directoryScope: string, workspaceRoot: string): string => {
  const trimmed = directoryScope.trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw new PathContainmentError(directoryScope, "Directory scope is empty or invalid");
  }
  const root = resolve(workspaceRoot);
  if (SHARED_DEFAULT_SCOPE_PATTERN.test(trimmed)) {
    return root;
  }
  const candidate = isAbsolute(trimmed) ? resolve(trimmed) : resolve(root, trimmed);
  return resolveWorkspacePath(candidate, root);
};

/**
 * Resolves `input` inside `directoryScope` (when provided) or `workspaceRoot` (personal/shared default).
 * Rejects any path that traverses outside the active isolation boundary.
 */
export const resolveScopedWorkspacePath = (
  input: string,
  workspaceRoot: string,
  directoryScope?: string | null
): string => {
  if (!directoryScope) {
    return resolveWorkspacePath(input, workspaceRoot);
  }
  const scopeRoot = resolveDirectoryScopeRoot(directoryScope, workspaceRoot);
  const candidate = isAbsolute(input) ? resolve(input) : resolve(scopeRoot, input);
  if (candidate !== scopeRoot && !candidate.startsWith(`${scopeRoot}${sep}`)) {
    throw new PathContainmentError(candidate, "Path escapes the isolated directory scope");
  }
  return candidate;
};
