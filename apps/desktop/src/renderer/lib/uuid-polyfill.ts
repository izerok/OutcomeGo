type RandomUuidTarget = {
  getRandomValues?: <T extends ArrayBufferView>(array: T) => T;
  randomUUID?: () => `${string}-${string}-${string}-${string}-${string}`;
};

const formatUuidV4 = (
  bytes: Uint8Array
): `${string}-${string}-${string}-${string}-${string}` => {
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0"));
  return `${hex.slice(0, 4).join("")}-${hex.slice(4, 6).join("")}-${hex.slice(6, 8).join("")}-${hex.slice(8, 10).join("")}-${hex.slice(10, 16).join("")}`;
};

/**
 * Browsers omit `crypto.randomUUID` in non-secure HTTP contexts (for example LAN IPs),
 * while `crypto.getRandomValues` remains available. Installing an RFC 4122 v4 fallback
 * keeps sign-in and workspace operations working on HTTP LAN addresses.
 */
export function installRandomUuidPolyfill(
  target: RandomUuidTarget | undefined = globalThis.crypto
): boolean {
  if (!target || typeof target.randomUUID === "function") return false;
  if (typeof target.getRandomValues !== "function") return false;
  const getRandomValues = target.getRandomValues.bind(target);
  const randomUUID = () => formatUuidV4(getRandomValues(new Uint8Array(16)));
  try {
    Object.defineProperty(target, "randomUUID", {
      configurable: true,
      writable: true,
      value: randomUUID,
    });
    return true;
  } catch {
    try {
      target.randomUUID = randomUUID;
      return true;
    } catch {
      return false;
    }
  }
}
