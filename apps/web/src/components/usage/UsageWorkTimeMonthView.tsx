import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2GetWorkTimeHistoryInput } from "@t3tools/contracts/orchestrationV2";
import {
  buildMonthCalendar,
  calendarHeatLevel,
  enumerateHourStarts,
  formatCount,
  formatDayShort,
  formatPercent,
  makeDayWindow,
} from "@t3tools/shared/usageFormat";
import {
  mergeWorkTimeHistories,
  type MergedWorkTimeHistory,
  type MergedWorkTimePeriod,
} from "@t3tools/shared/workTimeHistory";
import { T, part, plural, useGT, useLocale, useMessages } from "gt-react";
import {
  ActivityIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ClockIcon,
  CpuIcon,
  LayersIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import { cn } from "../../lib/utils";
import { useWorkTimeHistory, type EnvironmentWorkTimeStatus } from "../../state/workTimeHistory";
import { Button } from "../ui/button";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { formatYearMonth } from "./UsageMonthView";
import { UsageWorkTimeChart, type WorkTimeChartMode } from "./UsageWorkTimeChart";
import { WorkTimeBreakdownSection, WorkTimeProviderMark } from "./UsageWorkTimeView";
import {
  formatWorkDuration,
  formatWorkDurationCell,
  formatWorkDurationCompact,
  formatWorkParallelism,
  resolveWorkTimeProviderPresentation,
} from "./usageWorkTimeFormat";

const WEEKDAY_ANCHORS = [
  { id: "mon", ms: Date.UTC(2024, 0, 1) },
  { id: "tue", ms: Date.UTC(2024, 0, 2) },
  { id: "wed", ms: Date.UTC(2024, 0, 3) },
  { id: "thu", ms: Date.UTC(2024, 0, 4) },
  { id: "fri", ms: Date.UTC(2024, 0, 5) },
  { id: "sat", ms: Date.UTC(2024, 0, 6) },
  { id: "sun", ms: Date.UTC(2024, 0, 7) },
] as const;

const TIME_HEAT_CLASSES: Record<0 | 1 | 2 | 3 | 4 | 5, string> = {
  0: "bg-muted/35",
  1: "bg-info/12",
  2: "bg-info/24",
  3: "bg-info/38",
  4: "bg-info/52",
  5: "bg-info/68",
};

function weekdayHeaders(
  locale: string,
): readonly { readonly id: string; readonly label: string }[] {
  const intlLocale = locale === "en" ? "en-US" : locale;
  const style =
    intlLocale.startsWith("zh") || intlLocale.startsWith("ja") || intlLocale.startsWith("ko")
      ? "narrow"
      : "short";
  const formatter = new Intl.DateTimeFormat(intlLocale, { weekday: style, timeZone: "UTC" });
  return WEEKDAY_ANCHORS.map(({ id, ms }) => ({ id, label: formatter.format(new Date(ms)) }));
}

function figureClass(loading: boolean) {
  return cn("transition-opacity", loading && "opacity-40 delay-150");
}

function KpiCard({
  title,
  value,
  sub,
  icon,
  featured = false,
  loading,
}: {
  readonly title: string;
  readonly value: string;
  readonly sub: string;
  readonly icon: ReactNode;
  readonly featured?: boolean;
  readonly loading: boolean;
}) {
  return (
    <div
      className={cn(
        "flex min-w-0 flex-col justify-between gap-2 rounded-xl border border-border bg-card/60 p-4",
        featured && "border-info/35 bg-info/6",
      )}
    >
      <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
        <span className="truncate">{title}</span>
        <span className={featured ? "text-info" : "text-muted-foreground/75"}>{icon}</span>
      </div>
      <div
        className={cn(
          "truncate text-2xl font-semibold tracking-tight text-foreground tabular-nums",
          figureClass(loading),
        )}
      >
        {value}
      </div>
      <p className={cn("truncate text-2xs text-muted-foreground", figureClass(loading))}>{sub}</p>
    </div>
  );
}

function DetailRow({ label, value }: { readonly label: string; readonly value: string }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="font-medium text-foreground tabular-nums">{value}</dd>
    </div>
  );
}

function sliceDayFromMonth(
  environments: readonly EnvironmentWorkTimeStatus[],
  day: string,
  hiddenProviders: ReadonlySet<string>,
): MergedWorkTimeHistory {
  const sources = environments.flatMap((environment) => {
    if (environment.history === null) return [];
    const dayBuckets = environment.history.buckets.filter((bucket) => bucket.day === day);
    const dayPeriods = environment.history.periods.filter((period) => period.day === day);
    const period = dayPeriods[0];
    return [
      {
        environmentId: environment.environmentId,
        environmentLabel: environment.label,
        history: {
          ...environment.history,
          sinceDay: day,
          untilDay: day,
          totalDurationMs: period?.totalDurationMs ?? 0,
          mainDurationMs: period?.mainDurationMs ?? 0,
          subagentsDurationMs: period?.subagentsDurationMs ?? 0,
          wallDurationMs: period?.wallDurationMs ?? 0,
          peakConcurrency: period?.peakConcurrency ?? 0,
          excludedWaitMs: period?.excludedWaitMs ?? 0,
          sessionCount: period?.sessionCount ?? 0,
          subagentCount: period?.subagentCount ?? 0,
          activeDays: (period?.totalDurationMs ?? 0) > 0 ? 1 : 0,
          buckets: dayBuckets,
          periods: dayPeriods,
          sessions: [],
        },
      },
    ];
  });
  return mergeWorkTimeHistories(sources, hiddenProviders);
}

export function UsageWorkTimeMonthView({
  year,
  month,
  today,
  isCurrentMonth,
  merged,
  shownWindow,
  hour12,
  selectedEnvironmentIds,
  selectedEnvironments,
  hiddenProviders,
  loadingPartial,
  showEnvironmentLabel,
  onSelectMonth,
  onJumpToCurrentMonth,
}: {
  readonly year: number;
  readonly month: number;
  readonly today: string;
  readonly isCurrentMonth: boolean;
  readonly merged: MergedWorkTimeHistory;
  readonly shownWindow: OrchestrationV2GetWorkTimeHistoryInput;
  readonly hour12: boolean;
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
  readonly selectedEnvironments: readonly EnvironmentWorkTimeStatus[];
  readonly hiddenProviders: ReadonlySet<string>;
  readonly loadingPartial: boolean;
  readonly showEnvironmentLabel: boolean;
  readonly onSelectMonth: (delta: number) => void;
  readonly onJumpToCurrentMonth: () => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();
  const monthKey = `${year}-${String(month + 1).padStart(2, "0")}`;
  const [selectedDayState, setSelectedDayState] = useState<{
    readonly monthKey: string;
    readonly day: string;
  } | null>(null);
  const selectedDay = selectedDayState?.monthKey === monthKey ? selectedDayState.day : null;
  const setSelectedDay = (day: string | null) =>
    setSelectedDayState(day === null ? null : { monthKey, day });

  const monthLabel = formatYearMonth(year, month, locale);
  const weekdays = weekdayHeaders(locale);
  const calendarCells = buildMonthCalendar(year, month).reduce<
    Array<{ readonly key: string; readonly date: string | null }>
  >((cells, date) => {
    cells.push({ key: date ?? `pad-${cells.length}`, date });
    return cells;
  }, []);

  const dailyByDate = new Map<string, MergedWorkTimePeriod>(
    merged.daily.map((entry) => [entry.day, entry]),
  );
  const peakDayMs = merged.daily.reduce((peak, entry) => Math.max(peak, entry.totalDurationMs), 0);
  const subagentsShare =
    merged.totalDurationMs > 0 ? merged.subagentsDurationMs / merged.totalDurationMs : 0;
  const monthParallelism = formatWorkParallelism(merged.totalDurationMs, merged.wallDurationMs);

  const selectedDaySlice =
    selectedDay === null
      ? null
      : sliceDayFromMonth(selectedEnvironments, selectedDay, hiddenProviders);
  const detail = selectedDaySlice ?? merged;
  const detailParallelism = formatWorkParallelism(detail.totalDurationMs, detail.wallDurationMs);
  const detailCompositionTotal = detail.mainDurationMs + detail.subagentsDurationMs;

  const monthSessionText = gt`${plural(
    { count: merged.sessionCount },
    {
      one: part`${{ formatted: formatCount(merged.sessionCount, locale) }} session`,
      other: part`${{ formatted: formatCount(merged.sessionCount, locale) }} sessions`,
    },
  )}`;
  const monthSubagentText =
    merged.subagentCount > 0
      ? gt`${plural(
          { count: merged.subagentCount },
          {
            one: part`${{ formatted: formatCount(merged.subagentCount, locale) }} subagent`,
            other: part`${{ formatted: formatCount(merged.subagentCount, locale) }} subagents`,
          },
        )}`
      : null;

  return (
    <div aria-busy={loadingPartial} className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-1.5">
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={gt`Previous month`}
            onClick={() => onSelectMonth(-1)}
          >
            <ChevronLeftIcon className="size-4" aria-hidden />
          </Button>
          <span className="min-w-28 text-center text-sm font-medium text-foreground">
            {monthLabel}
          </span>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={gt`Next month`}
            disabled={isCurrentMonth}
            onClick={() => onSelectMonth(1)}
          >
            <ChevronRightIcon className="size-4" aria-hidden />
          </Button>
          <Button
            variant="outline"
            size="xs"
            disabled={isCurrentMonth && selectedDay === null}
            onClick={() => {
              setSelectedDay(null);
              onJumpToCurrentMonth();
            }}
          >
            <T>This month</T>
          </Button>
        </div>
        <span className="text-xs text-muted-foreground">{shownWindow.timeZone}</span>
      </div>

      <section className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <KpiCard
          featured
          loading={loadingPartial}
          title={gt`Agent work time`}
          value={formatWorkDuration(merged.totalDurationMs, m)}
          sub={
            monthSubagentText !== null
              ? `${monthSessionText} · ${monthSubagentText}`
              : monthSessionText
          }
          icon={<ClockIcon className="size-4 shrink-0" aria-hidden />}
        />
        <KpiCard
          loading={loadingPartial}
          title={gt({ context: "agent work breakdown origin" })`Subagents`}
          value={formatWorkDuration(merged.subagentsDurationMs, m)}
          sub={gt`${{ share: formatPercent(subagentsShare, undefined, locale) }} of total · Main ${{ duration: formatWorkDurationCompact(merged.mainDurationMs, m) }}`}
          icon={<LayersIcon className="size-4 shrink-0" aria-hidden />}
        />
        <KpiCard
          loading={loadingPartial}
          title={gt`Wall time`}
          value={formatWorkDuration(merged.wallDurationMs, m)}
          sub={
            merged.peakConcurrency > 0
              ? gt`Avg ${{ ratio: monthParallelism }} · Peak ${{ count: merged.peakConcurrency }}×`
              : gt`Avg ${{ ratio: monthParallelism }}`
          }
          icon={<CpuIcon className="size-4 shrink-0" aria-hidden />}
        />
        <KpiCard
          loading={loadingPartial}
          title={gt`Active days`}
          value={formatCount(merged.activeDays, locale)}
          sub={gt`Peak day · ${{ duration: formatWorkDuration(peakDayMs, m) }}`}
          icon={<ActivityIcon className="size-4 shrink-0" aria-hidden />}
        />
      </section>

      <section className="grid items-start gap-5 xl:grid-cols-[minmax(0,1fr)_18rem]">
        <div className="min-w-0">
          <div className="mb-3">
            <h2 className="text-sm font-medium text-foreground">
              <T>Daily agent work time</T>
            </h2>
            <p className="mt-0.5 text-xs text-muted-foreground">
              <T>Select a day for details · Darker cells mean longer cumulative work time</T>
            </p>
          </div>

          <div className="grid grid-cols-7 gap-1.5 sm:gap-2">
            {weekdays.map((weekday) => (
              <div key={weekday.id} className="pb-1 text-center text-2xs text-muted-foreground">
                {weekday.label}
              </div>
            ))}
            {calendarCells.map(({ key, date }) => {
              if (date === null) {
                return <div key={key} aria-hidden />;
              }
              const entry = dailyByDate.get(date);
              const totalMs = entry?.totalDurationMs ?? 0;
              const heat = calendarHeatLevel(totalMs, peakDayMs);
              const isToday = date === today;
              const isSelected = selectedDay === date;
              const dayNumber = Number(date.slice(-2));
              const displayValue = formatWorkDurationCell(totalMs, m);
              const showRatioBadge =
                entry !== undefined &&
                entry.wallDurationMs > 0 &&
                entry.totalDurationMs / entry.wallDurationMs >= 1.15;
              const ratioText = showRatioBadge
                ? formatWorkParallelism(entry.totalDurationMs, entry.wallDurationMs)
                : null;
              return (
                <button
                  key={date}
                  type="button"
                  aria-pressed={isSelected}
                  aria-label={gt`${{ date: formatDayShort(date, locale) }}: ${{ value: displayValue }}`}
                  onClick={() => setSelectedDay(isSelected ? null : date)}
                  className={cn(
                    "flex min-h-16 min-w-0 cursor-pointer flex-col justify-between rounded-lg border border-border/70 p-1.5 text-left transition-colors hover:border-info/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-info sm:min-h-20 sm:p-2.5",
                    TIME_HEAT_CLASSES[heat],
                    isSelected && "border-info ring-2 ring-inset ring-info/70",
                  )}
                >
                  <span className="flex items-center justify-between gap-1 text-xs text-muted-foreground">
                    <span
                      className={cn(
                        heat >= 4 && "text-foreground",
                        isToday && "font-bold text-foreground underline underline-offset-3",
                      )}
                    >
                      {dayNumber}
                    </span>
                    {ratioText !== null ? (
                      <span className="hidden truncate text-3xs font-medium text-muted-foreground tabular-nums sm:inline">
                        {ratioText}
                      </span>
                    ) : null}
                  </span>
                  <span
                    className={cn(
                      "truncate text-2xs font-medium text-foreground tabular-nums sm:text-xs",
                      displayValue === "-" && "text-muted-foreground/60",
                      figureClass(loadingPartial),
                    )}
                  >
                    {displayValue}
                  </span>
                </button>
              );
            })}
          </div>

          <div className="mt-3 flex flex-wrap items-center justify-end gap-1.5 text-2xs text-muted-foreground">
            <span>
              <T>Less</T>
            </span>
            {([0, 1, 2, 3, 4, 5] as const).map((level) => (
              <span
                key={level}
                aria-hidden
                className={cn(
                  "size-2.5 rounded-xs border border-border/70",
                  TIME_HEAT_CLASSES[level],
                )}
              />
            ))}
            <span>
              <T>More</T>
            </span>
          </div>
        </div>

        <aside aria-live="polite" className="rounded-xl border border-border bg-card/60 p-4">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-sm font-medium text-foreground">
              {selectedDay === null ? <T>Period summary</T> : <T>Day details</T>}
            </h3>
            {selectedDay !== null ? (
              <Button variant="ghost" size="xs" onClick={() => setSelectedDay(null)}>
                <T>Whole month</T>
              </Button>
            ) : null}
          </div>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {selectedDay === null ? monthLabel : formatDayShort(selectedDay, locale)} ·{" "}
            {shownWindow.timeZone}
          </p>

          <p
            className={cn(
              "mt-4 break-words text-3xl font-semibold tracking-tight text-foreground tabular-nums",
              figureClass(loadingPartial),
            )}
          >
            {formatWorkDuration(detail.totalDurationMs, m)}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            <T>Cumulative agent time</T>
          </p>

          <dl className="mt-4 space-y-2.5 text-xs">
            <DetailRow
              label={gt({ context: "agent work breakdown origin" })`Main agent`}
              value={formatWorkDuration(detail.mainDurationMs, m)}
            />
            <DetailRow
              label={gt({ context: "agent work breakdown origin" })`Subagents`}
              value={formatWorkDuration(detail.subagentsDurationMs, m)}
            />
            <DetailRow label={gt`Wall time`} value={formatWorkDuration(detail.wallDurationMs, m)} />
            <DetailRow label={gt`Avg parallelism`} value={detailParallelism} />
            <DetailRow
              label={gt`Peak concurrency`}
              value={detail.peakConcurrency > 0 ? `${detail.peakConcurrency}×` : "-"}
            />
            <DetailRow label={gt`Sessions`} value={formatCount(detail.sessionCount, locale)} />
          </dl>

          {detailCompositionTotal <= 0 ? (
            <p className="mt-4 text-xs text-muted-foreground">
              <T>No agent work recorded in this window.</T>
            </p>
          ) : (
            <>
              <div aria-hidden className="mt-4 flex h-1.5 overflow-hidden rounded-full bg-muted">
                <span
                  className="bg-foreground/75"
                  style={{
                    width: `${(detail.mainDurationMs / detailCompositionTotal) * 100}%`,
                  }}
                />
                <span
                  className="bg-info"
                  style={{
                    width: `${(detail.subagentsDurationMs / detailCompositionTotal) * 100}%`,
                  }}
                />
              </div>
              <p className="mt-2 text-2xs leading-relaxed text-muted-foreground">
                <T>Main agent / subagents share</T>
              </p>
            </>
          )}

          {detail.providers.length > 0 ? (
            <div className="mt-4 space-y-2 border-t border-border pt-3">
              {detail.providers.map((entry) => {
                const presentation = resolveWorkTimeProviderPresentation(entry.provider, m);
                return (
                  <div
                    key={entry.provider}
                    className="flex items-center justify-between gap-2 text-xs"
                  >
                    <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
                      <WorkTimeProviderMark provider={entry.provider} className="size-3.5" />
                      <span className="truncate">{presentation.label}</span>
                    </span>
                    <span className="shrink-0 font-medium text-foreground tabular-nums">
                      {formatWorkDuration(entry.totalDurationMs, m)}
                    </span>
                  </div>
                );
              })}
            </div>
          ) : null}
        </aside>
      </section>

      {selectedDay !== null ? (
        <UsageWorkTimeSelectedDayDetail
          key={selectedDay}
          day={selectedDay}
          today={today}
          timeZone={shownWindow.timeZone}
          hour12={hour12}
          fallbackMerged={detail}
          selectedEnvironmentIds={selectedEnvironmentIds}
          hiddenProviders={hiddenProviders}
          showEnvironmentLabel={showEnvironmentLabel}
          onClearDay={() => setSelectedDay(null)}
        />
      ) : (
        <WorkTimeBreakdownSection
          title={gt`Breakdown`}
          sessions={merged.sessions}
          periods={merged.daily}
          hours={[]}
          shownHourly={false}
          timeZone={shownWindow.timeZone}
          hour12={hour12}
          totalDurationMs={merged.totalDurationMs}
          loading={loadingPartial}
          showEnvironmentLabel={showEnvironmentLabel}
        />
      )}
    </div>
  );
}

function UsageWorkTimeSelectedDayDetail({
  day,
  today,
  timeZone,
  hour12,
  fallbackMerged,
  selectedEnvironmentIds,
  hiddenProviders,
  showEnvironmentLabel,
  onClearDay,
}: {
  readonly day: string;
  readonly today: string;
  readonly timeZone: string;
  readonly hour12: boolean;
  readonly fallbackMerged: MergedWorkTimeHistory;
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
  readonly hiddenProviders: ReadonlySet<string>;
  readonly showEnvironmentLabel: boolean;
  readonly onClearDay: () => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const [chartMode, setChartMode] = useState<WorkTimeChartMode>("provider");
  const [dayWindow] = useState<OrchestrationV2GetWorkTimeHistoryInput>(() => {
    const raw = makeDayWindow(day, timeZone);
    return {
      sinceDay: raw.sinceDay,
      untilDay: raw.untilDay,
      timeZone: raw.timeZone,
      resolution: "hour",
      ...(raw.sinceTime === undefined ? {} : { sinceTime: raw.sinceTime }),
      ...(raw.untilTime === undefined ? {} : { untilTime: raw.untilTime }),
    };
  });
  const {
    merged: answeredDayHistory,
    selectedEnvironments: dayEnvironments,
    isPending,
  } = useWorkTimeHistory(dayWindow, selectedEnvironmentIds, hiddenProviders, true);

  const hasHourlyAnswer = !isPending && dayEnvironments.some((env) => env.history !== null);
  const activeMerged = hasHourlyAnswer ? answeredDayHistory : fallbackMerged;
  const hours =
    dayWindow.sinceTime === undefined || dayWindow.untilTime === undefined
      ? []
      : enumerateHourStarts(dayWindow.sinceTime, dayWindow.untilTime);
  const activeProviders = activeMerged.providers.map((entry) => entry.provider);
  const referenceTime = day === today ? dayWindow.sinceTime : undefined;

  return (
    <div className="flex flex-col gap-6 border-t border-border pt-6">
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-medium text-foreground">
            {gt`${{ date: formatDayShort(day, locale) }} · Hourly agent work time`}
          </h2>
          <div className="flex items-center gap-2">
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
            <Button variant="ghost" size="xs" onClick={onClearDay}>
              <T>Back to whole month</T>
            </Button>
          </div>
        </div>
        <UsageWorkTimeChart
          mode={chartMode}
          providers={activeProviders}
          loading={isPending}
          days={[day]}
          daily={activeMerged.daily}
          hours={hours}
          hourly={activeMerged.hourly}
          referenceTime={referenceTime}
          resolution="hour"
          timeZone={timeZone}
          hour12={hour12}
        />
      </div>

      <WorkTimeBreakdownSection
        title={gt`${{ date: formatDayShort(day, locale) }} · Breakdown`}
        sessions={activeMerged.sessions}
        periods={activeMerged.hourly}
        hours={hours}
        shownHourly
        timeZone={timeZone}
        hour12={hour12}
        totalDurationMs={activeMerged.totalDurationMs}
        loading={isPending}
        showEnvironmentLabel={showEnvironmentLabel}
      />
    </div>
  );
}
