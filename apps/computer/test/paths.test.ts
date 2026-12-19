import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PathContainmentError,
  resolveScopedWorkspacePath,
  resolveWorkspacePath
} from "../src/paths";

describe("computer workspace containment", () => {
  test("allows the shared root and descendants", () => {
    expect(resolveWorkspacePath("/workspace", "/workspace")).toBe("/workspace");
    expect(resolveWorkspacePath("/workspace/bots/research", "/workspace")).toBe(
      "/workspace/bots/research"
    );
  });

  test("rejects traversal and sibling-prefix paths", () => {
    expect(() => resolveWorkspacePath("/workspace/../etc", "/workspace")).toThrow(
      PathContainmentError
    );
    expect(() => resolveWorkspacePath("/workspace-private", "/workspace")).toThrow(
      PathContainmentError
    );
  });

  test("accepts lexical and canonical forms when the root is a symlink", () => {
    const base = mkdtempSync(join(tmpdir(), "outcomego-paths-"));
    const realRoot = join(base, "data-workspace");
    mkdirSync(join(realRoot, "bots", "research"), { recursive: true });
    const linkRoot = join(base, "workspace");
    symlinkSync(realRoot, linkRoot);
    const canonicalRoot = realpathSync(linkRoot);

    // Lexical path as sent by the server, then its realpath re-check.
    expect(resolveWorkspacePath(join(linkRoot, "bots", "research"), linkRoot)).toBe(
      join(linkRoot, "bots", "research")
    );
    expect(
      resolveWorkspacePath(realpathSync(join(linkRoot, "bots", "research")), linkRoot)
    ).toBe(join(canonicalRoot, "bots", "research"));
    expect(resolveWorkspacePath(canonicalRoot, linkRoot)).toBe(canonicalRoot);

    // Genuinely outside paths are still rejected in both forms.
    expect(() => resolveWorkspacePath(join(base, "elsewhere"), linkRoot)).toThrow(
      PathContainmentError
    );
    expect(() => resolveWorkspacePath(`${canonicalRoot}-private`, linkRoot)).toThrow(
      PathContainmentError
    );
  });

  test("scoped paths accept the canonical form under a symlinked root", () => {
    const base = mkdtempSync(join(tmpdir(), "outcomego-paths-"));
    const realRoot = join(base, "data-workspace");
    mkdirSync(join(realRoot, "bots", "research"), { recursive: true });
    const linkRoot = join(base, "workspace");
    symlinkSync(realRoot, linkRoot);
    const canonicalRoot = realpathSync(linkRoot);
    const scope = join(linkRoot, "bots", "research");

    expect(resolveScopedWorkspacePath("notes.md", linkRoot, scope)).toBe(
      join(scope, "notes.md")
    );
    expect(
      resolveScopedWorkspacePath(join(canonicalRoot, "bots", "research", "notes.md"), linkRoot, scope)
    ).toBe(join(canonicalRoot, "bots", "research", "notes.md"));

    // A sibling bot directory is outside the scope in either form.
    expect(() =>
      resolveScopedWorkspacePath(join(linkRoot, "bots", "other"), linkRoot, scope)
    ).toThrow(PathContainmentError);
    expect(() =>
      resolveScopedWorkspacePath(join(canonicalRoot, "bots", "other"), linkRoot, scope)
    ).toThrow(PathContainmentError);
  });
});
