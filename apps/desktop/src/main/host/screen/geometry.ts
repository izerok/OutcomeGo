import type { ScreenDisplay, ScreenGlobalPoint } from "./backend";

export const DEFAULT_MAX_FRAME_WIDTH = 1280;

export interface FrameSize {
  width: number;
  height: number;
}

export interface BotFrameGeometry {
  displayIndex: number;
  displayId: string;
  bounds: { x: number; y: number; width: number; height: number };
  scaleFactor: number;
  frameWidth: number;
  frameHeight: number;
  topologyKey: string;
}

/**
 * Computes the target pixel dimensions for capturing a display:
 * scaled down to at most maxWidth pixels wide, keeping original native width when narrower.
 */
export function targetFrameSize(
  display: Pick<ScreenDisplay, "bounds" | "scaleFactor">,
  maxWidth = DEFAULT_MAX_FRAME_WIDTH
): FrameSize {
  const nativeWidth = Math.max(1, Math.round(display.bounds.width * display.scaleFactor));
  const nativeHeight = Math.max(1, Math.round(display.bounds.height * display.scaleFactor));
  if (nativeWidth <= maxWidth) {
    return { width: nativeWidth, height: nativeHeight };
  }
  const width = Math.max(1, Math.round(maxWidth));
  const height = Math.max(1, Math.round((width * display.bounds.height) / display.bounds.width));
  return { width, height };
}

/**
 * Selects a display by explicit index, or defaults to the system primary display
 * (matched by `primary: true`, never blindly index 0).
 */
export function selectDisplay(
  displays: readonly ScreenDisplay[],
  requestedIndex?: number
): ScreenDisplay {
  if (displays.length === 0) {
    throw new Error("display_unavailable: No active display was found on this Mac.");
  }
  if (requestedIndex !== undefined) {
    const matched = displays.find((display) => display.index === requestedIndex);
    if (!matched) {
      const available = displays.map((display) => display.index).join(", ");
      throw new Error(
        `display_invalid: Display ${requestedIndex} does not exist on this Mac. Available display indices: ${available}.`
      );
    }
    return matched;
  }
  return displays.find((display) => display.primary) ?? displays[0]!;
}

/**
 * Builds a deterministic fingerprint of the current display arrangement
 * (count, identifiers, primary flag, bounds, scale factors).
 */
export function displayTopologyKey(displays: readonly ScreenDisplay[]): string {
  return [...displays]
    .sort((left, right) => left.index - right.index || left.id.localeCompare(right.id))
    .map(
      (display) =>
        `${display.index}:${display.id}:${display.primary ? 1 : 0}:${display.bounds.x},${display.bounds.y},${display.bounds.width}x${display.bounds.height}@${display.scaleFactor}`
    )
    .join("|");
}

/**
 * Converts a frame pixel coordinate (origin top-left of the returned JPEG)
 * to a global screen point coordinate (top-left origin, in macOS/Electron points).
 */
export function framePointToGlobal(
  point: { x: number; y: number },
  geometry: Pick<BotFrameGeometry, "bounds" | "frameWidth" | "frameHeight">
): ScreenGlobalPoint {
  const { bounds, frameWidth, frameHeight } = geometry;
  const maxFrameX = Math.max(0, frameWidth - 1);
  const maxFrameY = Math.max(0, frameHeight - 1);
  const clampedX = Math.max(0, Math.min(point.x, maxFrameX));
  const clampedY = Math.max(0, Math.min(point.y, maxFrameY));
  const rawX = bounds.x + (clampedX / Math.max(1, frameWidth)) * bounds.width;
  const rawY = bounds.y + (clampedY / Math.max(1, frameHeight)) * bounds.height;
  const maxGlobalX = bounds.x + Math.max(0, bounds.width - 1);
  const maxGlobalY = bounds.y + Math.max(0, bounds.height - 1);
  return {
    x: Math.max(bounds.x, Math.min(Math.round(rawX), maxGlobalX)),
    y: Math.max(bounds.y, Math.min(Math.round(rawY), maxGlobalY)),
  };
}
