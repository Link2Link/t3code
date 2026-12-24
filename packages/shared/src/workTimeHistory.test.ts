import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { enumerateHourStarts } from "./usageFormat.ts";

import {
  computeWorkTimeHistory,
  mergeWorkTimeHistories,
  normalizeWorkTimeProvider,
  type WorkTimeHistoryThreadRecord,
} from "./workTimeHistory.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;

function makeThread(
  overrides: Omit<Partial<WorkTimeHistoryThreadRecord>, "id"> & { readonly id: string },
): WorkTimeHistoryThreadRecord {
  return {
    title: overrides.id,
    parentThreadId: null,
    relationshipToParent: null,
    sideChat: false,
    isProviderNativeSubagent: false,
    provider: "claudeAgent",
    runs: [],
    providerTurns: [],
    rootNodes: [],
    runtimeRequests: [],
    subagents: [],
    ...overrides,
    id: ThreadId.make(overrides.id),
  };
}

describe("workTimeHistory", () => {
  it("normalizes known provider drivers while preserving custom ACP registry instance ids", () => {
    const driverByInstance = new Map<string, string>([
      ["claude-work", "claudeAgent"],
      ["dsh", "acpRegistry"],
      ["codex", "codex"],
    ]);
    expect(normalizeWorkTimeProvider("claudeAgent", driverByInstance)).toBe("claude");
    expect(normalizeWorkTimeProvider("claude-work", driverByInstance)).toBe("claude");
    expect(normalizeWorkTimeProvider("dsh", driverByInstance)).toBe("dsh");
    expect(normalizeWorkTimeProvider("dsh", driverByInstance, "acpRegistry")).toBe("dsh");
    expect(normalizeWorkTimeProvider("antigravity", driverByInstance)).toBe("antigravity");
  });

  it("splits midnight-crossing runs into exact local-timezone day buckets and computes cumulative vs wall time", () => {
    // 2026-04-17 23:30 Asia/Shanghai == 2026-04-17T15:30:00Z
    // 2026-04-18 00:30 Asia/Shanghai == 2026-04-17T16:30:00Z
    const t2330 = Date.parse("2026-04-17T15:30:00.000Z");
    const t0030 = Date.parse("2026-04-17T16:30:00.000Z");
    const t0000 = Date.parse("2026-04-17T16:00:00.000Z");
    const t0900 = Date.parse("2026-04-18T01:00:00.000Z");
    const t0930 = Date.parse("2026-04-18T01:30:00.000Z");
    const nowMs = Date.parse("2026-04-18T04:00:00.000Z");

    const rootId = ThreadId.make("session-1");
    const threads: WorkTimeHistoryThreadRecord[] = [
      makeThread({
        id: "session-1",
        title: "Refactor auth pipeline",
        provider: "claudeAgent",
        runs: [
          // Crosses midnight in Asia/Shanghai: 30m on Apr 17, 30m on Apr 18.
          {
            id: "r-main-1",
            status: "completed",
            startedAtMs: t2330,
            completedAtMs: t0030,
            provider: "claudeAgent",
          },
          // Morning run on Apr 18: 30m minus 10m blocking approval wait = 20m active.
          {
            id: "r-main-2",
            status: "completed",
            startedAtMs: t0900,
            completedAtMs: t0930,
            provider: "claudeAgent",
          },
        ],
        runtimeRequests: [
          {
            status: "resolved",
            blocking: true,
            createdAtMs: t0900 + 10 * MIN,
            resolvedAtMs: t0900 + 20 * MIN,
          },
        ],
      }),
      // Three parallel subagents working 30m each on Apr 18 [09:00..09:30] => 90m cumulative!
      ...(["sub-a", "sub-b", "sub-c"] as const).map((subId) =>
        makeThread({
          id: subId,
          parentThreadId: rootId,
          relationshipToParent: "subagent",
          provider: "antigravity",
          runs: [
            {
              id: `run-${subId}`,
              status: "completed",
              startedAtMs: t0900,
              completedAtMs: t0930,
              provider: "antigravity",
            },
          ],
        }),
      ),
    ];

    const result = computeWorkTimeHistory({
      sinceDay: "2026-04-17",
      untilDay: "2026-04-18",
      timeZone: "Asia/Shanghai",
      resolution: "day",
      nowMs,
      threads,
    });

    expect(result.mainDurationMs).toBe(80 * MIN);
    expect(result.subagentsDurationMs).toBe(90 * MIN);
    expect(result.totalDurationMs).toBe(170 * MIN);
    // Wall: Apr 17 [23:30..00:00]=30m + Apr 18 [00:00..00:30]=30m + [09:00..09:30]=30m => 90m
    expect(result.wallDurationMs).toBe(90 * MIN);
    expect(result.peakConcurrency).toBe(4);
    expect(result.excludedWaitMs).toBe(10 * MIN);
    expect(result.sessionCount).toBe(1);
    expect(result.subagentCount).toBe(3);
    expect(result.activeDays).toBe(2);

    expect(result.periods).toHaveLength(2);
    expect(result.periods[0]).toMatchObject({
      day: "2026-04-17",
      mainDurationMs: 30 * MIN,
      subagentsDurationMs: 0,
      totalDurationMs: 30 * MIN,
      wallDurationMs: 30 * MIN,
    });
    expect(result.periods[1]).toMatchObject({
      day: "2026-04-18",
      mainDurationMs: 50 * MIN,
      subagentsDurationMs: 90 * MIN,
      totalDurationMs: 140 * MIN,
      wallDurationMs: 60 * MIN,
      peakConcurrency: 4,
    });
    expect(result.sessions[0]).toMatchObject({
      threadId: rootId,
      title: "Refactor auth pipeline",
      mainDurationMs: 80 * MIN,
      subagentsDurationMs: 90 * MIN,
      totalDurationMs: 170 * MIN,
      subagentCount: 3,
      peakConcurrency: 4,
    });
    expect(t0000).toBeGreaterThan(t2330);
  });

  it("clips unreached future hours to nowMs and splits multi-hour work cleanly in hourly resolution", () => {
    const startOfDay = Date.parse("2026-04-18T00:00:00.000Z");
    const nowMs = startOfDay + 8 * HOUR + 20 * MIN; // 08:20 UTC
    const threads: WorkTimeHistoryThreadRecord[] = [
      makeThread({
        id: "hourly-session",
        provider: "codex",
        runs: [
          {
            id: "r-1",
            status: "completed",
            startedAtMs: startOfDay + 6 * HOUR + 40 * MIN, // 06:40
            completedAtMs: startOfDay + 7 * HOUR + 30 * MIN, // 07:30 => 20m in 06:00, 30m in 07:00
            provider: "codex",
          },
          {
            id: "r-live",
            status: "running",
            startedAtMs: startOfDay + 8 * HOUR + 5 * MIN, // 08:05 .. live @ 08:20 => 15m in 08:00
            completedAtMs: null,
            provider: "codex",
          },
        ],
      }),
    ];

    const result = computeWorkTimeHistory({
      sinceDay: "2026-04-18",
      untilDay: "2026-04-18",
      timeZone: "UTC",
      resolution: "hour",
      sinceTime: "2026-04-18T00:00:00.000Z",
      untilTime: "2026-04-19T00:00:00.000Z",
      nowMs,
      threads,
    });

    expect(result.totalDurationMs).toBe(65 * MIN);
    expect(result.activeAgentCount).toBe(1);
    expect(result.periods.map((p) => [p.hourStart, p.totalDurationMs])).toEqual([
      ["2026-04-18T06:00:00.000Z", 20 * MIN],
      ["2026-04-18T07:00:00.000Z", 30 * MIN],
      ["2026-04-18T08:00:00.000Z", 15 * MIN],
    ]);
  });

  it("anchors hourly buckets at a minute-aligned rolling window start so they match the chart axis", () => {
    const sinceTime = "2026-04-18T00:23:00.000Z";
    const untilTime = "2026-04-19T00:23:00.000Z";
    const windowStart = Date.parse(sinceTime);
    const result = computeWorkTimeHistory({
      sinceDay: "2026-04-18",
      untilDay: "2026-04-19",
      timeZone: "UTC",
      resolution: "hour",
      sinceTime,
      untilTime,
      nowMs: Date.parse(untilTime),
      threads: [
        makeThread({
          id: "rolling-session",
          runs: [
            {
              id: "r-1",
              status: "completed",
              startedAtMs: windowStart + 2 * HOUR + 50 * MIN,
              completedAtMs: windowStart + 3 * HOUR + 10 * MIN,
              provider: "claudeAgent",
            },
          ],
        }),
      ],
    });

    const axis = enumerateHourStarts(sinceTime, untilTime);
    expect(result.periods.map((p) => [p.hourStart, p.totalDurationMs])).toEqual([
      [axis[2], 10 * MIN],
      [axis[3], 10 * MIN],
    ]);
  });

  it("deduplicates local child threads against subagent records, skips rolled-back runs, and merges environments with provider filters", () => {
    const start = Date.parse("2026-04-18T10:00:00.000Z");
    const nowMs = start + 2 * HOUR;
    const rootId = ThreadId.make("s-root");
    const childId = ThreadId.make("s-child");

    const envA = computeWorkTimeHistory({
      sinceDay: "2026-04-18",
      untilDay: "2026-04-18",
      timeZone: "UTC",
      resolution: "day",
      nowMs,
      threads: [
        makeThread({
          id: "s-root",
          provider: "claudeAgent",
          runs: [
            {
              id: "r-ok",
              status: "completed",
              startedAtMs: start,
              completedAtMs: start + 15 * MIN,
              provider: "claudeAgent",
            },
            {
              id: "r-rb",
              status: "rolled_back",
              startedAtMs: start + 20 * MIN,
              completedAtMs: start + 40 * MIN,
              provider: "claudeAgent",
            },
          ],
          subagents: [
            // Backed by local child thread s-child -> must NOT double-count
            {
              id: "sub-local",
              runId: "r-ok",
              origin: "app_owned",
              status: "completed",
              title: "Worker",
              prompt: "",
              model: null,
              childThreadId: childId,
              startedAtMs: start,
              completedAtMs: start + 25 * MIN,
              driver: "claudeAgent",
              providerInstanceId: "claudeAgent",
            },
            // Belongs to rolled-back run -> must be skipped
            {
              id: "sub-rb",
              runId: "r-rb",
              origin: "provider_native",
              status: "completed",
              title: "Rolled back",
              prompt: "",
              model: null,
              childThreadId: null,
              startedAtMs: start + 20 * MIN,
              completedAtMs: start + 35 * MIN,
              driver: "claudeAgent",
              providerInstanceId: "claudeAgent",
            },
          ],
        }),
        makeThread({
          id: "s-child",
          parentThreadId: rootId,
          relationshipToParent: "subagent",
          provider: "claudeAgent",
          runs: [
            {
              id: "r-child",
              status: "completed",
              startedAtMs: start,
              completedAtMs: start + 25 * MIN,
              provider: "claudeAgent",
            },
          ],
        }),
      ],
    });

    const envB = computeWorkTimeHistory({
      sinceDay: "2026-04-18",
      untilDay: "2026-04-18",
      timeZone: "UTC",
      resolution: "day",
      nowMs,
      threads: [
        makeThread({
          id: "s-remote",
          provider: "codex",
          runs: [
            {
              id: "r-codex",
              status: "completed",
              startedAtMs: start,
              completedAtMs: start + 20 * MIN,
              provider: "codex",
            },
          ],
        }),
      ],
    });

    expect(envA.mainDurationMs).toBe(15 * MIN);
    expect(envA.subagentsDurationMs).toBe(25 * MIN);
    expect(envA.totalDurationMs).toBe(40 * MIN);

    const mergedAll = mergeWorkTimeHistories([
      { environmentId: EnvironmentId.make("env-a"), environmentLabel: "Local", history: envA },
      { environmentId: EnvironmentId.make("env-b"), environmentLabel: "VPS", history: envB },
    ]);
    expect(mergedAll.totalDurationMs).toBe(60 * MIN);
    expect(mergedAll.providers.map((p) => [p.provider, p.totalDurationMs])).toEqual([
      ["claude", 40 * MIN],
      ["codex", 20 * MIN],
    ]);

    const onlyCodex = mergeWorkTimeHistories(
      [
        { environmentId: EnvironmentId.make("env-a"), environmentLabel: "Local", history: envA },
        { environmentId: EnvironmentId.make("env-b"), environmentLabel: "VPS", history: envB },
      ],
      new Set(["claude"]),
    );
    expect(onlyCodex.totalDurationMs).toBe(20 * MIN);
    expect(onlyCodex.providers.map((p) => p.provider)).toEqual(["codex"]);
    expect(onlyCodex.sessions).toHaveLength(1);
  });
});
