import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import {
  makeHostGpuSampler,
  normalizePciBusId,
  parseDarwinIoAccelerator,
  parseLspciDeviceName,
  parseNvidiaSmiOutput,
  parseWindowsGpuJson,
  sortHostGpus,
} from "./HostGpu.ts";

const MiB = 1024 ** 2;
const GiB = 1024 ** 3;

const makeCommandHandle = (stdout: string) =>
  ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
    exitStatus: Effect.succeed({
      _tag: "Exited",
      code: ChildProcessSpawner.ExitCode(0),
    }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.make(new TextEncoder().encode(stdout)),
    stderr: Stream.empty,
    all: Stream.make(new TextEncoder().encode(stdout)),
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });

describe("HostGpu parsers", () => {
  it("parses multi-GPU nvidia-smi CSV including N/A fields and PCI domain normalization", () => {
    const output = [
      "0, 00000000:01:00.0, NVIDIA GeForce RTX 4090, 42, 8192, 24564, 62, 180.54, 450.00",
      "1, 00000000:02:00.0, NVIDIA L40S, [N/A], 1024, 46068, 41, [Not Supported], [N/A]",
    ].join("\n");

    const parsed = parseNvidiaSmiOutput(output);
    expect(parsed).toEqual([
      {
        pciBusId: "0:01:00.0",
        gpu: {
          id: "nvidia:0",
          name: "NVIDIA GeForce RTX 4090",
          utilization: 0.42,
          memoryUsedBytes: 8192 * MiB,
          memoryTotalBytes: 24564 * MiB,
          temperatureC: 62,
          powerWatts: 180.5,
          powerLimitWatts: 450,
        },
      },
      {
        pciBusId: "0:02:00.0",
        gpu: {
          id: "nvidia:1",
          name: "NVIDIA L40S",
          utilization: null,
          memoryUsedBytes: 1024 * MiB,
          memoryTotalBytes: 46068 * MiB,
          temperatureC: 41,
        },
      },
    ]);
    expect(normalizePciBusId("0000:01:00.0")).toBe("0:01:00.0");
  });

  it("extracts readable GPU names from lspci -mm output", () => {
    expect(
      parseLspciDeviceName(
        '00:02.0 "VGA compatible controller" "Intel Corporation" "Raptor Lake-P [Iris Xe Graphics]" -r04 -p00',
      ),
    ).toBe("Intel Iris Xe Graphics");
    expect(
      parseLspciDeviceName(
        '03:00.0 "VGA compatible controller" "Advanced Micro Devices, Inc. [AMD/ATI]" "Navi 31 [Radeon RX 7900 XTX]" -rc8',
      ),
    ).toBe("AMD Radeon RX 7900 XTX");
    expect(
      parseLspciDeviceName(
        '01:00.0 "3D controller" "NVIDIA Corporation" "AD102 [GeForce RTX 4090]" -ra1',
      ),
    ).toBe("NVIDIA GeForce RTX 4090");
  });

  it("parses macOS IOAccelerator output for both unified Apple Silicon and discrete VRAM GPUs", () => {
    const output = [
      "+-o AGXAcceleratorG15X  <class AGXAcceleratorG15X, id 0x100000412>",
      "    {",
      '      "model" = "Apple M3 Max"',
      '      "PerformanceStatistics" = {"Device Utilization %"=18,"In use system memory"=4000000000}',
      "    }",
      "+-o AMDRadeonX6000  <class AMDRadeonX6000, id 0x100000512>",
      "    {",
      '      "model" = "AMD Radeon Pro 5500M"',
      '      "VRAM,totalMB" = 4096',
      '      "PerformanceStatistics" = {"Device Utilization %"=65,"vramUsedBytes"=1073741824,"Temperature(C)"=71}',
      "    }",
    ].join("\n");

    expect(parseDarwinIoAccelerator(output)).toEqual([
      {
        id: "darwin:0",
        name: "Apple M3 Max",
        utilization: 0.18,
      },
      {
        id: "darwin:1",
        name: "AMD Radeon Pro 5500M",
        utilization: 0.65,
        memoryUsedBytes: GiB,
        memoryTotalBytes: 4 * GiB,
        temperatureC: 71,
      },
    ]);
  });

  it("parses Windows WMI/CIM JSON, filtering virtual display adapters and pairing discrete VRAM first", () => {
    const payload = JSON.stringify({
      adapters: [
        { name: "Microsoft Basic Display Adapter", memoryTotalBytes: 0 },
        { name: "Intel(R) Iris(R) Xe Graphics", memoryTotalBytes: 128 * MiB },
        { name: "AMD Radeon RX 7900 XTX", memoryTotalBytes: 24 * GiB },
      ],
      luids: [
        { luid: "luid_0x0_0x1_phys_0", utilizationPercent: 4, memoryUsedBytes: 0 },
        { luid: "luid_0x0_0x2_phys_0", utilizationPercent: 72.5, memoryUsedBytes: 10 * GiB },
      ],
    });

    expect(parseWindowsGpuJson(payload)).toEqual([
      {
        id: "win:0",
        name: "AMD Radeon RX 7900 XTX",
        utilization: 0.725,
        memoryUsedBytes: 10 * GiB,
        memoryTotalBytes: 24 * GiB,
      },
      {
        id: "win:1",
        name: "Intel Iris Xe Graphics",
        utilization: 0.04,
      },
    ]);
  });

  it("sorts dedicated-VRAM GPUs ahead of integrated GPUs", () => {
    const sorted = sortHostGpus([
      { id: "drm:card1", name: "Intel Iris Xe Graphics", utilization: 0.05 },
      {
        id: "nvidia:0",
        name: "NVIDIA GeForce RTX 4090",
        utilization: 0.5,
        memoryUsedBytes: 4 * GiB,
        memoryTotalBytes: 24 * GiB,
      },
    ]);
    expect(sorted.map((gpu) => gpu.id)).toEqual(["nvidia:0", "drm:card1"]);
  });
});

describe("makeHostGpuSampler on Linux", () => {
  it.effect(
    "combines nvidia-smi with AMD/Intel DRM sysfs, deduplicates NVIDIA PCI slots, and ignores software drivers",
    () =>
      Effect.gen(function* () {
        const reads = new Map<string, number>();
        const files: Record<string, ReadonlyArray<string>> = {
          "/sys/class/drm/card0/device/uevent": [
            "DRIVER=nvidia\nPCI_SLOT_NAME=0000:01:00.0\nPCI_ID=10DE:2684\n",
          ],
          "/sys/class/drm/card1/device/uevent": [
            "DRIVER=amdgpu\nPCI_SLOT_NAME=0000:03:00.0\nPCI_ID=1002:744C\n",
          ],
          "/sys/class/drm/card1/device/gpu_busy_percent": ["64\n"],
          "/sys/class/drm/card1/device/mem_info_vram_used": [`${8 * GiB}\n`],
          "/sys/class/drm/card1/device/mem_info_vram_total": [`${16 * GiB}\n`],
          "/sys/class/drm/card1/device/product_name": ["AMD Radeon RX 7800 XT\n"],
          "/sys/class/drm/card1/device/hwmon/hwmon3/temp1_input": ["58000\n"],
          "/sys/class/drm/card1/device/hwmon/hwmon3/power1_average": ["155400000\n"],
          "/sys/class/drm/card1/device/hwmon/hwmon3/power1_cap": ["263000000\n"],
          "/sys/class/drm/card2/device/uevent": [
            "DRIVER=i915\nPCI_SLOT_NAME=0000:00:02.0\nPCI_ID=8086:A7A0\n",
          ],
          "/sys/class/drm/card2/gt/gt0/rc6_enable": ["1\n"],
          // 140 ms spent idle in RC6 during a 200 ms window -> 30% active.
          "/sys/class/drm/card2/gt/gt0/rc6_residency_ms": ["1000\n", "1140\n"],
          "/sys/class/drm/card3/device/uevent": ["DRIVER=simpledrm\n"],
        };
        const dirs: Record<string, ReadonlyArray<string>> = {
          "/sys/class/drm": ["card0", "card1", "card1-DP-1", "card2", "card3", "renderD128"],
          "/sys/class/drm/card1/device/hwmon": ["hwmon3"],
        };
        const existing = new Set(["/usr/bin/nvidia-smi", "/usr/bin/lspci"]);

        const layer = Layer.mergeAll(
          Layer.succeed(HostProcess.Platform, "linux"),
          Layer.succeed(HostProcess.Environment, {}),
          FileSystem.layerNoop({
            exists: (path) => Effect.succeed(existing.has(path)),
            readDirectory: (path) =>
              dirs[path]
                ? Effect.succeed([...dirs[path]!])
                : Effect.fail(
                    PlatformError.systemError({
                      _tag: "NotFound",
                      module: "FileSystem",
                      method: "readDirectory",
                      pathOrDescriptor: path,
                    }),
                  ),
            readFileString: (path) => {
              const values = files[path];
              if (!values) {
                return Effect.fail(
                  PlatformError.systemError({
                    _tag: "NotFound",
                    module: "FileSystem",
                    method: "readFileString",
                    pathOrDescriptor: path,
                  }),
                );
              }
              const index = reads.get(path) ?? 0;
              reads.set(path, index + 1);
              return Effect.succeed(values[Math.min(index, values.length - 1)]!);
            },
          }),
          Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make((command) => {
              if (command._tag === "StandardCommand" && command.command === "/usr/bin/nvidia-smi") {
                return Effect.succeed(
                  makeCommandHandle(
                    "0, 00000000:01:00.0, NVIDIA GeForce RTX 4090, 50, 12288, 24564, 65, 220.0, 450.0\n",
                  ),
                );
              }
              if (command._tag === "StandardCommand" && command.command === "/usr/bin/lspci") {
                return Effect.succeed(
                  makeCommandHandle(
                    '00:02.0 "VGA compatible controller" "Intel Corporation" "Raptor Lake-P [Iris Xe Graphics]" -r04\n',
                  ),
                );
              }
              return Effect.die(
                `Unexpected command: ${ChildProcess.isCommand(command) ? command._tag : "unknown"}`,
              );
            }),
          ),
        );

        const gpus = yield* Effect.gen(function* () {
          const sampler = yield* makeHostGpuSampler();
          const prepared = yield* sampler.prepare();
          const fiber = yield* Effect.forkChild(
            Effect.sleep("200 millis").pipe(Effect.andThen(sampler.sample(prepared))),
          );
          yield* TestClock.adjust("200 millis");
          return yield* Fiber.join(fiber);
        }).pipe(Effect.provide(layer));

        expect(gpus).toEqual([
          {
            id: "nvidia:0",
            name: "NVIDIA GeForce RTX 4090",
            utilization: 0.5,
            memoryUsedBytes: 12288 * MiB,
            memoryTotalBytes: 24564 * MiB,
            temperatureC: 65,
            powerWatts: 220,
            powerLimitWatts: 450,
          },
          {
            id: "drm:card1",
            name: "AMD Radeon RX 7800 XT",
            utilization: 0.64,
            memoryUsedBytes: 8 * GiB,
            memoryTotalBytes: 16 * GiB,
            temperatureC: 58,
            powerWatts: 155.4,
            powerLimitWatts: 263,
          },
          {
            id: "drm:card2",
            name: "Intel Iris Xe Graphics",
            utilization: expect.closeTo(0.3, 9),
          },
        ]);
      }),
  );
});
