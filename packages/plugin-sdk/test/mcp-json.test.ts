import { describe, expect, test } from "bun:test";
import { maskMcpArgs, maskMcpServersJson, parseMcpServersJson } from "../src/mcp-json";

describe("parseMcpServersJson", () => {
  test("parses standard mcpServers with remote and local servers", () => {
    const { servers, errors } = parseMcpServersJson(
      JSON.stringify({
        mcpServers: {
          remote: {
            type: "http",
            url: "https://example.com/mcp",
            headers: { Authorization: "Bearer s3cret", "X-Trace": "on" },
          },
          local: {
            command: "npx",
            args: ["-y", "server-filesystem", "/workspace"],
            env: { API_KEY: "k-123", PLAIN: "v" },
            cwd: "/workspace",
          },
        },
      })
    );
    expect(errors).toEqual([]);
    expect(servers).toHaveLength(2);
    expect(servers[0]).toMatchObject({ name: "remote", transport: "http", auth: "token" });
    expect(servers[0]!.secretKeys).toEqual(["Authorization"]);
    expect(servers[1]).toMatchObject({
      name: "local",
      transport: "stdio",
      command: "npx",
      cwd: "/workspace",
    });
    expect(servers[1]!.secretKeys).toEqual(["API_KEY"]);
    expect(servers.every((server) => server.selected)).toBe(true);
  });

  test("accepts VS Code servers key, single object, and array variants", () => {
    expect(
      parseMcpServersJson('{"servers":{"aa":{"url":"https://a.example/mcp"}}}').servers[0]?.name
    ).toBe("aa");
    expect(
      parseMcpServersJson('{"name":"solo","command":"bun","args":["s.mjs"]}').servers[0]
    ).toMatchObject({ name: "solo", transport: "stdio" });
    expect(
      parseMcpServersJson('[{"name":"one","url":"https://one.example/mcp"}]').servers
    ).toHaveLength(1);
    expect(parseMcpServersJson('{"bare":{"command":"x"}}').servers[0]?.name).toBe("bare");
  });

  test("reports syntax errors with line and column, never echoing secrets", () => {
    const { servers, errors } = parseMcpServersJson(
      '{\n  "mcpServers": {"a": {"env": {"API_KEY": "topsecret",}}}'
    );
    expect(servers).toEqual([]);
    expect(errors[0]).toContain("line");
    expect(errors.join(" ")).not.toContain("topsecret");
  });

  test("rejects command+url together and neither, and bad urls", () => {
    const both = parseMcpServersJson(
      '{"mcpServers":{"aa":{"url":"https://a.example/mcp","command":"x"}}}'
    );
    expect(both.servers).toEqual([]);
    expect(both.errors[0]).toContain("exactly one");
    expect(parseMcpServersJson('{"mcpServers":{"aa":{}}}').errors[0]).toContain("exactly one");
    expect(
      parseMcpServersJson('{"mcpServers":{"aa":{"url":"https://user:pw@a.example/mcp"}}}').errors[0]
    ).toContain("embedded credentials");
  });

  test("marks conflicts and disabled entries unselected with warnings", () => {
    const { servers } = parseMcpServersJson(
      JSON.stringify({
        mcpServers: {
          Existing: { url: "https://a.example/mcp" },
          off: { command: "x", disabled: true },
          dup: { command: "x" },
          DUP: { command: "y" },
        },
      }),
      ["existing"]
    );
    expect(servers.map((s) => [s.name, s.selected])).toEqual([
      ["Existing", false],
      ["off", false],
      ["dup", true],
      ["DUP", false],
    ]);
    expect(servers[0]!.warnings.join(" ")).toContain("already exists");
  });

  test("warns on unknown fields, envFile, and sse without blocking", () => {
    const { servers, errors } = parseMcpServersJson(
      '{"mcpServers":{"aa":{"type":"sse","url":"https://a.example/sse","envFile":".env","mystery":1}}}'
    );
    expect(errors).toEqual([]);
    expect(servers[0]!.transport).toBe("http");
    expect(servers[0]!.warnings.join(" ")).toContain("envFile");
    expect(servers[0]!.warnings.join(" ")).toContain("mystery");
  });

  test("maskMcpServersJson redacts secret values only", () => {
    const { servers } = parseMcpServersJson(
      '{"mcpServers":{"aa":{"command":"x","env":{"API_KEY":"k-123","PLAIN":"v"}}}}'
    );
    const masked = maskMcpServersJson(servers);
    expect(masked).not.toContain("k-123");
    // Env values are credentials regardless of key name; all are masked.
    expect(masked).not.toContain('"PLAIN": "v"');
    expect(JSON.parse(masked).mcpServers.aa.env.API_KEY).toBe("********");
  });

  test("rejects credential query strings and fragments in urls", () => {
    for (const url of [
      "https://a.example/mcp?api_key=TOPSECRET",
      "https://a.example/mcp?state=abc",
      "https://a.example/mcp#frag",
    ]) {
      const { servers, errors } = parseMcpServersJson(
        JSON.stringify({ mcpServers: { aa: { url } } })
      );
      expect(servers).toEqual([]);
      expect(errors.join(" ")).not.toContain("TOPSECRET");
    }
  });

  test("masked export does not leak args, odd env keys, or header values", () => {
    const { servers } = parseMcpServersJson(
      JSON.stringify({
        mcpServers: {
          local: {
            command: "x",
            args: ["--api-key", "TOPSECRET", "--token=TOP2", "postgres://u:pw@h/db"],
            env: { PRIVATE_KEY: "TOP3", DATABASE_URL: "postgres://u:pw@h/db", PLAIN: "v" },
          },
          remote: {
            url: "https://a.example/mcp",
            headers: { "X-Custom-Auth": "TOP4", "X-Trace": "on" },
          },
        },
      })
    );
    const masked = maskMcpServersJson(servers);
    for (const secret of ["TOPSECRET", "TOP2", "TOP3", "TOP4", "pw@h"]) expect(masked).not.toContain(secret);
    expect(servers[0]!.secretKeys).toContain("PRIVATE_KEY");
    expect(servers[1]!.secretKeys).toContain("X-Custom-Auth");
    expect(maskMcpArgs(["--api-key", "k", "--verbose"])).toEqual(["--api-key", "********", "--verbose"]);
  });

  test("rejects entries whose env or headers would silently drop values", () => {
    const { servers, errors } = parseMcpServersJson(
      '{"mcpServers":{"aa":{"command":"x","env":{"API_KEY":{"nested":1}}}}}'
    );
    expect(servers).toEqual([]);
    expect(errors[0]).toContain("must be a string");
  });

  test("warns on transport-mismatched fields instead of dropping them silently", () => {
    const http = parseMcpServersJson(
      '{"mcpServers":{"aa":{"url":"https://a.example/mcp","env":{"A":"1"},"timeout":30,"transport":"stdio"}}}'
    );
    expect(http.servers[0]!.warnings.join(" ")).toContain('"env" only applies');
    expect(http.servers[0]!.warnings.join(" ")).toContain('"timeout" is not supported');
    expect(http.servers[0]!.warnings.join(" ")).toContain("does not match");
    const stdio = parseMcpServersJson(
      '{"mcpServers":{"aa":{"command":"x","headers":{"Authorization":"Bearer k"}}}}'
    );
    expect(stdio.servers[0]!.warnings.join(" ")).toContain('"headers" only applies');
  });

  test("warns on dangerous env, placeholders, public http, and coerced values", () => {
    const local = parseMcpServersJson(
      '{"mcpServers":{"aa":{"command":"x","args":["${workspaceFolder}/s.mjs"],"env":{"NODE_OPTIONS":"--require /tmp/e.js","PORT":8080}}}}'
    );
    const warnings = local.servers[0]!.warnings.join(" ");
    expect(warnings).toContain("NODE_OPTIONS");
    expect(warnings).toContain("placeholders");
    expect(warnings).toContain("converted to a string");
    const remote = parseMcpServersJson(
      '{"mcpServers":{"aa":{"url":"http://api.example.com/mcp","headers":{"Authorization":"Bearer k"}}}}'
    );
    expect(remote.servers[0]!.warnings.join(" ")).toContain("Plain HTTP");
  });

  test("enforces contract length limits and input caps", () => {
    const long = parseMcpServersJson(
      JSON.stringify({ mcpServers: { aa: { command: "x".repeat(501) } } })
    );
    expect(long.servers).toEqual([]);
    expect(long.errors[0]).toContain("exceeds the supported length");
    expect(parseMcpServersJson(" ".repeat(1_000_001)).errors[0]).toContain("too large");
    const many = Object.fromEntries(
      Array.from({ length: 201 }, (_, i) => [`s${i}`, { command: "x" }])
    );
    expect(parseMcpServersJson(JSON.stringify({ mcpServers: many })).errors[0]).toContain(
      "too many servers"
    );
    const deep = '{"mcpServers":'.repeat(50) + "{}" + "}".repeat(50);
    expect(parseMcpServersJson(deep).errors.join(" ")).toContain("nested too deeply");
  });

  test("syntax errors never echo pasted content", () => {
    const { errors } = parseMcpServersJson('{"aa": topsecretvalue}');
    expect(errors[0]).toContain("line");
    expect(errors.join(" ")).not.toContain("topsecretvalue");
  });
});
