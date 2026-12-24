import { useAtomValue } from "@effect/atom-react";
import {
  type HostGpuEntry,
  type HostGpuSummary,
  type HostStorageSummary,
  type HostVramSummary,
  percentOf,
  summarizeHostGpus,
  summarizeHostStorage,
} from "@t3tools/client-runtime/host-storage";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  HostPressureLevel,
  HostResourcesSnapshot,
} from "@t3tools/contracts/resourceTelemetry";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useGT, plural, part } from "gt-react";
import { use, useState, useSyncExternalStore } from "react";

import { formatBytes } from "../../lib/formatBytes";
import { environmentHostPressureAtom, environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { HiddenThreadContext } from "./backgroundThread";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { UsageRow, type UsageTone } from "./ThreadDetailsUsage";

const IDLE_HOST_RESOURCES_ATOM = Atom.make(
  AsyncResult.initial<HostResourcesSnapshot, never>(),
).pipe(Atom.withLabel("thread-details:machine-load:idle"));

function subscribeDocumentVisibility(onStoreChange: () => void): () => void {
  if (typeof document === "undefined") return () => {};
  document.addEventListener("visibilitychange", onStoreChange);
  return () => document.removeEventListener("visibilitychange", onStoreChange);
}

function readDocumentVisible(): boolean {
  return typeof document === "undefined" || document.visibilityState !== "hidden";
}

const readServerDocumentVisible = () => true;

const toneOf = (level: HostPressureLevel | undefined): UsageTone =>
  level === "severe" ? "error" : level === "elevated" ? "warning" : null;

function DiskTooltip({
  storage,
  diskPressure,
  pressureFreeBytes,
}: {
  readonly storage: HostStorageSummary;
  readonly diskPressure: HostPressureLevel | undefined;
  readonly pressureFreeBytes: number | null | undefined;
}) {
  const gt = useGT();
  const primaryFree = formatBytes(storage.primary.freeBytes);
  const primaryTotal = formatBytes(storage.primary.totalBytes);
  const diskCount = storage.disks.length;
  const hasWarning = diskPressure === "severe" || diskPressure === "elevated";
  const warningFreeBytes =
    storage.primarySource === "t3"
      ? pressureFreeBytes != null
        ? Math.min(storage.primary.freeBytes, pressureFreeBytes)
        : storage.primary.freeBytes
      : (pressureFreeBytes ?? null);
  const warningFree = warningFreeBytes === null ? null : formatBytes(warningFreeBytes);
  const singleDiskMatchesGauge =
    diskCount === 1 &&
    (storage.primarySource === "disks" ||
      (storage.disks[0]!.totalBytes === storage.primary.totalBytes &&
        storage.disks[0]!.freeBytes === storage.primary.freeBytes));
  const showDiskBreakdown = diskCount > 1 || (diskCount === 1 && !singleDiskMatchesGauge);

  let summaryHeadline: string;
  let summaryDetail: string;
  if (diskCount > 1 && storage.combined !== null) {
    const totalUsed = formatBytes(storage.combined.usedBytes);
    const totalCapacity = formatBytes(storage.combined.totalBytes);
    const totalFree = formatBytes(storage.combined.freeBytes);
    summaryHeadline = gt`${{ free: totalFree }} free across ${plural(
      { count: diskCount },
      {
        one: part`${{ count: diskCount }} disk`,
        other: part`${{ count: diskCount }} disks`,
      },
    )}`;
    summaryDetail = gt`${{ used: totalUsed }} / ${{ total: totalCapacity }} used (${{ percent: storage.combined.usedPercent }}%)`;
  } else if (singleDiskMatchesGauge) {
    summaryHeadline = gt`${{ free: primaryFree }} free of ${{ total: primaryTotal }}`;
    summaryDetail = gt`${{ percent: storage.primary.usedPercent }}% used · 1 disk · ${{ name: storage.disks[0]!.displayName }}`;
  } else {
    summaryHeadline = gt`${{ free: primaryFree }} free of ${{ total: primaryTotal }}`;
    summaryDetail = gt`${{ percent: storage.primary.usedPercent }}% used`;
  }

  return (
    <>
      {diskPressure === "severe" ? (
        <>
          <span className="text-error-foreground">
            {warningFree !== null
              ? gt`Almost out of disk space · ${{ free: warningFree }} free`
              : gt`Almost out of disk space`}
          </span>
          <span className="text-muted-foreground">
            {gt`Agents fail once the disk is full. Free space or remove unused worktrees.`}
          </span>
        </>
      ) : diskPressure === "elevated" ? (
        <span className="text-warning-foreground">
          {warningFree !== null
            ? gt`Running low on disk space · ${{ free: warningFree }} free`
            : gt`Running low on disk space`}
        </span>
      ) : null}
      <div
        className={
          hasWarning
            ? "mt-1.5 flex flex-col gap-0.5 border-t border-border/60 pt-1.5"
            : "flex flex-col gap-0.5"
        }
      >
        <span className="text-foreground">{summaryHeadline}</span>
        <span className="text-muted-foreground">{summaryDetail}</span>
      </div>
      {showDiskBreakdown ? (
        <div className="mt-1.5 grid grid-cols-[minmax(0,1fr)_auto_auto] items-baseline gap-x-3 gap-y-0.5 border-t border-border/60 pt-1.5 tabular-nums">
          {storage.disks.map((disk) => (
            <div key={disk.mount} className="col-span-3 grid grid-cols-subgrid items-baseline">
              <span className="flex min-w-0 items-baseline gap-1.5">
                <span
                  dir={disk.displayName === disk.mount ? "ltr" : "auto"}
                  className="truncate text-foreground"
                >
                  {disk.displayName}
                </span>
                {disk.isT3Storage ? (
                  <span className="shrink-0 text-3xs text-muted-foreground">T3</span>
                ) : null}
              </span>
              <span className="whitespace-nowrap text-end text-foreground/80">
                {`${formatBytes(disk.usedBytes)} / ${formatBytes(disk.totalBytes)}`}
              </span>
              <span className="whitespace-nowrap text-end text-muted-foreground">
                {`${disk.usedPercent}%`}
              </span>
            </div>
          ))}
        </div>
      ) : null}
    </>
  );
}

function formatGpuPower(
  entry: Pick<HostGpuEntry, "powerWatts" | "powerLimitWatts">,
  includeLimit: boolean,
): string | null {
  if (entry.powerWatts === null) return null;
  if (includeLimit && entry.powerLimitWatts !== null) {
    return `${entry.powerWatts} W / ${entry.powerLimitWatts} W`;
  }
  return `${entry.powerWatts} W`;
}

function formatGpuMetrics(
  entry: Pick<
    HostGpuEntry,
    "utilizationPercent" | "temperatureC" | "powerWatts" | "powerLimitWatts"
  >,
  options: { readonly includeUtilization: boolean; readonly includePowerLimit: boolean },
): string | null {
  const parts: Array<string> = [];
  if (options.includeUtilization && entry.utilizationPercent !== null) {
    parts.push(`${entry.utilizationPercent}%`);
  }
  if (entry.temperatureC !== null) {
    parts.push(`${entry.temperatureC}°C`);
  }
  const power = formatGpuPower(entry, options.includePowerLimit);
  if (power !== null) {
    parts.push(power);
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

function GpuTooltip({ gpu }: { readonly gpu: HostGpuSummary }) {
  const gt = useGT();
  if (gpu.gpus.length === 1) {
    const entry = gpu.gpus[0]!;
    const metrics = formatGpuMetrics(entry, { includeUtilization: true, includePowerLimit: true });
    return (
      <>
        <span className="text-foreground">{entry.name}</span>
        {metrics !== null ? (
          <span className="text-muted-foreground tabular-nums">{metrics}</span>
        ) : null}
        {entry.memoryTotalBytes !== null &&
        entry.memoryUsedBytes !== null &&
        entry.memoryUsedPercent !== null ? (
          <span className="text-muted-foreground tabular-nums">
            {gt`${{ used: formatBytes(entry.memoryUsedBytes) }} / ${{ total: formatBytes(entry.memoryTotalBytes) }} VRAM (${{ percent: entry.memoryUsedPercent }}%)`}
          </span>
        ) : null}
      </>
    );
  }

  return (
    <>
      <div className="flex flex-col gap-0.5">
        <span className="text-foreground">
          {gt`${plural(
            { count: gpu.gpus.length },
            {
              one: part`${{ count: gpu.gpus.length }} GPU`,
              other: part`${{ count: gpu.gpus.length }} GPUs`,
            },
          )}`}
        </span>
        {gpu.vram !== null ? (
          <span className="text-muted-foreground tabular-nums">
            {gt`${{ used: formatBytes(gpu.vram.usedBytes) }} / ${{ total: formatBytes(gpu.vram.totalBytes) }} VRAM (${{ percent: gpu.vram.usedPercent }}%)`}
          </span>
        ) : null}
      </div>
      <div className="mt-1.5 grid grid-cols-[minmax(0,1fr)_auto_auto] items-baseline gap-x-2.5 gap-y-0.5 border-t border-border/60 pt-1.5 tabular-nums">
        {gpu.gpus.map((entry) => {
          const extra = formatGpuMetrics(entry, {
            includeUtilization: false,
            includePowerLimit: false,
          });
          return (
            <div key={entry.id} className="col-span-3 grid grid-cols-subgrid items-baseline">
              <span className="flex min-w-0 items-baseline gap-1.5">
                {gpu.hasDuplicateNames ? (
                  <span className="shrink-0 text-3xs text-muted-foreground">
                    {`#${entry.index}`}
                  </span>
                ) : null}
                <span className="truncate text-foreground">{entry.compactName}</span>
              </span>
              <span className="whitespace-nowrap text-end text-foreground/80">
                {entry.utilizationPercent === null ? "-" : `${entry.utilizationPercent}%`}
              </span>
              <span className="whitespace-nowrap text-end text-muted-foreground">
                {extra ?? ""}
              </span>
            </div>
          );
        })}
      </div>
    </>
  );
}

function VramTooltip({ vram }: { readonly vram: HostVramSummary }) {
  const gt = useGT();
  const free = formatBytes(vram.freeBytes);
  const used = formatBytes(vram.usedBytes);
  const total = formatBytes(vram.totalBytes);
  if (vram.gpus.length === 1) {
    const entry = vram.gpus[0]!;
    return (
      <>
        <span className="text-foreground">{gt`${{ free }} free of ${{ total }}`}</span>
        <span className="text-muted-foreground">
          {gt`${{ percent: vram.usedPercent }}% used · ${{ name: entry.name }}`}
        </span>
      </>
    );
  }

  return (
    <>
      <div className="flex flex-col gap-0.5">
        <span className="text-foreground">
          {gt`${{ free }} free across ${plural(
            { count: vram.gpus.length },
            {
              one: part`${{ count: vram.gpus.length }} GPU`,
              other: part`${{ count: vram.gpus.length }} GPUs`,
            },
          )}`}
        </span>
        <span className="text-muted-foreground">
          {gt`${{ used }} / ${{ total }} used (${{ percent: vram.usedPercent }}%)`}
        </span>
      </div>
      <div className="mt-1.5 grid grid-cols-[minmax(0,1fr)_auto_auto] items-baseline gap-x-2.5 gap-y-0.5 border-t border-border/60 pt-1.5 tabular-nums">
        {vram.gpus.map((entry) => (
          <div key={entry.id} className="col-span-3 grid grid-cols-subgrid items-baseline">
            <span className="flex min-w-0 items-baseline gap-1.5">
              {vram.hasDuplicateNames ? (
                <span className="shrink-0 text-3xs text-muted-foreground">{`#${entry.index}`}</span>
              ) : null}
              <span className="truncate text-foreground">{entry.compactName}</span>
            </span>
            <span className="whitespace-nowrap text-end text-foreground/80">
              {`${formatBytes(entry.memoryUsedBytes)} / ${formatBytes(entry.memoryTotalBytes)}`}
            </span>
            <span className="whitespace-nowrap text-end text-muted-foreground">
              {`${entry.memoryUsedPercent}%`}
            </span>
          </div>
        ))}
      </div>
    </>
  );
}

/** CPU, memory, disk and GPU on the machine the thread runs on, colored by whether work there stalls. */
export function ThreadDetailsMachineLoad({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const hiddenThread = use(HiddenThreadContext);
  const documentVisible = useSyncExternalStore(
    subscribeDocumentVisibility,
    readDocumentVisible,
    readServerDocumentVisible,
  );
  const pollingActive = !hiddenThread && documentVisible;
  const result = useAtomValue(
    pollingActive
      ? serverEnvironment.liveHostResources({ environmentId, input: {} })
      : IDLE_HOST_RESOURCES_ATOM,
  );
  const pressure = useAtomValue(environmentHostPressureAtom, (pressures) =>
    pressures.get(environmentId),
  );
  const connected = useAtomValue(
    environmentPresentations.presentationsAtom,
    (presentations) => presentations.get(environmentId)?.connection.phase === "connected",
  );
  // A reconnecting query keeps its last sample, also briefly after it reconnects. Live gauges
  // stay hidden until a sample newer than the one held when the connection dropped arrives.
  const sample = result._tag === "Success" ? result.value : null;
  const [staleSample, setStaleSample] = useState<typeof sample>(null);
  if (!connected && sample !== null && sample !== staleSample) setStaleSample(sample);
  if (!connected || sample === null || sample === staleSample) return null;
  const snapshot = sample;
  const usedMemory = snapshot.totalMemoryBytes - snapshot.availableMemoryBytes;
  const storage = summarizeHostStorage(snapshot);
  const gpu = summarizeHostGpus(snapshot);
  const cpuTone = toneOf(pressure?.cpu);
  const ioTone = toneOf(pressure?.io);
  const ioDetail = gt`Some tasks are waiting for disk reads or writes.`;
  return (
    <ThreadDetailsSection
      headingId="thread-details-machine-load-heading"
      title={gt`Machine load`}
      showHeading={false}
      data-thread-details-compact-rows
    >
      <div className="grid grid-cols-[auto_minmax(1.5rem,1fr)_auto] gap-x-3 text-xs">
        <UsageRow
          label={gt({ context: "machine load row label" })`CPU`}
          fill={snapshot.cpuUtilization === null ? null : percentOf(snapshot.cpuUtilization)}
          tone={cpuTone}
          muted
          value={
            snapshot.cpuUtilization === null
              ? gt`Unavailable`
              : `${percentOf(snapshot.cpuUtilization)}%`
          }
          tooltip={
            <span className="text-foreground">
              {cpuTone === null
                ? gt`${plural(
                    { count: snapshot.cpuCount },
                    {
                      one: part`${{ count: snapshot.cpuCount }} CPU`,
                      other: part`${{ count: snapshot.cpuCount }} CPUs`,
                    },
                  )}`
                : gt`Some tasks are waiting for a free CPU.`}
            </span>
          }
        />
        <UsageRow
          label={gt({ context: "machine load row label" })`Memory`}
          fill={
            snapshot.totalMemoryBytes > 0 ? percentOf(usedMemory / snapshot.totalMemoryBytes) : null
          }
          tone={toneOf(pressure?.memory)}
          muted
          value={`${formatBytes(usedMemory)} / ${formatBytes(snapshot.totalMemoryBytes)}`}
          tooltip={
            <span className="text-foreground">
              {pressure?.memory === undefined || pressure.memory === "none"
                ? gt`${{ available: formatBytes(snapshot.availableMemoryBytes) }} available`
                : gt`Agents keep waiting while the system frees up memory.`}
            </span>
          }
        />
        {storage !== null ? (
          <UsageRow
            label={gt({ context: "machine load row label" })`Disk`}
            fill={storage.primary.usedPercent}
            tone={toneOf(pressure?.disk)}
            muted
            value={`${formatBytes(storage.primary.usedBytes)} / ${formatBytes(storage.primary.totalBytes)}`}
            ariaValue={gt`${{ used: formatBytes(storage.primary.usedBytes) }} of ${{ total: formatBytes(storage.primary.totalBytes) }} used, ${{ free: formatBytes(storage.primary.freeBytes) }} free`}
            tooltip={
              <DiskTooltip
                storage={storage}
                diskPressure={pressure?.disk}
                pressureFreeBytes={pressure?.diskFreeBytes}
              />
            }
          />
        ) : null}
        {ioTone !== null ? (
          <UsageRow
            label={gt({ context: "machine load row label" })`Disk I/O`}
            fill={null}
            tone={ioTone}
            value={
              ioTone === "error"
                ? gt({ context: "disk I/O wait time" })`High wait time`
                : gt({ context: "disk I/O wait time" })`Elevated wait time`
            }
            description={[ioDetail]}
            tooltip={ioDetail}
          />
        ) : null}
        {gpu !== null ? (
          <UsageRow
            label={gt({ context: "machine load row label" })`GPU`}
            fill={gpu.utilizationPercent}
            tone={null}
            muted
            value={gpu.utilizationPercent === null ? gt`Unavailable` : `${gpu.utilizationPercent}%`}
            tooltip={<GpuTooltip gpu={gpu} />}
          />
        ) : null}
        {gpu?.vram != null ? (
          <UsageRow
            label={gt({ context: "machine load row label" })`VRAM`}
            fill={gpu.vram.usedPercent}
            tone={null}
            muted
            value={`${formatBytes(gpu.vram.usedBytes)} / ${formatBytes(gpu.vram.totalBytes)}`}
            ariaValue={gt`${{ used: formatBytes(gpu.vram.usedBytes) }} of ${{ total: formatBytes(gpu.vram.totalBytes) }} used, ${{ free: formatBytes(gpu.vram.freeBytes) }} free`}
            tooltip={<VramTooltip vram={gpu.vram} />}
          />
        ) : null}
      </div>
    </ThreadDetailsSection>
  );
}
