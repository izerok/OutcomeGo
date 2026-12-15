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

/** Broader than the shared isSecretKey: pasted configs use many spellings
 * (PRIVATE_KEY, DATABASE_URL, X-Custom-Auth, ...) and masking must not leak
 * them. Over-masking a harmless value in preview/export is acceptable. */
export const isMcpSecretKey = (key: string): boolean =>
  isSecretKey(key) ||
  /private|access.?key|auth|bearer|session|signing|encryption|dsn|database.?url|connection.?string|ssh|jwt|cert/i.test(
    key
  );

const MASK = "********";

/** Mask secret-looking flag values in a stdio argument list, e.g.
 * `--api-key value`, `--token=value`, and passwords in URL-like arguments. */
export function maskMcpArgs(args: readonly string[]): string[] {
  const masked: string[] = [];
  let maskNext = false;
  for (const arg of args) {
    if (maskNext) {
      masked.push(MASK);
      maskNext = false;
      continue;
    }
    const flag = /^(--?[A-Za-z0-9][A-Za-z0-9_-]*)=(.*)$/.exec(arg);
    if (flag && isMcpSecretKey(flag[1]!)) {
      masked.push(`${flag[1]}=${MASK}`);
      continue;
    }
    if (/^--?[A-Za-z0-9][A-Za-z0-9_-]*$/.test(arg) && isMcpSecretKey(arg)) {
      masked.push(arg);
      maskNext = true;
      continue;
    }
    masked.push(arg.replace(/(\b[a-z][a-z0-9+.-]*:\/\/[^/@\s:]+:)[^/@\s]+@/i, `$1${MASK}@`));
  }
  return masked;
}

/** Mask secret-looking query values in a URL (defense in depth for export;
 * the parser already rejects credential-bearing URLs). */
function maskUrlSecrets(value: string | undefined): string | undefined {
  if (!value) return value;
  try {
    const url = new URL(value);
    for (const key of [...url.searchParams.keys()])
      if (isMcpSecretKey(key) || /^(code|approval_code|pairing_code|state)$/i.test(key))
        url.searchParams.set(key, MASK);
    if (url.password) url.password = MASK;
    return url.toString();
  } catch {
    return value;
  }
}

function stringRecord(
  value: unknown,
  server: string,
  field: string,
  errors: string[],
  warnings: string[]
): Record<string, string> {
  if (value === undefined) return {};
  if (!isObject(value)) {
    errors.push(`${server}: "${field}" must be an object of string values`);
    return {};
  }
  const entries: Array<[string, string]> = [];
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "string") entries.push([key, entry]);
    else if (typeof entry === "number" || typeof entry === "boolean") {
      entries.push([key, String(entry)]);
      warnings.push(`"${field}.${key}" was converted to a string`);
    }
    else errors.push(`${server}: "${field}.${key}" must be a string`);
  }
  // fromEntries keeps "__proto__" as an own property instead of dropping it.
  return Object.fromEntries(entries);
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
  if (raw.timeout !== undefined) warnings.push('"timeout" is not supported and will be ignored');
  if (typeof raw.url === "string" && typeof raw.serverUrl === "string")
    warnings.push('Both "url" and "serverUrl" are present; "url" wins');
  if (raw.disabled !== undefined && typeof raw.disabled !== "boolean")
    warnings.push('"disabled" must be true or false; ignoring it');
  if (raw.enabled === false) warnings.push('Marked "enabled": false in the pasted configuration');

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
  const declared =
    typeof raw.type === "string"
      ? raw.type
      : typeof raw.transport === "string"
        ? raw.transport
        : "";
  const type = declared.toLowerCase();
  const inferred = url ? "http" : "stdio";
  if (type === "sse") warnings.push("SSE transport will be imported as remote HTTP");
  else if (type && !["http", "streamable-http", "stdio"].includes(type))
    warnings.push(`Unknown type will be inferred from ${url ? "url" : "command"}`);
  else if (
    (type === "stdio" && inferred !== "stdio") ||
    ((type === "http" || type === "streamable-http") && inferred !== "http")
  )
    warnings.push(`Declared type does not match the ${url ? "url" : "command"}; importing as ${inferred}`);
  if (url) {
    if (raw.env !== undefined) warnings.push('"env" only applies to local stdio servers and will be ignored');
    if (raw.args !== undefined) warnings.push('"args" only applies to local stdio servers and will be ignored');
    if (raw.cwd !== undefined) warnings.push('"cwd" only applies to local stdio servers and will be ignored');
  } else if (raw.headers !== undefined)
    warnings.push('"headers" only applies to remote HTTP servers and will be ignored');
  if (url) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      errors.push(`${label}: "url" is not a valid URL`);
      return null;
    }
    const credentialQuery = [...parsed.searchParams.keys()].some(
      (key) => isMcpSecretKey(key) || /^(code|approval_code|pairing_code|state)$/i.test(key)
    );
    if (
      !["https:", "http:"].includes(parsed.protocol) ||
      parsed.username ||
      parsed.password ||
      parsed.hash ||
      credentialQuery
    ) {
      errors.push(
        `${label}: "url" must be HTTP(S) without embedded credentials; put secrets in "headers" instead`
      );
      return null;
    }
  }
  if (url) {
    try {
      const parsed = new URL(url);
      const local =
        parsed.hostname === "localhost" ||
        /^127\./.test(parsed.hostname) ||
        parsed.hostname === "[::1]" ||
        /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(parsed.hostname);
      if (parsed.protocol === "http:" && !local)
        warnings.push("Plain HTTP to a public host sends headers unencrypted; prefer HTTPS");
    } catch {
      // Invalid URL already reported above.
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
  const errorsBefore = errors.length;
  const env = stringRecord(raw.env, label, "env", errors, warnings);
  const headers = stringRecord(raw.headers, label, "headers", errors, warnings);
  // A dropped env/header entry (e.g. a nested object) would import a server
  // silently missing its secret; reject the entry instead.
  if (errors.length > errorsBefore) return null;
  const DANGEROUS_ENV = new Set([
    "NODE_OPTIONS", "LD_PRELOAD", "DYLD_INSERT_LIBRARIES", "PATH", "HOME",
    "PYTHONSTARTUP", "PYTHONPATH", "RUBYOPT", "PERL5OPT", "BASH_ENV", "ENV",
  ]);
  for (const key of Object.keys(env))
    if (DANGEROUS_ENV.has(key.toUpperCase()))
      warnings.push(`Environment variable "${key}" can change how the local command runs`);
  const placeholder = /\$\{[^}]+\}/;
  const hasPlaceholder =
    placeholder.test(url) ||
    placeholder.test(command) ||
    args.some((arg) => placeholder.test(arg)) ||
    Object.values(env).some((value) => placeholder.test(value)) ||
    Object.values(headers).some((value) => placeholder.test(value));
  if (hasPlaceholder)
    warnings.push("Configuration contains ${...} placeholders, which are imported literally");
  const tooLong =
    name.length > 100 ||
    url.length > 2_000 ||
    command.length > 500 ||
    args.some((arg) => arg.length > 2_000) ||
    (typeof raw.cwd === "string" && raw.cwd.length > 2_000);
  if (tooLong) {
    errors.push(`${label}: name, url, command, args, or cwd exceeds the supported length`);
    return null;
  }
  const secretKeys = [
    ...Object.keys(env).filter(isMcpSecretKey),
    ...Object.keys(headers).filter(isMcpSecretKey),
  ];
  const conflict = existing.has(name.toLowerCase()) || seen.has(name.toLowerCase());
  if (conflict) warnings.push("A server with this name already exists; skipped by default");
  seen.add(name.toLowerCase());
  const disabled = raw.disabled === true || raw.enabled === false;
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
  const value = (depth = 0): boolean => {
    if (depth > 500) return false;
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
        if (!value(depth + 1)) return false;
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
        if (!value(depth + 1)) return false;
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
  // Engine messages echo a snippet of the pasted text, which may contain
  // secrets; report only the position.
  const message = cause instanceof Error ? cause.message : String(cause);
  const position = /position (\d+)/i.exec(message)?.[1];
  const found = position === undefined ? jsonErrorOffset(text) : Number(position);
  if (found < 0) return "Invalid JSON";
  const offset = Math.min(found, text.length);
  const before = text.slice(0, offset);
  const line = before.split("\n").length;
  const column = offset - before.lastIndexOf("\n");
  return `Invalid JSON at line ${line}, column ${column}`;
}

export function parseMcpServersJson(
  text: string,
  existingNames: readonly string[] = []
): McpJsonParseResult {
  const errors: string[] = [];
  if (text.length > 1_000_000)
    return { servers: [], errors: ["Pasted JSON is too large (over 1 MB)"] };
  if (!text.trim()) return { servers: [], errors };
  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch (cause) {
    return { servers: [], errors: [syntaxError(text, cause)] };
  }
  const entries: Array<[string, unknown]> = [];
  const collect = (value: unknown, depth = 0) => {
    if (depth > 4) {
      errors.push("Pasted JSON is nested too deeply");
      return;
    }
    if (Array.isArray(value)) {
      for (const entry of value)
        entries.push([isObject(entry) && typeof entry.name === "string" ? entry.name : "", entry]);
    } else if (isObject(value)) {
      const map = value.mcpServers ?? value.servers;
      if (map !== undefined) collect(map, depth + 1);
      else if (
        typeof value.command === "string" ||
        typeof value.url === "string" ||
        typeof value.serverUrl === "string"
      )
        entries.push([typeof value.name === "string" ? value.name : "custom-mcp", value]);
      else for (const [name, entry] of Object.entries(value)) entries.push([name, entry]);
    } else errors.push('Expected {"mcpServers": {...}}, a server object, or an array of servers');
  };
  try {
    collect(root);
  } catch {
    return { servers: [], errors: ["Pasted JSON is nested too deeply"] };
  }
  if (entries.length > 200)
    return { servers: [], errors: ["Pasted JSON contains too many servers (over 200)"] };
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
  // Env and header values are credentials regardless of key names; mask all.
  const maskedEnv = (record: Record<string, string>) =>
    Object.fromEntries(Object.keys(record).map((key) => [key, MASK]));
  const maskedHeaders = (record: Record<string, string>) =>
    Object.fromEntries(Object.keys(record).map((key) => [key, MASK]));
  return JSON.stringify(
    {
      mcpServers: Object.fromEntries(
        servers.map((server) => [
          server.name,
          server.transport === "http"
            ? {
                type: "http",
                url: maskUrlSecrets(server.url),
                ...(Object.keys(server.headers).length
                  ? { headers: maskedHeaders(server.headers) }
                  : {}),
              }
            : {
                command: server.command,
                ...(server.args.length ? { args: maskMcpArgs(server.args) } : {}),
                ...(server.cwd ? { cwd: server.cwd } : {}),
                ...(Object.keys(server.env).length ? { env: maskedEnv(server.env) } : {}),
              },
        ])
      ),
    },
    null,
    2
  );
}
