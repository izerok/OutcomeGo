import { readFile, statfs } from "node:fs/promises";
import { arch, cpus, freemem, platform, release, totalmem } from "node:os";
import type {
  CloudComputerOsFamily,
  CloudComputerOsInfo,
  CloudComputerResourceUsage,
} from "@outcomego/contracts";

export interface ComputerSystemTelemetry {
  os: CloudComputerOsInfo;
  resources: CloudComputerResourceUsage;
}

const usagePercent = (used: number, total: number): number | null =>
  Number.isFinite(used) && Number.isFinite(total) && total > 0
    ? Math.round(Math.min(100, Math.max(0, (used / total) * 100)) * 10) / 10
    : null;

export const parseLinuxOsRelease = (
  content: string,
  hostArch: string = arch(),
  hostRelease: string = release()
): CloudComputerOsInfo => {
  const fields: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    fields[key] = val;
  }
  const id = (fields.ID ?? "").toLowerCase();
  const idLike = (fields.ID_LIKE ?? "").toLowerCase();
  let family: CloudComputerOsFamily = "linux";
  if (id === "ubuntu" || idLike.includes("ubuntu")) family = "ubuntu";
  else if (id === "debian" || idLike.includes("debian")) family = "debian";
  else if (id === "alpine") family = "alpine";
  else if (id === "fedora" || id === "rhel" || id === "centos" || id === "rocky" || id === "almalinux")
    family = "fedora";
  else if (id === "arch" || idLike.includes("arch")) family = "arch";

  const prettyName =
    fields.PRETTY_NAME?.trim() ||
    [fields.NAME?.trim(), fields.VERSION_ID?.trim()].filter(Boolean).join(" ") ||
    "Linux";

  return {
    platform: "linux",
    name: prettyName,
    family,
    arch: hostArch || null,
    release: hostRelease || null,
  };
};

let cachedOsInfo: CloudComputerOsInfo | null = null;

export async function readComputerOsInfo(): Promise<CloudComputerOsInfo> {
  if (cachedOsInfo) return cachedOsInfo;
  const hostPlatform = platform();
  const hostArch = arch();
  const hostRelease = release();

  if (hostPlatform === "linux") {
    try {
      const osRelease = await readFile("/etc/os-release", "utf8");
      cachedOsInfo = parseLinuxOsRelease(osRelease, hostArch, hostRelease);
      return cachedOsInfo;
    } catch {
      cachedOsInfo = {
        platform: "linux",
        name: "Linux",
        family: "linux",
        arch: hostArch || null,
        release: hostRelease || null,
      };
      return cachedOsInfo;
    }
  }

  if (hostPlatform === "darwin") {
    cachedOsInfo = {
      platform: "darwin",
      name: "macOS",
      family: "macos",
      arch: hostArch || null,
      release: hostRelease || null,
    };
    return cachedOsInfo;
  }

  if (hostPlatform === "win32") {
    cachedOsInfo = {
      platform: "win32",
      name: "Windows",
      family: "windows",
      arch: hostArch || null,
      release: hostRelease || null,
    };
    return cachedOsInfo;
  }

  cachedOsInfo = {
    platform: "unknown",
    name: String(hostPlatform || "Unknown OS"),
    family: "unknown",
    arch: hostArch || null,
    release: hostRelease || null,
  };
  return cachedOsInfo;
}

type CpuTimes = { idle: number; total: number };
const sampleCpuTimes = (): CpuTimes =>
  cpus().reduce(
    (sum, cpu) => ({
      idle: sum.idle + cpu.times.idle,
      total: sum.total + Object.values(cpu.times).reduce((a, b) => a + b, 0),
    }),
    { idle: 0, total: 0 }
  );

const computeCpuPercent = (before: CpuTimes, after: CpuTimes): number | null => {
  const total = after.total - before.total;
  const idle = after.idle - before.idle;
  return idle < 0 || idle > total ? null : usagePercent(total - idle, total);
};

async function readMemoryUsage(): Promise<{
  memoryPercent: number | null;
  memoryUsedBytes: number | null;
  memoryTotalBytes: number | null;
}> {
  const hostTotal = totalmem();
  if (platform() === "linux") {
    // Prefer cgroup v2 container memory cap when constrained below host memory.
    try {
      const [rawCurrent, rawMax] = await Promise.all([
        readFile("/sys/fs/cgroup/memory.current", "utf8"),
        readFile("/sys/fs/cgroup/memory.max", "utf8"),
      ]);
      const currentBytes = Number(rawCurrent.trim());
      const maxTrimmed = rawMax.trim();
      const maxBytes = maxTrimmed === "max" ? Number.POSITIVE_INFINITY : Number(maxTrimmed);
      if (
        Number.isFinite(currentBytes) &&
        currentBytes >= 0 &&
        Number.isFinite(maxBytes) &&
        maxBytes > 0 &&
        maxBytes < hostTotal * 2
      ) {
        return {
          memoryPercent: usagePercent(currentBytes, maxBytes),
          memoryUsedBytes: Math.round(currentBytes),
          memoryTotalBytes: Math.round(maxBytes),
        };
      }
    } catch {
      // Fall back to /proc/meminfo.
    }

    try {
      const meminfo = await readFile("/proc/meminfo", "utf8");
      const readKb = (key: string) =>
        Number(meminfo.match(new RegExp(`^${key}:\\s+(\\d+)\\s+kB$`, "m"))?.[1]);
      const totalKb = readKb("MemTotal");
      const availKb = readKb("MemAvailable");
      if (Number.isFinite(totalKb) && totalKb > 0 && Number.isFinite(availKb) && availKb >= 0) {
        const totalBytes = totalKb * 1024;
        const usedBytes = Math.max(0, totalBytes - availKb * 1024);
        return {
          memoryPercent: usagePercent(usedBytes, totalBytes),
          memoryUsedBytes: Math.round(usedBytes),
          memoryTotalBytes: Math.round(totalBytes),
        };
      }
    } catch {
      // Fall through to os.totalmem/freemem.
    }
  }

  const free = freemem();
  const used = Math.max(0, hostTotal - free);
  return {
    memoryPercent: usagePercent(used, hostTotal),
    memoryUsedBytes: Math.round(used),
    memoryTotalBytes: Math.round(hostTotal),
  };
}

async function readDiskUsage(targetPath: string): Promise<{
  diskPercent: number | null;
  diskUsedBytes: number | null;
  diskTotalBytes: number | null;
}> {
  try {
    const disk = await statfs(targetPath);
    const totalBytes = disk.blocks * disk.bsize;
    const usedBytes = Math.max(0, (disk.blocks - disk.bfree) * disk.bsize);
    return {
      diskPercent: usagePercent(usedBytes, totalBytes),
      diskUsedBytes: Math.round(usedBytes),
      diskTotalBytes: Math.round(totalBytes),
    };
  } catch {
    return {
      diskPercent: null,
      diskUsedBytes: null,
      diskTotalBytes: null,
    };
  }
}

/** Shared short-cached telemetry sampler with zero background polling. */
export function createComputerTelemetryReader(targetPath: string = process.cwd()) {
  let pending: Promise<ComputerSystemTelemetry> | undefined;
  let cached: ComputerSystemTelemetry | undefined;
  let cachedAt = 0;

  return (): Promise<ComputerSystemTelemetry> => {
    if (cached && Date.now() - cachedAt < 2_000) return Promise.resolve(cached);
    if (!pending) {
      pending = (async () => {
        const before = sampleCpuTimes();
        const [osInfo, memory, disk] = await Promise.all([
          readComputerOsInfo(),
          readMemoryUsage(),
          readDiskUsage(targetPath),
          new Promise((resolve) => setTimeout(resolve, 250)),
        ]);
        const cpuPercent = computeCpuPercent(before, sampleCpuTimes());
        return {
          os: osInfo,
          resources: {
            cpuPercent,
            ...memory,
            ...disk,
            sampledAt: new Date().toISOString(),
          },
        };
      })()
        .then((value) => {
          cached = value;
          cachedAt = Date.now();
          return value;
        })
        .finally(() => {
          pending = undefined;
        });
    }
    return pending;
  };
}
