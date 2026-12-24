import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  UsageProviderKind,
  type UsageProviderKind as UsageProviderKindType,
} from "@t3tools/contracts/usage";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";

import type { MessageResolver } from "~/i18n/messages";
import { formatParallelismRatio, formatWorkDuration } from "../chat/ThreadDetailsWorkTime.logic";
import { PROVIDER_PRESENTATION } from "./usageProviders";

const isUsageProviderKind = Schema.is(UsageProviderKind);

const FALLBACK_PROVIDER_COLORS = [
  "#7c8fa6",
  "#b48ead",
  "#a3be8c",
  "#d08770",
  "#88c0d0",
  "#ebcb8b",
] as const;

export interface WorkTimeProviderPresentation {
  readonly key: string;
  readonly label: string;
  readonly color: string;
  readonly driverKind: ProviderDriverKind | null;
}

function stableColorIndex(input: string): number {
  let hash = 0;
  for (let i = 0; i < input.length; i += 1) {
    hash = (hash * 31 + input.charCodeAt(i)) | 0;
  }
  return Math.abs(hash) % FALLBACK_PROVIDER_COLORS.length;
}

export function resolveWorkTimeProviderPresentation(
  provider: string,
  resolve: MessageResolver,
): WorkTimeProviderPresentation {
  if (isUsageProviderKind(provider)) {
    const known = PROVIDER_PRESENTATION[provider as UsageProviderKindType];
    return {
      key: provider,
      label: known.label,
      color: known.color,
      driverKind: known.driverKind,
    };
  }
  if (provider === "devReplay") {
    const devReplayDriver = ProviderDriverKind.make("devReplay");
    return {
      key: provider,
      label: PROVIDER_DISPLAY_NAMES[devReplayDriver] ?? provider,
      color: "#7c8fa6",
      driverKind: devReplayDriver,
    };
  }
  if (provider === "other") {
    return {
      key: provider,
      label: resolve(msg({ context: "unknown or fallback provider" })`Other`),
      color: "#8b8b8b",
      driverKind: null,
    };
  }
  return {
    key: provider,
    label: provider,
    color: FALLBACK_PROVIDER_COLORS[stableColorIndex(provider)] ?? "#7c8fa6",
    driverKind: null,
  };
}

/** Compact duration for chart ticks and narrow calendar cells (omits seconds once >= 1m). */
export function formatWorkDurationCompact(durationMs: number, resolve: MessageResolver): string {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return "0";
  if (durationMs < 1_000) {
    return resolve(msg({ context: "elapsed time under one second" })`<1s`);
  }
  const totalSeconds = Math.floor(durationMs / 1_000);
  if (totalSeconds < 60) {
    return resolve(msg({ context: "elapsed time, seconds" })`${{ seconds: totalSeconds }}s`);
  }
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) {
    return resolve(msg({ context: "elapsed time, whole minutes" })`${{ minutes: totalMinutes }}m`);
  }
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (minutes === 0) {
    return resolve(msg({ context: "elapsed time, whole hours" })`${{ hours }}h`);
  }
  return resolve(
    msg({
      context: "compact elapsed time, hours and minutes",
    })`${{ hours }}h ${{ minutes: String(minutes).padStart(2, "0") }}m`,
  );
}

/** Calendar cell label (`-` when empty, compact duration otherwise). */
export function formatWorkDurationCell(durationMs: number, resolve: MessageResolver): string {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return "-";
  return formatWorkDurationCompact(durationMs, resolve);
}

export function formatWorkParallelism(totalDurationMs: number, wallDurationMs: number): string {
  if (!Number.isFinite(totalDurationMs) || !Number.isFinite(wallDurationMs)) return "-";
  if (totalDurationMs <= 0 || wallDurationMs <= 0) return "-";
  return formatParallelismRatio(totalDurationMs / wallDurationMs);
}

const NICE_DURATION_STEPS_MS = [
  15_000, 30_000, 60_000, 120_000, 300_000, 600_000, 900_000, 1_800_000, 3_600_000, 7_200_000,
  10_800_000, 14_400_000, 21_600_000, 28_800_000, 43_200_000, 86_400_000,
] as const;

export function niceDurationScale(
  peakMs: number,
  tickCount = 4,
): { readonly max: number; readonly ticks: readonly number[] } {
  if (!Number.isFinite(peakMs) || peakMs <= 0) return { max: 0, ticks: [0] };
  const rawStep = peakMs / tickCount;
  let step: number | undefined = NICE_DURATION_STEPS_MS.find((candidate) => candidate >= rawStep);
  if (step === undefined) {
    const rawHours = rawStep / 3_600_000;
    const magnitude = 10 ** Math.floor(Math.log10(rawHours));
    const normalized = rawHours / magnitude;
    const niceHours =
      (normalized > 5 ? 10 : normalized > 2 ? 5 : normalized > 1 ? 2 : 1) * magnitude;
    step = niceHours * 3_600_000;
  }
  const max = Math.ceil(peakMs / step) * step;
  const ticks: number[] = [];
  for (let value = 0; value <= max + step * 1e-6; value += step) {
    ticks.push(Math.round(value));
  }
  return { max, ticks };
}

export { formatWorkDuration };
