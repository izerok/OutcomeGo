import { expect, test } from "bun:test";
import { fieldsForConnector, substituteConfiguration, validateValues } from "@outcomego/plugin-sdk";
import { pluginCatalog } from "../src";
import { pluginTranslations } from "../src/translations";

test("x-search package requires XAI_API_KEY before connecting and builds cleanly with persistent state, skill, and zh-CN translations", () => {
  const plugin = pluginCatalog.find((entry) => entry.key === "x-search");
  expect(plugin).toBeDefined();
  expect(plugin?.components).toEqual(["mcp", "skills"]);
  expect(plugin?.skills.map((skill) => skill.name)).toEqual(["x-search"]);
  expect(plugin?.skills[0]?.body).toContain("UpdateRoutine");
  expect(plugin?.files?.["connector/server.mjs"]).toBeTruthy();

  const connector = plugin?.connections[0];
  expect(connector?.key).toBe("x-search");
  expect(connector?.transport).toBe("stdio");
  expect(connector?.auth).toBe("none");
  expect(connector?.persistentState).toBe(true);

  const fields = fieldsForConnector(plugin!, "x-search");
  expect(() => validateValues(fields, {})).toThrow();
  const values = validateValues(fields, { XAI_API_KEY: "xai-test-key" });
  const config = substituteConfiguration(connector!.configuration!, {
    ...values,
    PLUGIN_ROOT: "/installed/x-search",
  }) as { command?: string; args?: string[]; env?: Record<string, string> };
  expect(config.command).toBe("bun");
  expect(config.args).toEqual(["/installed/x-search/connector/server.mjs"]);
  expect(config.env?.XAI_API_KEY).toBe("xai-test-key");
  expect(config.env?.XAI_BASE_URL).toBe("https://api.x.ai/v1");
  expect(config.env?.XAI_MODEL).toBe("grok-4-1-fast");
  expect(config.env?.X_SEARCH_DEFAULT_TIMEZONE).toBe("UTC");

  expect(pluginTranslations["x-search"]?.["X Public Search"]).toBe("X 公开搜索");
});
