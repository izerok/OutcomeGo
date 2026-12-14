import { describe, expect, test } from "bun:test";
import { installRandomUuidPolyfill } from "../src/renderer/lib/uuid-polyfill";

const UUID_V4_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe("randomUUID polyfill", () => {
  test("installs RFC 4122 v4 randomUUID when missing on a crypto-like object", () => {
    const target: {
      getRandomValues: <T extends ArrayBufferView>(array: T) => T;
      randomUUID?: () => `${string}-${string}-${string}-${string}-${string}`;
    } = {
      getRandomValues: (array) => globalThis.crypto.getRandomValues(array),
    };

    expect(installRandomUuidPolyfill(target)).toBe(true);
    expect(typeof target.randomUUID).toBe("function");

    const first = target.randomUUID!();
    const second = target.randomUUID!();
    expect(first).toMatch(UUID_V4_PATTERN);
    expect(second).toMatch(UUID_V4_PATTERN);
    expect(first).not.toBe(second);
  });

  test("preserves existing native randomUUID implementation", () => {
    const native = () => "11111111-1111-4111-8111-111111111111" as const;
    const target = {
      getRandomValues: <T extends ArrayBufferView>(array: T) =>
        globalThis.crypto.getRandomValues(array),
      randomUUID: native,
    };

    expect(installRandomUuidPolyfill(target)).toBe(false);
    expect(target.randomUUID).toBe(native);
  });
});
