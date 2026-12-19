export const ELECTRON_BUNDLE_ARTIFACTS = [
  "main.js",
  "host-utility.js",
  "outcomego-cli.js",
  "preload.cjs",
  "screenbot-preload.cjs",
  "botdock-preload.cjs",
  "screen-control-overlay-preload.cjs",
  "screen-control-confirm-preload.cjs",
] as const;

export interface DevElectronEnvironment {
  host: string;
  rendererUrl: string;
  waitResource: string;
}

type DevEnvironmentInput = Partial<
  Record<"OUTCOMEGO_DEV_HOST" | "OUTCOMEGO_RENDERER_URL", string | undefined>
>;

const nonEmpty = (value: string | undefined) => value?.trim() || undefined;

const rendererHost = (host: string) =>
  host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;

export const resolveDevElectronEnvironment = (
  environment: DevEnvironmentInput
): DevElectronEnvironment => {
  const host = nonEmpty(environment.OUTCOMEGO_DEV_HOST) ?? "127.0.0.1";
  const rendererUrl =
    nonEmpty(environment.OUTCOMEGO_RENDERER_URL) ?? `http://${rendererHost(host)}:5173`;

  return {
    host,
    rendererUrl,
    waitResource: `tcp:${host}:5173`,
  };
};

export const isElectronBundleArtifact = (filename: string | Buffer | null) => {
  if (filename === null) return true;
  const value = (typeof filename === "string" ? filename : filename.toString()).replaceAll(
    "\\",
    "/"
  );
  return (
    ELECTRON_BUNDLE_ARTIFACTS.includes(value as (typeof ELECTRON_BUNDLE_ARTIFACTS)[number]) ||
    /^chunks\/.+\.js$/.test(value)
  );
};
