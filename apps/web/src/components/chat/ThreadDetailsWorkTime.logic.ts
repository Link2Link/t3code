import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2GetThreadWorkSummaryResult,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadShell,
  OrchestrationV2ThreadWorkAgentEntry,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { msg } from "gt-react";
import type { MessageResolver } from "~/i18n/messages";

export function formatWorkDuration(durationMs: number, resolve: MessageResolver): string {
  if (!Number.isFinite(durationMs) || durationMs <= 0) {
    return resolve(msg({ context: "elapsed time, seconds" })`${{ seconds: 0 }}s`);
  }
  if (durationMs < 1_000) {
    return resolve(msg({ context: "elapsed time under one second" })`<1s`);
  }
  const totalSeconds = Math.floor(durationMs / 1_000);
  if (totalSeconds < 60) {
    return resolve(msg({ context: "elapsed time, seconds" })`${{ seconds: totalSeconds }}s`);
  }
  const totalMinutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (totalMinutes < 60) {
    return resolve(
      msg({
        context: "elapsed time, minutes and seconds",
      })`${{ minutes: totalMinutes }}m ${{ seconds: String(seconds).padStart(2, "0") }}s`,
    );
  }
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return resolve(
    msg({
      context: "elapsed time, hours and minutes",
    })`${{ hours }}h ${{ minutes: String(minutes).padStart(2, "0") }}m`,
  );
}

export function formatParallelismRatio(ratio: number): string {
  const clamped = Number.isFinite(ratio) && ratio > 0 ? Math.max(1, ratio) : 1;
  return `${clamped.toFixed(1)}×`;
}

export function splitSharePercents(
  mainDurationMs: number,
  subagentsDurationMs: number,
): { readonly mainPercent: number; readonly subagentsPercent: number } {
  const main = Math.max(0, mainDurationMs);
  const sub = Math.max(0, subagentsDurationMs);
  const total = main + sub;
  if (total <= 0) return { mainPercent: 100, subagentsPercent: 0 };
  if (main === 0) return { mainPercent: 0, subagentsPercent: 100 };
  if (sub === 0) return { mainPercent: 100, subagentsPercent: 0 };
  const mainPercent = Math.min(99, Math.max(1, Math.round((main / total) * 100)));
  return { mainPercent, subagentsPercent: 100 - mainPercent };
}

export function computeAgentSharePercent(agentDurationMs: number, totalDurationMs: number): number {
  if (totalDurationMs <= 0 || agentDurationMs <= 0) return 0;
  return Math.min(100, Math.round((agentDurationMs / totalDurationMs) * 100));
}

export function rankWorkAgentsForBreakdown(
  agents: ReadonlyArray<OrchestrationV2ThreadWorkAgentEntry>,
): ReadonlyArray<OrchestrationV2ThreadWorkAgentEntry> {
  return [...agents].sort((left, right) => {
    const leftActive = left.activeCount > 0 ? 1 : 0;
    const rightActive = right.activeCount > 0 ? 1 : 0;
    if (leftActive !== rightActive) return rightActive - leftActive;
    if (left.durationMs !== right.durationMs) return right.durationMs - left.durationMs;
    if (left.origin === "main" && right.origin !== "main") return -1;
    if (right.origin === "main" && left.origin !== "main") return 1;
    return left.title.localeCompare(right.title);
  });
}

function formatDateMs(value: DateTime.Utc | null | undefined): string {
  return value == null ? "" : String(DateTime.toEpochMillis(value));
}

/**
 * Changes only on lifecycle transitions (run/subagent/request/child-shell state changes), never on
 * streaming text deltas, so the work summary RPC refreshes promptly without polling.
 */
export function buildThreadWorkRefreshSignature(
  threadId: ThreadId,
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "runs" | "runtimeRequests" | "subagents"
  > | null,
  relationshipShells: ReadonlyArray<OrchestrationV2ThreadShell>,
): string {
  const parts: Array<string> = [threadId];

  if (projection !== null) {
    parts.push(`r:${projection.runs.length}`);
    for (const run of projection.runs) {
      parts.push(
        `${run.id}:${run.status}:${formatDateMs(run.startedAt)}:${formatDateMs(run.completedAt)}`,
      );
    }
    parts.push(`q:${projection.runtimeRequests.length}`);
    for (const request of projection.runtimeRequests) {
      parts.push(`${request.id}:${request.status}:${formatDateMs(request.resolvedAt)}`);
    }
    parts.push(`s:${projection.subagents.length}`);
    for (const subagent of projection.subagents) {
      const wfSig = subagent.workflow
        ? subagent.workflow.agents
            .map(
              (agent) =>
                `${agent.index}:${agent.state}:${agent.completedAt ?? ""}:${agent.durationMs ?? ""}`,
            )
            .join(",")
        : "";
      parts.push(
        `${subagent.id}:${subagent.status}:${subagent.parked ? "1" : "0"}:${formatDateMs(subagent.startedAt)}:${formatDateMs(subagent.completedAt)}:${wfSig}`,
      );
    }
  }

  const subagentShells = relationshipShells.filter(
    (shell) =>
      shell.id !== threadId &&
      shell.lineage.relationshipToParent === "subagent" &&
      shell.lineage.sideChat !== true,
  );
  parts.push(`c:${subagentShells.length}`);
  for (const shell of subagentShells) {
    parts.push(
      `${shell.id}:${shell.status}:${shell.activityRunStatus ?? ""}:${formatDateMs(shell.activityRunStartedAt)}:${formatDateMs(shell.latestRunCompletedAt)}`,
    );
  }

  return parts.join("|");
}

export function hasRecordedAgentWork(
  summary: Pick<
    OrchestrationV2GetThreadWorkSummaryResult,
    | "totalDurationMs"
    | "activeAgentCount"
    | "mainTurnCount"
    | "subagentCount"
    | "mainWaitingForUser"
  > | null,
): boolean {
  if (summary === null) return false;
  return (
    summary.totalDurationMs > 0 ||
    summary.activeAgentCount > 0 ||
    summary.mainTurnCount > 0 ||
    summary.subagentCount > 0 ||
    summary.mainWaitingForUser
  );
}
