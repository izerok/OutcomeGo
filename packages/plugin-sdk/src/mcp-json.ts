import { isSecretKey } from "./configuration";

/**
 * Parse the de-facto standard MCP client configuration JSON
 * (`{"mcpServers": {"name": {"command": ...} | {"url": ...}}}`) pasted from
 * other clients, so it can be previewed and imported as custom MCP servers.
 * Pure functions only: no storage, no network, secret values are carried
 * through for the existing credential store but never echoed in messages.
 */
export interface ParsedMcpServer {
  name: string;
  transport: "http" | "stdio";
  url?: string;
  command?: string;
  args: string[];
  cwd?: string;
  env: Record<string, string>;
  headers: Record<string, string>;
  auth: "none" | "token";
  /** env/header keys whose values look like secrets; preview masks them. */
  secretKeys: string[];
  warnings: string[];
  /** Same name as an installed server or an earlier entry in the paste. */
  conflict: boolean;
  /** Default import selection: conflicts and disabled entries start off. */
  selected: boolean;
}

export interface McpJsonParseResult {
  servers: ParsedMcpServer[];
  errors: string[];
}

const KNOWN_FIELDS = new Set([
  "name",
  "type",
  "transport",
  "url",
  "serverUrl",
  "command",
  "args",
  "cwd",
  "env",
  "headers",
  "disabled",
  "envFile",
  "timeout",
]);

const isObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

function stringRecord(
  value: unknown,
  server: string,
  field: string,
  errors: string[]
): Record<string, string> {
  if (value === undefined) return {};
  if (!isObject(value)) {
    errors.push(`${server}: "${field}" must be an object of string values`);
    return {};
  }
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "string") result[key] = entry;
    else if (typeof entry === "number" || typeof entry === "boolean") result[key] = String(entry);
    else errors.push(`${server}: "${field}.${key}" must be a string`);
  }
  return result;
}

function parseServer(
  rawName: string,
  raw: unknown,
  existing: Set<string>,
  seen: Set<string>,
  errors: string[]
): ParsedMcpServer | null {
  const name = rawName.trim();
  if (!isObject(raw)) {
    errors.push(`${name || "(unnamed)"}: server definition must be an object`);
    return null;
  }
  const label = name || "(unnamed)";
  const warnings: string[] = [];
  for (const field of Object.keys(raw))
    if (!KNOWN_FIELDS.has(field)) warnings.push(`Unknown field "${field}" will be ignored`);
  if (raw.envFile !== undefined)
    warnings.push('"envFile" is not supported; put values in "env" instead');

  const url =
    typeof raw.url === "string"
      ? raw.url.trim()
      : typeof raw.serverUrl === "string"
        ? raw.serverUrl.trim()
        : "";
  const command = typeof raw.command === "string" ? raw.command.trim() : "";
  if (Boolean(url) === Boolean(command)) {
    errors.push(`${label}: provide exactly one of "url" (remote) or "command" (local)`);
    return null;
  }
  const type = typeof raw.type === "string" ? raw.type.toLowerCase() : "";
  if (type === "sse") warnings.push("SSE transport will be imported as remote HTTP");
  else if (type && !["http", "streamable-http", "stdio"].includes(type))
    warnings.push(`Unknown type "${raw.type}" will be inferred from ${url ? "url" : "command"}`);
  if (url) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      errors.push(`${label}: "url" is not a valid URL`);
      return null;
    }
    if (!["https:", "http:"].includes(parsed.protocol) || parsed.username || parsed.password) {
      errors.push(`${label}: "url" must be HTTP(S) without embedded credentials`);
      return null;
    }
  }
  let args: string[] = [];
  if (raw.args !== undefined) {
    if (Array.isArray(raw.args) && raw.args.every((entry) => typeof entry === "string"))
      args = [...raw.args];
    else {
      errors.push(`${label}: "args" must be an array of strings`);
      return null;
    }
  }
  const env = stringRecord(raw.env, label, "env", errors);
  const headers = stringRecord(raw.headers, label, "headers", errors);
  const secretKeys = [
    ...Object.keys(env).filter(isSecretKey),
    ...Object.keys(headers).filter(isSecretKey),
  ];
  const conflict = existing.has(name.toLowerCase()) || seen.has(name.toLowerCase());
  if (conflict) warnings.push("A server with this name already exists; skipped by default");
  seen.add(name.toLowerCase());
  const disabled = raw.disabled === true;
  if (disabled) warnings.push('Marked "disabled" in the pasted configuration');
  if (name.length < 2) {
    errors.push(`${label}: name must be at least 2 characters`);
    return null;
  }
  return {
    name,
    transport: url ? "http" : "stdio",
    ...(url ? { url } : { command }),
    args,
    ...(typeof raw.cwd === "string" && raw.cwd.trim() ? { cwd: raw.cwd.trim() } : {}),
    env,
    headers,
    auth: Object.keys(headers).length ? "token" : "none",
    secretKeys,
    warnings,
    conflict,
    selected: !conflict && !disabled,
  };
}

/** First offset where the text stops being valid JSON, or -1. Some runtimes
 * report no position in JSON.parse errors, so locate it with a small scanner. */
function jsonErrorOffset(text: string): number {
  let i = 0;
  const ws = () => {
    while (i < text.length && " \t\n\r".includes(text[i]!)) i++;
  };
  const string = (): boolean => {
    if (text[i] !== '"') return false;
    i++;
    while (i < text.length) {
      const char = text[i++]!;
      if (char === '"') return true;
      if (char === "\\") i++;
      else if (char < " ") return false;
    }
    return false;
  };
  const value = (): boolean => {
    ws();
    const char = text[i];
    if (char === "{") {
      i++;
      ws();
      if (text[i] === "}") {
        i++;
        return true;
      }
      for (;;) {
        ws();
        if (!string()) return false;
        ws();
        if (text[i] !== ":") return false;
        i++;
        if (!value()) return false;
        ws();
        if (text[i] === "}") {
          i++;
          return true;
        }
        if (text[i] !== ",") return false;
        i++;
      }
    }
    if (char === "[") {
      i++;
      ws();
      if (text[i] === "]") {
        i++;
        return true;
      }
      for (;;) {
        if (!value()) return false;
        ws();
        if (text[i] === "]") {
          i++;
          return true;
        }
        if (text[i] !== ",") return false;
        i++;
      }
    }
    if (char === '"') return string();
    for (const literal of ["true", "false", "null"])
      if (text.startsWith(literal, i)) {
        i += literal.length;
        return true;
      }
    const number = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?/.exec(text.slice(i));
    if (number) {
      i += number[0].length;
      return true;
    }
    return false;
  };
  if (!value()) return i;
  ws();
  return i < text.length ? i : -1;
}

/** Locate a JSON syntax error as line/column. */
function syntaxError(text: string, cause: unknown): string {
  const message = cause instanceof Error ? cause.message : String(cause);
  const position = /position (\d+)/i.exec(message)?.[1];
  const found = position === undefined ? jsonErrorOffset(text) : Number(position);
  if (found < 0) return `Invalid JSON: ${message}`;
  const offset = Math.min(found, text.length);
  const before = text.slice(0, offset);
  const line = before.split("\n").length;
  const column = offset - before.lastIndexOf("\n");
  return `Invalid JSON at line ${line}, column ${column}: ${message}`;
}

export function parseMcpServersJson(
  text: string,
  existingNames: readonly string[] = []
): McpJsonParseResult {
  const errors: string[] = [];
  if (!text.trim()) return { servers: [], errors };
  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch (cause) {
    return { servers: [], errors: [syntaxError(text, cause)] };
  }
  const entries: Array<[string, unknown]> = [];
  const collect = (value: unknown) => {
    if (Array.isArray(value)) {
      for (const entry of value)
        entries.push([isObject(entry) && typeof entry.name === "string" ? entry.name : "", entry]);
    } else if (isObject(value)) {
      const map = value.mcpServers ?? value.servers;
      if (map !== undefined) collect(map);
      else if (
        typeof value.command === "string" ||
        typeof value.url === "string" ||
        typeof value.serverUrl === "string"
      )
        entries.push([typeof value.name === "string" ? value.name : "custom-mcp", value]);
      else for (const [name, entry] of Object.entries(value)) entries.push([name, entry]);
    } else errors.push('Expected {"mcpServers": {...}}, a server object, or an array of servers');
  };
  collect(root);
  if (!entries.length && !errors.length) errors.push("No MCP servers found in the pasted JSON");
  const existing = new Set(existingNames.map((name) => name.trim().toLowerCase()));
  const seen = new Set<string>();
  const servers: ParsedMcpServer[] = [];
  for (const [name, raw] of entries) {
    const server = parseServer(name, raw, existing, seen, errors);
    if (server) servers.push(server);
  }
  return { servers, errors };
}

/** Re-export parsed servers as standard JSON with secret values masked. */
export function maskMcpServersJson(servers: readonly ParsedMcpServer[]): string {
  const masked = (record: Record<string, string>) =>
    Object.fromEntries(
      Object.entries(record).map(([key, value]) => [key, isSecretKey(key) ? "********" : value])
    );
  return JSON.stringify(
    {
      mcpServers: Object.fromEntries(
        servers.map((server) => [
          server.name,
          server.transport === "http"
            ? {
                type: "http",
                url: server.url,
                ...(Object.keys(server.headers).length ? { headers: masked(server.headers) } : {}),
              }
            : {
                command: server.command,
                ...(server.args.length ? { args: server.args } : {}),
                ...(server.cwd ? { cwd: server.cwd } : {}),
                ...(Object.keys(server.env).length ? { env: masked(server.env) } : {}),
              },
        ])
      ),
    },
    null,
    2
  );
}
