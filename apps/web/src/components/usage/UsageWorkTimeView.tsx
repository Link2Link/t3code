import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { OrchestrationV2GetWorkTimeHistoryInput } from "@t3tools/contracts/orchestrationV2";
import { formatCount, formatDayShort, formatPercent } from "@t3tools/shared/usageFormat";
import type {
  MergedWorkTimeHistory,
  MergedWorkTimePeriod,
  MergedWorkTimeSession,
} from "@t3tools/shared/workTimeHistory";
import { useNavigate } from "@tanstack/react-router";
import { T, msg, part, plural, useGT, useLocale, useMessages, Var } from "gt-react";
import { BotIcon, InfoIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { buildThreadRouteParams } from "../../threadRoutes";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { Button, InlineButton } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { breakdownHourLabel } from "./usageBreakdown";
import { UsageShareBar, type ShareSegment } from "./UsageShareBar";
import { UsageWorkTimeChart, type WorkTimeChartMode } from "./UsageWorkTimeChart";
import {
  formatWorkDuration,
  formatWorkDurationCompact,
  formatWorkParallelism,
  resolveWorkTimeProviderPresentation,
} from "./usageWorkTimeFormat";

const INITIAL_SESSION_ROWS = 25;
const SESSION_PAGE_SIZE = 25;

const ROLE_MAIN_COLOR = "var(--contrast-foreground)";
const ROLE_SUBAGENTS_COLOR = "var(--info)";

function figureClass(loading: boolean) {
  return cn("transition-opacity", loading && "opacity-40 delay-150");
}

export function WorkTimeProviderMark({
  provider,
  className = "size-4",
}: {
  readonly provider: string;
  readonly className?: string;
}) {
  const m = useMessages();
  const presentation = resolveWorkTimeProviderPresentation(provider, m);
  if (presentation.driverKind !== null) {
    return (
      <ProviderInstanceIcon
        driverKind={presentation.driverKind}
        displayName={presentation.label}
        iconClassName={className}
      />
    );
  }
  return (
    <BotIcon
      className={cn("shrink-0", className)}
      style={{ color: presentation.color }}
      aria-hidden
    />
  );
}

function Metric({
  label,
  value,
  loading = false,
}: {
  readonly label: string;
  readonly value: string;
  readonly loading?: boolean;
}) {
  return (
    <div className="flex flex-col gap-1">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className={cn("text-lg font-medium text-foreground tabular-nums", figureClass(loading))}>
        {value}
      </dd>
    </div>
  );
}

export function WorkTimeBreakdownSection({
  title,
  sessions,
  periods,
  hours,
  shownHourly,
  timeZone,
  hour12,
  totalDurationMs,
  loading,
  showEnvironmentLabel,
}: {
  readonly title: string;
  readonly sessions: readonly MergedWorkTimeSession[];
  readonly periods: readonly MergedWorkTimePeriod[];
  readonly hours: readonly string[];
  readonly shownHourly: boolean;
  readonly timeZone: string;
  readonly hour12: boolean;
  readonly totalDurationMs: number;
  readonly loading: boolean;
  readonly showEnvironmentLabel: boolean;
}) {
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();
  const navigate = useNavigate();
  const [breakdown, setBreakdown] = useState<"session" | "time">("session");
  const [visibleCount, setVisibleCount] = useState(INITIAL_SESSION_ROWS);

  const visibleSessions = sessions.slice(0, visibleCount);
  const remainingSessions = Math.max(0, sessions.length - visibleSessions.length);
  const peakSessionMs = sessions.reduce(
    (peak, session) => Math.max(peak, session.totalDurationMs),
    0,
  );
  const reversedPeriods = periods.toReversed();

  return (
    <section className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-sm font-medium text-foreground">{title}</h2>
        <ToggleGroup
          aria-label={gt`Agent work time breakdown`}
          variant="segmented"
          value={[breakdown]}
          onValueChange={(next) => {
            const value = next[0];
            if (value === "session" || value === "time") setBreakdown(value);
          }}
        >
          <Toggle value="session">{gt`Sessions`}</Toggle>
          <Toggle value="time">{shownHourly ? gt`Hour` : gt`Day`}</Toggle>
        </ToggleGroup>
      </div>

      {breakdown === "session" ? (
        <div className="flex flex-col gap-2">
          <div
            className="overflow-x-auto outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            role="region"
            aria-label={gt`Agent work time by session`}
            tabIndex={0}
          >
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-border text-right text-xs whitespace-nowrap text-muted-foreground">
                  <th className="py-2 pr-3 pl-2 text-left font-normal">#</th>
                  <th className="w-full py-2 text-left font-normal">
                    <T>Session</T>
                  </th>
                  <th className="py-2 pl-5 font-normal">
                    <T>Total</T>
                  </th>
                  <th className="hidden py-2 pl-5 font-normal sm:table-cell">
                    <T>Main</T>
                  </th>
                  <th className="hidden py-2 pl-5 font-normal sm:table-cell">
                    <T>Subagents</T>
                  </th>
                  <th className="hidden py-2 pl-5 font-normal md:table-cell">
                    <T>Parallel</T>
                  </th>
                  <th className="hidden py-2 pr-2 pl-5 font-normal lg:table-cell">
                    <T context="column heading, percentage share">Share</T>
                  </th>
                </tr>
              </thead>
              <tbody>
                {visibleSessions.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="py-6 text-center text-muted-foreground">
                      <T>No agent work recorded in this window.</T>
                    </td>
                  </tr>
                ) : (
                  visibleSessions.map((session, index) => {
                    const key = `${session.environmentId}:${session.threadId}`;
                    const presentation = resolveWorkTimeProviderPresentation(session.provider, m);
                    const hasBar = session.totalDurationMs > 0 && peakSessionMs > 0;
                    const share =
                      totalDurationMs > 0 ? session.totalDurationMs / totalDurationMs : null;
                    const rowFigures = figureClass(loading);
                    const subagentBadge =
                      session.subagentCount > 0 ? ` (${session.subagentCount})` : "";
                    return (
                      <tr
                        key={key}
                        className="relative border-b border-border/50 text-right whitespace-nowrap text-muted-foreground tabular-nums transition-colors hover:bg-muted/50 has-focus-visible:bg-muted/50"
                      >
                        <td className="py-2.5 pr-3 pl-2 text-left text-xs">{index + 1}</td>
                        <td className="max-w-xs py-2.5 text-left whitespace-normal sm:max-w-md">
                          <button
                            type="button"
                            onClick={() => {
                              void navigate({
                                to: "/$environmentId/$threadId",
                                params: buildThreadRouteParams(
                                  scopeThreadRef(session.environmentId, session.threadId),
                                ),
                              });
                            }}
                            className={cn(
                              "flex w-full min-w-0 items-center gap-2 text-left text-foreground outline-none after:absolute after:inset-0 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                              !hasBar && "py-1",
                            )}
                          >
                            <WorkTimeProviderMark
                              provider={session.provider}
                              className="size-3.5"
                            />
                            <span className="min-w-0 truncate">{session.title}</span>
                            {showEnvironmentLabel ? (
                              <span className="shrink-0 rounded-sm bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground">
                                {session.environmentLabel}
                              </span>
                            ) : null}
                          </button>
                          {hasBar ? (
                            <div aria-hidden className={cn("mt-1.5 h-0.5 max-w-48", rowFigures)}>
                              <div
                                className="h-full rounded-full"
                                style={{
                                  width: `max(0.5rem, ${(session.totalDurationMs / peakSessionMs) * 100}%)`,
                                  backgroundColor: presentation.color,
                                }}
                              />
                            </div>
                          ) : null}
                        </td>
                        <td className={cn("py-2.5 pl-5 font-medium text-foreground", rowFigures)}>
                          {formatWorkDuration(session.totalDurationMs, m)}
                        </td>
                        <td className={cn("hidden py-2.5 pl-5 sm:table-cell", rowFigures)}>
                          {formatWorkDuration(session.mainDurationMs, m)}
                        </td>
                        <td className={cn("hidden py-2.5 pl-5 sm:table-cell", rowFigures)}>
                          {session.subagentsDurationMs > 0 ? (
                            <span className="text-foreground">
                              {formatWorkDuration(session.subagentsDurationMs, m)}
                              {subagentBadge ? (
                                <span className="text-xs text-muted-foreground">
                                  {subagentBadge}
                                </span>
                              ) : null}
                            </span>
                          ) : (
                            "-"
                          )}
                        </td>
                        <td className={cn("hidden py-2.5 pl-5 md:table-cell", rowFigures)}>
                          {formatWorkParallelism(session.totalDurationMs, session.wallDurationMs)}
                        </td>
                        <td className={cn("hidden py-2.5 pr-2 pl-5 lg:table-cell", rowFigures)}>
                          {share === null ? "-" : formatPercent(share, undefined, locale)}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
          {remainingSessions > 0 ? (
            <div className="flex justify-center pt-1">
              <Button
                variant="ghost"
                size="xs"
                onClick={() => setVisibleCount((count) => count + SESSION_PAGE_SIZE)}
              >
                {gt`Show ${{ count: Math.min(SESSION_PAGE_SIZE, remainingSessions) }} more (${{ remaining: remainingSessions }} left)`}
              </Button>
            </div>
          ) : null}
        </div>
      ) : (
        <div
          className="overflow-x-auto outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          role="region"
          aria-label={gt`Agent work time by time period`}
          tabIndex={0}
        >
          <table className="w-full text-sm whitespace-nowrap">
            <colgroup>
              <col className="w-2/5" />
            </colgroup>
            <thead>
              <tr className="border-b border-border text-left text-xs text-muted-foreground">
                <th className="py-2 pl-2 font-normal">{shownHourly ? gt`Hour` : gt`Day`}</th>
                <th className="py-2 pl-4 text-right font-normal">
                  <T>Main</T>
                </th>
                <th className="py-2 pl-4 text-right font-normal">
                  <T>Subagents</T>
                </th>
                <th className="py-2 pl-4 text-right font-normal">
                  <T>Total</T>
                </th>
                <th className="hidden py-2 pl-4 text-right font-normal sm:table-cell">
                  <T>Wall</T>
                </th>
                <th className="hidden py-2 pl-4 text-right font-normal md:table-cell">
                  <T>Parallel</T>
                </th>
                <th className="py-2 pr-2 pl-4 text-right font-normal">
                  <T>Sessions</T>
                </th>
              </tr>
            </thead>
            <tbody>
              {reversedPeriods.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-6 text-center text-muted-foreground">
                    <T>No agent work recorded in this window.</T>
                  </td>
                </tr>
              ) : (
                reversedPeriods.map((period) => (
                  <tr
                    key={period.key}
                    className="border-b border-border/50 text-right text-muted-foreground tabular-nums transition-colors hover:bg-muted/50"
                  >
                    <td className="py-2 pl-2 text-left text-foreground">
                      {period.hourStart !== undefined
                        ? breakdownHourLabel(period.hourStart, hours, timeZone, hour12, locale)
                        : formatDayShort(period.day, locale)}
                    </td>
                    <td className={cn("py-2 pl-4", figureClass(loading))}>
                      {period.mainDurationMs > 0
                        ? formatWorkDuration(period.mainDurationMs, m)
                        : "-"}
                    </td>
                    <td className={cn("py-2 pl-4", figureClass(loading))}>
                      {period.subagentsDurationMs > 0
                        ? formatWorkDuration(period.subagentsDurationMs, m)
                        : "-"}
                    </td>
                    <td className={cn("py-2 pl-4 font-medium text-foreground", rowClass(loading))}>
                      {formatWorkDuration(period.totalDurationMs, m)}
                    </td>
                    <td className={cn("hidden py-2 pl-4 sm:table-cell", figureClass(loading))}>
                      {formatWorkDuration(period.wallDurationMs, m)}
                    </td>
                    <td className={cn("hidden py-2 pl-4 md:table-cell", figureClass(loading))}>
                      {formatWorkParallelism(period.totalDurationMs, period.wallDurationMs)}
                    </td>
                    <td className={cn("py-2 pr-2 pl-4", figureClass(loading))}>
                      {formatCount(period.sessionCount, locale)}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function rowClass(loading: boolean) {
  return figureClass(loading);
}

export function UsageWorkTimeView({
  merged,
  shownWindow,
  hour12,
  days,
  hours,
  loadingPartial,
  showEnvironmentLabel,
}: {
  readonly merged: MergedWorkTimeHistory;
  readonly shownWindow: OrchestrationV2GetWorkTimeHistoryInput;
  readonly hour12: boolean;
  readonly days: readonly string[];
  readonly hours: readonly string[];
  readonly loadingPartial: boolean;
  readonly showEnvironmentLabel: boolean;
}) {
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();
  const [chartMode, setChartMode] = useState<WorkTimeChartMode>("provider");

  const shownHourly = shownWindow.resolution === "hour";
  const activeProviders = merged.providers.map((entry) => entry.provider);
  const parallelismText = formatWorkParallelism(merged.totalDurationMs, merged.wallDurationMs);
  const showParallelismInHero =
    merged.wallDurationMs > 0 && merged.totalDurationMs / merged.wallDurationMs >= 1.05;

  const roleSegments: ShareSegment[] = [
    {
      label: msg({ context: "agent work breakdown origin" })`Main agent`,
      value: merged.mainDurationMs,
      color: ROLE_MAIN_COLOR,
    },
    {
      label: msg({ context: "agent work breakdown origin" })`Subagents`,
      value: merged.subagentsDurationMs,
      color: ROLE_SUBAGENTS_COLOR,
    },
  ];
  const providerSegments: ShareSegment[] = merged.providers.map((entry) => {
    const presentation = resolveWorkTimeProviderPresentation(entry.provider, m);
    return {
      label: presentation.label,
      value: entry.totalDurationMs,
      color: presentation.color,
    };
  });

  const referenceTime =
    shownWindow.sinceDay === shownWindow.untilDay ? shownWindow.sinceTime : shownWindow.untilTime;

  return (
    <div aria-busy={loadingPartial} className="flex flex-col gap-6">
      <section className="grid gap-6 lg:grid-cols-[minmax(0,20.5rem)_minmax(0,1fr)]">
        <div className="flex min-w-0 flex-col gap-5">
          <div className="flex flex-col gap-1">
            <p
              className={cn(
                "text-4xl font-semibold text-foreground tabular-nums",
                figureClass(loadingPartial),
              )}
            >
              {formatWorkDuration(merged.totalDurationMs, m)}
            </p>
            <p className="inline-flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
              <span className={figureClass(loadingPartial)}>
                {gt`${plural(
                  { count: merged.sessionCount },
                  {
                    one: part`${{ formatted: formatCount(merged.sessionCount, locale) }} session`,
                    other: part`${{ formatted: formatCount(merged.sessionCount, locale) }} sessions`,
                  },
                )}`}
                {merged.subagentCount > 0
                  ? ` · ${gt`${plural(
                      { count: merged.subagentCount },
                      {
                        one: part`${{ formatted: formatCount(merged.subagentCount, locale) }} subagent`,
                        other: part`${{ formatted: formatCount(merged.subagentCount, locale) }} subagents`,
                      },
                    )}`}`
                  : ""}
                {showParallelismInHero ? ` · ${parallelismText}` : ""}
              </span>
              <Popover>
                <PopoverTrigger
                  openOnHover
                  render={<InlineButton tone="muted" />}
                  aria-label={gt`About agent work time`}
                >
                  <InfoIcon className="size-3" aria-hidden />
                </PopoverTrigger>
                <PopoverPopup side="top" tooltipStyle>
                  <T>
                    Cumulative active time across the main agent and parallel subagents (excluding
                    human approval and question waits).
                  </T>
                </PopoverPopup>
              </Popover>
            </p>
          </div>

          {merged.providers.map((entry) => {
            const presentation = resolveWorkTimeProviderPresentation(entry.provider, m);
            const formattedSessions = formatCount(entry.sessionCount, locale);
            const sessionLabel = gt`${plural(
              { count: entry.sessionCount },
              {
                one: part`${{ formatted: formattedSessions }} session`,
                other: part`${{ formatted: formattedSessions }} sessions`,
              },
            )}`;
            return (
              <div key={entry.provider} className="flex flex-col gap-1">
                <dl className="flex items-baseline justify-between gap-2">
                  <dt className="flex min-w-0 items-center gap-2 text-sm text-foreground">
                    <span
                      aria-hidden
                      className="size-2 shrink-0 rounded-full"
                      style={{ backgroundColor: presentation.color }}
                    />
                    <WorkTimeProviderMark provider={entry.provider} className="size-4" />
                    <span className="flex min-w-0 items-baseline gap-1.5">
                      <span className="truncate">{presentation.label}</span>
                      <span
                        className={cn(
                          "shrink-0 whitespace-nowrap text-2xs text-muted-foreground tabular-nums",
                          figureClass(loadingPartial),
                        )}
                      >
                        {sessionLabel}
                      </span>
                    </span>
                  </dt>
                  <dd
                    className={cn(
                      "shrink-0 text-sm font-medium text-foreground tabular-nums",
                      figureClass(loadingPartial),
                    )}
                  >
                    {formatWorkDuration(entry.totalDurationMs, m)}
                  </dd>
                </dl>
                <p className={cn("text-xs text-muted-foreground", figureClass(loadingPartial))}>
                  {entry.subagentCount > 0
                    ? gt`${{ share: formatPercent(entry.share, undefined, locale) }} of time · ${plural(
                        { count: entry.subagentCount },
                        {
                          one: part`${{ formatted: formatCount(entry.subagentCount, locale) }} subagent`,
                          other: part`${{ formatted: formatCount(entry.subagentCount, locale) }} subagents`,
                        },
                      )}`
                    : gt`${{ share: formatPercent(entry.share, undefined, locale) }} of time · Main ${{ duration: formatWorkDurationCompact(entry.mainDurationMs, m) }}`}
                </p>
              </div>
            );
          })}
        </div>

        <div className="flex min-w-0 flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-medium text-foreground">
              {shownHourly ? gt`Hourly agent work time` : gt`Daily agent work time`}
            </h2>
            <ToggleGroup
              aria-label={gt`Chart grouping`}
              variant="segmented"
              value={[chartMode]}
              onValueChange={(next) => {
                const value = next[0];
                if (value === "provider" || value === "role") setChartMode(value);
              }}
            >
              <Toggle value="provider">{gt`By provider`}</Toggle>
              <Toggle value="role">{gt`Main / Subagents`}</Toggle>
            </ToggleGroup>
          </div>
          <UsageWorkTimeChart
            mode={chartMode}
            providers={activeProviders}
            loading={loadingPartial}
            days={days}
            daily={merged.daily}
            hours={hours}
            hourly={merged.hourly}
            referenceTime={referenceTime}
            resolution={shownHourly ? "hour" : "day"}
            timeZone={shownWindow.timeZone}
            hour12={hour12}
          />
        </div>
      </section>

      <section className="flex flex-col gap-2">
        <h2 className="text-sm font-medium text-foreground">
          <T>Totals</T>
        </h2>
        <dl className="grid grid-cols-2 gap-x-6 gap-y-4 py-1 md:grid-cols-6">
          <Metric
            loading={loadingPartial}
            label={gt`Total agent time`}
            value={formatWorkDuration(merged.totalDurationMs, m)}
          />
          <Metric
            loading={loadingPartial}
            label={gt({ context: "agent work breakdown origin" })`Main agent`}
            value={formatWorkDuration(merged.mainDurationMs, m)}
          />
          <Metric
            loading={loadingPartial}
            label={gt({ context: "agent work breakdown origin" })`Subagents`}
            value={formatWorkDuration(merged.subagentsDurationMs, m)}
          />
          <Metric
            loading={loadingPartial}
            label={gt`Wall time`}
            value={formatWorkDuration(merged.wallDurationMs, m)}
          />
          <Metric loading={loadingPartial} label={gt`Avg parallelism`} value={parallelismText} />
          {shownHourly ? (
            <Metric
              loading={loadingPartial}
              label={gt`Peak concurrency`}
              value={merged.peakConcurrency > 0 ? `${merged.peakConcurrency}×` : "-"}
            />
          ) : (
            <Metric
              loading={loadingPartial}
              label={gt`Active days`}
              value={formatCount(merged.activeDays, locale)}
            />
          )}
        </dl>
        {merged.excludedWaitMs >= 1_000 ? (
          <p className="text-2xs text-muted-foreground tabular-nums">
            <T>
              Excluded <Var>{formatWorkDuration(merged.excludedWaitMs, m)}</Var> waiting for user
              input.
            </T>
          </p>
        ) : null}
      </section>

      {merged.totalDurationMs > 0 ? (
        <section
          className={cn("grid gap-x-12 gap-y-8 lg:grid-cols-2", figureClass(loadingPartial))}
        >
          <UsageShareBar
            label={gt`Work time by role`}
            segments={roleSegments}
            format={(value) => formatWorkDuration(value, m)}
            aside={
              merged.peakConcurrency > 1 ? (
                <span className="text-xs text-muted-foreground tabular-nums">
                  {gt`Peak ${{ count: merged.peakConcurrency }}×`}
                </span>
              ) : undefined
            }
          />
          {providerSegments.length > 1 ? (
            <UsageShareBar
              label={gt`Work time by provider`}
              segments={providerSegments}
              format={(value) => formatWorkDuration(value, m)}
            />
          ) : null}
        </section>
      ) : null}

      <WorkTimeBreakdownSection
        title={gt`Breakdown`}
        sessions={merged.sessions}
        periods={shownHourly ? merged.hourly : merged.daily}
        hours={hours}
        shownHourly={shownHourly}
        timeZone={shownWindow.timeZone}
        hour12={hour12}
        totalDurationMs={merged.totalDurationMs}
        loading={loadingPartial}
        showEnvironmentLabel={showEnvironmentLabel}
      />
    </div>
  );
}
