// oxlint-disable effecttsgo/global-date -- pure history bucketing formats record timestamps into viewer time zones via Date/Intl; it never reads wall-clock now
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2GetWorkTimeHistoryResult,
  type OrchestrationV2WorkTimeBucket,
  type OrchestrationV2WorkTimePeriodTotals,
  type OrchestrationV2WorkTimeSessionSummary,
} from "@t3tools/contracts/orchestrationV2";

import {
  computePeakConcurrency,
  mergeWorkIntervals,
  subtractBlockingWaits,
  sumWorkIntervals,
  type RawWorkInterval,
  type ThreadWorkProviderTurnRecord,
  type ThreadWorkRootNodeRecord,
  type ThreadWorkRunRecord,
  type ThreadWorkRuntimeRequestRecord,
  type ThreadWorkSubagentRecord,
  type WorkTimeInterval,
} from "./threadWorkSummary.ts";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const QUARTER_HOUR_MS = 15 * 60 * 1000;
const MAX_DATE_MS = 8_640_000_000_000_000;
const MAX_SESSION_SUMMARIES = 200;

const ACTIVE_RUN_STATUSES = new Set(["preparing", "starting", "running", "waiting"]);
const ACTIVE_TURN_STATUSES = new Set(["pending", "running"]);
const ACTIVE_NODE_STATUSES = new Set(["pending", "running", "waiting"]);
const TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled", "interrupted", "error"]);

export interface WorkTimeHistoryRunRecord extends ThreadWorkRunRecord {
  readonly provider: string;
}

export interface WorkTimeHistorySubagentRecord extends ThreadWorkSubagentRecord {
  readonly driver: string;
  readonly providerInstanceId: string;
}

export interface WorkTimeHistoryThreadRecord {
  readonly id: ThreadId;
  readonly title: string;
  readonly parentThreadId: ThreadId | null;
  readonly relationshipToParent: string | null;
  readonly sideChat: boolean;
  readonly isProviderNativeSubagent: boolean;
  readonly provider: string;
  readonly runs: ReadonlyArray<WorkTimeHistoryRunRecord>;
  readonly providerTurns: ReadonlyArray<ThreadWorkProviderTurnRecord>;
  readonly rootNodes: ReadonlyArray<ThreadWorkRootNodeRecord>;
  readonly runtimeRequests: ReadonlyArray<ThreadWorkRuntimeRequestRecord>;
  readonly subagents: ReadonlyArray<WorkTimeHistorySubagentRecord>;
}

const KNOWN_USAGE_PROVIDER_MAP: Readonly<Record<string, string>> = {
  claude: "claude",
  claudeagent: "claude",
  "claude-agent": "claude",
  "claude-code": "claude",
  codex: "codex",
  antigravity: "antigravity",
  opencode: "opencode",
  "open-code": "opencode",
  cursor: "cursor",
  grok: "grok",
  pi: "pi",
  muse: "muse",
};

export function normalizeWorkTimeProvider(
  providerInstanceOrDriver: string | null | undefined,
  driverByInstance?: ReadonlyMap<string, string>,
  explicitDriver?: string | null | undefined,
): string {
  const explicit = explicitDriver?.trim() ?? "";
  if (explicit) {
    const mappedExplicit = KNOWN_USAGE_PROVIDER_MAP[explicit.toLowerCase()];
    if (mappedExplicit !== undefined) return mappedExplicit;
  }
  const raw = providerInstanceOrDriver?.trim() ?? "";
  if (!raw) return explicit || "other";
  const resolvedDriver = driverByInstance?.get(raw);
  if (resolvedDriver !== undefined) {
    const mappedDriver = KNOWN_USAGE_PROVIDER_MAP[resolvedDriver.toLowerCase()];
    if (mappedDriver !== undefined) return mappedDriver;
  }
  const mappedRaw = KNOWN_USAGE_PROVIDER_MAP[raw.toLowerCase()];
  return mappedRaw ?? raw;
}

function clampNonNegativeInt(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value);
}

function makeDayFormatter(timeZone: string): (timestampMs: number) => string | null {
  let format: Intl.DateTimeFormat;
  try {
    format = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
  } catch {
    format = new Intl.DateTimeFormat("en-CA", {
      timeZone: "UTC",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
  }
  const slotMs = timeZone === "UTC" ? DAY_MS : QUARTER_HOUR_MS;
  const cache = new Map<number, string | null>();
  return (timestampMs) => {
    if (!Number.isFinite(timestampMs) || Math.abs(timestampMs) > MAX_DATE_MS) return null;
    const slot = Math.floor(timestampMs / slotMs);
    let day = cache.get(slot);
    if (day === undefined) {
      const first = format.format(new Date(Math.max(-MAX_DATE_MS, slot * slotMs)));
      const last = format.format(new Date(Math.min(MAX_DATE_MS, (slot + 1) * slotMs - 1)));
      day = first === last ? first : null;
      cache.set(slot, day);
    }
    return day ?? format.format(new Date(timestampMs));
  };
}

function addUtcDay(day: string, deltaDays: number): string {
  const ms = Date.parse(`${day}T00:00:00Z`);
  if (!Number.isFinite(ms)) return day;
  return new Date(ms + deltaDays * DAY_MS).toISOString().slice(0, 10);
}

/** Finds the exact epoch millisecond where `toDay(t)` first reaches `>= targetDay`. */
function findLocalDayStartMs(
  targetDay: string,
  toDay: (ms: number) => string | null,
  cache: Map<string, number>,
): number {
  const cached = cache.get(targetDay);
  if (cached !== undefined) return cached;
  const utcMid = Date.parse(`${targetDay}T00:00:00Z`);
  if (!Number.isFinite(utcMid)) return 0;
  let lo = utcMid - 15 * HOUR_MS;
  let hi = utcMid + 15 * HOUR_MS;
  while (lo < hi) {
    const mid = lo + Math.floor((hi - lo) / 2);
    const day = toDay(mid);
    if (day !== null && day >= targetDay) {
      hi = mid;
    } else {
      lo = mid + 1;
    }
  }
  cache.set(targetDay, lo);
  return lo;
}

interface AttributedInterval {
  readonly startMs: number;
  readonly endMs: number;
  readonly role: "main" | "subagent";
  readonly provider: string;
  readonly sessionId: ThreadId;
  readonly agentKey: string;
  readonly isMainTurnStart: boolean;
  readonly excludedWaitMs: number;
}

function clipInterval(
  interval: WorkTimeInterval,
  windowStartMs: number,
  windowEndMs: number,
): WorkTimeInterval | null {
  const startMs = Math.max(interval.startMs, windowStartMs);
  const endMs = Math.min(interval.endMs, windowEndMs);
  return endMs > startMs ? { startMs, endMs } : null;
}

function sliceIntervalByPeriod(
  interval: WorkTimeInterval,
  resolution: "day" | "hour",
  hourOriginMs: number,
  toDay: (ms: number) => string | null,
  dayStartCache: Map<string, number>,
): Array<{
  readonly day: string;
  readonly hourStart: string | undefined;
  readonly periodKey: string;
  readonly startMs: number;
  readonly endMs: number;
}> {
  const slices: Array<{
    readonly day: string;
    readonly hourStart: string | undefined;
    readonly periodKey: string;
    readonly startMs: number;
    readonly endMs: number;
  }> = [];
  let cursor = interval.startMs;
  while (cursor < interval.endMs) {
    const day = toDay(cursor);
    if (day === null) break;
    if (resolution === "hour") {
      // Hour buckets start at the window start, like the token usage aggregator, so keys match
      // `enumerateHourStarts` for minute-aligned rolling windows and half-hour-offset zones.
      const hourStartMs = hourOriginMs + Math.floor((cursor - hourOriginMs) / HOUR_MS) * HOUR_MS;
      const nextBoundary = hourStartMs + HOUR_MS;
      const endMs = Math.min(interval.endMs, nextBoundary);
      const hourStart = new Date(hourStartMs).toISOString();
      slices.push({ day, hourStart, periodKey: hourStart, startMs: cursor, endMs });
      cursor = endMs;
    } else {
      const nextDay = addUtcDay(day, 1);
      const nextBoundary = findLocalDayStartMs(nextDay, toDay, dayStartCache);
      const endMs = nextBoundary > cursor ? Math.min(interval.endMs, nextBoundary) : interval.endMs;
      slices.push({ day, hourStart: undefined, periodKey: day, startMs: cursor, endMs });
      cursor = endMs;
    }
  }
  return slices;
}

function extractThreadOwnIntervalsByProvider(
  thread: WorkTimeHistoryThreadRecord,
  windowStartMs: number,
  windowEndMs: number,
  effectiveEndMs: number,
  nowMs: number,
): {
  readonly groups: Array<{
    readonly provider: string;
    readonly intervals: Array<WorkTimeInterval>;
    readonly excludedWaitMs: number;
    readonly activeCount: number;
    readonly turnCount: number;
  }>;
  readonly hasOwnRecords: boolean;
} {
  const eligibleRuns = thread.runs.filter((run) => run.status !== "rolled_back");
  const rawByProvider = new Map<string, { raw: Array<RawWorkInterval>; turnCount: number }>();
  let hasOwnRecords = false;

  const pushRaw = (provider: string, interval: RawWorkInterval) => {
    hasOwnRecords = true;
    const isOpen = interval.endMs === null;
    const rawEnd = isOpen ? Math.max(interval.startMs, nowMs) : interval.endMs;
    if (rawEnd <= windowStartMs || interval.startMs >= effectiveEndMs) return;
    const clippedStart = Math.max(interval.startMs, windowStartMs);
    const keepOpen = isOpen && nowMs >= windowStartMs && nowMs <= windowEndMs;
    const clippedInterval: RawWorkInterval = {
      startMs: clippedStart,
      endMs: keepOpen ? null : Math.min(rawEnd, effectiveEndMs),
    };
    if (!keepOpen && clippedInterval.endMs !== null && clippedInterval.endMs <= clippedStart) {
      return;
    }
    const entry = rawByProvider.get(provider);
    if (entry) {
      entry.raw.push(clippedInterval);
      entry.turnCount += 1;
    } else {
      rawByProvider.set(provider, { raw: [clippedInterval], turnCount: 1 });
    }
  };

  for (const run of eligibleRuns) {
    if (run.startedAtMs === null) continue;
    const isActive = ACTIVE_RUN_STATUSES.has(run.status);
    if (!isActive && run.completedAtMs === null) continue;
    pushRaw(run.provider, { startMs: run.startedAtMs, endMs: isActive ? null : run.completedAtMs });
  }

  if (thread.isProviderNativeSubagent || eligibleRuns.length === 0) {
    const runlessTurns = thread.providerTurns.filter(
      (turn) => turn.runAttemptId === null && turn.startedAtMs !== null,
    );
    if (runlessTurns.length > 0) {
      for (const turn of runlessTurns) {
        const isActive = ACTIVE_TURN_STATUSES.has(turn.status);
        if (!isActive && turn.completedAtMs === null) continue;
        pushRaw(thread.provider, {
          startMs: turn.startedAtMs!,
          endMs: isActive ? null : turn.completedAtMs,
        });
      }
    } else {
      const runlessNodes = thread.rootNodes.filter(
        (node) => node.runId === null && node.startedAtMs !== null,
      );
      for (const node of runlessNodes) {
        const isActive = ACTIVE_NODE_STATUSES.has(node.status);
        if (!isActive && node.completedAtMs === null) continue;
        pushRaw(thread.provider, {
          startMs: node.startedAtMs!,
          endMs: isActive ? null : node.completedAtMs,
        });
      }
    }
  }

  const groups: Array<{
    readonly provider: string;
    readonly intervals: Array<WorkTimeInterval>;
    readonly excludedWaitMs: number;
    readonly activeCount: number;
    readonly turnCount: number;
  }> = [];
  for (const [provider, { raw, turnCount }] of rawByProvider) {
    const subtracted = subtractBlockingWaits(raw, thread.runtimeRequests, nowMs);
    groups.push({
      provider,
      intervals: subtracted.intervals,
      excludedWaitMs: subtracted.excludedWaitMs,
      activeCount: subtracted.activeCount > 0 ? 1 : 0,
      turnCount,
    });
  }
  return { groups, hasOwnRecords };
}

export function resolveWorkTimeWindowBoundsMs(input: {
  readonly sinceDay: string;
  readonly untilDay: string;
  readonly timeZone: string;
  readonly sinceTime?: string | undefined;
  readonly untilTime?: string | undefined;
}): { readonly windowStartMs: number; readonly windowEndMs: number } {
  if (input.sinceTime !== undefined && input.untilTime !== undefined) {
    const start = Date.parse(input.sinceTime);
    const end = Date.parse(input.untilTime);
    if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
      return { windowStartMs: start, windowEndMs: end };
    }
  }
  const toDay = makeDayFormatter(input.timeZone);
  const cache = new Map<string, number>();
  const windowStartMs = findLocalDayStartMs(input.sinceDay, toDay, cache);
  const windowEndMs = findLocalDayStartMs(addUtcDay(input.untilDay, 1), toDay, cache);
  return { windowStartMs, windowEndMs };
}

export function computeWorkTimeHistory(input: {
  readonly sinceDay: string;
  readonly untilDay: string;
  readonly timeZone: string;
  readonly resolution: "day" | "hour";
  readonly sinceTime?: string | undefined;
  readonly untilTime?: string | undefined;
  readonly nowMs: number;
  readonly threads: ReadonlyArray<WorkTimeHistoryThreadRecord>;
  readonly driverByInstance?: ReadonlyMap<string, string> | undefined;
}): OrchestrationV2GetWorkTimeHistoryResult {
  const nowMs = clampNonNegativeInt(input.nowMs);
  const toDay = makeDayFormatter(input.timeZone);
  const dayStartCache = new Map<string, number>();
  const { windowStartMs, windowEndMs } = resolveWorkTimeWindowBoundsMs(input);
  const effectiveEndMs = Math.min(windowEndMs, Math.max(windowStartMs, nowMs));

  const threadsById = new Map<ThreadId, WorkTimeHistoryThreadRecord>();
  for (const thread of input.threads) {
    threadsById.set(thread.id, thread);
  }

  const resolveOwningSession = (
    thread: WorkTimeHistoryThreadRecord,
  ): {
    readonly sessionThread: WorkTimeHistoryThreadRecord;
    readonly isSubagent: boolean;
  } => {
    if (thread.relationshipToParent !== "subagent" || thread.sideChat) {
      return { sessionThread: thread, isSubagent: false };
    }
    const visited = new Set<ThreadId>([thread.id]);
    let current = thread;
    while (
      current.relationshipToParent === "subagent" &&
      !current.sideChat &&
      current.parentThreadId !== null &&
      !visited.has(current.parentThreadId)
    ) {
      visited.add(current.parentThreadId);
      const parent = threadsById.get(current.parentThreadId);
      if (parent === undefined) break;
      current = parent;
    }
    return { sessionThread: current, isSubagent: true };
  };

  // Pass 1: Extract every local thread's own work so child threads are counted once.
  const countedLocalThreadIds = new Set<ThreadId>();
  const workflowCoordinatorThreadIds = new Set<ThreadId>();
  for (const thread of input.threads) {
    const rolledBack = new Set(
      thread.runs.filter((run) => run.status === "rolled_back").map((run) => run.id),
    );
    for (const subagent of thread.subagents) {
      if (subagent.runId !== null && rolledBack.has(subagent.runId)) continue;
      if (
        subagent.workflow !== undefined &&
        subagent.workflow.agents.length > 0 &&
        subagent.childThreadId !== null
      ) {
        workflowCoordinatorThreadIds.add(subagent.childThreadId);
      }
    }
  }

  const attributed: Array<AttributedInterval> = [];
  const sessionActiveCount = new Map<ThreadId, number>();

  for (const thread of input.threads) {
    if (workflowCoordinatorThreadIds.has(thread.id)) continue;
    const { sessionThread, isSubagent } = resolveOwningSession(thread);
    const own = extractThreadOwnIntervalsByProvider(
      thread,
      windowStartMs,
      windowEndMs,
      effectiveEndMs,
      nowMs,
    );
    if (own.hasOwnRecords) {
      countedLocalThreadIds.add(thread.id);
    }
    if (own.groups.length === 0) continue;
    const role = isSubagent ? "subagent" : "main";
    const agentKey = isSubagent ? `thread:${thread.id}` : `main:${thread.id}`;

    for (const group of own.groups) {
      const provider = normalizeWorkTimeProvider(group.provider, input.driverByInstance);
      if (group.activeCount > 0 && nowMs >= windowStartMs && nowMs <= windowEndMs) {
        sessionActiveCount.set(
          sessionThread.id,
          (sessionActiveCount.get(sessionThread.id) ?? 0) + group.activeCount,
        );
      }
      let waitAssigned = false;
      for (const interval of group.intervals) {
        const clipped = clipInterval(interval, windowStartMs, effectiveEndMs);
        if (clipped === null) continue;
        attributed.push({
          startMs: clipped.startMs,
          endMs: clipped.endMs,
          role,
          provider,
          sessionId: sessionThread.id,
          agentKey,
          isMainTurnStart: role === "main",
          excludedWaitMs: !waitAssigned ? group.excludedWaitMs : 0,
        });
        waitAssigned = true;
      }
    }
  }

  // Pass 2: Extract subagents not already backed by a counted local child thread (threadless native,
  // remote delegated tasks, workflow members, or fallback for childless records).
  for (const thread of input.threads) {
    if (workflowCoordinatorThreadIds.has(thread.id)) continue;
    const { sessionThread } = resolveOwningSession(thread);
    const rolledBack = new Set(
      thread.runs.filter((run) => run.status === "rolled_back").map((run) => run.id),
    );
    for (const subagent of thread.subagents) {
      if (subagent.runId !== null && rolledBack.has(subagent.runId)) continue;
      const provider = normalizeWorkTimeProvider(
        subagent.providerInstanceId || subagent.driver,
        input.driverByInstance,
        subagent.driver,
      );

      if (subagent.workflow !== undefined && subagent.workflow.agents.length > 0) {
        const coordinatorTerminal = TERMINAL_STATUSES.has(subagent.status);
        for (const wfAgent of subagent.workflow.agents) {
          if (wfAgent.cached === true) continue;
          if (
            wfAgent.childThreadId !== undefined &&
            countedLocalThreadIds.has(wfAgent.childThreadId)
          ) {
            continue;
          }
          const effectiveState =
            (wfAgent.state === "queued" || wfAgent.state === "running") && coordinatorTerminal
              ? subagent.status
              : wfAgent.stopped === true
                ? "cancelled"
                : wfAgent.state;
          const isActive = effectiveState === "running";
          let startMs: number | null = null;
          let endMs: number | null = null;
          if (wfAgent.startedAtMs !== undefined) {
            startMs = wfAgent.startedAtMs;
            endMs = isActive
              ? nowMs
              : (wfAgent.completedAtMs ??
                (wfAgent.durationMs !== undefined
                  ? wfAgent.startedAtMs + wfAgent.durationMs
                  : subagent.completedAtMs));
          } else if (wfAgent.durationMs !== undefined && wfAgent.durationMs > 0) {
            startMs = subagent.startedAtMs ?? Math.max(0, nowMs - wfAgent.durationMs);
            endMs = startMs + wfAgent.durationMs;
          }
          if (startMs === null || endMs === null || endMs <= startMs) continue;
          const clipped = clipInterval({ startMs, endMs }, windowStartMs, effectiveEndMs);
          if (clipped === null) continue;
          if (isActive && nowMs >= windowStartMs && nowMs <= windowEndMs) {
            sessionActiveCount.set(
              sessionThread.id,
              (sessionActiveCount.get(sessionThread.id) ?? 0) + 1,
            );
          }
          attributed.push({
            startMs: clipped.startMs,
            endMs: clipped.endMs,
            role: "subagent",
            provider,
            sessionId: sessionThread.id,
            agentKey: `wf:${subagent.id}:${wfAgent.index}`,
            isMainTurnStart: false,
            excludedWaitMs: 0,
          });
        }
        continue;
      }

      if (subagent.childThreadId !== null && countedLocalThreadIds.has(subagent.childThreadId)) {
        continue;
      }

      const isActive = isOrchestrationV2WorkActive(subagent.status as never);
      if (subagent.startedAtMs === null) continue;
      const rawEnd = isActive ? nowMs : subagent.completedAtMs;
      if (rawEnd === null || rawEnd <= subagent.startedAtMs) continue;
      const clipped = clipInterval(
        { startMs: subagent.startedAtMs, endMs: rawEnd },
        windowStartMs,
        effectiveEndMs,
      );
      if (clipped === null) continue;
      if (isActive && nowMs >= windowStartMs && nowMs <= windowEndMs) {
        sessionActiveCount.set(
          sessionThread.id,
          (sessionActiveCount.get(sessionThread.id) ?? 0) + 1,
        );
      }
      const agentKey =
        subagent.remoteChild !== undefined
          ? `remote:${subagent.remoteChild.environmentId}:${subagent.remoteChild.threadId}`
          : subagent.childThreadId !== null
            ? `thread:${subagent.childThreadId}`
            : `sub:${subagent.id}`;
      attributed.push({
        startMs: clipped.startMs,
        endMs: clipped.endMs,
        role: "subagent",
        provider,
        sessionId: sessionThread.id,
        agentKey,
        isMainTurnStart: false,
        excludedWaitMs: 0,
      });
    }
  }

  // Pass 3: Aggregate into buckets, periods, sessions, and window globals.
  interface BucketAcc {
    day: string;
    hourStart: string | undefined;
    provider: string;
    mainDurationMs: number;
    subagentsDurationMs: number;
    wallIntervals: Array<WorkTimeInterval>;
    excludedWaitMs: number;
    mainTurns: number;
    subagents: Set<string>;
    sessions: Set<ThreadId>;
  }
  interface PeriodAcc {
    day: string;
    hourStart: string | undefined;
    mainDurationMs: number;
    subagentsDurationMs: number;
    wallIntervals: Array<WorkTimeInterval>;
    excludedWaitMs: number;
    subagents: Set<string>;
    sessions: Set<ThreadId>;
  }
  interface SessionAcc {
    threadId: ThreadId;
    title: string;
    providerDuration: Map<string, number>;
    mainDurationMs: number;
    subagentsDurationMs: number;
    wallIntervals: Array<WorkTimeInterval>;
    excludedWaitMs: number;
    mainTurnCount: number;
    subagents: Set<string>;
    lastActiveAtMs: number;
  }

  const bucketMap = new Map<string, BucketAcc>();
  const periodMap = new Map<string, PeriodAcc>();
  const sessionMap = new Map<ThreadId, SessionAcc>();
  const allWallIntervals: Array<WorkTimeInterval> = [];
  const allSessions = new Set<ThreadId>();
  const allSubagents = new Set<string>();
  const activeDaySet = new Set<string>();

  let globalMainMs = 0;
  let globalSubMs = 0;
  let globalExcludedWaitMs = 0;

  for (const item of attributed) {
    const durationTotal = item.endMs - item.startMs;
    if (durationTotal <= 0) continue;

    allWallIntervals.push({ startMs: item.startMs, endMs: item.endMs });
    allSessions.add(item.sessionId);
    if (item.role === "subagent") allSubagents.add(item.agentKey);
    if (item.role === "main") globalMainMs += durationTotal;
    else globalSubMs += durationTotal;
    globalExcludedWaitMs += item.excludedWaitMs;

    const sessionThread = threadsById.get(item.sessionId);
    let session = sessionMap.get(item.sessionId);
    if (session === undefined) {
      session = {
        threadId: item.sessionId,
        title: sessionThread?.title || item.sessionId,
        providerDuration: new Map(),
        mainDurationMs: 0,
        subagentsDurationMs: 0,
        wallIntervals: [],
        excludedWaitMs: 0,
        mainTurnCount: 0,
        subagents: new Set(),
        lastActiveAtMs: item.endMs,
      };
      sessionMap.set(item.sessionId, session);
    }
    session.wallIntervals.push({ startMs: item.startMs, endMs: item.endMs });
    session.providerDuration.set(
      item.provider,
      (session.providerDuration.get(item.provider) ?? 0) + durationTotal,
    );
    if (item.role === "main") {
      session.mainDurationMs += durationTotal;
      if (item.isMainTurnStart) session.mainTurnCount += 1;
    } else {
      session.subagentsDurationMs += durationTotal;
      session.subagents.add(item.agentKey);
    }
    session.excludedWaitMs += item.excludedWaitMs;
    if (item.endMs > session.lastActiveAtMs) session.lastActiveAtMs = item.endMs;

    const slices = sliceIntervalByPeriod(
      { startMs: item.startMs, endMs: item.endMs },
      input.resolution,
      windowStartMs,
      toDay,
      dayStartCache,
    );
    let firstSlice = true;
    for (const slice of slices) {
      const sliceDuration = slice.endMs - slice.startMs;
      if (sliceDuration <= 0) continue;
      activeDaySet.add(slice.day);
      const waitPortion = firstSlice ? item.excludedWaitMs : 0;

      const bucketKey = `${slice.periodKey}\0${item.provider}`;
      let bucket = bucketMap.get(bucketKey);
      if (bucket === undefined) {
        bucket = {
          day: slice.day,
          hourStart: slice.hourStart,
          provider: item.provider,
          mainDurationMs: 0,
          subagentsDurationMs: 0,
          wallIntervals: [],
          excludedWaitMs: 0,
          mainTurns: 0,
          subagents: new Set(),
          sessions: new Set(),
        };
        bucketMap.set(bucketKey, bucket);
      }
      if (item.role === "main") {
        bucket.mainDurationMs += sliceDuration;
        if (firstSlice && item.isMainTurnStart) bucket.mainTurns += 1;
      } else {
        bucket.subagentsDurationMs += sliceDuration;
        bucket.subagents.add(item.agentKey);
      }
      bucket.wallIntervals.push({ startMs: slice.startMs, endMs: slice.endMs });
      bucket.excludedWaitMs += waitPortion;
      bucket.sessions.add(item.sessionId);

      let period = periodMap.get(slice.periodKey);
      if (period === undefined) {
        period = {
          day: slice.day,
          hourStart: slice.hourStart,
          mainDurationMs: 0,
          subagentsDurationMs: 0,
          wallIntervals: [],
          excludedWaitMs: 0,
          subagents: new Set(),
          sessions: new Set(),
        };
        periodMap.set(slice.periodKey, period);
      }
      if (item.role === "main") period.mainDurationMs += sliceDuration;
      else {
        period.subagentsDurationMs += sliceDuration;
        period.subagents.add(item.agentKey);
      }
      period.wallIntervals.push({ startMs: slice.startMs, endMs: slice.endMs });
      period.excludedWaitMs += waitPortion;
      period.sessions.add(item.sessionId);

      firstSlice = false;
    }
  }

  const buckets: Array<OrchestrationV2WorkTimeBucket> = [...bucketMap.values()]
    .map((bucket) => ({
      day: bucket.day,
      ...(bucket.hourStart === undefined ? {} : { hourStart: bucket.hourStart }),
      provider: bucket.provider,
      mainDurationMs: clampNonNegativeInt(bucket.mainDurationMs),
      subagentsDurationMs: clampNonNegativeInt(bucket.subagentsDurationMs),
      totalDurationMs: clampNonNegativeInt(bucket.mainDurationMs + bucket.subagentsDurationMs),
      wallDurationMs: clampNonNegativeInt(
        sumWorkIntervals(mergeWorkIntervals(bucket.wallIntervals)),
      ),
      excludedWaitMs: clampNonNegativeInt(bucket.excludedWaitMs),
      mainTurns: bucket.mainTurns,
      subagentCount: bucket.subagents.size,
      sessionCount: bucket.sessions.size,
    }))
    .sort(
      (a, b) =>
        (a.hourStart ?? a.day).localeCompare(b.hourStart ?? b.day) ||
        a.provider.localeCompare(b.provider),
    );

  const periods: Array<OrchestrationV2WorkTimePeriodTotals> = [...periodMap.values()]
    .map((period) => ({
      day: period.day,
      ...(period.hourStart === undefined ? {} : { hourStart: period.hourStart }),
      mainDurationMs: clampNonNegativeInt(period.mainDurationMs),
      subagentsDurationMs: clampNonNegativeInt(period.subagentsDurationMs),
      totalDurationMs: clampNonNegativeInt(period.mainDurationMs + period.subagentsDurationMs),
      wallDurationMs: clampNonNegativeInt(
        sumWorkIntervals(mergeWorkIntervals(period.wallIntervals)),
      ),
      peakConcurrency: computePeakConcurrency(period.wallIntervals),
      excludedWaitMs: clampNonNegativeInt(period.excludedWaitMs),
      sessionCount: period.sessions.size,
      subagentCount: period.subagents.size,
    }))
    .sort((a, b) => (a.hourStart ?? a.day).localeCompare(b.hourStart ?? b.day));

  const sessions: Array<OrchestrationV2WorkTimeSessionSummary> = [...sessionMap.values()]
    .map((session) => {
      let dominantProvider = "other";
      let dominantMs = -1;
      for (const [provider, ms] of session.providerDuration) {
        if (ms > dominantMs) {
          dominantMs = ms;
          dominantProvider = provider;
        }
      }
      return {
        threadId: session.threadId,
        title: session.title,
        provider: dominantProvider,
        mainDurationMs: clampNonNegativeInt(session.mainDurationMs),
        subagentsDurationMs: clampNonNegativeInt(session.subagentsDurationMs),
        totalDurationMs: clampNonNegativeInt(session.mainDurationMs + session.subagentsDurationMs),
        wallDurationMs: clampNonNegativeInt(
          sumWorkIntervals(mergeWorkIntervals(session.wallIntervals)),
        ),
        peakConcurrency: computePeakConcurrency(session.wallIntervals),
        excludedWaitMs: clampNonNegativeInt(session.excludedWaitMs),
        mainTurnCount: session.mainTurnCount,
        subagentCount: session.subagents.size,
        activeAgentCount: sessionActiveCount.get(session.threadId) ?? 0,
        lastActiveAtMs: clampNonNegativeInt(session.lastActiveAtMs),
      };
    })
    .sort((a, b) => b.totalDurationMs - a.totalDurationMs || b.lastActiveAtMs - a.lastActiveAtMs)
    .slice(0, MAX_SESSION_SUMMARIES);

  let activeAgentCount = 0;
  for (const count of sessionActiveCount.values()) activeAgentCount += count;

  return {
    computedAtMs: nowMs,
    timeZone: input.timeZone,
    sinceDay: input.sinceDay,
    untilDay: input.untilDay,
    resolution: input.resolution,
    totalDurationMs: clampNonNegativeInt(globalMainMs + globalSubMs),
    mainDurationMs: clampNonNegativeInt(globalMainMs),
    subagentsDurationMs: clampNonNegativeInt(globalSubMs),
    wallDurationMs: clampNonNegativeInt(sumWorkIntervals(mergeWorkIntervals(allWallIntervals))),
    peakConcurrency: computePeakConcurrency(allWallIntervals),
    excludedWaitMs: clampNonNegativeInt(globalExcludedWaitMs),
    sessionCount: allSessions.size,
    subagentCount: allSubagents.size,
    activeDays: activeDaySet.size,
    activeAgentCount,
    buckets,
    periods,
    sessions,
  };
}

export interface MergedWorkTimeProviderTotals {
  readonly provider: string;
  readonly mainDurationMs: number;
  readonly subagentsDurationMs: number;
  readonly totalDurationMs: number;
  readonly wallDurationMs: number;
  readonly sessionCount: number;
  readonly subagentCount: number;
  readonly share: number;
}

export interface MergedWorkTimePeriod {
  readonly key: string;
  readonly day: string;
  readonly hourStart?: string | undefined;
  readonly mainDurationMs: number;
  readonly subagentsDurationMs: number;
  readonly totalDurationMs: number;
  readonly wallDurationMs: number;
  readonly peakConcurrency: number;
  readonly excludedWaitMs: number;
  readonly sessionCount: number;
  readonly subagentCount: number;
  readonly byProvider: ReadonlyMap<
    string,
    {
      readonly mainDurationMs: number;
      readonly subagentsDurationMs: number;
      readonly totalDurationMs: number;
    }
  >;
}

export interface MergedWorkTimeSession extends OrchestrationV2WorkTimeSessionSummary {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
}

export interface MergedWorkTimeHistory {
  readonly totalDurationMs: number;
  readonly mainDurationMs: number;
  readonly subagentsDurationMs: number;
  readonly wallDurationMs: number;
  readonly peakConcurrency: number;
  readonly excludedWaitMs: number;
  readonly sessionCount: number;
  readonly subagentCount: number;
  readonly activeDays: number;
  readonly activeAgentCount: number;
  readonly providers: ReadonlyArray<MergedWorkTimeProviderTotals>;
  readonly daily: ReadonlyArray<MergedWorkTimePeriod>;
  readonly hourly: ReadonlyArray<MergedWorkTimePeriod>;
  readonly sessions: ReadonlyArray<MergedWorkTimeSession>;
}

export function mergeWorkTimeHistories(
  sources: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly environmentLabel: string;
    readonly history: OrchestrationV2GetWorkTimeHistoryResult;
  }>,
  hiddenProviders: ReadonlySet<string> = new Set(),
): MergedWorkTimeHistory {
  const filtering = hiddenProviders.size > 0;
  const providerTotals = new Map<
    string,
    {
      mainDurationMs: number;
      subagentsDurationMs: number;
      totalDurationMs: number;
      wallDurationMs: number;
      sessionCount: number;
      subagentCount: number;
    }
  >();
  const periodMap = new Map<
    string,
    {
      day: string;
      hourStart: string | undefined;
      mainDurationMs: number;
      subagentsDurationMs: number;
      totalDurationMs: number;
      wallDurationMs: number;
      peakConcurrency: number;
      excludedWaitMs: number;
      sessionCount: number;
      subagentCount: number;
      byProvider: Map<
        string,
        { mainDurationMs: number; subagentsDurationMs: number; totalDurationMs: number }
      >;
    }
  >();
  const sessions: Array<MergedWorkTimeSession> = [];
  const activeDaySet = new Set<string>();

  let totalDurationMs = 0;
  let mainDurationMs = 0;
  let subagentsDurationMs = 0;
  let wallDurationMs = 0;
  let peakConcurrency = 0;
  let excludedWaitMs = 0;
  let sessionCount = 0;
  let subagentCount = 0;
  let activeAgentCount = 0;

  for (const { environmentId, environmentLabel, history } of sources) {
    const isHourly = history.resolution === "hour";
    const visibleBuckets = history.buckets.filter((b) => !hiddenProviders.has(b.provider));
    const visibleSessions = history.sessions.filter((s) => !hiddenProviders.has(s.provider));

    for (const session of visibleSessions) {
      sessions.push({ ...session, environmentId, environmentLabel });
    }

    if (!filtering) {
      totalDurationMs += history.totalDurationMs;
      mainDurationMs += history.mainDurationMs;
      subagentsDurationMs += history.subagentsDurationMs;
      wallDurationMs += history.wallDurationMs;
      peakConcurrency += history.peakConcurrency;
      excludedWaitMs += history.excludedWaitMs;
      sessionCount += history.sessionCount;
      subagentCount += history.subagentCount;
      activeAgentCount += history.activeAgentCount;

      for (const period of history.periods) {
        const key = isHourly ? (period.hourStart ?? period.day) : period.day;
        if (period.totalDurationMs > 0) activeDaySet.add(period.day);
        const existing = periodMap.get(key);
        if (existing) {
          existing.mainDurationMs += period.mainDurationMs;
          existing.subagentsDurationMs += period.subagentsDurationMs;
          existing.totalDurationMs += period.totalDurationMs;
          existing.wallDurationMs += period.wallDurationMs;
          existing.peakConcurrency += period.peakConcurrency;
          existing.excludedWaitMs += period.excludedWaitMs;
          existing.sessionCount += period.sessionCount;
          existing.subagentCount += period.subagentCount;
        } else {
          periodMap.set(key, {
            day: period.day,
            hourStart: isHourly ? period.hourStart : undefined,
            mainDurationMs: period.mainDurationMs,
            subagentsDurationMs: period.subagentsDurationMs,
            totalDurationMs: period.totalDurationMs,
            wallDurationMs: period.wallDurationMs,
            peakConcurrency: period.peakConcurrency,
            excludedWaitMs: period.excludedWaitMs,
            sessionCount: period.sessionCount,
            subagentCount: period.subagentCount,
            byProvider: new Map(),
          });
        }
      }
    } else {
      for (const session of visibleSessions) {
        sessionCount += 1;
        subagentCount += session.subagentCount;
        activeAgentCount += session.activeAgentCount;
        if (session.peakConcurrency > peakConcurrency) peakConcurrency = session.peakConcurrency;
      }
    }

    // Track per-provider session counts from sessions (more accurate than summing across days).
    const providerSessionCounts = new Map<string, { sessions: number; subagents: number }>();
    for (const session of visibleSessions) {
      const counts = providerSessionCounts.get(session.provider);
      if (counts) {
        counts.sessions += 1;
        counts.subagents += session.subagentCount;
      } else {
        providerSessionCounts.set(session.provider, {
          sessions: 1,
          subagents: session.subagentCount,
        });
      }
    }

    for (const bucket of visibleBuckets) {
      if (bucket.totalDurationMs > 0) activeDaySet.add(bucket.day);
      const pEntry = providerTotals.get(bucket.provider);
      if (pEntry) {
        pEntry.mainDurationMs += bucket.mainDurationMs;
        pEntry.subagentsDurationMs += bucket.subagentsDurationMs;
        pEntry.totalDurationMs += bucket.totalDurationMs;
        pEntry.wallDurationMs += bucket.wallDurationMs;
      } else {
        providerTotals.set(bucket.provider, {
          mainDurationMs: bucket.mainDurationMs,
          subagentsDurationMs: bucket.subagentsDurationMs,
          totalDurationMs: bucket.totalDurationMs,
          wallDurationMs: bucket.wallDurationMs,
          sessionCount: 0,
          subagentCount: 0,
        });
      }

      const key = isHourly ? (bucket.hourStart ?? bucket.day) : bucket.day;
      let period = periodMap.get(key);
      if (period === undefined) {
        period = {
          day: bucket.day,
          hourStart: isHourly ? bucket.hourStart : undefined,
          mainDurationMs: 0,
          subagentsDurationMs: 0,
          totalDurationMs: 0,
          wallDurationMs: 0,
          peakConcurrency: 0,
          excludedWaitMs: 0,
          sessionCount: 0,
          subagentCount: 0,
          byProvider: new Map(),
        };
        periodMap.set(key, period);
      }
      if (filtering) {
        period.mainDurationMs += bucket.mainDurationMs;
        period.subagentsDurationMs += bucket.subagentsDurationMs;
        period.totalDurationMs += bucket.totalDurationMs;
        period.wallDurationMs += bucket.wallDurationMs;
        period.excludedWaitMs += bucket.excludedWaitMs;
        period.sessionCount += bucket.sessionCount;
        period.subagentCount += bucket.subagentCount;
        totalDurationMs += bucket.totalDurationMs;
        mainDurationMs += bucket.mainDurationMs;
        subagentsDurationMs += bucket.subagentsDurationMs;
        wallDurationMs += bucket.wallDurationMs;
        excludedWaitMs += bucket.excludedWaitMs;
      }
      const existingProv = period.byProvider.get(bucket.provider);
      if (existingProv) {
        existingProv.mainDurationMs += bucket.mainDurationMs;
        existingProv.subagentsDurationMs += bucket.subagentsDurationMs;
        existingProv.totalDurationMs += bucket.totalDurationMs;
      } else {
        period.byProvider.set(bucket.provider, {
          mainDurationMs: bucket.mainDurationMs,
          subagentsDurationMs: bucket.subagentsDurationMs,
          totalDurationMs: bucket.totalDurationMs,
        });
      }
    }

    for (const [provider, counts] of providerSessionCounts) {
      const pEntry = providerTotals.get(provider);
      if (pEntry) {
        pEntry.sessionCount += counts.sessions;
        pEntry.subagentCount += counts.subagents;
      }
    }
  }

  const providers: Array<MergedWorkTimeProviderTotals> = [...providerTotals.entries()]
    .map(([provider, entry]) => ({
      provider,
      ...entry,
      share: totalDurationMs > 0 ? entry.totalDurationMs / totalDurationMs : 0,
    }))
    .filter((entry) => entry.totalDurationMs > 0)
    .sort((a, b) => b.totalDurationMs - a.totalDurationMs);

  const sortedPeriods: Array<MergedWorkTimePeriod> = [...periodMap.entries()]
    .map(([key, entry]) => ({
      key,
      day: entry.day,
      ...(entry.hourStart === undefined ? {} : { hourStart: entry.hourStart }),
      mainDurationMs: entry.mainDurationMs,
      subagentsDurationMs: entry.subagentsDurationMs,
      totalDurationMs: entry.totalDurationMs,
      wallDurationMs: entry.wallDurationMs,
      peakConcurrency: entry.peakConcurrency,
      excludedWaitMs: entry.excludedWaitMs,
      sessionCount: entry.sessionCount,
      subagentCount: entry.subagentCount,
      byProvider: entry.byProvider,
    }))
    .sort((a, b) => a.key.localeCompare(b.key));

  const isHourly = sources[0]?.history.resolution === "hour";
  sessions.sort(
    (a, b) => b.totalDurationMs - a.totalDurationMs || b.lastActiveAtMs - a.lastActiveAtMs,
  );

  return {
    totalDurationMs,
    mainDurationMs,
    subagentsDurationMs,
    wallDurationMs,
    peakConcurrency,
    excludedWaitMs,
    sessionCount,
    subagentCount,
    activeDays: activeDaySet.size,
    activeAgentCount,
    providers,
    daily: isHourly ? [] : sortedPeriods,
    hourly: isHourly ? sortedPeriods : [],
    sessions,
  };
}
