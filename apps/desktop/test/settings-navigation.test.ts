import { describe, expect, test } from "bun:test";
import {
  SETTINGS_NAVIGATION,
  visibleSettingsNavigation,
} from "../src/renderer/components/outcomego/settings/navigation";

describe("settings navigation", () => {
  test("one Voice page sits directly below Model", () => {
    expect(SETTINGS_NAVIGATION.map((item) => item.id)).toEqual([
      "general", "keyboard", "model", "voice", "cloud-computers", "goals", "server", "providers", "updates",
    ]);
  });

  test("the page's label is the English source string the catalog translates", () => {
    expect(SETTINGS_NAVIGATION.find((item) => item.id === "voice")!.label).toBe("Voice");
    expect(SETTINGS_NAVIGATION.find((item) => item.id === "goals")!.label).toBe("Goal management");
  });

  test("every page has a unique id and a label and an icon", () => {
    const ids = SETTINGS_NAVIGATION.map((item) => item.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const item of SETTINGS_NAVIGATION) {
      expect(item.label.length).toBeGreaterThan(0);
      expect(item.icon).toBeDefined();
    }
  });

  test("hides Electron-only settings pages in hosted web mode", () => {
    expect(visibleSettingsNavigation(false).map((item) => item.id)).toEqual(
      SETTINGS_NAVIGATION.map((item) => item.id)
    );
    expect(visibleSettingsNavigation(true).map((item) => item.id)).toEqual([
      "general", "model", "voice", "cloud-computers", "goals", "server", "providers", "updates",
    ]);
  });
});
