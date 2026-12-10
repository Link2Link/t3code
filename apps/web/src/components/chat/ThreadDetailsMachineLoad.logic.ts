import type { HostDiskSnapshot, HostResourcesSnapshot } from "@t3tools/contracts";

export const percentOf = (fraction: number) => Math.round(Math.max(0, Math.min(1, fraction)) * 100);

const percentUsed = (used: number, total: number) => (total > 0 ? percentOf(used / total) : 0);

const WINDOWS_DRIVE_ROOT = /^([A-Za-z]):\\?$/;

function formatHostDiskName(disk: Pick<HostDiskSnapshot, "mount" | "label">): string {
  const driveMatch = WINDOWS_DRIVE_ROOT.exec(disk.mount);
  if (driveMatch) {
    const drive = `${driveMatch[1]!.toUpperCase()}:`;
    return disk.label ? `${disk.label} (${drive})` : drive;
  }
  return disk.label ?? disk.mount;
}

interface HostDiskEntry {
  readonly mount: string;
  readonly displayName: string;
  readonly freeBytes: number;
  readonly usedBytes: number;
  readonly totalBytes: number;
  readonly usedPercent: number;
  readonly isT3Storage: boolean;
}

export interface HostStorageSummary {
  /** Volume shown by the card's Disk gauge: T3's active volume, or local host totals if that path was unreadable. */
  readonly primary: {
    readonly freeBytes: number;
    readonly usedBytes: number;
    readonly totalBytes: number;
    readonly usedPercent: number;
  };
  readonly primarySource: "t3" | "disks";
  /** All mounted local disks reported by the server, sorted with T3 storage first. */
  readonly disks: ReadonlyArray<HostDiskEntry>;
  readonly totalAllBytes: number;
  readonly freeAllBytes: number;
  readonly usedAllBytes: number;
  readonly allUsedPercent: number;
}

export function summarizeHostStorage(
  snapshot: Pick<HostResourcesSnapshot, "diskFreeBytes" | "diskTotalBytes" | "disks">,
): HostStorageSummary | null {
  const disks: Array<HostDiskEntry> = [];
  let totalAllBytes = 0;
  let freeAllBytes = 0;
  for (const entry of snapshot.disks ?? []) {
    if (entry.totalBytes <= 0) continue;
    const freeBytes = Math.min(entry.totalBytes, Math.max(0, entry.freeBytes));
    const usedBytes = entry.totalBytes - freeBytes;
    totalAllBytes += entry.totalBytes;
    freeAllBytes += freeBytes;
    disks.push({
      mount: entry.mount,
      displayName: formatHostDiskName(entry),
      freeBytes,
      usedBytes,
      totalBytes: entry.totalBytes,
      usedPercent: percentUsed(usedBytes, entry.totalBytes),
      isT3Storage: entry.isT3Storage === true,
    });
  }
  const usedAllBytes = Math.max(0, totalAllBytes - freeAllBytes);
  const allUsedPercent = percentUsed(usedAllBytes, totalAllBytes);

  const diskFree = snapshot.diskFreeBytes ?? null;
  const diskTotal = snapshot.diskTotalBytes ?? null;
  if (diskFree !== null && diskTotal !== null && diskTotal > 0) {
    const primaryFree = Math.min(diskTotal, Math.max(0, diskFree));
    const primaryUsed = diskTotal - primaryFree;
    return {
      primary: {
        freeBytes: primaryFree,
        usedBytes: primaryUsed,
        totalBytes: diskTotal,
        usedPercent: percentUsed(primaryUsed, diskTotal),
      },
      primarySource: "t3",
      disks,
      totalAllBytes,
      freeAllBytes,
      usedAllBytes,
      allUsedPercent,
    };
  }

  if (disks.length > 0 && totalAllBytes > 0) {
    return {
      primary: {
        freeBytes: freeAllBytes,
        usedBytes: usedAllBytes,
        totalBytes: totalAllBytes,
        usedPercent: allUsedPercent,
      },
      primarySource: "disks",
      disks,
      totalAllBytes,
      freeAllBytes,
      usedAllBytes,
      allUsedPercent,
    };
  }

  return null;
}

export interface HostGpuEntry {
  readonly id: string;
  readonly index: number;
  readonly name: string;
  /** Shortened label for multi-GPU breakdown tables so the model number stays visible. */
  readonly compactName: string;
  readonly utilizationPercent: number | null;
  readonly memoryUsedBytes: number | null;
  readonly memoryTotalBytes: number | null;
  readonly memoryFreeBytes: number | null;
  readonly memoryUsedPercent: number | null;
  readonly temperatureC: number | null;
  readonly powerWatts: number | null;
  readonly powerLimitWatts: number | null;
}

export interface HostVramGpuEntry extends HostGpuEntry {
  readonly memoryUsedBytes: number;
  readonly memoryTotalBytes: number;
  readonly memoryFreeBytes: number;
  readonly memoryUsedPercent: number;
}

export interface HostVramSummary {
  readonly usedBytes: number;
  readonly freeBytes: number;
  readonly totalBytes: number;
  readonly usedPercent: number;
  readonly gpus: ReadonlyArray<HostVramGpuEntry>;
  readonly hasDuplicateNames: boolean;
}

export interface HostGpuSummary {
  readonly gpus: ReadonlyArray<HostGpuEntry>;
  readonly hasDuplicateNames: boolean;
  /** Average utilization across GPUs with dedicated VRAM when present, else across all GPUs. */
  readonly utilizationPercent: number | null;
  readonly vram: HostVramSummary | null;
}

function formatCompactGpuName(name: string): string {
  return name
    .replace(/^NVIDIA\s+(?=(?:GeForce|RTX|GTX|Quadro|Tesla|TITAN)\b)/i, "")
    .replace(/^AMD\s+(?=(?:Radeon|Instinct)\b)/i, "")
    .trim();
}

export function summarizeHostGpus(
  snapshot: Pick<HostResourcesSnapshot, "gpus">,
): HostGpuSummary | null {
  const rawGpus = snapshot.gpus ?? [];
  if (rawGpus.length === 0) return null;

  const gpus: Array<HostGpuEntry> = [];
  const vramGpus: Array<HostVramGpuEntry> = [];
  let totalVramBytes = 0;
  let usedVramBytes = 0;

  for (const [index, entry] of rawGpus.entries()) {
    const utilizationPercent = entry.utilization === null ? null : percentOf(entry.utilization);
    const hasDedicatedVram =
      entry.memoryTotalBytes != null && entry.memoryTotalBytes > 0 && entry.memoryUsedBytes != null;
    const memoryTotalBytes = hasDedicatedVram ? entry.memoryTotalBytes! : null;
    const memoryUsedBytes =
      memoryTotalBytes !== null
        ? Math.min(memoryTotalBytes, Math.max(0, entry.memoryUsedBytes!))
        : null;
    const memoryFreeBytes =
      memoryTotalBytes !== null && memoryUsedBytes !== null
        ? memoryTotalBytes - memoryUsedBytes
        : null;
    const memoryUsedPercent =
      memoryTotalBytes !== null && memoryUsedBytes !== null
        ? percentUsed(memoryUsedBytes, memoryTotalBytes)
        : null;
    const temperatureC =
      entry.temperatureC != null && Number.isFinite(entry.temperatureC)
        ? Math.round(entry.temperatureC)
        : null;
    const powerWatts =
      entry.powerWatts != null && Number.isFinite(entry.powerWatts) && entry.powerWatts >= 0
        ? Math.round(entry.powerWatts)
        : null;
    const powerLimitWatts =
      entry.powerLimitWatts != null &&
      Number.isFinite(entry.powerLimitWatts) &&
      entry.powerLimitWatts > 0
        ? Math.round(entry.powerLimitWatts)
        : null;

    const normalized: HostGpuEntry = {
      id: entry.id,
      index,
      name: entry.name,
      compactName: formatCompactGpuName(entry.name),
      utilizationPercent,
      memoryUsedBytes,
      memoryTotalBytes,
      memoryFreeBytes,
      memoryUsedPercent,
      temperatureC,
      powerWatts,
      powerLimitWatts,
    };
    gpus.push(normalized);

    if (
      memoryTotalBytes !== null &&
      memoryUsedBytes !== null &&
      memoryFreeBytes !== null &&
      memoryUsedPercent !== null
    ) {
      totalVramBytes += memoryTotalBytes;
      usedVramBytes += memoryUsedBytes;
      vramGpus.push({
        ...normalized,
        memoryUsedBytes,
        memoryTotalBytes,
        memoryFreeBytes,
        memoryUsedPercent,
      });
    }
  }

  const discreteUtils = vramGpus.flatMap((entry) =>
    entry.utilizationPercent === null ? [] : [entry.utilizationPercent],
  );
  const allUtils = gpus.flatMap((entry) =>
    entry.utilizationPercent === null ? [] : [entry.utilizationPercent],
  );
  const activeUtils = discreteUtils.length > 0 ? discreteUtils : allUtils;
  const utilizationPercent =
    activeUtils.length > 0
      ? Math.round(activeUtils.reduce((sum, value) => sum + value, 0) / activeUtils.length)
      : null;

  const vram: HostVramSummary | null =
    vramGpus.length > 0 && totalVramBytes > 0
      ? {
          usedBytes: usedVramBytes,
          freeBytes: Math.max(0, totalVramBytes - usedVramBytes),
          totalBytes: totalVramBytes,
          usedPercent: percentUsed(usedVramBytes, totalVramBytes),
          gpus: vramGpus,
          hasDuplicateNames: new Set(vramGpus.map((entry) => entry.name)).size < vramGpus.length,
        }
      : null;

  return {
    gpus,
    hasDuplicateNames: new Set(gpus.map((entry) => entry.name)).size < gpus.length,
    utilizationPercent,
    vram,
  };
}
