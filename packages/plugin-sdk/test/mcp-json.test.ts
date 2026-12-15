import { describe, expect, test } from "bun:test";
import { maskMcpServersJson, parseMcpServersJson } from "../src/mcp-json";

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
    expect(masked).toContain('"PLAIN": "v"');
    expect(JSON.parse(masked).mcpServers.aa.env.API_KEY).toBe("********");
  });
});
