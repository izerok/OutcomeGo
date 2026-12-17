import { realpathSync, statSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { join, resolve, sep } from "node:path";

export interface WebStaticHandler {
  readonly root: string;
  serve(request: Request, url: URL): Promise<Response | null>;
}

const RESERVED_EXACT_PATHS = new Set(["/api", "/health", "/caldav", "/calendar/feed", "/.well-known"]);
const RESERVED_PREFIXES = ["/api/", "/caldav/", "/calendar/feed/", "/.well-known/"];
const BLOCKED_FILES = new Set([
  "manifest.json",
  "screenbot.html",
  "botdock.html",
  "screen-control-overlay.html",
  "screen-control-confirm.html",
]);

const isReservedPath = (pathname: string): boolean =>
  RESERVED_EXACT_PATHS.has(pathname) || RESERVED_PREFIXES.some((prefix) => pathname.startsWith(prefix));

const notFound = (): Response =>
  new Response("Not Found", {
    status: 404,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });

const cacheControlFor = (relativePath: string): string => {
  if (relativePath.startsWith("assets/")) return "public, max-age=31536000, immutable";
  if (relativePath.endsWith(".html")) return "no-cache";
  return "public, max-age=3600";
};

export const createWebStaticHandler = (rootDir: string | undefined): WebStaticHandler | null => {
  const trimmed = rootDir?.trim();
  if (!trimmed) return null;

  let resolvedRoot: string;
  try {
    resolvedRoot = realpathSync(trimmed);
    if (!statSync(resolvedRoot).isDirectory()) {
      console.warn("web-static.disabled", { reason: "not_a_directory", rootDir: trimmed });
      return null;
    }
    if (!statSync(join(resolvedRoot, "index.html")).isFile()) {
      console.warn("web-static.disabled", { reason: "missing_index_html", rootDir: trimmed });
      return null;
    }
  } catch {
    console.warn("web-static.disabled", { reason: "unreadable_root", rootDir: trimmed });
    return null;
  }

  const rootPrefix = resolvedRoot.endsWith(sep) ? resolvedRoot : `${resolvedRoot}${sep}`;

  return {
    root: resolvedRoot,
    async serve(request: Request, url: URL): Promise<Response | null> {
      if (request.method !== "GET" && request.method !== "HEAD") return null;
      if (isReservedPath(url.pathname)) return null;

      let decoded: string;
      try {
        decoded = decodeURIComponent(url.pathname);
      } catch {
        return notFound();
      }

      if (decoded.includes("\0") || decoded.includes("\\")) return notFound();
      const segments = decoded.split("/");
      if (segments.some((segment) => segment === "..")) return notFound();

      const relativePath = decoded === "/" ? "index.html" : decoded.replace(/^\/+/, "");
      if (!relativePath || BLOCKED_FILES.has(relativePath.toLowerCase())) return notFound();

      const candidate = resolve(resolvedRoot, relativePath);
      if (!candidate.startsWith(rootPrefix)) return notFound();

      let realTarget: string;
      let info: Awaited<ReturnType<typeof stat>>;
      try {
        realTarget = await realpath(candidate);
        if (!realTarget.startsWith(rootPrefix)) return notFound();
        info = await stat(realTarget);
        if (!info.isFile()) return notFound();
      } catch {
        return notFound();
      }

      const file = Bun.file(realTarget);
      const headers = new Headers({
        "content-type": file.type || "application/octet-stream",
        "content-length": String(info.size),
        "cache-control": cacheControlFor(relativePath),
        "x-content-type-options": "nosniff",
      });

      if (request.method === "HEAD") {
        return new Response(null, { status: 200, headers });
      }
      return new Response(file, { status: 200, headers });
    },
  };
};
