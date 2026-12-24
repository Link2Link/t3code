import type { HostGpuSnapshot } from "@t3tools/contracts/resourceTelemetry";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { windowsPowerShellPath, windowsSystem32Path } from "@t3tools/shared/windowsSystem";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Ref from "effect/Ref";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const MiB = 1024 ** 2;
const MAX_REPORTED_GPUS = 16;
const NVIDIA_FAILURE_COOLDOWN_MS = 60_000;
const MIN_WINDOWS_DEDICATED_VRAM_BYTES = 512 * MiB;

const NVIDIA_SMI_ARGS = [
  "--query-gpu=index,pci.bus_id,name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,power.limit",
  "--format=csv,noheader,nounits",
] as const;

const IGNORED_LINUX_DRM_DRIVERS = new Set([
  "ast",
  "bochs-drm",
  "cirrus",
  "efifb",
  "evdi",
  "gud",
  "hyperv_drm",
  "mgag200",
  "qxl",
  "simpledrm",
  "ssd130x",
  "udl",
  "vesafb",
  "vgem",
  "vkms",
]);

const VIRTUAL_WINDOWS_GPU_PATTERN =
  /\b(?:basic display|remote display|hyper-v|citrix|virtual display|parsec|meta virtual|luminoncore|iddsample|mirage driver|orayidd|todesk|sunlogin|vmware|virtualbox|qxl)\b/i;

const WINDOWS_GPU_POWERSHELL_SCRIPT = [
  "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
  "$memMap = @{}",
  "Get-ItemProperty 'HKLM:\\SYSTEM\\ControlSet001\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}\\0*' -ErrorAction SilentlyContinue | ForEach-Object {",
  "  $desc = $_.DriverDesc",
  "  if ($desc) {",
  "    $sz = $_.'HardwareInformation.qwMemorySize'",
  "    if ($sz -is [byte[]]) { $sz = 0 }",
  "    if (-not $sz) { $sz = $_.'HardwareInformation.MemorySize' }",
  "    if ($sz -is [byte[]] -and $sz.Length -ge 4) { $sz = [BitConverter]::ToUInt32($sz, 0) }",
  "    if ($sz -gt 0 -and (-not $memMap.ContainsKey($desc) -or $sz -gt $memMap[$desc])) { $memMap[$desc] = [int64]$sz }",
  "  }",
  "}",
  "$adapters = @(Get-CimInstance Win32_VideoController -ErrorAction SilentlyContinue | Where-Object { $_.Name -and $_.Status -ne 'Error' })",
  "$eng = @(Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine -ErrorAction SilentlyContinue)",
  "$mem = @(Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUAdapterMemory -ErrorAction SilentlyContinue)",
  "$luidUtil = @{}",
  "foreach ($e in $eng) {",
  "  if ($e.Name -match '(luid_0x[0-9a-fA-F]+_0x[0-9a-fA-F]+_phys_\\d+).*_(engtype_[^_]+)') {",
  "    $k = $Matches[1] + '|' + $Matches[2]",
  "    $luidUtil[$k] = [double]($luidUtil[$k]) + [double]$e.UtilizationPercentage",
  "  }",
  "}",
  "$utilByLuid = @{}",
  "foreach ($kv in $luidUtil.GetEnumerator()) {",
  "  $l = ($kv.Key -split '\\|')[0]",
  "  $v = [Math]::Min(100.0, [double]$kv.Value)",
  "  if (-not $utilByLuid.ContainsKey($l) -or $v -gt $utilByLuid[$l]) { $utilByLuid[$l] = $v }",
  "}",
  "$dedByLuid = @{}",
  "foreach ($m in $mem) {",
  "  if ($m.Name -match '(luid_0x[0-9a-fA-F]+_0x[0-9a-fA-F]+_phys_\\d+)') {",
  "    $l = $Matches[1]",
  "    $v = [int64]$m.DedicatedUsage",
  "    if (-not $dedByLuid.ContainsKey($l) -or $v -gt $dedByLuid[$l]) { $dedByLuid[$l] = $v }",
  "  }",
  "}",
  "$luids = @((@($utilByLuid.Keys) + @($dedByLuid.Keys)) | Select-Object -Unique)",
  "[PSCustomObject]@{",
  "  adapters = @($adapters | ForEach-Object {",
  "    $total = if ($memMap.ContainsKey($_.Name)) { $memMap[$_.Name] } elseif ($_.AdapterRAM -gt 0) { [int64]$_.AdapterRAM } else { $null }",
  "    [PSCustomObject]@{ name = $_.Name; memoryTotalBytes = $total }",
  "  })",
  "  luids = @($luids | ForEach-Object {",
  "    [PSCustomObject]@{",
  "      luid = $_",
  "      utilizationPercent = if ($utilByLuid.ContainsKey($_)) { [Math]::Round($utilByLuid[$_], 1) } else { $null }",
  "      memoryUsedBytes = if ($dedByLuid.ContainsKey($_)) { $dedByLuid[$_] } else { $null }",
  "    }",
  "  })",
  "} | ConvertTo-Json -Depth 4 -Compress",
].join("; ");

const clamp01 = (value: number) => Math.min(1, Math.max(0, value));

function parseOptionalNumber(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("[") || /^n\/a$/i.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : null;
}

function parseOptionalInteger(raw: string | undefined): number | null {
  const value = parseOptionalNumber(raw);
  if (value === null) return null;
  const rounded = Math.round(value);
  return Number.isSafeInteger(rounded) ? rounded : null;
}

function validTemperature(value: number | null): number | null {
  if (value === null || !Number.isFinite(value) || value < -50 || value > 200) return null;
  return Math.round(value);
}

function validWatts(value: number | null, allowZero: boolean): number | null {
  if (value === null || !Number.isFinite(value) || (allowZero ? value < 0 : value <= 0)) {
    return null;
  }
  return Math.round(value * 10) / 10;
}

/** Normalizes 4- and 8-digit PCI domains (e.g. `00000000:01:00.0` and `0000:01:00.0`) to one key. */
export function normalizePciBusId(value: string | undefined): string | null {
  if (!value) return null;
  const match = /^([0-9a-f]+):([0-9a-f]{2}):([0-9a-f]{2})\.([0-9a-f]+)$/i.exec(value.trim());
  if (!match) return null;
  return `${Number.parseInt(match[1]!, 16).toString(16)}:${match[2]!.toLowerCase()}:${match[3]!.toLowerCase()}.${match[4]!.toLowerCase()}`;
}

export interface ParsedNvidiaGpu {
  readonly gpu: HostGpuSnapshot;
  readonly pciBusId: string | null;
}

/** Parses `nvidia-smi --query-gpu=... --format=csv,noheader,nounits` output. */
export function parseNvidiaSmiOutput(output: string): ReadonlyArray<ParsedNvidiaGpu> {
  const parsed: Array<ParsedNvidiaGpu> = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const cells = line.split(",").map((cell) => cell.trim());
    if (cells.length < 9) continue;
    const index = cells[0]!;
    if (!/^\d+$/.test(index)) continue;
    const pciBusId = normalizePciBusId(cells[1]);
    const name = cells
      .slice(2, cells.length - 6)
      .join(", ")
      .trim();
    if (!name) continue;
    const utilPercent = parseOptionalNumber(cells[cells.length - 6]);
    const memoryUsedMib = parseOptionalNumber(cells[cells.length - 5]);
    const memoryTotalMib = parseOptionalNumber(cells[cells.length - 4]);
    const temperatureC = validTemperature(parseOptionalNumber(cells[cells.length - 3]));
    const powerWatts = validWatts(parseOptionalNumber(cells[cells.length - 2]), true);
    const powerLimitWatts = validWatts(parseOptionalNumber(cells[cells.length - 1]), false);

    let memoryUsedBytes: number | null = null;
    let memoryTotalBytes: number | null = null;
    if (
      memoryTotalMib !== null &&
      memoryTotalMib > 0 &&
      memoryUsedMib !== null &&
      memoryUsedMib >= 0
    ) {
      const total = Math.round(memoryTotalMib * MiB);
      const used = Math.min(total, Math.max(0, Math.round(memoryUsedMib * MiB)));
      if (Number.isSafeInteger(total) && Number.isSafeInteger(used)) {
        memoryTotalBytes = total;
        memoryUsedBytes = used;
      }
    }

    parsed.push({
      pciBusId,
      gpu: {
        id: `nvidia:${index}`,
        name,
        utilization: utilPercent === null ? null : clamp01(utilPercent / 100),
        ...(memoryTotalBytes !== null && memoryUsedBytes !== null
          ? { memoryUsedBytes, memoryTotalBytes }
          : {}),
        ...(temperatureC !== null ? { temperatureC } : {}),
        ...(powerWatts !== null ? { powerWatts } : {}),
        ...(powerLimitWatts !== null ? { powerLimitWatts } : {}),
      },
    });
  }
  return parsed;
}

function shortGpuVendor(vendor: string): string {
  const trimmed = vendor.trim();
  if (/intel/i.test(trimmed)) return "Intel";
  if (/advanced micro devices|\bamd\b/i.test(trimmed)) return "AMD";
  if (/nvidia/i.test(trimmed)) return "NVIDIA";
  return trimmed.replace(/\s+(?:corporation|corp\.?|inc\.?|ltd\.?|co\.?)$/i, "").trim();
}

/** Extracts a readable GPU model name from `lspci -s <slot> -mm` output. */
export function parseLspciDeviceName(output: string): string | null {
  const line = output.split(/\r?\n/).find((entry) => entry.trim().length > 0);
  if (!line) return null;
  const quoted = [...line.matchAll(/"([^"]*)"/g)].map((match) => match[1]!.trim());
  const rawVendor = quoted[1] ?? "";
  const rawDevice = quoted[2] ?? "";
  if (!rawDevice) return null;
  const bracketed = [...rawDevice.matchAll(/\[([^\]]{4,})\]/g)]
    .map((match) => match[1]!.trim())
    .find((candidate) => !/^[0-9a-f:]+$/i.test(candidate));
  const model = bracketed ?? rawDevice;
  const vendor = shortGpuVendor(rawVendor);
  if (!vendor || model.toLowerCase().startsWith(vendor.toLowerCase())) {
    return model;
  }
  return `${vendor} ${model}`;
}

/** Parses macOS `ioreg -r -d 1 -w 0 -c IOAccelerator` output. */
export function parseDarwinIoAccelerator(output: string): ReadonlyArray<HostGpuSnapshot> {
  const blocks = output.split(/^\+-o\s+/m).slice(1);
  const gpus: Array<HostGpuSnapshot> = [];
  for (const [index, block] of blocks.entries()) {
    const className = /^([^\s<]+)/.exec(block)?.[1]?.trim() ?? "";
    const modelMatch =
      /"model"\s*=\s*"([^"]+)"/.exec(block) ?? /"model"\s*=\s*<"([^"]+)">/.exec(block);
    const model =
      modelMatch?.[1]?.trim() || (/^AGXAccelerator/i.test(className) ? "Apple GPU" : className);
    if (!model) continue;

    const perfStats = /"PerformanceStatistics"\s*=\s*\{([^}]*)\}/.exec(block)?.[1] ?? "";
    const utilPercent = parseOptionalNumber(
      /"Device Utilization %"\s*=\s*(\d+(?:\.\d+)?)/.exec(perfStats)?.[1],
    );
    const vramUsed = parseOptionalInteger(/"vramUsedBytes"\s*=\s*(\d+)/.exec(perfStats)?.[1]);
    const vramFree = parseOptionalInteger(/"vramFreeBytes"\s*=\s*(\d+)/.exec(perfStats)?.[1]);
    const vramTotalMb = parseOptionalInteger(/"VRAM,totalMB"\s*=\s*(\d+)/.exec(block)?.[1]);
    const temperatureC = validTemperature(
      parseOptionalNumber(/"Temperature\(C\)"\s*=\s*(-?\d+(?:\.\d+)?)/.exec(perfStats)?.[1]),
    );

    let memoryUsedBytes: number | null = null;
    let memoryTotalBytes: number | null = null;
    if (vramUsed !== null && vramUsed >= 0) {
      const total =
        vramTotalMb !== null && vramTotalMb > 0
          ? vramTotalMb * MiB
          : vramFree !== null && vramFree >= 0
            ? vramUsed + vramFree
            : null;
      if (total !== null && total > 0 && Number.isSafeInteger(total)) {
        memoryTotalBytes = total;
        memoryUsedBytes = Math.min(total, vramUsed);
      }
    }

    if (utilPercent === null && memoryTotalBytes === null) continue;
    gpus.push({
      id: `darwin:${index}`,
      name: model,
      utilization: utilPercent === null ? null : clamp01(utilPercent / 100),
      ...(memoryTotalBytes !== null && memoryUsedBytes !== null
        ? { memoryUsedBytes, memoryTotalBytes }
        : {}),
      ...(temperatureC !== null ? { temperatureC } : {}),
    });
  }
  return gpus;
}

interface RawWindowsGpuPayload {
  readonly adapters?: ReadonlyArray<{
    readonly name?: unknown;
    readonly memoryTotalBytes?: unknown;
  }>;
  readonly luids?: ReadonlyArray<{
    readonly luid?: unknown;
    readonly utilizationPercent?: unknown;
    readonly memoryUsedBytes?: unknown;
  }>;
}

function isReadonlyArray<T>(value: unknown): value is ReadonlyArray<T> {
  return Array.isArray(value);
}

function asArray<T>(value: T | ReadonlyArray<T> | undefined): ReadonlyArray<T> {
  if (value === undefined || value === null) return [];
  return isReadonlyArray<T>(value) ? value : [value];
}

/** Parses JSON produced by the Windows PowerShell WMI/CIM fallback query. */
export function parseWindowsGpuJson(output: string): ReadonlyArray<HostGpuSnapshot> {
  const trimmed = output.trim();
  if (!trimmed) return [];
  let payload: RawWindowsGpuPayload;
  try {
    payload = JSON.parse(trimmed) as RawWindowsGpuPayload;
  } catch {
    return [];
  }
  if (!payload || typeof payload !== "object") return [];

  const adapters = asArray(payload.adapters)
    .flatMap((entry) => {
      if (!entry || typeof entry !== "object") return [];
      const rawName = typeof entry.name === "string" ? entry.name.trim() : "";
      const name = rawName
        .replace(/\((?:R|TM)\)/gi, "")
        .replace(/\s{2,}/g, " ")
        .trim();
      if (!name || VIRTUAL_WINDOWS_GPU_PATTERN.test(name)) return [];
      const rawTotal =
        typeof entry.memoryTotalBytes === "number" &&
        Number.isSafeInteger(entry.memoryTotalBytes) &&
        entry.memoryTotalBytes >= MIN_WINDOWS_DEDICATED_VRAM_BYTES
          ? entry.memoryTotalBytes
          : null;
      return [{ name, memoryTotalBytes: rawTotal }];
    })
    .toSorted((left, right) => (right.memoryTotalBytes ?? 0) - (left.memoryTotalBytes ?? 0));

  const luids = asArray(payload.luids)
    .flatMap((entry) => {
      if (!entry || typeof entry !== "object") return [];
      const utilizationPercent =
        typeof entry.utilizationPercent === "number" && Number.isFinite(entry.utilizationPercent)
          ? entry.utilizationPercent
          : null;
      const memoryUsedBytes =
        typeof entry.memoryUsedBytes === "number" &&
        Number.isSafeInteger(entry.memoryUsedBytes) &&
        entry.memoryUsedBytes >= 0
          ? entry.memoryUsedBytes
          : null;
      if (utilizationPercent === null && memoryUsedBytes === null) return [];
      return [{ utilizationPercent, memoryUsedBytes }];
    })
    .toSorted((left, right) => {
      const memDelta = (right.memoryUsedBytes ?? -1) - (left.memoryUsedBytes ?? -1);
      if (memDelta !== 0) return memDelta;
      return (right.utilizationPercent ?? -1) - (left.utilizationPercent ?? -1);
    });

  if (adapters.length === 0 || luids.length === 0) return [];

  const gpus: Array<HostGpuSnapshot> = [];
  for (let index = 0; index < adapters.length; index++) {
    const adapter = adapters[index]!;
    const perf = luids[index];
    if (!perf) continue;
    const hasVram = adapter.memoryTotalBytes !== null && perf.memoryUsedBytes !== null;
    const memoryTotalBytes = hasVram ? adapter.memoryTotalBytes : null;
    const memoryUsedBytes =
      memoryTotalBytes !== null && perf.memoryUsedBytes !== null
        ? Math.min(memoryTotalBytes, perf.memoryUsedBytes)
        : null;
    if (perf.utilizationPercent === null && memoryTotalBytes === null) continue;
    gpus.push({
      id: `win:${index}`,
      name: adapter.name,
      utilization: perf.utilizationPercent === null ? null : clamp01(perf.utilizationPercent / 100),
      ...(memoryTotalBytes !== null && memoryUsedBytes !== null
        ? { memoryUsedBytes, memoryTotalBytes }
        : {}),
    });
  }
  return gpus;
}

/** Discrete GPUs with dedicated VRAM first (largest first), then remaining GPUs by id. */
export function sortHostGpus(gpus: ReadonlyArray<HostGpuSnapshot>): ReadonlyArray<HostGpuSnapshot> {
  return gpus
    .toSorted((left, right) => {
      const leftMem = left.memoryTotalBytes ?? 0;
      const rightMem = right.memoryTotalBytes ?? 0;
      const dedicatedDelta = Number(rightMem > 0) - Number(leftMem > 0);
      if (dedicatedDelta !== 0) return dedicatedDelta;
      if (rightMem !== leftMem) return rightMem - leftMem;
      return left.id.localeCompare(right.id, undefined, { numeric: true });
    })
    .slice(0, MAX_REPORTED_GPUS);
}

export interface PreparedGpuSample {
  readonly linuxIdleReadings: ReadonlyMap<
    string,
    { readonly path: string; readonly residencyMs: number; readonly at: number }
  >;
}

const EMPTY_PREPARED_SAMPLE: PreparedGpuSample = { linuxIdleReadings: new Map() };

function parseUevent(text: string): ReadonlyMap<string, string> {
  const fields = new Map<string, string>();
  for (const line of text.split("\n")) {
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    fields.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim());
  }
  return fields;
}

function fallbackLinuxGpuName(vendorHex: string, driver: string, card: string): string {
  const normalized = vendorHex.trim().toLowerCase().replace(/^0x/, "");
  if (normalized === "1002") return "AMD GPU";
  if (normalized === "8086") return "Intel GPU";
  if (normalized === "10de") return "NVIDIA GPU";
  return driver ? `${driver} GPU` : card;
}

function uniqueStrings(values: ReadonlyArray<string>): ReadonlyArray<string> {
  return [...new Set(values.filter((value) => value.length > 0))];
}

export const makeHostGpuSampler = Effect.fn("HostGpu.make")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const platform = yield* HostProcess.Platform;
  const hostEnv = yield* HostProcess.Environment;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const readFile = (path: string) => fs.readFileString(path).pipe(Effect.orElseSucceed(() => ""));
  const readDir = (path: string) =>
    fs.readDirectory(path).pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
  const pathExists = (path: string) => fs.exists(path).pipe(Effect.orElseSucceed(() => false));

  const findFirstExisting = Effect.fnUntraced(function* (candidates: ReadonlyArray<string>) {
    for (const candidate of uniqueStrings(candidates)) {
      if (yield* pathExists(candidate)) return candidate;
    }
    return null;
  });

  const nvidiaBinaryCache = yield* Cache.make({
    capacity: 1,
    lookup: (_key: "nvidia-smi") => {
      if (platform === "linux") {
        const envPaths = (hostEnv.PATH ?? "")
          .split(":")
          .filter(Boolean)
          .map((dir) => `${dir.replace(/\/+$/, "")}/nvidia-smi`);
        return findFirstExisting([
          "/usr/bin/nvidia-smi",
          "/usr/local/nvidia/bin/nvidia-smi",
          "/usr/lib/wsl/lib/nvidia-smi",
          ...envPaths,
        ]);
      }
      if (platform === "win32") {
        const programFiles =
          hostEnv.ProgramFiles || hostEnv.PROGRAMFILES || String.raw`C:\Program Files`;
        const envPaths = (hostEnv.Path || hostEnv.PATH || "")
          .split(";")
          .filter(Boolean)
          .map((dir) => `${dir.replace(/[\\/]+$/, "")}\\nvidia-smi.exe`);
        return findFirstExisting([
          windowsSystem32Path(hostEnv, "nvidia-smi.exe"),
          `${programFiles}\\NVIDIA Corporation\\NVSMI\\nvidia-smi.exe`,
          ...envPaths,
        ]);
      }
      return Effect.succeed<string | null>(null);
    },
    timeToLive: Duration.minutes(5),
  });

  const nvidiaRetryAfter = yield* Ref.make(0);

  const sampleNvidia = Effect.fnUntraced(function* () {
    const now = yield* Clock.currentTimeMillis;
    if (now < (yield* Ref.get(nvidiaRetryAfter))) return [] as ReadonlyArray<ParsedNvidiaGpu>;
    const binary = yield* Cache.get(nvidiaBinaryCache, "nvidia-smi");
    if (binary === null) return [] as ReadonlyArray<ParsedNvidiaGpu>;
    const output = yield* spawner
      .string(
        ChildProcess.make(binary, [...NVIDIA_SMI_ARGS], { stdin: "ignore", stderr: "ignore" }),
      )
      .pipe(
        Effect.timeout("1500 millis"),
        Effect.orElseSucceed(() => ""),
      );
    const parsed = parseNvidiaSmiOutput(output);
    if (parsed.length === 0) {
      yield* Ref.set(
        nvidiaRetryAfter,
        (yield* Clock.currentTimeMillis) + NVIDIA_FAILURE_COOLDOWN_MS,
      );
    }
    return parsed;
  });

  const lspciBinaryCache = yield* Cache.make({
    capacity: 1,
    lookup: (_key: "lspci") =>
      platform === "linux"
        ? findFirstExisting(["/usr/bin/lspci", "/sbin/lspci", "/usr/sbin/lspci"])
        : Effect.succeed<string | null>(null),
    timeToLive: Duration.minutes(10),
  });

  const lookupPciName = Effect.fn("HostGpu.lookupPciName")(function* (slot: string) {
    const binary = yield* Cache.get(lspciBinaryCache, "lspci");
    if (binary === null) return null;
    const output = yield* spawner
      .string(ChildProcess.make(binary, ["-s", slot, "-mm"], { stdin: "ignore", stderr: "ignore" }))
      .pipe(
        Effect.timeout("500 millis"),
        Effect.orElseSucceed(() => ""),
      );
    return parseLspciDeviceName(output);
  });

  const pciNameCache = yield* Cache.make({
    capacity: 32,
    lookup: lookupPciName,
    timeToLive: Duration.hours(1),
  });

  const ioregAvailableCache = yield* Cache.make({
    capacity: 1,
    lookup: (_key: "ioreg") =>
      platform === "darwin" ? pathExists("/usr/sbin/ioreg") : Effect.succeed(false),
    timeToLive: Duration.minutes(10),
  });

  const queryWindowsGpus = Effect.fn("HostGpu.queryWindowsGpus")(function* () {
    const powershell = windowsPowerShellPath(hostEnv);
    if (!(yield* pathExists(powershell))) return [] as ReadonlyArray<HostGpuSnapshot>;
    const output = yield* spawner
      .string(
        ChildProcess.make(
          powershell,
          ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_GPU_POWERSHELL_SCRIPT],
          { stdin: "ignore", stderr: "ignore" },
        ),
      )
      .pipe(
        Effect.timeout("2 seconds"),
        Effect.orElseSucceed(() => ""),
      );
    return parseWindowsGpuJson(output);
  });

  const windowsGpuCache = yield* Cache.makeWith((_key: "win-gpu") => queryWindowsGpus(), {
    capacity: 1,
    timeToLive: (exit) =>
      Exit.isSuccess(exit) && exit.value.length > 0 ? Duration.seconds(15) : Duration.minutes(5),
  });

  const readLinuxIdleResidency = Effect.fnUntraced(function* (card: string) {
    const gt0Path = `/sys/class/drm/${card}/gt/gt0/rc6_residency_ms`;
    const gt0Val = parseOptionalInteger(yield* readFile(gt0Path));
    if (gt0Val !== null && gt0Val >= 0) {
      const enabled = (yield* readFile(`/sys/class/drm/${card}/gt/gt0/rc6_enable`)).trim();
      if (enabled !== "0") return { path: gt0Path, residencyMs: gt0Val };
    }
    const legacyPath = `/sys/class/drm/${card}/power/rc6_residency_ms`;
    const legacyVal = parseOptionalInteger(yield* readFile(legacyPath));
    if (legacyVal !== null && legacyVal >= 0) {
      return { path: legacyPath, residencyMs: legacyVal };
    }
    const xePath = `/sys/class/drm/${card}/device/tile0/gt0/gtidle/idle_residency_ms`;
    const xeVal = parseOptionalInteger(yield* readFile(xePath));
    if (xeVal !== null && xeVal >= 0) {
      return { path: xePath, residencyMs: xeVal };
    }
    return null;
  });

  const listLinuxDrmCards = Effect.fnUntraced(function* () {
    const entries = yield* readDir("/sys/class/drm");
    return entries
      .filter((entry) => /^card\d+$/.test(entry))
      .toSorted((left, right) => Number(left.slice(4)) - Number(right.slice(4)))
      .slice(0, MAX_REPORTED_GPUS);
  });

  const prepare = Effect.fnUntraced(function* (): Effect.fn.Return<PreparedGpuSample> {
    if (platform !== "linux") return EMPTY_PREPARED_SAMPLE;
    const cards = yield* listLinuxDrmCards();
    if (cards.length === 0) return EMPTY_PREPARED_SAMPLE;
    const linuxIdleReadings = new Map<
      string,
      { readonly path: string; readonly residencyMs: number; readonly at: number }
    >();
    for (const card of cards) {
      const reading = yield* readLinuxIdleResidency(card);
      if (reading !== null) {
        linuxIdleReadings.set(card, {
          ...reading,
          at: yield* Clock.currentTimeMillis,
        });
      }
    }
    return { linuxIdleReadings };
  });

  const readLinuxHwmon = Effect.fnUntraced(function* (card: string) {
    const hwmonDir = `/sys/class/drm/${card}/device/hwmon`;
    const entries = yield* readDir(hwmonDir);
    const hwmon = entries.find((entry) => /^hwmon\d+$/.test(entry));
    if (!hwmon) return { temperatureC: null, powerWatts: null, powerLimitWatts: null };
    const base = `${hwmonDir}/${hwmon}`;
    const tempMilli =
      parseOptionalNumber(yield* readFile(`${base}/temp1_input`)) ??
      parseOptionalNumber(yield* readFile(`${base}/temp2_input`));
    const powerMicro =
      parseOptionalNumber(yield* readFile(`${base}/power1_average`)) ??
      parseOptionalNumber(yield* readFile(`${base}/power1_input`));
    const capMicro = parseOptionalNumber(yield* readFile(`${base}/power1_cap`));
    return {
      temperatureC: validTemperature(tempMilli === null ? null : tempMilli / 1000),
      powerWatts: validWatts(powerMicro === null ? null : powerMicro / 1_000_000, true),
      powerLimitWatts: validWatts(capMicro === null ? null : capMicro / 1_000_000, false),
    };
  });

  const sampleLinuxDrm = Effect.fnUntraced(function* (
    prepared: PreparedGpuSample,
    nvidiaPciBusIds: ReadonlySet<string>,
    hasNvidiaSmiResults: boolean,
  ) {
    const cards = yield* listLinuxDrmCards();
    const gpus: Array<HostGpuSnapshot> = [];
    for (const card of cards) {
      const uevent = parseUevent(yield* readFile(`/sys/class/drm/${card}/device/uevent`));
      const driver = (uevent.get("DRIVER") ?? "").toLowerCase();
      const rawSlot = uevent.get("PCI_SLOT_NAME");
      const normalizedSlot = normalizePciBusId(rawSlot);
      if (normalizedSlot !== null && nvidiaPciBusIds.has(normalizedSlot)) continue;
      if ((driver === "nvidia" || driver === "nvidia-drm") && hasNvidiaSmiResults) continue;
      if (driver && IGNORED_LINUX_DRM_DRIVERS.has(driver)) continue;

      let utilization: number | null = null;
      const busyPercent = parseOptionalNumber(
        yield* readFile(`/sys/class/drm/${card}/device/gpu_busy_percent`),
      );
      if (busyPercent !== null) {
        utilization = clamp01(busyPercent / 100);
      } else {
        const before = prepared.linuxIdleReadings.get(card);
        if (before !== undefined) {
          const afterVal = parseOptionalInteger(yield* readFile(before.path));
          const afterAt = yield* Clock.currentTimeMillis;
          const elapsedMs = afterAt - before.at;
          if (afterVal !== null && elapsedMs > 0 && afterVal >= before.residencyMs) {
            utilization = clamp01(1 - (afterVal - before.residencyMs) / elapsedMs);
          }
        }
      }

      const rawVramUsed = parseOptionalInteger(
        yield* readFile(`/sys/class/drm/${card}/device/mem_info_vram_used`),
      );
      const rawVramTotal = parseOptionalInteger(
        yield* readFile(`/sys/class/drm/${card}/device/mem_info_vram_total`),
      );
      const memoryTotalBytes = rawVramTotal !== null && rawVramTotal > 0 ? rawVramTotal : null;
      const memoryUsedBytes =
        memoryTotalBytes !== null && rawVramUsed !== null && rawVramUsed >= 0
          ? Math.min(memoryTotalBytes, rawVramUsed)
          : null;

      if (utilization === null && memoryTotalBytes === null) continue;

      const hwmon = yield* readLinuxHwmon(card);
      const productName = (yield* readFile(`/sys/class/drm/${card}/device/product_name`)).trim();
      const pciName =
        productName || (rawSlot ? yield* Cache.get(pciNameCache, rawSlot) : null) || null;
      const vendorHex =
        (yield* readFile(`/sys/class/drm/${card}/device/vendor`)).trim() ||
        uevent.get("PCI_ID")?.split(":")[0] ||
        "";
      const name = pciName || fallbackLinuxGpuName(vendorHex, driver, card);

      gpus.push({
        id: `drm:${card}`,
        name,
        utilization,
        ...(memoryTotalBytes !== null && memoryUsedBytes !== null
          ? { memoryUsedBytes, memoryTotalBytes }
          : {}),
        ...(hwmon.temperatureC !== null ? { temperatureC: hwmon.temperatureC } : {}),
        ...(hwmon.powerWatts !== null ? { powerWatts: hwmon.powerWatts } : {}),
        ...(hwmon.powerLimitWatts !== null ? { powerLimitWatts: hwmon.powerLimitWatts } : {}),
      });
    }
    return gpus;
  });

  const sample = Effect.fn("HostGpu.sample")(function* (prepared: PreparedGpuSample) {
    if (platform === "linux") {
      const nvidia = yield* sampleNvidia();
      const nvidiaBusIds = new Set(
        nvidia.flatMap((entry) => (entry.pciBusId === null ? [] : [entry.pciBusId])),
      );
      const drm = yield* sampleLinuxDrm(prepared, nvidiaBusIds, nvidia.length > 0);
      return sortHostGpus([...nvidia.map((entry) => entry.gpu), ...drm]);
    }
    if (platform === "win32") {
      const nvidia = yield* sampleNvidia();
      if (nvidia.length > 0) return sortHostGpus(nvidia.map((entry) => entry.gpu));
      return sortHostGpus(yield* Cache.get(windowsGpuCache, "win-gpu"));
    }
    if (platform === "darwin") {
      if (!(yield* Cache.get(ioregAvailableCache, "ioreg"))) {
        return [] as ReadonlyArray<HostGpuSnapshot>;
      }
      const output = yield* spawner
        .string(
          ChildProcess.make(
            "/usr/sbin/ioreg",
            ["-r", "-d", "1", "-w", "0", "-c", "IOAccelerator"],
            {
              stdin: "ignore",
              stderr: "ignore",
            },
          ),
        )
        .pipe(
          Effect.timeout("1 second"),
          Effect.orElseSucceed(() => ""),
        );
      return sortHostGpus(parseDarwinIoAccelerator(output));
    }
    return [] as ReadonlyArray<HostGpuSnapshot>;
  });

  return { prepare, sample };
});
