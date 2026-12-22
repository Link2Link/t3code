import { describe, expect, it } from "vite-plus/test";

import { summarizeHostGpus } from "@t3tools/client-runtime/host-storage";

const GiB = 1024 ** 3;

describe("summarizeHostGpus", () => {
  it("returns null when no GPUs are reported", () => {
    expect(summarizeHostGpus({})).toBeNull();
    expect(summarizeHostGpus({ gpus: [] })).toBeNull();
  });

  it("uses dedicated-VRAM GPUs for headline utilization and aggregates VRAM totals", () => {
    const summary = summarizeHostGpus({
      gpus: [
        {
          id: "nvidia:0",
          name: "NVIDIA GeForce RTX 4090",
          utilization: 0.8,
          memoryUsedBytes: 20 * GiB,
          memoryTotalBytes: 24 * GiB,
          temperatureC: 72,
          powerWatts: 349.6,
          powerLimitWatts: 450,
        },
        {
          id: "nvidia:1",
          name: "NVIDIA GeForce RTX 4090",
          utilization: 0.2,
          memoryUsedBytes: 4 * GiB,
          memoryTotalBytes: 24 * GiB,
          temperatureC: 45,
          powerWatts: 90.2,
          powerLimitWatts: 450,
        },
        {
          id: "drm:card1",
          name: "Intel Iris Xe Graphics",
          utilization: 0,
        },
      ],
    });

    expect(summary).not.toBeNull();
    // Average of the two discrete GPUs (80% and 20%) without dilution from the idle iGPU.
    expect(summary?.utilizationPercent).toBe(50);
    expect(summary?.hasDuplicateNames).toBe(true);
    expect(summary?.vram).toMatchObject({
      usedBytes: 24 * GiB,
      freeBytes: 24 * GiB,
      totalBytes: 48 * GiB,
      usedPercent: 50,
      hasDuplicateNames: true,
    });
    expect(summary?.vram?.gpus).toHaveLength(2);
    expect(summary?.gpus[0]).toMatchObject({
      temperatureC: 72,
      powerWatts: 350,
      powerLimitWatts: 450,
    });
  });

  it("summarizes an integrated GPU without a VRAM row", () => {
    const summary = summarizeHostGpus({
      gpus: [
        {
          id: "drm:card1",
          name: "Intel Iris Xe Graphics",
          utilization: 0.12,
        },
      ],
    });

    expect(summary).toEqual({
      gpus: [
        {
          id: "drm:card1",
          index: 0,
          name: "Intel Iris Xe Graphics",
          compactName: "Intel Iris Xe Graphics",
          utilizationPercent: 12,
          memoryUsedBytes: null,
          memoryTotalBytes: null,
          memoryFreeBytes: null,
          memoryUsedPercent: null,
          temperatureC: null,
          powerWatts: null,
          powerLimitWatts: null,
        },
      ],
      hasDuplicateNames: false,
      utilizationPercent: 12,
      vram: null,
    });
  });
});
