import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { SideThreadOpenIntent } from "@t3tools/client-runtime/side-thread";
import { formatSubagentDisplayTitle } from "@t3tools/client-runtime/state/subagent-display";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  OrchestrationV2GetThreadWorkSummaryResult,
  OrchestrationV2ThreadWorkAgentEntry,
  OrchestrationV2ThreadWorkAgentOrigin,
} from "@t3tools/contracts/orchestrationV2";
import {
  computeFallbackWorkSummaryFromProjection,
  projectLiveAgentDurationMs,
  projectLiveThreadWorkSummary,
} from "@t3tools/shared/threadWorkSummary";
import { useNavigate } from "@tanstack/react-router";
import {
  ArrowUpRightIcon,
  ChevronDownIcon,
  CornerDownRightIcon,
  PlusIcon,
  TimerIcon,
} from "lucide-react";
import { msg, part, plural, T, useGT, useMessages, Var, type Msg } from "gt-react";
import { use, useEffect, useRef, useState, type ComponentProps } from "react";
import * as DateTime from "effect/DateTime";

import { useSideThreadTrigger } from "../../hooks/useSideThreadTrigger";
import { openSideThread } from "../../lib/sideChatPane";
import { tickTextContent } from "../../lib/tickTextContent";
import { cn } from "../../lib/utils";
import { useQuietThreadProjection, useThreadRelationshipShells } from "../../state/entities";
import { useLinkedThreadOpener } from "../../state/linkedThreadView";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { textDirection } from "../../textDirection";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { HiddenThreadContext } from "./backgroundThread";
import { readUsagePagePreferences, saveUsagePagePreferences } from "../usage/usagePagePreferences";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import {
  buildThreadWorkRefreshSignature,
  computeAgentSharePercent,
  formatParallelismRatio,
  formatWorkDuration,
  hasRecordedAgentWork,
  rankWorkAgentsForBreakdown,
  splitSharePercents,
} from "./ThreadDetailsWorkTime.logic";
import {
  THREAD_DETAILS_PANEL_CHEVRON_CLASS,
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS,
} from "./threadDetailsPanelStyles";
import { threadRelationshipStatusLabel } from "./ThreadRelationshipIcon";

const INITIAL_BREAKDOWN_COUNT = 6;
const BREAKDOWN_PAGE_SIZE = 10;

const ORIGIN_LABELS: Record<OrchestrationV2ThreadWorkAgentOrigin, string | Msg> = {
  main: msg({ context: "agent work breakdown origin" })`Main agent`,
  delegated: msg({ context: "agent work breakdown origin" })`Delegated`,
  native: msg({ context: "agent work breakdown origin" })`Subagent`,
  workflow: msg({ context: "agent work breakdown origin" })`Workflow`,
  remote: msg({ context: "agent work breakdown origin" })`Remote`,
};

function agentStatusDotClass(
  entry: Pick<OrchestrationV2ThreadWorkAgentEntry, "status" | "activeCount">,
) {
  if (entry.activeCount > 0 || entry.status === "running") return "bg-info";
  if (entry.status === "waiting") return "bg-warning";
  if (entry.status === "failed") return "bg-destructive";
  if (entry.status === "completed") return "bg-success";
  return "bg-muted-foreground/45";
}

function LiveDurationText({
  durationMs,
  activeCount,
  anchoredAtMs,
  className,
}: {
  readonly durationMs: number;
  readonly activeCount: number;
  readonly anchoredAtMs: number;
  readonly className?: string;
}) {
  const m = useMessages();
  const live = activeCount > 0;
  return (
    <span
      ref={tickTextContent((nowMs) => {
        const liveMs = projectLiveAgentDurationMs({ durationMs, activeCount }, anchoredAtMs, nowMs);
        return formatWorkDuration(liveMs, m);
      }, live)}
      className={cn("tabular-nums", className)}
    />
  );
}

function LiveTotalDurationText({
  summary,
  anchoredAtMs,
  kind,
  className,
}: {
  readonly summary: OrchestrationV2GetThreadWorkSummaryResult;
  readonly anchoredAtMs: number;
  readonly kind: "total" | "main" | "subagents" | "wall" | "parallelism";
  readonly className?: string;
}) {
  const m = useMessages();
  const live = summary.activeAgentCount > 0;
  return (
    <span
      ref={tickTextContent((nowMs) => {
        const snap = projectLiveThreadWorkSummary(summary, anchoredAtMs, nowMs);
        if (kind === "parallelism") return formatParallelismRatio(snap.parallelism);
        const ms =
          kind === "total"
            ? snap.totalDurationMs
            : kind === "main"
              ? snap.mainDurationMs
              : kind === "subagents"
                ? snap.subagentsDurationMs
                : snap.wallDurationMs;
        return formatWorkDuration(ms, m);
      }, live)}
      className={cn("tabular-nums", className)}
    />
  );
}

function RemoteBreakdownRow({
  entry,
  parentRef,
  anchoredAtMs,
  sharePercent,
  barWidthPercent,
}: {
  readonly entry: OrchestrationV2ThreadWorkAgentEntry;
  readonly parentRef: ScopedThreadRef;
  readonly anchoredAtMs: number;
  readonly sharePercent: number;
  readonly barWidthPercent: number;
}) {
  const opener = useLinkedThreadOpener(
    parentRef,
    {
      environmentId: entry.remoteEnvironmentId!,
      threadId: entry.remoteThreadId!,
      label: entry.remoteEnvironmentLabel ?? "",
    },
    entry.title,
  );
  const trigger = useSideThreadTrigger();
  return (
    <BreakdownRowBody
      entry={entry}
      anchoredAtMs={anchoredAtMs}
      sharePercent={sharePercent}
      barWidthPercent={barWidthPercent}
      openProps={opener ? trigger(opener.open, { panel: opener.mode === "linked" }) : undefined}
      clickableHint={opener !== null}
    />
  );
}

function BreakdownRowBody({
  entry,
  anchoredAtMs,
  sharePercent,
  barWidthPercent,
  openProps,
  clickableHint,
}: {
  readonly entry: OrchestrationV2ThreadWorkAgentEntry;
  readonly anchoredAtMs: number;
  readonly sharePercent: number;
  readonly barWidthPercent: number;
  readonly openProps?: Partial<ComponentProps<"button">> | undefined;
  readonly clickableHint: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const isMain = entry.origin === "main";
  const displayTitle = isMain
    ? gt({ context: "main agent row label in work breakdown" })`Main agent`
    : formatSubagentDisplayTitle(entry.title);
  const originLabel =
    entry.origin === "remote" && entry.remoteEnvironmentLabel
      ? gt`Remote · ${{ label: entry.remoteEnvironmentLabel }}`
      : m(ORIGIN_LABELS[entry.origin]);
  const statusLabel = threadRelationshipStatusLabel(
    entry.activeCount > 0 ? "running" : entry.status,
    m,
  );

  const rowClassName = cn(
    "relative isolate flex h-7 w-full min-w-0 items-center gap-1.5 rounded-md px-2 text-xs outline-none",
    "hover:bg-black/[0.035] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-popup-open:bg-black/[0.035] dark:hover:bg-white/[0.075] dark:data-popup-open:bg-white/[0.075]",
    clickableHint
      ? "cursor-pointer active:bg-black/[0.06] dark:active:bg-white/[0.11]"
      : "cursor-default",
    entry.depth > 1 && "ps-4",
  );

  const inner = (
    <>
      {barWidthPercent > 0 ? (
        <span
          aria-hidden
          className="pointer-events-none absolute inset-0 -z-10 overflow-hidden rounded-[inherit]"
        >
          <span
            className={cn(
              "absolute inset-y-0 start-0",
              isMain
                ? "bg-foreground/[0.055] dark:bg-foreground/[0.085]"
                : "bg-info/[0.085] dark:bg-info/[0.13]",
            )}
            style={{ width: `${barWidthPercent}%` }}
          />
        </span>
      ) : null}
      {entry.depth > 1 ? (
        <CornerDownRightIcon aria-hidden className="size-3 shrink-0 text-muted-foreground/60" />
      ) : null}
      <span
        aria-hidden
        className={cn("size-1.5 shrink-0 rounded-full", agentStatusDotClass(entry))}
      />
      <span
        className={cn(
          "min-w-0 flex-1 truncate text-start",
          isMain ? "font-medium text-foreground/90" : "text-foreground/80",
        )}
        dir={textDirection(displayTitle)}
      >
        {displayTitle}
      </span>
      <LiveDurationText
        durationMs={entry.durationMs}
        activeCount={entry.activeCount}
        anchoredAtMs={anchoredAtMs}
        className="shrink-0 font-medium text-foreground/80"
      />
      <span className="w-8 shrink-0 text-end text-2xs tabular-nums text-muted-foreground">
        {sharePercent}%
      </span>
    </>
  );

  return (
    <li className="min-w-0">
      <Tooltip>
        <TooltipTrigger
          delay={200}
          render={
            openProps ? (
              <button type="button" className={rowClassName} {...openProps} />
            ) : (
              <div tabIndex={0} className={rowClassName} />
            )
          }
        >
          {inner}
        </TooltipTrigger>
        <TooltipPopup side="left" sideOffset={16}>
          <div className="flex flex-col gap-0.5">
            <span className="font-medium text-foreground" dir={textDirection(displayTitle)}>
              {displayTitle}
            </span>
            <span className="text-muted-foreground">
              {originLabel} · {statusLabel}
              {entry.turnCount > 0 ? (
                <>
                  {" · "}
                  {gt`${plural(
                    { count: entry.turnCount },
                    {
                      one: part`${{ count: entry.turnCount }} turn`,
                      other: part`${{ count: entry.turnCount }} turns`,
                    },
                  )}`}
                </>
              ) : null}
            </span>
            {entry.model ? <span className="text-muted-foreground">{entry.model}</span> : null}
            <span className="text-muted-foreground tabular-nums">
              {gt`Work time: ${{ duration: formatWorkDuration(entry.durationMs, m) }} (${{ percent: sharePercent }}%)`}
            </span>
            {entry.excludedWaitMs >= 1_000 ? (
              <span className="text-muted-foreground tabular-nums">
                {gt`Excluded ${{ duration: formatWorkDuration(entry.excludedWaitMs, m) }} waiting for input`}
              </span>
            ) : null}
            {clickableHint ? (
              <span className="text-muted-foreground">{gt`Open agent thread`}</span>
            ) : null}
          </div>
        </TooltipPopup>
      </Tooltip>
    </li>
  );
}

/**
 * Cumulative agent work time for the thread and its subagent tree: sums parallel subagents with
 * the main agent's active work (excluding live blocking user waits) and shows wall time,
 * parallelism speedup, and a per-agent breakdown to evaluate multi-agent workflows.
 */
export function ThreadDetailsWorkTime({
  environmentId,
  threadId,
  isServerThread,
  compact,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly isServerThread: boolean;
  readonly compact: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const trigger = useSideThreadTrigger();
  const hiddenThread = use(HiddenThreadContext);
  const ref = scopeThreadRef(environmentId, threadId);
  const projection = useQuietThreadProjection(ref)?.projection ?? null;
  const relationshipShells = useThreadRelationshipShells(ref);

  const queryAtom =
    isServerThread && !hiddenThread
      ? orchestrationEnvironment.threadWorkSummary({
          environmentId,
          input: { threadId },
        })
      : null;
  const query = useEnvironmentQuery(queryAtom);

  const refreshSignature = buildThreadWorkRefreshSignature(
    threadId,
    projection,
    relationshipShells,
  );
  const lastSignatureRef = useRef<string>(refreshSignature);
  const refresh = query.refresh;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- revalidates the server work-summary query when thread/subagent lifecycle transitions occur
  useEffect(() => {
    if (lastSignatureRef.current === refreshSignature) return;
    lastSignatureRef.current = refreshSignature;
    if (queryAtom !== null) {
      refresh();
    }
  }, [queryAtom, refresh, refreshSignature]);

  const [expanded, setExpanded] = useState(false);
  const [visibleCount, setVisibleCount] = useState(INITIAL_BREAKDOWN_COUNT);
  const [fallbackMountedAtMs] = useState(() => Date.now());

  const fallbackNowMs = (() => {
    let latest = fallbackMountedAtMs;
    if (projection !== null) {
      for (const run of projection.runs) {
        const endMs = run.completedAt ? DateTime.toEpochMillis(run.completedAt) : 0;
        const startMs = run.startedAt ? DateTime.toEpochMillis(run.startedAt) : 0;
        if (endMs > latest) latest = endMs;
        if (startMs > latest) latest = startMs;
      }
      for (const subagent of projection.subagents) {
        const updatedMs = DateTime.toEpochMillis(subagent.updatedAt);
        if (updatedMs > latest) latest = updatedMs;
      }
    }
    return latest;
  })();
  const fallbackSummary =
    query.data === null && projection !== null
      ? computeFallbackWorkSummaryFromProjection(projection, fallbackNowMs)
      : null;

  const summary = query.data ?? fallbackSummary;
  const anchoredAtMs =
    query.data !== null && query.dataUpdatedAt > 0 ? query.dataUpdatedAt : fallbackNowMs;

  if (!hasRecordedAgentWork(summary) || summary === null) {
    return null;
  }

  const isMultiAgent = summary.subagentCount > 0;
  const { mainPercent, subagentsPercent } = splitSharePercents(
    summary.mainDurationMs,
    summary.subagentsDurationMs,
  );
  const parallelism =
    summary.wallDurationMs > 0 ? summary.totalDurationMs / summary.wallDurationMs : 1;

  const openLocalChild = (childThreadId: ThreadId, intent: SideThreadOpenIntent) => {
    openSideThread({
      threadRef: scopeThreadRef(environmentId, childThreadId),
      panelRef: ref,
      intent,
      navigate: (targetRef) =>
        void navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(targetRef),
        }),
    });
  };

  const openWorkTimeHistory = () => {
    saveUsagePagePreferences({ ...readUsagePagePreferences(), metric: "time" });
    void navigate({ to: "/usage" });
  };

  if (compact || !isMultiAgent) {
    const singleSubtitle = summary.mainWaitingForUser
      ? gt`Waiting for you`
      : isMultiAgent
        ? gt`${plural(
            { count: summary.subagentCount },
            {
              one: part`${{ count: summary.subagentCount }} subagent`,
              other: part`${{ count: summary.subagentCount }} subagents`,
            },
          )} · ${{ ratio: formatParallelismRatio(parallelism) }}`
        : summary.mainTurnCount > 0
          ? gt`${plural(
              { count: summary.mainTurnCount },
              {
                one: part`${{ count: summary.mainTurnCount }} turn`,
                other: part`${{ count: summary.mainTurnCount }} turns`,
              },
            )}`
          : null;

    return (
      <ThreadDetailsSection
        headingId="thread-details-agent-time-heading"
        title={gt`Agent time`}
        showHeading={false}
        data-thread-details-compact-rows
      >
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                onClick={openWorkTimeHistory}
                className="flex h-6 w-full min-w-0 cursor-pointer items-center gap-2 rounded-lg px-2.5 text-xs outline-none hover:bg-black/[0.035] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-popup-open:bg-black/[0.035] dark:hover:bg-white/[0.08] dark:data-popup-open:bg-white/[0.08]"
              />
            }
          >
            <span className="shrink-0 text-muted-foreground">{gt`Agent time`}</span>
            {singleSubtitle ? (
              <span className="min-w-0 flex-1 truncate text-end text-2xs text-muted-foreground/75 tabular-nums">
                {singleSubtitle}
              </span>
            ) : (
              <span className="flex-1" />
            )}
            <span className="inline-flex shrink-0 items-center gap-1.5 font-medium text-foreground/85">
              {summary.activeAgentCount > 0 ? (
                <span aria-hidden className="size-1.5 rounded-full bg-info" />
              ) : summary.mainWaitingForUser ? (
                <span aria-hidden className="size-1.5 rounded-full bg-warning" />
              ) : null}
              <LiveTotalDurationText summary={summary} anchoredAtMs={anchoredAtMs} kind="total" />
            </span>
          </TooltipTrigger>
          <TooltipPopup side="left" sideOffset={16}>
            <div className="flex flex-col gap-0.5">
              <span className="font-medium text-foreground tabular-nums">
                {gt`Total agent time: ${{ duration: formatWorkDuration(summary.totalDurationMs, m) }}`}
              </span>
              {isMultiAgent ? (
                <>
                  <span className="text-muted-foreground tabular-nums">
                    {gt`Main agent: ${{ duration: formatWorkDuration(summary.mainDurationMs, m) }} (${{ percent: mainPercent }}%)`}
                  </span>
                  <span className="text-muted-foreground tabular-nums">
                    {gt`Subagents: ${{ duration: formatWorkDuration(summary.subagentsDurationMs, m) }} (${{ percent: subagentsPercent }}%)`}
                  </span>
                  <span className="text-muted-foreground tabular-nums">
                    {gt`Wall time: ${{ duration: formatWorkDuration(summary.wallDurationMs, m) }} · Parallelism: ${{ ratio: formatParallelismRatio(parallelism) }}`}
                  </span>
                </>
              ) : (
                <span className="text-muted-foreground">
                  {gt`Main agent · ${plural(
                    { count: summary.mainTurnCount },
                    {
                      one: part`${{ count: summary.mainTurnCount }} turn`,
                      other: part`${{ count: summary.mainTurnCount }} turns`,
                    },
                  )}`}
                </span>
              )}
              {summary.mainWaitingForUser ? (
                <span className="text-warning-foreground">
                  {gt`Waiting for your response (timer paused)`}
                </span>
              ) : null}
              {summary.excludedWaitMs >= 1_000 ? (
                <span className="text-muted-foreground tabular-nums">
                  {gt`Excluded ${{ duration: formatWorkDuration(summary.excludedWaitMs, m) }} waiting for input`}
                </span>
              ) : null}
            </div>
          </TooltipPopup>
        </Tooltip>
      </ThreadDetailsSection>
    );
  }

  const rankedAgents = rankWorkAgentsForBreakdown(summary.agents);
  const maxAgentDurationMs = rankedAgents.reduce(
    (max, agent) => (agent.durationMs > max ? agent.durationMs : max),
    0,
  );
  const visibleAgents = rankedAgents.slice(0, visibleCount);
  const hiddenCount = rankedAgents.length - visibleAgents.length;

  return (
    <ThreadDetailsSection
      headingId="thread-details-agent-time-heading"
      title={gt`Agent time`}
      showHeading={false}
    >
      <Collapsible open={expanded} onOpenChange={setExpanded} className="min-w-0">
        <CollapsibleTrigger render={<ThreadDetailsControl />} className="group/work-time">
          <TimerIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
          <span className="min-w-0 flex-1 truncate text-start">{gt`Agent time`}</span>
          <span className="ms-auto flex shrink-0 items-center gap-1.5">
            {summary.activeAgentCount > 0 ? (
              <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-info" />
            ) : summary.mainWaitingForUser ? (
              <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-warning" />
            ) : null}
            <LiveTotalDurationText
              summary={summary}
              anchoredAtMs={anchoredAtMs}
              kind="total"
              className="text-xs font-medium text-foreground"
            />
            <ChevronDownIcon
              aria-hidden
              className={cn(
                THREAD_DETAILS_PANEL_CHEVRON_CLASS,
                "-rotate-90 transition-transform group-aria-expanded/work-time:rotate-0 motion-reduce:transition-none rtl:group-aria-[expanded=false]/work-time:rotate-90",
              )}
            />
          </span>
        </CollapsibleTrigger>

        <div className="px-2.5 pt-1 pb-1">
          <Tooltip>
            <TooltipTrigger
              render={
                <div
                  tabIndex={0}
                  aria-label={gt`Main agent ${{ mainPercent }}%, subagents ${{ subagentsPercent }}%`}
                  className="flex h-1.5 w-full cursor-default gap-0.5 overflow-hidden rounded-full bg-foreground/[0.08] outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                />
              }
            >
              {summary.mainDurationMs > 0 || summary.mainActiveCount > 0 ? (
                <div
                  className="h-full min-w-1 rounded-xs bg-foreground/65 first:rounded-s-full last:rounded-e-full"
                  style={{ flex: `${Math.max(mainPercent, 1)} 1 0` }}
                />
              ) : null}
              {summary.subagentsDurationMs > 0 || summary.activeSubagentCount > 0 ? (
                <div
                  className="h-full min-w-1 rounded-xs bg-info first:rounded-s-full last:rounded-e-full"
                  style={{ flex: `${Math.max(subagentsPercent, 1)} 1 0` }}
                />
              ) : null}
            </TooltipTrigger>
            <TooltipPopup side="left" sideOffset={16}>
              <div className="flex flex-col gap-0.5 tabular-nums">
                <span className="font-medium text-foreground">
                  {gt`Cumulative agent time: ${{ duration: formatWorkDuration(summary.totalDurationMs, m) }}`}
                </span>
                <span className="text-muted-foreground">
                  {gt`Main agent: ${{ duration: formatWorkDuration(summary.mainDurationMs, m) }} (${{ percent: mainPercent }}%)`}
                </span>
                <span className="text-muted-foreground">
                  {gt`Subagents: ${{ duration: formatWorkDuration(summary.subagentsDurationMs, m) }} (${{ percent: subagentsPercent }}%)`}
                </span>
                {summary.excludedWaitMs >= 1_000 ? (
                  <span className="text-muted-foreground">
                    {gt`Excluded ${{ duration: formatWorkDuration(summary.excludedWaitMs, m) }} waiting for input`}
                  </span>
                ) : null}
              </div>
            </TooltipPopup>
          </Tooltip>

          <div className="mt-1.5 grid grid-cols-[minmax(0,1fr)_auto_2rem] items-center gap-x-2 gap-y-0.5 text-2xs tabular-nums">
            <span className="flex min-w-0 items-center gap-1.5">
              <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-foreground/65" />
              <span className="truncate text-muted-foreground">{gt`Main`}</span>
            </span>
            <LiveTotalDurationText
              summary={summary}
              anchoredAtMs={anchoredAtMs}
              kind="main"
              className="text-end font-medium text-foreground/85"
            />
            <span className="text-end text-muted-foreground/75">{mainPercent}%</span>

            <span className="flex min-w-0 items-center gap-1.5">
              <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-info" />
              <span className="truncate text-muted-foreground">
                {gt`${plural(
                  { count: summary.subagentCount },
                  {
                    one: part`${{ count: summary.subagentCount }} subagent`,
                    other: part`${{ count: summary.subagentCount }} subagents`,
                  },
                )}`}
              </span>
            </span>
            <LiveTotalDurationText
              summary={summary}
              anchoredAtMs={anchoredAtMs}
              kind="subagents"
              className="text-end font-medium text-foreground/85"
            />
            <span className="text-end text-muted-foreground/75">{subagentsPercent}%</span>
          </div>

          <Tooltip>
            <TooltipTrigger
              render={
                <div
                  tabIndex={0}
                  className="mt-1.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 rounded-sm border-t border-border/40 pt-1.5 text-2xs text-muted-foreground tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                />
              }
            >
              <span>
                <T>
                  Wall{" "}
                  <Var>
                    <LiveTotalDurationText
                      summary={summary}
                      anchoredAtMs={anchoredAtMs}
                      kind="wall"
                      className="text-foreground/80"
                    />
                  </Var>
                </T>
              </span>
              <span aria-hidden>·</span>
              <span
                className={cn(
                  parallelism >= 1.5 ? "font-medium text-foreground/85" : "text-muted-foreground",
                )}
              >
                <T>
                  <Var>
                    <LiveTotalDurationText
                      summary={summary}
                      anchoredAtMs={anchoredAtMs}
                      kind="parallelism"
                    />
                  </Var>{" "}
                  parallel
                </T>
              </span>
              {summary.peakConcurrency > 1 ? (
                <>
                  <span aria-hidden>·</span>
                  <span>
                    <T>
                      Peak <Var>{summary.peakConcurrency}</Var>
                    </T>
                  </span>
                </>
              ) : null}
              {summary.activeAgentCount > 0 ? (
                <>
                  <span aria-hidden>·</span>
                  <span className="text-info">
                    {gt`${{ count: summary.activeAgentCount }} active`}
                  </span>
                </>
              ) : null}
              {summary.failedSubagentCount > 0 ? (
                <>
                  <span aria-hidden>·</span>
                  <span className="text-error-foreground">
                    <T>
                      <Var>{summary.failedSubagentCount}</Var> failed
                    </T>
                  </span>
                </>
              ) : null}
            </TooltipTrigger>
            <TooltipPopup side="left" sideOffset={16}>
              <div className="flex flex-col gap-0.5 tabular-nums">
                <span className="font-medium text-foreground">
                  {gt`Parallel efficiency: ${{ ratio: formatParallelismRatio(parallelism) }}`}
                </span>
                <span className="text-muted-foreground">
                  {gt`Wall time ${{ wall: formatWorkDuration(summary.wallDurationMs, m) }} vs cumulative ${{ total: formatWorkDuration(summary.totalDurationMs, m) }}`}
                </span>
                {summary.peakConcurrency > 1 ? (
                  <span className="text-muted-foreground">
                    {gt`Up to ${{ count: summary.peakConcurrency }} agents worked at the same time`}
                  </span>
                ) : null}
                {summary.mainWaitingForUser ? (
                  <span className="text-warning-foreground">
                    {gt`Main agent waiting for your response (timer paused)`}
                  </span>
                ) : null}
                {summary.excludedWaitMs >= 1_000 ? (
                  <span className="text-muted-foreground">
                    {gt`Excluded ${{ duration: formatWorkDuration(summary.excludedWaitMs, m) }} waiting for input`}
                  </span>
                ) : null}
              </div>
            </TooltipPopup>
          </Tooltip>
        </div>

        <CollapsiblePanel data-thread-details-work-time-breakdown>
          <div className="mt-1 border-t border-border/50 pt-1">
            <ul
              aria-label={gt`Agent time breakdown`}
              className="m-0 flex max-h-48 list-none flex-col gap-0.5 overflow-y-auto p-0"
            >
              {visibleAgents.map((entry) => {
                const sharePercent = computeAgentSharePercent(
                  entry.durationMs,
                  summary.totalDurationMs,
                );
                const barWidthPercent =
                  maxAgentDurationMs > 0
                    ? Math.round((entry.durationMs / maxAgentDurationMs) * 100)
                    : 0;
                if (
                  entry.origin === "remote" &&
                  entry.remoteEnvironmentId !== undefined &&
                  entry.remoteThreadId !== undefined
                ) {
                  return (
                    <RemoteBreakdownRow
                      key={entry.id}
                      entry={entry}
                      parentRef={ref}
                      anchoredAtMs={anchoredAtMs}
                      sharePercent={sharePercent}
                      barWidthPercent={barWidthPercent}
                    />
                  );
                }
                const localChildId = entry.origin !== "main" ? entry.threadId : null;
                return (
                  <BreakdownRowBody
                    key={entry.id}
                    entry={entry}
                    anchoredAtMs={anchoredAtMs}
                    sharePercent={sharePercent}
                    barWidthPercent={barWidthPercent}
                    openProps={
                      localChildId !== null
                        ? trigger((intent) => openLocalChild(localChildId, intent))
                        : undefined
                    }
                    clickableHint={localChildId !== null}
                  />
                );
              })}
            </ul>
            {hiddenCount > 0 ? (
              <button
                type="button"
                onClick={() => setVisibleCount((count) => count + BREAKDOWN_PAGE_SIZE)}
                className={`mt-0.5 flex h-7 w-full cursor-pointer items-center rounded-md ${THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS} text-xs font-medium text-muted-foreground/75 hover:bg-black/[0.045] hover:text-foreground/85 dark:hover:bg-white/[0.075]`}
              >
                <PlusIcon aria-hidden className="size-3.5 shrink-0" />
                <T>
                  Show <Var>{Math.min(hiddenCount, BREAKDOWN_PAGE_SIZE)}</Var> more
                </T>
              </button>
            ) : null}
            <button
              type="button"
              onClick={openWorkTimeHistory}
              className={`mt-0.5 flex h-7 w-full cursor-pointer items-center justify-between rounded-md ${THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS} text-2xs font-medium text-muted-foreground/75 outline-none hover:bg-black/[0.045] hover:text-foreground/85 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring dark:hover:bg-white/[0.075]`}
            >
              <span>
                <T>View daily history</T>
              </span>
              <ArrowUpRightIcon aria-hidden className="size-3 shrink-0" />
            </button>
          </div>
        </CollapsiblePanel>
      </Collapsible>
    </ThreadDetailsSection>
  );
}
