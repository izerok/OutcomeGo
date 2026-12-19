import { realpathSync } from "node:fs";
import { isAbsolute, resolve, sep } from "node:path";

export class PathContainmentError extends Error {
  constructor(readonly path: string, message = "Path escapes the shared workspace root") {
    super(message);
    this.name = "PathContainmentError";
  }
}

/**
 * The workspace root is operator-configured and may itself be a symlink
 * (e.g. `/workspace -> /data/workspace` in single-volume deployments).
 * Callers validate a lexical path, mkdir it, then re-validate its
 * `realpath`, so containment must accept both the lexical root and its
 * canonical form. Only the root is canonicalized: a symlink *inside* the
 * workspace pointing outside still fails the realpath re-check, because
 * its canonical path is under neither root.
 */
const rootForms = (workspaceRoot: string): string[] => {
  const root = resolve(workspaceRoot);
  try {
    const canonical = realpathSync(root);
    return canonical === root ? [root] : [root, canonical];
  } catch {
    return [root];
  }
};

const isContained = (candidate: string, roots: string[]): boolean =>
  roots.some((root) => candidate === root || candidate.startsWith(`${root}${sep}`));

export const resolveWorkspacePath = (input: string, workspaceRoot: string): string => {
  const candidate = resolve(input);
  if (!isContained(candidate, rootForms(workspaceRoot))) {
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
 * Maps a lexical scope root to its canonical counterpart by translating
 * through the workspace root's canonical form. The scope itself is never
 * realpath'd: if the scope directory were replaced by a symlink escaping
 * the workspace, its canonical path must still fail containment.
 */
const scopeRootForms = (scopeRoot: string, workspaceRoot: string): string[] => {
  const root = resolve(workspaceRoot);
  const canonicalRoot = rootForms(workspaceRoot)[1];
  if (!canonicalRoot) {
    return [scopeRoot];
  }
  if (scopeRoot === root) {
    return [scopeRoot, canonicalRoot];
  }
  if (scopeRoot.startsWith(`${root}${sep}`)) {
    return [scopeRoot, `${canonicalRoot}${scopeRoot.slice(root.length)}`];
  }
  if (scopeRoot === canonicalRoot || scopeRoot.startsWith(`${canonicalRoot}${sep}`)) {
    return [scopeRoot, `${root}${scopeRoot.slice(canonicalRoot.length)}`];
  }
  return [scopeRoot];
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
  if (!isContained(candidate, scopeRootForms(scopeRoot, workspaceRoot))) {
    throw new PathContainmentError(candidate, "Path escapes the isolated directory scope");
  }
  return candidate;
};
