import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isOrchestrationV2WorkActive,
  isProviderNativeSubagentThread,
  type OrchestrationV2GetThreadWorkSummaryResult,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadWorkAgentEntry,
  type OrchestrationV2ThreadWorkAgentOrigin,
  type OrchestrationV2ThreadWorkAgentStatus,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

export interface WorkTimeInterval {
  readonly startMs: number;
  readonly endMs: number;
}

export interface RawWorkInterval {
  readonly startMs: number;
  readonly endMs: number | null;
}

export interface ThreadWorkRunRecord {
  readonly id: string;
  readonly status: string;
  readonly startedAtMs: number | null;
  readonly completedAtMs: number | null;
  readonly model?: string | null | undefined;
}

export interface ThreadWorkProviderTurnRecord {
  readonly id: string;
  readonly runAttemptId: string | null;
  readonly status: string;
  readonly startedAtMs: number | null;
  readonly completedAtMs: number | null;
  readonly model?: string | null | undefined;
}

export interface ThreadWorkRootNodeRecord {
  readonly id: string;
  readonly runId: string | null;
  readonly status: string;
  readonly startedAtMs: number | null;
  readonly completedAtMs: number | null;
}

export interface ThreadWorkRuntimeRequestRecord {
  readonly status: string;
  readonly blocking: boolean;
  readonly createdAtMs: number;
  readonly resolvedAtMs: number | null;
}

export interface ThreadWorkWorkflowAgentRecord {
  readonly index: number;
  readonly label: string;
  readonly state: "queued" | "running" | "completed" | "failed";
  readonly stopped?: boolean | undefined;
  readonly cached?: boolean | undefined;
  readonly childThreadId?: ThreadId | undefined;
  readonly model?: string | undefined;
  readonly durationMs?: number | undefined;
  readonly startedAtMs?: number | undefined;
  readonly completedAtMs?: number | undefined;
}

export interface ThreadWorkSubagentRecord {
  readonly id: string;
  readonly runId: string | null;
  readonly origin: "provider_native" | "app_owned";
  readonly status: string;
  readonly parked?: boolean | undefined;
  readonly title: string | null;
  readonly prompt: string;
  readonly model: string | null;
  readonly childThreadId: ThreadId | null;
  readonly remoteChild?:
    | {
        readonly environmentId: EnvironmentId;
        readonly threadId: ThreadId;
        readonly label: string;
        readonly title?: string | undefined;
      }
    | undefined;
  readonly workflow?:
    | {
        readonly name?: string | undefined;
        readonly agents: ReadonlyArray<ThreadWorkWorkflowAgentRecord>;
      }
    | undefined;
  readonly startedAtMs: number | null;
  readonly completedAtMs: number | null;
}

export interface ThreadWorkThreadRecord {
  readonly id: ThreadId;
  readonly title: string;
  readonly parentThreadId: ThreadId | null;
  readonly relationshipToParent: string | null;
  readonly sideChat: boolean;
  readonly isProviderNativeSubagent: boolean;
  readonly model: string | null;
  readonly runs: ReadonlyArray<ThreadWorkRunRecord>;
  readonly providerTurns: ReadonlyArray<ThreadWorkProviderTurnRecord>;
  readonly rootNodes: ReadonlyArray<ThreadWorkRootNodeRecord>;
  readonly runtimeRequests: ReadonlyArray<ThreadWorkRuntimeRequestRecord>;
  readonly subagents: ReadonlyArray<ThreadWorkSubagentRecord>;
}

const ACTIVE_RUN_STATUSES = new Set(["preparing", "starting", "running", "waiting"]);
const ACTIVE_TURN_STATUSES = new Set(["pending", "running"]);
const ACTIVE_NODE_STATUSES = new Set(["pending", "running", "waiting"]);
const TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled", "interrupted", "error"]);

function clampNonNegativeInt(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value);
}

export function mergeWorkIntervals(
  intervals: ReadonlyArray<WorkTimeInterval>,
): Array<WorkTimeInterval> {
  const valid = intervals.filter(
    (interval) =>
      Number.isFinite(interval.startMs) &&
      Number.isFinite(interval.endMs) &&
      interval.endMs > interval.startMs,
  );
  if (valid.length <= 1) return [...valid];
  const sorted = [...valid].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const merged: Array<WorkTimeInterval> = [sorted[0]!];
  for (let index = 1; index < sorted.length; index += 1) {
    const next = sorted[index]!;
    const last = merged[merged.length - 1]!;
    if (next.startMs <= last.endMs) {
      if (next.endMs > last.endMs) {
        merged[merged.length - 1] = { startMs: last.startMs, endMs: next.endMs };
      }
    } else {
      merged.push(next);
    }
  }
  return merged;
}

export function sumWorkIntervals(intervals: ReadonlyArray<WorkTimeInterval>): number {
  let total = 0;
  for (const interval of intervals) {
    if (interval.endMs > interval.startMs) {
      total += interval.endMs - interval.startMs;
    }
  }
  return total;
}

export function computePeakConcurrency(intervals: ReadonlyArray<WorkTimeInterval>): number {
  const events: Array<{ readonly at: number; readonly delta: 1 | -1 }> = [];
  for (const interval of intervals) {
    if (!Number.isFinite(interval.startMs) || !Number.isFinite(interval.endMs)) continue;
    if (interval.endMs <= interval.startMs) continue;
    events.push({ at: interval.startMs, delta: 1 });
    events.push({ at: interval.endMs, delta: -1 });
  }
  if (events.length === 0) return 0;
  // End events (-1) sort before start events (+1) at equal timestamps so back-to-back runs stay 1.
  events.sort((a, b) => a.at - b.at || a.delta - b.delta);
  let active = 0;
  let peak = 0;
  for (const event of events) {
    active += event.delta;
    if (active > peak) peak = active;
  }
  return peak;
}

function normalizeAgentStatus(
  status: string | null | undefined,
  options?: {
    readonly parked?: boolean | undefined;
    readonly waitingForUser?: boolean | undefined;
  },
): OrchestrationV2ThreadWorkAgentStatus {
  if (options?.waitingForUser === true) return "waiting";
  if (options?.parked === true && status === "idle") return "waiting";
  switch (status) {
    case "preparing":
    case "starting":
    case "running":
    case "in_progress":
      return "running";
    case "waiting":
    case "queued":
    case "pending":
      return "waiting";
    case "completed":
      return "completed";
    case "failed":
    case "error":
      return "failed";
    case "cancelled":
      return "cancelled";
    case "interrupted":
      return "interrupted";
    default:
      return "idle";
  }
}

function fallbackTitleFromPrompt(prompt: string): string {
  const trimmed = prompt.trim().replace(/\s+/g, " ");
  if (trimmed.length <= 64) return trimmed;
  return `${trimmed.slice(0, 61)}...`;
}

function resolveDisplayTitle(
  title: string | null | undefined,
  prompt: string | null | undefined,
  fallback: string,
): string {
  const cleanTitle = title?.trim();
  if (cleanTitle) return cleanTitle;
  const cleanPrompt = prompt ? fallbackTitleFromPrompt(prompt) : "";
  return cleanPrompt || fallback;
}

interface ExtractedWork {
  readonly intervals: Array<WorkTimeInterval>;
  readonly durationMs: number;
  readonly activeCount: number;
  readonly turnCount: number;
  readonly excludedWaitMs: number;
  readonly waitingForUser: boolean;
  readonly status: OrchestrationV2ThreadWorkAgentStatus;
}

export function subtractBlockingWaits(
  rawIntervals: ReadonlyArray<RawWorkInterval>,
  requests: ReadonlyArray<ThreadWorkRuntimeRequestRecord>,
  nowMs: number,
): {
  readonly intervals: Array<WorkTimeInterval>;
  readonly durationMs: number;
  readonly activeCount: number;
  readonly excludedWaitMs: number;
  readonly waitingForUser: boolean;
} {
  const blockingRequests = requests.filter((request) => request.blocking);
  const effective: Array<WorkTimeInterval> = [];
  let activeCount = 0;
  let excludedWaitMs = 0;
  let waitingForUser = false;

  for (const raw of rawIntervals) {
    if (!Number.isFinite(raw.startMs)) continue;
    const isOpen = raw.endMs === null;
    const rawEnd = isOpen ? Math.max(raw.startMs, nowMs) : raw.endMs;
    if (!Number.isFinite(rawEnd)) continue;
    if (!isOpen && rawEnd <= raw.startMs) continue;

    const clippedPauses: Array<WorkTimeInterval> = [];
    let intervalWaitingForUser = false;

    for (const request of blockingRequests) {
      if (!Number.isFinite(request.createdAtMs)) continue;
      if (request.createdAtMs > rawEnd) continue;
      if (request.status === "pending" && isOpen) {
        intervalWaitingForUser = true;
        const pauseStart = Math.max(raw.startMs, request.createdAtMs);
        if (rawEnd >= pauseStart) {
          clippedPauses.push({ startMs: pauseStart, endMs: rawEnd });
        }
        continue;
      }
      if (request.resolvedAtMs === null || !Number.isFinite(request.resolvedAtMs)) continue;
      if (request.resolvedAtMs <= raw.startMs) continue;
      const pauseStart = Math.max(raw.startMs, request.createdAtMs);
      const pauseEnd = Math.min(rawEnd, request.resolvedAtMs);
      if (pauseEnd > pauseStart) {
        clippedPauses.push({ startMs: pauseStart, endMs: pauseEnd });
      }
    }

    if (intervalWaitingForUser) {
      waitingForUser = true;
    } else if (isOpen) {
      activeCount += 1;
    }

    const pauses = mergeWorkIntervals(clippedPauses);
    excludedWaitMs += sumWorkIntervals(pauses);

    let cursor = raw.startMs;
    for (const pause of pauses) {
      if (pause.startMs > cursor) {
        effective.push({ startMs: cursor, endMs: pause.startMs });
      }
      if (pause.endMs > cursor) {
        cursor = pause.endMs;
      }
    }
    if (rawEnd > cursor) {
      effective.push({ startMs: cursor, endMs: rawEnd });
    }
  }

  // Merge within a single agent so overlapping recovery/retry attempts never double-count.
  const merged = mergeWorkIntervals(effective);
  return {
    intervals: merged,
    durationMs: clampNonNegativeInt(sumWorkIntervals(merged)),
    activeCount,
    excludedWaitMs: clampNonNegativeInt(excludedWaitMs),
    waitingForUser,
  };
}

function extractThreadOwnWork(thread: ThreadWorkThreadRecord, nowMs: number): ExtractedWork {
  const rawIntervals: Array<RawWorkInterval> = [];
  let turnCount = 0;
  let latestStatusRaw: string | null = null;

  const eligibleRuns = thread.runs.filter((run) => run.status !== "rolled_back");
  for (const run of eligibleRuns) {
    latestStatusRaw = run.status;
    if (run.startedAtMs === null) continue;
    const isActive = ACTIVE_RUN_STATUSES.has(run.status);
    if (!isActive && run.completedAtMs === null) continue;
    rawIntervals.push({ startMs: run.startedAtMs, endMs: isActive ? null : run.completedAtMs });
    turnCount += 1;
  }

  if (thread.isProviderNativeSubagent || eligibleRuns.length === 0) {
    const runlessTurns = thread.providerTurns.filter(
      (turn) => turn.runAttemptId === null && turn.startedAtMs !== null,
    );
    if (runlessTurns.length > 0) {
      for (const turn of runlessTurns) {
        latestStatusRaw = turn.status;
        const isActive = ACTIVE_TURN_STATUSES.has(turn.status);
        if (!isActive && turn.completedAtMs === null) continue;
        rawIntervals.push({
          startMs: turn.startedAtMs!,
          endMs: isActive ? null : turn.completedAtMs,
        });
        turnCount += 1;
      }
    } else {
      const runlessNodes = thread.rootNodes.filter(
        (node) => node.runId === null && node.startedAtMs !== null,
      );
      for (const node of runlessNodes) {
        latestStatusRaw = node.status;
        const isActive = ACTIVE_NODE_STATUSES.has(node.status);
        if (!isActive && node.completedAtMs === null) continue;
        rawIntervals.push({
          startMs: node.startedAtMs!,
          endMs: isActive ? null : node.completedAtMs,
        });
        turnCount += 1;
      }
    }
  }

  const subtracted = subtractBlockingWaits(rawIntervals, thread.runtimeRequests, nowMs);
  const cappedActive = subtracted.activeCount > 0 ? 1 : 0;
  return {
    intervals: subtracted.intervals,
    durationMs: subtracted.durationMs,
    activeCount: cappedActive,
    turnCount,
    excludedWaitMs: subtracted.excludedWaitMs,
    waitingForUser: subtracted.waitingForUser,
    status: normalizeAgentStatus(latestStatusRaw, {
      waitingForUser: subtracted.waitingForUser,
    }),
  };
}

function extractSubagentRowsWork(
  rows: ReadonlyArray<ThreadWorkSubagentRecord>,
  nowMs: number,
): ExtractedWork {
  const rawIntervals: Array<RawWorkInterval> = [];
  let turnCount = 0;
  let hasActive = false;
  let hasParked = false;
  let latestStatus: string | null = null;

  for (const row of rows) {
    latestStatus = row.status;
    if (row.parked === true && row.status === "idle") hasParked = true;
    const isActive = isOrchestrationV2WorkActive(row.status as never);
    if (isActive) hasActive = true;
    if (row.startedAtMs === null) continue;
    if (!isActive && row.completedAtMs === null) continue;
    rawIntervals.push({ startMs: row.startedAtMs, endMs: isActive ? null : row.completedAtMs });
    turnCount += 1;
  }

  const subtracted = subtractBlockingWaits(rawIntervals, [], nowMs);
  const status = hasActive ? "running" : normalizeAgentStatus(latestStatus, { parked: hasParked });
  return {
    intervals: subtracted.intervals,
    durationMs: subtracted.durationMs,
    activeCount: subtracted.activeCount > 0 ? 1 : 0,
    turnCount,
    excludedWaitMs: 0,
    waitingForUser: false,
    status,
  };
}

function extractWorkflowAgentWork(
  agent: ThreadWorkWorkflowAgentRecord,
  coordinator: ThreadWorkSubagentRecord,
  nowMs: number,
): ExtractedWork {
  const coordinatorTerminal = TERMINAL_STATUSES.has(coordinator.status);
  const effectiveState =
    (agent.state === "queued" || agent.state === "running") && coordinatorTerminal
      ? coordinator.status
      : agent.stopped === true
        ? "cancelled"
        : agent.state;
  const isActive = effectiveState === "running";
  const rawIntervals: Array<RawWorkInterval> = [];

  if (agent.startedAtMs !== undefined) {
    if (isActive) {
      rawIntervals.push({ startMs: agent.startedAtMs, endMs: null });
    } else if (agent.completedAtMs !== undefined) {
      rawIntervals.push({ startMs: agent.startedAtMs, endMs: agent.completedAtMs });
    } else if (agent.durationMs !== undefined && agent.durationMs > 0) {
      rawIntervals.push({
        startMs: agent.startedAtMs,
        endMs: agent.startedAtMs + agent.durationMs,
      });
    } else if (
      coordinator.completedAtMs !== null &&
      coordinator.completedAtMs >= agent.startedAtMs
    ) {
      rawIntervals.push({ startMs: agent.startedAtMs, endMs: coordinator.completedAtMs });
    }
  } else if (agent.durationMs !== undefined && agent.durationMs > 0) {
    const startMs = coordinator.startedAtMs ?? Math.max(0, nowMs - agent.durationMs);
    rawIntervals.push({ startMs, endMs: startMs + agent.durationMs });
  }

  const subtracted = subtractBlockingWaits(rawIntervals, [], nowMs);
  return {
    intervals: subtracted.intervals,
    durationMs: subtracted.durationMs,
    activeCount: subtracted.activeCount > 0 ? 1 : 0,
    turnCount: rawIntervals.length,
    excludedWaitMs: 0,
    waitingForUser: false,
    status: normalizeAgentStatus(effectiveState),
  };
}

function compareSubagentEntries(
  left: OrchestrationV2ThreadWorkAgentEntry,
  right: OrchestrationV2ThreadWorkAgentEntry,
): number {
  const leftActive = left.activeCount > 0 ? 1 : 0;
  const rightActive = right.activeCount > 0 ? 1 : 0;
  if (leftActive !== rightActive) return rightActive - leftActive;
  const leftWaiting = left.status === "waiting" ? 1 : 0;
  const rightWaiting = right.status === "waiting" ? 1 : 0;
  if (leftWaiting !== rightWaiting) return rightWaiting - leftWaiting;
  if (left.durationMs !== right.durationMs) return right.durationMs - left.durationMs;
  if (left.depth !== right.depth) return left.depth - right.depth;
  return left.title.localeCompare(right.title);
}

export function computeThreadWorkSummary(input: {
  readonly rootThreadId: ThreadId;
  readonly threads: ReadonlyArray<ThreadWorkThreadRecord>;
  readonly nowMs: number;
}): OrchestrationV2GetThreadWorkSummaryResult {
  const nowMs = clampNonNegativeInt(input.nowMs);
  const threadsById = new Map<ThreadId, ThreadWorkThreadRecord>();
  const childThreadsByParent = new Map<ThreadId, Array<ThreadWorkThreadRecord>>();

  for (const thread of input.threads) {
    threadsById.set(thread.id, thread);
    if (
      thread.parentThreadId !== null &&
      thread.parentThreadId !== thread.id &&
      thread.relationshipToParent === "subagent" &&
      !thread.sideChat
    ) {
      const siblings = childThreadsByParent.get(thread.parentThreadId);
      if (siblings) siblings.push(thread);
      else childThreadsByParent.set(thread.parentThreadId, [thread]);
    }
  }

  const rootThread = threadsById.get(input.rootThreadId);
  if (rootThread === undefined) {
    return {
      threadId: input.rootThreadId,
      computedAtMs: nowMs,
      totalDurationMs: 0,
      mainDurationMs: 0,
      subagentsDurationMs: 0,
      wallDurationMs: 0,
      excludedWaitMs: 0,
      mainTurnCount: 0,
      mainActiveCount: 0,
      mainWaitingForUser: false,
      subagentCount: 0,
      activeSubagentCount: 0,
      failedSubagentCount: 0,
      activeAgentCount: 0,
      peakConcurrency: 0,
      agents: [],
    };
  }

  const allEffectiveIntervals: Array<WorkTimeInterval> = [];
  const mainWork = extractThreadOwnWork(rootThread, nowMs);
  allEffectiveIntervals.push(...mainWork.intervals);

  const mainEntry: OrchestrationV2ThreadWorkAgentEntry = {
    id: `main:${rootThread.id}`,
    title: resolveDisplayTitle(rootThread.title, null, "Main agent"),
    origin: "main",
    status: mainWork.status,
    depth: 0,
    durationMs: mainWork.durationMs,
    activeCount: mainWork.activeCount,
    turnCount: mainWork.turnCount,
    excludedWaitMs: mainWork.excludedWaitMs,
    threadId: rootThread.id,
    model: rootThread.model,
  };

  const visitedThreadIds = new Set<ThreadId>([rootThread.id]);
  const subagentEntries: Array<OrchestrationV2ThreadWorkAgentEntry> = [];

  const visitChildren = (parentThread: ThreadWorkThreadRecord, depth: number): void => {
    const rolledBackRunIds = new Set(
      parentThread.runs.filter((run) => run.status === "rolled_back").map((run) => run.id),
    );
    const eligibleSubagents = parentThread.subagents.filter(
      (subagent) => subagent.runId === null || !rolledBackRunIds.has(subagent.runId),
    );

    const localByChildThread = new Map<ThreadId, Array<ThreadWorkSubagentRecord>>();
    const remoteByKey = new Map<string, Array<ThreadWorkSubagentRecord>>();
    const threadlessNative: Array<ThreadWorkSubagentRecord> = [];

    for (const subagent of eligibleSubagents) {
      if (subagent.workflow !== undefined) {
        if (subagent.childThreadId !== null) {
          visitedThreadIds.add(subagent.childThreadId);
        }
        const workflowAgents = subagent.workflow.agents;
        if (workflowAgents.length > 0) {
          for (const wfAgent of workflowAgents) {
            if (wfAgent.cached === true) continue;
            const childThread =
              wfAgent.childThreadId !== undefined
                ? threadsById.get(wfAgent.childThreadId)
                : undefined;
            if (wfAgent.childThreadId !== undefined) {
              if (visitedThreadIds.has(wfAgent.childThreadId)) continue;
              visitedThreadIds.add(wfAgent.childThreadId);
            }
            const childOwn =
              childThread !== undefined ? extractThreadOwnWork(childThread, nowMs) : null;
            const work =
              childOwn !== null && childOwn.turnCount > 0
                ? childOwn
                : extractWorkflowAgentWork(wfAgent, subagent, nowMs);
            if (work.durationMs === 0 && work.activeCount === 0 && work.turnCount === 0) continue;
            allEffectiveIntervals.push(...work.intervals);
            subagentEntries.push({
              id: `workflow:${subagent.id}:${wfAgent.index}`,
              title: resolveDisplayTitle(wfAgent.label, null, "Workflow agent"),
              origin: "workflow",
              status: work.status,
              depth,
              durationMs: work.durationMs,
              activeCount: work.activeCount,
              turnCount: Math.max(1, work.turnCount),
              excludedWaitMs: work.excludedWaitMs,
              threadId: childThread?.id ?? wfAgent.childThreadId ?? null,
              model: wfAgent.model ?? childThread?.model ?? subagent.model,
            });
            if (childThread !== undefined) {
              visitChildren(childThread, depth + 1);
            }
          }
        } else {
          const work = extractSubagentRowsWork([subagent], nowMs);
          if (work.durationMs > 0 || work.activeCount > 0) {
            allEffectiveIntervals.push(...work.intervals);
            subagentEntries.push({
              id: `workflow:${subagent.id}`,
              title: resolveDisplayTitle(
                subagent.workflow.name ?? subagent.title,
                subagent.prompt,
                "Workflow",
              ),
              origin: "workflow",
              status: work.status,
              depth,
              durationMs: work.durationMs,
              activeCount: work.activeCount,
              turnCount: Math.max(1, work.turnCount),
              excludedWaitMs: work.excludedWaitMs,
              threadId: subagent.childThreadId,
              model: subagent.model,
            });
          }
        }
        continue;
      }

      if (subagent.childThreadId !== null) {
        const list = localByChildThread.get(subagent.childThreadId);
        if (list) list.push(subagent);
        else localByChildThread.set(subagent.childThreadId, [subagent]);
        continue;
      }

      if (subagent.remoteChild !== undefined) {
        const key = `${subagent.remoteChild.environmentId}:${subagent.remoteChild.threadId}`;
        const list = remoteByKey.get(key);
        if (list) list.push(subagent);
        else remoteByKey.set(key, [subagent]);
        continue;
      }

      threadlessNative.push(subagent);
    }

    for (const [childThreadId, rows] of localByChildThread) {
      if (visitedThreadIds.has(childThreadId)) continue;
      visitedThreadIds.add(childThreadId);
      const childThread = threadsById.get(childThreadId);
      const latestRow = rows[rows.length - 1]!;
      const childOwn = childThread !== undefined ? extractThreadOwnWork(childThread, nowMs) : null;
      const work =
        childOwn !== null && childOwn.turnCount > 0
          ? childOwn
          : extractSubagentRowsWork(rows, nowMs);
      const origin: OrchestrationV2ThreadWorkAgentOrigin = rows.some(
        (row) => row.origin === "app_owned",
      )
        ? "delegated"
        : "native";
      allEffectiveIntervals.push(...work.intervals);
      subagentEntries.push({
        id: `thread:${childThreadId}`,
        title: resolveDisplayTitle(
          childThread?.title ?? latestRow.title,
          latestRow.prompt,
          "Subagent",
        ),
        origin,
        status: work.status,
        depth,
        durationMs: work.durationMs,
        activeCount: work.activeCount,
        turnCount: work.turnCount,
        excludedWaitMs: work.excludedWaitMs,
        threadId: childThreadId,
        model: childThread?.model ?? latestRow.model,
      });
      if (childThread !== undefined) {
        visitChildren(childThread, depth + 1);
      }
    }

    for (const [remoteKey, rows] of remoteByKey) {
      const latestRow = rows[rows.length - 1]!;
      const remote = latestRow.remoteChild!;
      const work = extractSubagentRowsWork(rows, nowMs);
      allEffectiveIntervals.push(...work.intervals);
      subagentEntries.push({
        id: `remote:${remoteKey}`,
        title: resolveDisplayTitle(
          remote.title ?? latestRow.title,
          latestRow.prompt,
          "Remote agent",
        ),
        origin: "remote",
        status: work.status,
        depth,
        durationMs: work.durationMs,
        activeCount: work.activeCount,
        turnCount: work.turnCount,
        excludedWaitMs: work.excludedWaitMs,
        threadId: null,
        model: latestRow.model,
        remoteEnvironmentId: remote.environmentId,
        remoteEnvironmentLabel: remote.label,
        remoteThreadId: remote.threadId,
      });
    }

    for (const row of threadlessNative) {
      const work = extractSubagentRowsWork([row], nowMs);
      allEffectiveIntervals.push(...work.intervals);
      subagentEntries.push({
        id: `subagent:${row.id}`,
        title: resolveDisplayTitle(row.title, row.prompt, "Subagent"),
        origin: "native",
        status: work.status,
        depth,
        durationMs: work.durationMs,
        activeCount: work.activeCount,
        turnCount: work.turnCount,
        excludedWaitMs: work.excludedWaitMs,
        threadId: null,
        model: row.model,
      });
    }

    for (const childThread of childThreadsByParent.get(parentThread.id) ?? []) {
      if (visitedThreadIds.has(childThread.id)) continue;
      visitedThreadIds.add(childThread.id);
      const work = extractThreadOwnWork(childThread, nowMs);
      if (work.durationMs === 0 && work.activeCount === 0 && work.turnCount === 0) {
        visitChildren(childThread, depth + 1);
        continue;
      }
      allEffectiveIntervals.push(...work.intervals);
      subagentEntries.push({
        id: `thread:${childThread.id}`,
        title: resolveDisplayTitle(childThread.title, null, "Subagent"),
        origin: childThread.isProviderNativeSubagent ? "native" : "delegated",
        status: work.status,
        depth,
        durationMs: work.durationMs,
        activeCount: work.activeCount,
        turnCount: work.turnCount,
        excludedWaitMs: work.excludedWaitMs,
        threadId: childThread.id,
        model: childThread.model,
      });
      visitChildren(childThread, depth + 1);
    }
  };

  visitChildren(rootThread, 1);

  subagentEntries.sort(compareSubagentEntries);

  let subagentsDurationMs = 0;
  let activeSubagentCount = 0;
  let failedSubagentCount = 0;
  let excludedWaitMs = mainEntry.excludedWaitMs;
  for (const entry of subagentEntries) {
    subagentsDurationMs += entry.durationMs;
    activeSubagentCount += entry.activeCount;
    if (entry.status === "failed") failedSubagentCount += 1;
    excludedWaitMs += entry.excludedWaitMs;
  }

  const totalDurationMs = mainEntry.durationMs + subagentsDurationMs;
  const wallDurationMs = clampNonNegativeInt(
    sumWorkIntervals(mergeWorkIntervals(allEffectiveIntervals)),
  );
  const peakConcurrency = computePeakConcurrency(allEffectiveIntervals);
  const activeAgentCount = mainEntry.activeCount + activeSubagentCount;

  return {
    threadId: rootThread.id,
    computedAtMs: nowMs,
    totalDurationMs: clampNonNegativeInt(totalDurationMs),
    mainDurationMs: mainEntry.durationMs,
    subagentsDurationMs: clampNonNegativeInt(subagentsDurationMs),
    wallDurationMs,
    excludedWaitMs: clampNonNegativeInt(excludedWaitMs),
    mainTurnCount: mainEntry.turnCount,
    mainActiveCount: mainEntry.activeCount,
    mainWaitingForUser: mainWork.waitingForUser,
    subagentCount: subagentEntries.length,
    activeSubagentCount,
    failedSubagentCount,
    activeAgentCount,
    peakConcurrency,
    agents: [mainEntry, ...subagentEntries],
  };
}

function dateTimeToMs(value: DateTime.Utc | null | undefined): number | null {
  return value == null ? null : DateTime.toEpochMillis(value);
}

/** Local fallback computed from the open thread's projection while the server summary loads or on older servers. */
export function computeFallbackWorkSummaryFromProjection(
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "runs" | "providerTurns" | "nodes" | "runtimeRequests" | "subagents"
  > & {
    readonly thread: Pick<
      OrchestrationV2ThreadProjection["thread"],
      "id" | "title" | "lineage" | "creationSource" | "modelSelection"
    >;
  },
  nowMs: number,
): OrchestrationV2GetThreadWorkSummaryResult {
  const rootRecord: ThreadWorkThreadRecord = {
    id: projection.thread.id,
    title: projection.thread.title,
    parentThreadId: projection.thread.lineage.parentThreadId,
    relationshipToParent: projection.thread.lineage.relationshipToParent,
    sideChat: projection.thread.lineage.sideChat === true,
    isProviderNativeSubagent: isProviderNativeSubagentThread(projection.thread),
    model: projection.thread.modelSelection.model,
    runs: projection.runs.map((run) => ({
      id: run.id,
      status: run.status,
      startedAtMs: dateTimeToMs(run.startedAt),
      completedAtMs: dateTimeToMs(run.completedAt),
      model: run.modelSelection.model,
    })),
    providerTurns: projection.providerTurns.map((turn) => ({
      id: turn.id,
      runAttemptId: turn.runAttemptId,
      status: turn.status,
      startedAtMs: dateTimeToMs(turn.startedAt),
      completedAtMs: dateTimeToMs(turn.completedAt),
      model: turn.model ?? null,
    })),
    rootNodes: projection.nodes
      .filter((node) => node.kind === "root_turn")
      .map((node) => ({
        id: node.id,
        runId: node.runId,
        status: node.status,
        startedAtMs: dateTimeToMs(node.startedAt),
        completedAtMs: dateTimeToMs(node.completedAt),
      })),
    runtimeRequests: projection.runtimeRequests.map((request) => ({
      status: request.status,
      blocking: request.responseCapability.type !== "message",
      createdAtMs: DateTime.toEpochMillis(request.createdAt),
      resolvedAtMs: dateTimeToMs(request.resolvedAt),
    })),
    subagents: projection.subagents.map((subagent) => ({
      id: subagent.id,
      runId: subagent.runId,
      origin: subagent.origin,
      status: subagent.status,
      parked: subagent.parked,
      title: subagent.title,
      prompt: subagent.prompt,
      model: subagent.executedModel ?? subagent.modelSelection?.model ?? subagent.model,
      childThreadId: subagent.childThreadId,
      ...(subagent.remoteChild === undefined
        ? {}
        : {
            remoteChild: {
              environmentId: subagent.remoteChild.environmentId,
              threadId: subagent.remoteChild.threadId,
              label: subagent.remoteChild.label,
              title: subagent.remoteChild.title,
            },
          }),
      ...(subagent.workflow === undefined
        ? {}
        : {
            workflow: {
              name: subagent.workflow.name,
              agents: subagent.workflow.agents.map((agent) => ({
                index: agent.index,
                label: agent.label,
                state: agent.state,
                stopped: agent.stopped,
                cached: agent.cached,
                childThreadId: agent.childThreadId,
                model: agent.model,
                durationMs: agent.durationMs,
                startedAtMs: agent.startedAt,
                completedAtMs: agent.completedAt,
              })),
            },
          }),
      startedAtMs: dateTimeToMs(subagent.startedAt),
      completedAtMs: dateTimeToMs(subagent.completedAt),
    })),
  };

  return computeThreadWorkSummary({
    rootThreadId: projection.thread.id,
    threads: [rootRecord],
    nowMs,
  });
}

export interface LiveThreadWorkSnapshot {
  readonly totalDurationMs: number;
  readonly mainDurationMs: number;
  readonly subagentsDurationMs: number;
  readonly wallDurationMs: number;
  readonly parallelism: number;
  readonly mainShare: number;
  readonly subagentsShare: number;
}

export function projectLiveThreadWorkSummary(
  summary: Pick<
    OrchestrationV2GetThreadWorkSummaryResult,
    | "totalDurationMs"
    | "mainDurationMs"
    | "subagentsDurationMs"
    | "wallDurationMs"
    | "mainActiveCount"
    | "activeSubagentCount"
    | "activeAgentCount"
  >,
  anchoredAtMs: number,
  nowMs: number,
): LiveThreadWorkSnapshot {
  const deltaMs = summary.activeAgentCount > 0 ? Math.max(0, nowMs - anchoredAtMs) : 0;
  const mainDurationMs = summary.mainDurationMs + summary.mainActiveCount * deltaMs;
  const subagentsDurationMs = summary.subagentsDurationMs + summary.activeSubagentCount * deltaMs;
  const totalDurationMs = summary.totalDurationMs + summary.activeAgentCount * deltaMs;
  const wallDurationMs = summary.wallDurationMs + (summary.activeAgentCount > 0 ? deltaMs : 0);
  const parallelism = wallDurationMs > 0 ? totalDurationMs / wallDurationMs : 1;
  const mainShare = totalDurationMs > 0 ? mainDurationMs / totalDurationMs : 1;
  const subagentsShare = totalDurationMs > 0 ? subagentsDurationMs / totalDurationMs : 0;
  return {
    totalDurationMs,
    mainDurationMs,
    subagentsDurationMs,
    wallDurationMs,
    parallelism,
    mainShare,
    subagentsShare,
  };
}

export function projectLiveAgentDurationMs(
  agent: Pick<OrchestrationV2ThreadWorkAgentEntry, "durationMs" | "activeCount">,
  anchoredAtMs: number,
  nowMs: number,
): number {
  if (agent.activeCount <= 0) return agent.durationMs;
  return agent.durationMs + agent.activeCount * Math.max(0, nowMs - anchoredAtMs);
}
