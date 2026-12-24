import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { UsageProviderKind, UsageSummaryInput } from "@t3tools/contracts/usage";
import {
  buildMonthCalendar,
  calendarHeatLevel,
  enumerateHourStarts,
  formatCount,
  formatDayShort,
  formatPercent,
  formatTokens,
  formatUsd,
  makeDayWindow,
} from "@t3tools/shared/usageFormat";
import {
  isModelCostUnknown,
  type DailyTotals,
  type HourlyTotals,
  type MergedUsage,
} from "@t3tools/shared/usageMerge";
import {
  ActivityIcon,
  ArrowDownLeftIcon,
  ArrowUpRightIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CoinsIcon,
  ShieldCheckIcon,
  ZapIcon,
} from "lucide-react";
import { T, part, plural, useGT, useLocale } from "gt-react";
import { useState } from "react";

import {
  mergeAnsweredUsage,
  type EnvironmentUsageStatus,
} from "@t3tools/client-runtime/state/usage-selection";
import { cn } from "../../lib/utils";
import { useUsage } from "../../state/usage";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { Button } from "../ui/button";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { UsageModelDialog } from "./UsageModelDialog";
import { UsageProviderChart } from "./UsageProviderChart";
import {
  breakdownHourLabel,
  modelShare,
  sortModelsByTokens,
  tokenCacheHitRate,
} from "./usageBreakdown";
import {
  PROVIDER_ORDER,
  PROVIDER_PRESENTATION,
  providersWithUsage,
  rankProvidersByMetric,
} from "./usageProviders";

const WEEKDAY_ANCHORS = [
  { id: "mon", ms: Date.UTC(2024, 0, 1) },
  { id: "tue", ms: Date.UTC(2024, 0, 2) },
  { id: "wed", ms: Date.UTC(2024, 0, 3) },
  { id: "thu", ms: Date.UTC(2024, 0, 4) },
  { id: "fri", ms: Date.UTC(2024, 0, 5) },
  { id: "sat", ms: Date.UTC(2024, 0, 6) },
  { id: "sun", ms: Date.UTC(2024, 0, 7) },
] as const;

export function formatYearMonth(year: number, monthIndex: number, locale?: string): string {
  const intlLocale = locale === undefined || locale === "en" ? "en-US" : locale;
  return new Intl.DateTimeFormat(intlLocale, {
    year: "numeric",
    month: "long",
    timeZone: "UTC",
  }).format(new Date(Date.UTC(year, monthIndex, 1)));
}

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

const TOKEN_HEAT_CLASSES: Record<0 | 1 | 2 | 3 | 4 | 5, string> = {
  0: "bg-muted/35",
  1: "bg-info/12",
  2: "bg-info/24",
  3: "bg-info/38",
  4: "bg-info/52",
  5: "bg-info/68",
};

const COST_HEAT_CLASSES: Record<0 | 1 | 2 | 3 | 4 | 5, string> = {
  0: "bg-muted/35",
  1: "bg-success/12",
  2: "bg-success/24",
  3: "bg-success/38",
  4: "bg-success/52",
  5: "bg-success/68",
};

function stripHiddenProviders(
  environments: readonly EnvironmentUsageStatus[],
  hiddenProviders: ReadonlySet<UsageProviderKind>,
): readonly EnvironmentUsageStatus[] {
  if (hiddenProviders.size === 0) return environments;
  return environments.map((environment) =>
    environment.summary === null
      ? environment
      : {
          ...environment,
          summary: {
            ...environment.summary,
            buckets: environment.summary.buckets.filter(
              (bucket) => !hiddenProviders.has(bucket.provider),
            ),
            sources: environment.summary.sources.filter(
              (source) => !hiddenProviders.has(source.fingerprint.provider),
            ),
          },
        },
  );
}

function figureClass(loading: boolean) {
  return cn("transition-opacity", loading && "opacity-40 delay-150");
}

function formatDayValue(day: DailyTotals | undefined, metric: "tokens" | "cost", locale: string) {
  if (
    day === undefined ||
    (day.totalTokens === 0 && day.costUsd === 0 && (day.records ?? 0) === 0)
  ) {
    return "-";
  }
  return metric === "cost" ? formatUsd(day.costUsd, locale) : formatTokens(day.totalTokens, locale);
}

export function UsageMonthView({
  year,
  month,
  today,
  isCurrentMonth,
  merged,
  shownWindow,
  days,
  hour12,
  metric,
  selectedEnvironmentIds,
  selectedEnvironments,
  hiddenProviders,
  loadingPartial,
  onSelectMonth,
  onJumpToCurrentMonth,
  onSetPrice,
}: {
  readonly year: number;
  readonly month: number;
  readonly today: string;
  readonly isCurrentMonth: boolean;
  readonly merged: MergedUsage;
  readonly shownWindow: UsageSummaryInput;
  readonly days: readonly string[];
  readonly hour12: boolean;
  readonly metric: "tokens" | "cost";
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
  readonly selectedEnvironments: readonly EnvironmentUsageStatus[];
  readonly hiddenProviders: ReadonlySet<UsageProviderKind>;
  readonly loadingPartial: boolean;
  readonly onSelectMonth: (delta: number) => void;
  readonly onJumpToCurrentMonth: () => void;
  readonly onSetPrice: (model: string) => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const monthKey = `${year}-${String(month + 1).padStart(2, "0")}`;
  const [selectedDayState, setSelectedDayState] = useState<{
    readonly monthKey: string;
    readonly day: string;
  } | null>(null);
  const selectedDay = selectedDayState?.monthKey === monthKey ? selectedDayState.day : null;
  const setSelectedDay = (day: string | null) =>
    setSelectedDayState(day === null ? null : { monthKey, day });

  const isCost = metric === "cost";
  const heatClasses = isCost ? COST_HEAT_CLASSES : TOKEN_HEAT_CLASSES;
  const monthLabel = formatYearMonth(year, month, locale);
  const weekdays = weekdayHeaders(locale);
  const calendarCells = buildMonthCalendar(year, month).reduce<
    Array<{ readonly key: string; readonly date: string | null }>
  >((cells, date) => {
    cells.push({ key: date ?? `pad-${cells.length}`, date });
    return cells;
  }, []);

  const dailyByDate = new Map(merged.daily.map((entry) => [entry.day, entry]));
  const amountOf = (entry: DailyTotals) => (isCost ? entry.costUsd : entry.totalTokens);
  const peakDayValue = merged.daily.reduce((peak, entry) => Math.max(peak, amountOf(entry)), 0);
  const activeDays = merged.daily.filter(
    (entry) => entry.totalTokens > 0 || entry.costUsd > 0 || (entry.records ?? 0) > 0,
  ).length;

  const totalInputTokens =
    merged.uncachedInputTokens + merged.cachedInputTokens + merged.cacheCreationTokens;
  const monthCacheHitRate = tokenCacheHitRate(merged);
  const inputCostUsd =
    merged.categoryCost.input + merged.categoryCost.cacheRead + merged.categoryCost.cacheWrite;
  const pricedRecords = Math.round(merged.records * (1 - merged.costQuality.unpricedShare));
  const coverageLabel =
    merged.records > 0 ? formatPercent(1 - merged.costQuality.unpricedShare, 1, locale) : "-";

  const filteredEnvironments = stripHiddenProviders(selectedEnvironments, hiddenProviders);
  const selectedDayUsage =
    selectedDay === null
      ? null
      : mergeAnsweredUsage(filteredEnvironments, (bucket) => bucket.day === selectedDay);
  const detail = selectedDayUsage ?? merged;
  const detailInputTokens =
    detail.uncachedInputTokens + detail.cachedInputTokens + detail.cacheCreationTokens;
  const detailCacheHitRate = tokenCacheHitRate(detail);
  const detailHasUnpriced = isCost && detail.costQuality.unpricedShare > 0;
  const detailProviders = rankProvidersByMetric(
    providersWithUsage(detail.providers),
    detail.providers,
    metric,
  );

  const compositionParts = isCost
    ? [
        {
          key: "input",
          value: detail.categoryCost.input,
          className: "bg-success",
        },
        {
          key: "cache",
          value: detail.categoryCost.cacheRead + detail.categoryCost.cacheWrite,
          className: "bg-guest",
        },
        {
          key: "output",
          value: detail.categoryCost.output,
          className: "bg-info",
        },
      ]
    : [
        {
          key: "input",
          value: detail.uncachedInputTokens + detail.cacheCreationTokens,
          className: "bg-info",
        },
        {
          key: "cache",
          value: detail.cachedInputTokens,
          className: "bg-guest",
        },
        {
          key: "output",
          value: detail.outputTokens,
          className: "bg-success",
        },
      ];
  const compositionTotal = compositionParts.reduce((sum, item) => sum + item.value, 0);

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
        {isCost ? (
          <>
            <KpiCard
              featured
              accent="cost"
              loading={loadingPartial}
              title={gt`Equivalent API cost`}
              value={formatUsd(merged.costUsd, locale)}
              sub={gt`USD · Reference API estimate`}
              icon={<CoinsIcon className="size-4 shrink-0" aria-hidden />}
            />
            <KpiCard
              loading={loadingPartial}
              title={gt`Input cost`}
              value={formatUsd(inputCostUsd, locale)}
              sub={gt`Includes cache read · ${{ amount: formatUsd(merged.categoryCost.cacheRead, locale) }}`}
              icon={<ArrowDownLeftIcon className="size-4 shrink-0" aria-hidden />}
            />
            <KpiCard
              loading={loadingPartial}
              title={gt`Output cost`}
              value={formatUsd(merged.categoryCost.output, locale)}
              sub={gt`Peak day · ${{ amount: formatUsd(peakDayValue, locale) }}`}
              icon={<ArrowUpRightIcon className="size-4 shrink-0" aria-hidden />}
            />
            <KpiCard
              loading={loadingPartial}
              title={gt`Pricing coverage`}
              value={coverageLabel}
              sub={gt`${{ priced: formatCount(pricedRecords, locale) }} / ${{ total: formatCount(merged.records, locale) }} · ${plural(
                { count: activeDays },
                {
                  one: part`${{ formatted: formatCount(activeDays, locale) }} active day`,
                  other: part`${{ formatted: formatCount(activeDays, locale) }} active days`,
                },
              )}`}
              icon={<ShieldCheckIcon className="size-4 shrink-0" aria-hidden />}
            />
          </>
        ) : (
          <>
            <KpiCard
              featured
              accent="tokens"
              loading={loadingPartial}
              title={gt`Total tokens`}
              value={formatTokens(merged.totalTokens, locale)}
              sub={gt`${plural(
                { count: merged.sessions },
                {
                  one: part`${{ formatted: formatCount(merged.sessions, locale) }} session`,
                  other: part`${{ formatted: formatCount(merged.sessions, locale) }} sessions`,
                },
              )}`}
              icon={<ZapIcon className="size-4 shrink-0" aria-hidden />}
            />
            <KpiCard
              loading={loadingPartial}
              title={gt`Input tokens`}
              value={formatTokens(totalInputTokens, locale)}
              sub={
                monthCacheHitRate === null
                  ? gt`Cache read · ${{ amount: formatTokens(merged.cachedInputTokens, locale) }}`
                  : gt`Cache read · ${{ amount: formatTokens(merged.cachedInputTokens, locale) }} · Hit rate ${{ rate: formatPercent(monthCacheHitRate, undefined, locale) }}`
              }
              icon={<ArrowDownLeftIcon className="size-4 shrink-0" aria-hidden />}
            />
            <KpiCard
              loading={loadingPartial}
              title={gt`Output tokens`}
              value={formatTokens(merged.outputTokens, locale)}
              sub={gt`Cache savings · ${{ amount: formatUsd(merged.costQuality.cacheSavingsUsd, locale) }}`}
              icon={<ArrowUpRightIcon className="size-4 shrink-0" aria-hidden />}
            />
            <KpiCard
              loading={loadingPartial}
              title={gt`Active days`}
              value={formatCount(activeDays, locale)}
              sub={gt`Peak day · ${{ amount: formatTokens(peakDayValue, locale) }}`}
              icon={<ActivityIcon className="size-4 shrink-0" aria-hidden />}
            />
          </>
        )}
      </section>

      <section className="grid items-start gap-5 xl:grid-cols-[minmax(0,1fr)_18rem]">
        <div className="min-w-0">
          <div className="mb-3">
            <h2 className="text-sm font-medium text-foreground">
              {isCost ? <T>Daily API cost</T> : <T>Daily usage calendar</T>}
            </h2>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {isCost ? (
                <T>Select a day for details · Darker cells mean higher cost · USD</T>
              ) : (
                <T>Select a day for details · Darker cells mean higher usage</T>
              )}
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
              const heat = calendarHeatLevel(entry ? amountOf(entry) : 0, peakDayValue);
              const isToday = date === today;
              const isSelected = selectedDay === date;
              const hasPartialPricing = isCost && (entry?.unpricedRecords ?? 0) > 0;
              const dayNumber = Number(date.slice(-2));
              const displayValue = formatDayValue(entry, metric, locale);
              return (
                <button
                  key={date}
                  type="button"
                  aria-pressed={isSelected}
                  aria-label={gt`${{ date: formatDayShort(date, locale) }}: ${{ value: displayValue }}`}
                  onClick={() => setSelectedDay(isSelected ? null : date)}
                  className={cn(
                    "flex min-h-16 min-w-0 cursor-pointer flex-col justify-between rounded-lg border border-border/70 p-1.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset sm:min-h-20 sm:p-2.5",
                    isCost
                      ? "hover:border-success/70 focus-visible:ring-success"
                      : "hover:border-info/70 focus-visible:ring-info",
                    heatClasses[heat],
                    isSelected &&
                      (isCost
                        ? "border-success ring-2 ring-inset ring-success/70"
                        : "border-info ring-2 ring-inset ring-info/70"),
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
                    {hasPartialPricing ? (
                      <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-warning" />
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
            {isCost && merged.costQuality.unpricedShare > 0 ? (
              <span className="mr-auto flex items-center gap-1.5">
                <span aria-hidden className="size-1.5 rounded-full bg-warning" />
                <T>Some records unpriced</T>
              </span>
            ) : null}
            <span>
              <T>Less</T>
            </span>
            {([0, 1, 2, 3, 4, 5] as const).map((level) => (
              <span
                key={level}
                aria-hidden
                className={cn("size-2.5 rounded-xs border border-border/70", heatClasses[level])}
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
            {isCost ? formatUsd(detail.costUsd, locale) : formatTokens(detail.totalTokens, locale)}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            {isCost ? <T>USD · API estimate</T> : <T>Processed tokens</T>}
          </p>
          {isCost ? (
            <p className="mt-1 text-2xs text-muted-foreground tabular-nums">
              {gt`${{ tokens: formatTokens(detail.totalTokens, locale) }} ${plural(
                { n: Math.round(detail.totalTokens) },
                { one: "token", other: "tokens" },
              )}`}
            </p>
          ) : null}

          <dl className="mt-4 space-y-2.5 text-xs">
            {isCost ? (
              <>
                <DetailRow
                  label={gt`Uncached input`}
                  value={formatUsd(detail.categoryCost.input, locale)}
                />
                <DetailRow
                  label={gt`Cache read`}
                  value={formatUsd(detail.categoryCost.cacheRead, locale)}
                />
                {detail.categoryCost.cacheWrite > 0 ? (
                  <DetailRow
                    label={gt`Cache write`}
                    value={formatUsd(detail.categoryCost.cacheWrite, locale)}
                  />
                ) : null}
                <DetailRow
                  label={gt({ context: "output tokens" })`Output`}
                  value={formatUsd(detail.categoryCost.output, locale)}
                />
                <DetailRow
                  label={gt`Cache savings`}
                  value={formatUsd(detail.costQuality.cacheSavingsUsd, locale)}
                />
              </>
            ) : (
              <>
                <DetailRow
                  label={gt({ context: "input tokens" })`Input`}
                  value={formatTokens(detailInputTokens, locale)}
                />
                <DetailRow
                  label={gt({ context: "output tokens" })`Output`}
                  value={formatTokens(detail.outputTokens, locale)}
                />
                <DetailRow
                  label={gt`Cache read`}
                  value={formatTokens(detail.cachedInputTokens, locale)}
                />
                <DetailRow
                  label={gt`Cache hit rate`}
                  value={
                    detailCacheHitRate === null
                      ? "-"
                      : formatPercent(detailCacheHitRate, undefined, locale)
                  }
                />
                {detail.cacheCreationTokens > 0 ? (
                  <DetailRow
                    label={gt`Cache write`}
                    value={formatTokens(detail.cacheCreationTokens, locale)}
                  />
                ) : null}
                <DetailRow label={gt`API estimate`} value={formatUsd(detail.costUsd, locale)} />
              </>
            )}
          </dl>

          {detail.totalTokens === 0 && detail.costUsd === 0 ? (
            <p className="mt-4 text-xs text-muted-foreground">
              <T>No activity in this window.</T>
            </p>
          ) : (
            <>
              <div aria-hidden className="mt-4 flex h-1.5 overflow-hidden rounded-full bg-muted">
                {compositionParts.map((segment) => (
                  <span
                    key={segment.key}
                    className={segment.className}
                    style={{
                      width: `${compositionTotal > 0 ? (segment.value / compositionTotal) * 100 : 0}%`,
                    }}
                  />
                ))}
              </div>
              <p className="mt-2 text-2xs leading-relaxed text-muted-foreground">
                {isCost ? (
                  <T>Input / cache / output cost mix</T>
                ) : (
                  <T>Input / cache read / output token mix</T>
                )}
              </p>
              {detailHasUnpriced ? (
                <p className="mt-2.5 text-2xs text-warning-foreground">
                  <T>Matched prices only; estimate is partial.</T>
                </p>
              ) : null}
            </>
          )}

          {detailProviders.length > 0 ? (
            <div className="mt-4 space-y-2 border-t border-border pt-3">
              {detailProviders.map((provider) => {
                const entry = detail.providers.find((item) => item.provider === provider);
                const presentation = PROVIDER_PRESENTATION[provider];
                return (
                  <div key={provider} className="flex items-center justify-between gap-2 text-xs">
                    <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
                      <ProviderInstanceIcon
                        driverKind={presentation.driverKind}
                        displayName={presentation.label}
                        iconClassName="size-3.5"
                      />
                      <span className="truncate">{presentation.label}</span>
                    </span>
                    <span className="shrink-0 font-medium text-foreground tabular-nums">
                      {isCost
                        ? formatUsd(entry?.costUsd ?? 0, locale)
                        : formatTokens(entry?.totalTokens ?? 0, locale)}
                    </span>
                  </div>
                );
              })}
            </div>
          ) : null}
        </aside>
      </section>

      {selectedDay !== null ? (
        <UsageSelectedDayDetail
          key={selectedDay}
          day={selectedDay}
          today={today}
          timeZone={shownWindow.timeZone}
          hour12={hour12}
          metric={metric}
          fallbackMerged={detail}
          fallbackEnvironments={filteredEnvironments}
          selectedEnvironmentIds={selectedEnvironmentIds}
          hiddenProviders={hiddenProviders}
          onSetPrice={onSetPrice}
          onClearDay={() => setSelectedDay(null)}
        />
      ) : (
        <UsageMonthBreakdown
          merged={merged}
          environments={filteredEnvironments}
          days={days}
          timeZone={shownWindow.timeZone}
          hour12={hour12}
          metric={metric}
          loadingPartial={loadingPartial}
          onSetPrice={onSetPrice}
        />
      )}
    </div>
  );
}

function UsageSelectedDayDetail({
  day,
  today,
  timeZone,
  hour12,
  metric,
  fallbackMerged,
  fallbackEnvironments,
  selectedEnvironmentIds,
  hiddenProviders,
  onSetPrice,
  onClearDay,
}: {
  readonly day: string;
  readonly today: string;
  readonly timeZone: string;
  readonly hour12: boolean;
  readonly metric: "tokens" | "cost";
  readonly fallbackMerged: MergedUsage;
  readonly fallbackEnvironments: readonly EnvironmentUsageStatus[];
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
  readonly hiddenProviders: ReadonlySet<UsageProviderKind>;
  readonly onSetPrice: (model: string) => void;
  readonly onClearDay: () => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const [breakdown, setBreakdown] = useState<"model" | "time">("model");
  const [selectedModelKey, setSelectedModelKey] = useState<string | null>(null);
  const [dayWindow] = useState(() => makeDayWindow(day, timeZone));
  const {
    merged: answeredDayUsage,
    selectedEnvironments: dayEnvironments,
    isPending,
  } = useUsage(dayWindow, selectedEnvironmentIds, hiddenProviders);

  const hasHourlyAnswer = !isPending && dayEnvironments.some((env) => env.summary !== null);
  const activeMerged = hasHourlyAnswer ? answeredDayUsage : fallbackMerged;
  const activeEnvironments = hasHourlyAnswer
    ? stripHiddenProviders(dayEnvironments, hiddenProviders)
    : fallbackEnvironments;
  const hours =
    dayWindow.sinceTime === undefined || dayWindow.untilTime === undefined
      ? []
      : enumerateHourStarts(dayWindow.sinceTime, dayWindow.untilTime);
  const activeProviders = PROVIDER_ORDER.filter((provider) =>
    providersWithUsage(activeMerged.providers).includes(provider),
  );
  const referenceTime = day === today ? dayWindow.sinceTime : undefined;
  const breakdownModels =
    breakdown === "model" && metric === "tokens"
      ? sortModelsByTokens(activeMerged.models)
      : activeMerged.models;
  const breakdownPeak = breakdownModels.reduce(
    (peak, model) => Math.max(peak, metric === "tokens" ? model.totalTokens : model.costUsd),
    0,
  );
  const hourlyRows: readonly HourlyTotals[] = activeMerged.hourly.toReversed();
  const selectedModel =
    selectedModelKey === null
      ? undefined
      : activeMerged.models.find(
          (candidate) => `${candidate.provider}:${candidate.model}` === selectedModelKey,
        );

  return (
    <div className="flex flex-col gap-6 border-t border-border pt-6">
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-medium text-foreground">
            {metric === "tokens"
              ? gt`${{ date: formatDayShort(day, locale) }} · Hourly processed tokens`
              : gt`${{ date: formatDayShort(day, locale) }} · Hourly cost`}
          </h2>
          <Button variant="ghost" size="xs" onClick={onClearDay}>
            <T>Back to whole month</T>
          </Button>
        </div>
        <UsageProviderChart
          providers={activeProviders}
          loadingProviders={isPending ? new Set(activeProviders) : new Set()}
          days={[day]}
          daily={activeMerged.daily}
          hours={hours}
          hourly={activeMerged.hourly}
          metric={metric}
          referenceTime={referenceTime}
          resolution="hour"
          timeZone={timeZone}
          hour12={hour12}
        />
      </div>

      <section className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-sm font-medium text-foreground">
            {gt`${{ date: formatDayShort(day, locale) }} · Breakdown`}
          </h2>
          <ToggleGroup
            aria-label={gt`Usage breakdown`}
            variant="segmented"
            value={[breakdown]}
            onValueChange={(next) => {
              const value = next[0];
              if (value === "model" || value === "time") setBreakdown(value);
            }}
          >
            <Toggle value="model">{gt`Model`}</Toggle>
            <Toggle value="time">{gt`Hour`}</Toggle>
          </ToggleGroup>
        </div>

        {breakdown === "model" ? (
          <MonthModelTable
            models={breakdownModels}
            peak={breakdownPeak}
            metric={metric}
            loading={false}
            onSelectModel={setSelectedModelKey}
          />
        ) : (
          <div
            className="overflow-x-auto outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            role="region"
            aria-label={gt`Usage breakdown by time`}
            tabIndex={0}
          >
            <table className="w-full text-sm whitespace-nowrap">
              <colgroup>
                <col className="w-2/5" />
              </colgroup>
              <thead>
                <tr className="border-b border-border text-left text-xs text-muted-foreground">
                  <th className="py-2 pl-2 font-normal">{gt`Hour`}</th>
                  {activeProviders.map((provider) => (
                    <th key={provider} className="py-2 pl-4 text-right font-normal">
                      {PROVIDER_PRESENTATION[provider].label}
                    </th>
                  ))}
                  <th className="py-2 pl-4 text-right font-normal">
                    <T>Total</T>
                  </th>
                  <th className="py-2 pr-2 pl-4 text-right font-normal">
                    <T>Tokens</T>
                  </th>
                </tr>
              </thead>
              <tbody>
                {hourlyRows.length === 0 ? (
                  <tr>
                    <td
                      colSpan={activeProviders.length + 3}
                      className="py-6 text-center text-muted-foreground"
                    >
                      <T>No activity in this window.</T>
                    </td>
                  </tr>
                ) : (
                  hourlyRows.map((period) => (
                    <tr
                      key={period.hourStart}
                      className="border-b border-border/50 transition-colors hover:bg-muted/50"
                    >
                      <td className="py-2 pl-2 text-foreground">
                        {breakdownHourLabel(period.hourStart, hours, timeZone, hour12, locale)}
                      </td>
                      {activeProviders.map((provider) => (
                        <td
                          key={provider}
                          className={cn(
                            "py-2 pl-4 text-right text-muted-foreground tabular-nums",
                            figureClass(isPending),
                          )}
                        >
                          {formatUsd(period.byProvider.get(provider)?.costUsd ?? 0, locale)}
                        </td>
                      ))}
                      <td
                        className={cn(
                          "py-2 pl-4 text-right text-foreground tabular-nums",
                          figureClass(isPending),
                        )}
                      >
                        {formatUsd(period.costUsd, locale)}
                      </td>
                      <td
                        className={cn(
                          "py-2 pr-2 pl-4 text-right text-muted-foreground tabular-nums",
                          figureClass(isPending),
                        )}
                      >
                        {formatTokens(period.totalTokens, locale)}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {selectedModel !== undefined ? (
        <UsageModelDialog
          model={selectedModel}
          environments={activeEnvironments}
          metric={metric}
          chartWindow={{
            days: [day],
            hours,
            resolution: "hour",
            timeZone,
            referenceTime,
            hour12,
          }}
          onSetPrice={() => {
            setSelectedModelKey(null);
            onSetPrice(selectedModel.model);
          }}
          onClose={() => setSelectedModelKey(null)}
        />
      ) : null}
    </div>
  );
}

function UsageMonthBreakdown({
  merged,
  environments,
  days,
  timeZone,
  hour12,
  metric,
  loadingPartial,
  onSetPrice,
}: {
  readonly merged: MergedUsage;
  readonly environments: readonly EnvironmentUsageStatus[];
  readonly days: readonly string[];
  readonly timeZone: string;
  readonly hour12: boolean;
  readonly metric: "tokens" | "cost";
  readonly loadingPartial: boolean;
  readonly onSetPrice: (model: string) => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const [breakdown, setBreakdown] = useState<"model" | "time">("model");
  const [selectedModelKey, setSelectedModelKey] = useState<string | null>(null);
  const activeProviders = PROVIDER_ORDER.filter((provider) =>
    providersWithUsage(merged.providers).includes(provider),
  );
  const breakdownModels =
    breakdown === "model" && metric === "tokens"
      ? sortModelsByTokens(merged.models)
      : merged.models;
  const breakdownPeak = breakdownModels.reduce(
    (peak, model) => Math.max(peak, metric === "tokens" ? model.totalTokens : model.costUsd),
    0,
  );
  const dailyRows = merged.daily.toReversed();
  const selectedModel =
    selectedModelKey === null
      ? undefined
      : merged.models.find(
          (candidate) => `${candidate.provider}:${candidate.model}` === selectedModelKey,
        );

  return (
    <section className="flex flex-col gap-3 border-t border-border pt-6">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-sm font-medium text-foreground">
          <T>Breakdown</T>
        </h2>
        <ToggleGroup
          aria-label={gt`Usage breakdown`}
          variant="segmented"
          value={[breakdown]}
          onValueChange={(next) => {
            const value = next[0];
            if (value === "model" || value === "time") setBreakdown(value);
          }}
        >
          <Toggle value="model">{gt`Model`}</Toggle>
          <Toggle value="time">{gt`Day`}</Toggle>
        </ToggleGroup>
      </div>

      {breakdown === "model" ? (
        <MonthModelTable
          models={breakdownModels}
          peak={breakdownPeak}
          metric={metric}
          loading={loadingPartial}
          onSelectModel={setSelectedModelKey}
        />
      ) : (
        <div
          className="overflow-x-auto outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          role="region"
          aria-label={gt`Usage breakdown by time`}
          tabIndex={0}
        >
          <table className="w-full text-sm whitespace-nowrap">
            <colgroup>
              <col className="w-2/5" />
            </colgroup>
            <thead>
              <tr className="border-b border-border text-left text-xs text-muted-foreground">
                <th className="py-2 pl-2 font-normal">{gt`Day`}</th>
                {activeProviders.map((provider) => (
                  <th key={provider} className="py-2 pl-4 text-right font-normal">
                    {PROVIDER_PRESENTATION[provider].label}
                  </th>
                ))}
                <th className="py-2 pl-4 text-right font-normal">
                  <T>Total</T>
                </th>
                <th className="py-2 pr-2 pl-4 text-right font-normal">
                  <T>Tokens</T>
                </th>
              </tr>
            </thead>
            <tbody>
              {dailyRows.length === 0 ? (
                <tr>
                  <td
                    colSpan={activeProviders.length + 3}
                    className="py-6 text-center text-muted-foreground"
                  >
                    <T>No activity in this window.</T>
                  </td>
                </tr>
              ) : (
                dailyRows.map((period) => (
                  <tr
                    key={period.day}
                    className="border-b border-border/50 transition-colors hover:bg-muted/50"
                  >
                    <td className="py-2 pl-2 text-foreground">
                      {formatDayShort(period.day, locale)}
                    </td>
                    {activeProviders.map((provider) => (
                      <td
                        key={provider}
                        className={cn(
                          "py-2 pl-4 text-right text-muted-foreground tabular-nums",
                          figureClass(loadingPartial),
                        )}
                      >
                        {formatUsd(period.byProvider.get(provider)?.costUsd ?? 0, locale)}
                      </td>
                    ))}
                    <td
                      className={cn(
                        "py-2 pl-4 text-right text-foreground tabular-nums",
                        figureClass(loadingPartial),
                      )}
                    >
                      {formatUsd(period.costUsd, locale)}
                    </td>
                    <td
                      className={cn(
                        "py-2 pr-2 pl-4 text-right text-muted-foreground tabular-nums",
                        figureClass(loadingPartial),
                      )}
                    >
                      {formatTokens(period.totalTokens, locale)}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      )}

      {selectedModel !== undefined ? (
        <UsageModelDialog
          model={selectedModel}
          environments={environments}
          metric={metric}
          chartWindow={{
            days,
            hours: [],
            resolution: "day",
            timeZone,
            referenceTime: undefined,
            hour12,
          }}
          onSetPrice={() => {
            setSelectedModelKey(null);
            onSetPrice(selectedModel.model);
          }}
          onClose={() => setSelectedModelKey(null)}
        />
      ) : null}
    </section>
  );
}

function MonthModelTable({
  models,
  peak,
  metric,
  loading,
  onSelectModel,
}: {
  readonly models: MergedUsage["models"];
  readonly peak: number;
  readonly metric: "tokens" | "cost";
  readonly loading: boolean;
  readonly onSelectModel: (key: string) => void;
}) {
  const locale = useLocale();
  const rowFigures = figureClass(loading);
  return (
    <table className="w-full text-sm">
      <thead>
        <tr className="border-b border-border text-right text-xs text-muted-foreground">
          <th className="py-2 pr-3 pl-2 text-left font-normal">#</th>
          <th className="w-full py-2 text-left font-normal">
            <T>Model</T>
          </th>
          <th className="py-2 pl-6 font-normal">
            <T>Cost</T>
          </th>
          <th className="hidden py-2 pl-6 font-normal sm:table-cell">
            <T context="column heading, percentage share">Share</T>
          </th>
          <th className="py-2 pr-2 pl-6 font-normal">
            <T>Tokens</T>
          </th>
        </tr>
      </thead>
      <tbody>
        {models.length === 0 ? (
          <tr>
            <td colSpan={5} className="py-6 text-center text-muted-foreground">
              <T>No activity in this window.</T>
            </td>
          </tr>
        ) : (
          models.map((model, index) => {
            const key = `${model.provider}:${model.model}`;
            const value = metric === "tokens" ? model.totalTokens : model.costUsd;
            const hasBar = value > 0 && peak > 0;
            const share = modelShare(model, metric);
            const presentation = PROVIDER_PRESENTATION[model.provider];
            return (
              <tr
                key={key}
                className="relative border-b border-border/50 text-right whitespace-nowrap text-muted-foreground tabular-nums transition-colors hover:bg-muted/50 has-focus-visible:bg-muted/50"
              >
                <td className="py-2.5 pr-3 pl-2 text-left text-xs">{index + 1}</td>
                <td className="py-2.5 text-left whitespace-normal">
                  <button
                    type="button"
                    onClick={() => onSelectModel(key)}
                    className={cn(
                      "flex items-center gap-2 text-left text-foreground outline-none after:absolute after:inset-0",
                      !hasBar && "py-1",
                    )}
                  >
                    <ProviderInstanceIcon
                      driverKind={presentation.driverKind}
                      displayName={presentation.label}
                      iconClassName="size-3.5"
                    />
                    {model.model}
                  </button>
                  {hasBar ? (
                    <div aria-hidden className={cn("mt-1.5 h-0.5 max-w-48", rowFigures)}>
                      <div
                        className="h-full rounded-full"
                        style={{
                          width: `max(0.5rem, ${(value / peak) * 100}%)`,
                          backgroundColor: presentation.color,
                        }}
                      />
                    </div>
                  ) : null}
                </td>
                <td className={cn("py-2.5 pl-6 text-foreground", rowFigures)}>
                  {isModelCostUnknown(model) ? (
                    <span className="text-muted-foreground">
                      <T>Unpriced</T>
                    </span>
                  ) : (
                    formatUsd(model.costUsd, locale)
                  )}
                </td>
                <td className={cn("hidden py-2.5 pl-6 sm:table-cell", rowFigures)}>
                  {share === null ? "" : formatPercent(share, undefined, locale)}
                </td>
                <td className={cn("py-2.5 pr-2 pl-6", rowFigures)}>
                  {formatTokens(model.totalTokens, locale)}
                </td>
              </tr>
            );
          })
        )}
      </tbody>
    </table>
  );
}

function KpiCard({
  title,
  value,
  sub,
  icon,
  featured = false,
  accent,
  loading,
}: {
  readonly title: string;
  readonly value: string;
  readonly sub: string;
  readonly icon: React.ReactNode;
  readonly featured?: boolean;
  readonly accent?: "tokens" | "cost";
  readonly loading: boolean;
}) {
  return (
    <div
      className={cn(
        "min-w-0 rounded-xl border border-border bg-card/60 p-3 sm:p-4",
        featured &&
          accent === "tokens" &&
          "border-info/30 bg-gradient-to-br from-info/18 via-info/6 to-transparent",
        featured &&
          accent === "cost" &&
          "border-success/30 bg-gradient-to-br from-success/18 via-success/6 to-transparent",
      )}
    >
      <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
        <span className="truncate">{title}</span>
        {icon}
      </div>
      <p
        className={cn(
          "mt-3 truncate text-2xl font-semibold tracking-tight tabular-nums sm:text-3xl",
          featured && accent === "tokens"
            ? "text-info-foreground"
            : featured && accent === "cost"
              ? "text-success-foreground"
              : "text-foreground",
          figureClass(loading),
        )}
      >
        {value}
      </p>
      <p className="mt-1.5 truncate text-2xs text-muted-foreground sm:text-xs">{sub}</p>
    </div>
  );
}

function DetailRow({ label, value }: { readonly label: string; readonly value: string }) {
  return (
    <div className="flex items-baseline justify-between gap-2">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="font-medium text-foreground tabular-nums">{value}</dd>
    </div>
  );
}
