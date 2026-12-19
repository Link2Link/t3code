import {
  formatClockTimeShort,
  formatDayShort,
  formatHourShort,
  resolveHourlyNowCutoff,
  type HourlyNowCutoff,
} from "@t3tools/shared/usageFormat";
import { formatRelativeHourShort } from "@t3tools/shared/usageFormatCopy";
import type { MergedWorkTimePeriod } from "@t3tools/shared/workTimeHistory";
import { T, useGT, useLocale, useMessages } from "gt-react";
import { BotIcon } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import {
  formatWorkDuration,
  formatWorkDurationCompact,
  formatWorkParallelism,
  niceDurationScale,
  resolveWorkTimeProviderPresentation,
  type WorkTimeProviderPresentation,
} from "./usageWorkTimeFormat";

const VIEW_WIDTH = 960;
const VIEW_HEIGHT = 260;
const TICK_COUNT = 4;
const PLOT_TOP = 8;

const ROLE_MAIN_COLOR = "var(--contrast-foreground)";
const ROLE_SUBAGENTS_COLOR = "var(--info)";

export type WorkTimeChartMode = "provider" | "role";

interface UsageWorkTimeChartProps {
  readonly mode: WorkTimeChartMode;
  readonly providers: readonly string[];
  readonly loading?: boolean;
  readonly days: readonly string[];
  readonly daily: readonly MergedWorkTimePeriod[];
  readonly hours: readonly string[];
  readonly hourly: readonly MergedWorkTimePeriod[];
  readonly referenceTime: string | undefined;
  readonly resolution: "day" | "hour";
  readonly timeZone: string;
  readonly hour12: boolean;
  /** Overrides wall-clock "now" (ms since epoch) for cutting off unreached hours in tests. */
  readonly now?: number | undefined;
}

interface CurrentTimeCutoff extends HourlyNowCutoff {
  readonly x: number;
}

interface Point {
  readonly x: number;
  readonly y: number;
}

interface CurveSegment {
  readonly from: Point;
  readonly c1: Point;
  readonly c2: Point;
  readonly to: Point;
}

interface ChartSeriesSpec {
  readonly key: string;
  readonly label: string;
  readonly color: string;
  readonly driverKind: WorkTimeProviderPresentation["driverKind"];
}

interface WorkTimeColumn {
  readonly values: readonly number[];
  readonly totalDurationMs: number;
  readonly mainDurationMs: number;
  readonly subagentsDurationMs: number;
  readonly wallDurationMs: number;
  readonly sessionCount: number;
  readonly subagentCount: number;
}

function resolveCurrentTimeCutoff(
  periods: readonly string[],
  nowMs: number,
): CurrentTimeCutoff | null {
  const cutoff = resolveHourlyNowCutoff(periods, nowMs);
  return cutoff === null ? null : { ...cutoff, x: cutoff.fraction * VIEW_WIDTH };
}

function monotoneTangents(points: readonly Point[]): readonly number[] {
  const count = points.length;
  if (count < 2) return [0];

  const slopes: number[] = [];
  for (let index = 0; index < count - 1; index += 1) {
    const dx = (points[index + 1]?.x ?? 0) - (points[index]?.x ?? 0);
    const dy = (points[index + 1]?.y ?? 0) - (points[index]?.y ?? 0);
    slopes.push(dx === 0 ? 0 : dy / dx);
  }

  const tangents: number[] = Array.from({ length: count }, () => 0);
  tangents[0] = slopes[0] ?? 0;
  tangents[count - 1] = slopes[count - 2] ?? 0;
  for (let index = 1; index < count - 1; index += 1) {
    const previous = slopes[index - 1] ?? 0;
    const next = slopes[index] ?? 0;
    tangents[index] = previous * next <= 0 ? 0 : (previous + next) / 2;
  }

  for (let index = 0; index < count - 1; index += 1) {
    const slope = slopes[index] ?? 0;
    if (slope === 0) {
      tangents[index] = 0;
      tangents[index + 1] = 0;
      continue;
    }
    const a = (tangents[index] ?? 0) / slope;
    const b = (tangents[index + 1] ?? 0) / slope;
    const magnitude = a * a + b * b;
    if (magnitude > 9) {
      const scale = 3 / Math.sqrt(magnitude);
      tangents[index] = scale * a * slope;
      tangents[index + 1] = scale * b * slope;
    }
  }

  return tangents;
}

function smoothCurve(points: readonly Point[]): readonly CurveSegment[] {
  if (points.length < 2) return [];
  const tangents = monotoneTangents(points);
  const segments: CurveSegment[] = [];

  for (let index = 0; index < points.length - 1; index += 1) {
    const from = points[index];
    const to = points[index + 1];
    if (from === undefined || to === undefined) continue;
    const dx = to.x - from.x;
    segments.push({
      from,
      c1: { x: from.x + dx / 3, y: from.y + ((tangents[index] ?? 0) * dx) / 3 },
      c2: { x: to.x - dx / 3, y: to.y - ((tangents[index + 1] ?? 0) * dx) / 3 },
      to,
    });
  }
  return segments;
}

function curvePath(segments: readonly CurveSegment[]): string {
  const first = segments[0];
  if (first === undefined) return "";
  let path = `M${first.from.x.toFixed(2)},${first.from.y.toFixed(2)}`;
  for (const segment of segments) {
    path += ` C${segment.c1.x.toFixed(2)},${segment.c1.y.toFixed(2)} ${segment.c2.x.toFixed(2)},${segment.c2.y.toFixed(2)} ${segment.to.x.toFixed(2)},${segment.to.y.toFixed(2)}`;
  }
  return path;
}

function areaPath(line: string, endX: number) {
  return line === "" ? "" : `${line} L${endX.toFixed(2)},${VIEW_HEIGHT} L0,${VIEW_HEIGHT} Z`;
}

function valueToY(value: number, max: number) {
  return max === 0 ? VIEW_HEIGHT : VIEW_HEIGHT - (value / max) * (VIEW_HEIGHT - PLOT_TOP);
}

const PLACEHOLDER_TICKS = Array.from({ length: TICK_COUNT + 1 }, (_, index) => index);

function useHourlyChartNow(
  resolution: "day" | "hour",
  hours: readonly string[],
  now: number | undefined,
): number {
  const [clockNow, setClockNow] = useState(() => Date.now());
  const currentNowMs = now ?? clockNow;
  const cutoff = resolution === "hour" ? resolveCurrentTimeCutoff(hours, currentNowMs) : null;
  const shouldTick = now === undefined && cutoff?.showMarker === true;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- advances the current-time marker on each minute boundary while viewing an in-progress day
  useEffect(() => {
    if (!shouldTick) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      const delay = Math.max(1_000, 60_000 - (Date.now() % 60_000));
      timer = setTimeout(() => {
        setClockNow(Date.now());
        schedule();
      }, delay);
    };
    schedule();
    return () => {
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [shouldTick]);

  return currentNowMs;
}

function WorkTimeChartTooltip({
  tooltipRef,
  label,
  mode,
  column,
  series,
  loading,
}: {
  readonly tooltipRef: React.Ref<HTMLDivElement>;
  readonly label: string;
  readonly mode: WorkTimeChartMode;
  readonly column: WorkTimeColumn | undefined;
  readonly series: readonly ChartSeriesSpec[];
  readonly loading: boolean;
}) {
  const m = useMessages();
  const totalMs = column?.totalDurationMs ?? 0;
  const mainMs = column?.mainDurationMs ?? 0;
  const subMs = column?.subagentsDurationMs ?? 0;
  const wallMs = column?.wallDurationMs ?? 0;
  const parallelism = formatWorkParallelism(totalMs, wallMs);

  return (
    <div
      ref={tooltipRef}
      className="surface-glass pointer-events-none absolute z-10 min-w-44 max-w-full rounded-xl border border-border/50 px-2.5 py-2 text-xs shadow-lg"
      style={{
        left: "var(--usage-tooltip-left, 0px)",
        top: "var(--usage-tooltip-top, 0px)",
      }}
    >
      <div className="mb-1 text-muted-foreground">{label}</div>
      {series.map((item, index) => (
        <div key={item.key} className="flex items-center justify-between gap-3">
          <span className="flex items-center gap-1.5 text-muted-foreground">
            {mode === "provider" && item.driverKind !== null ? (
              <ProviderInstanceIcon
                driverKind={item.driverKind}
                displayName={item.label}
                iconClassName="size-3"
              />
            ) : mode === "provider" ? (
              <BotIcon className="size-3 shrink-0" style={{ color: item.color }} aria-hidden />
            ) : (
              <span
                aria-hidden
                className="size-2 shrink-0 rounded-xs"
                style={{ backgroundColor: item.color }}
              />
            )}
            {item.label}
          </span>
          <span
            className={cn("tabular-nums", loading ? "text-muted-foreground" : "text-foreground")}
          >
            {formatWorkDuration(column?.values[index] ?? 0, m)}
          </span>
        </div>
      ))}
      <div className="mt-1 flex items-center justify-between gap-3 border-t border-border pt-1">
        <span className="text-muted-foreground">
          <T>Total</T>
        </span>
        <span
          className={cn(
            "font-medium tabular-nums",
            loading ? "text-muted-foreground" : "text-foreground",
          )}
        >
          {formatWorkDuration(totalMs, m)}
        </span>
      </div>
      {totalMs > 0 ? (
        <div className="mt-1 flex items-center justify-between gap-3 text-2xs text-muted-foreground tabular-nums">
          <span>
            {mode === "provider" ? (
              <>
                <T>Main</T> {formatWorkDurationCompact(mainMs, m)} · <T>Subagents</T>{" "}
                {formatWorkDurationCompact(subMs, m)}
              </>
            ) : (
              <>
                <T>Wall</T> {formatWorkDurationCompact(wallMs, m)}
              </>
            )}
          </span>
          <span>{parallelism}</span>
        </div>
      ) : null}
    </div>
  );
}

function WorkTimeChartPlot({
  periods,
  columns,
  stepX,
  cutoff,
  mode,
  series,
  loading,
  formatTooltipPeriod,
  children,
}: {
  readonly periods: readonly string[];
  readonly columns: readonly WorkTimeColumn[];
  readonly stepX: number;
  readonly cutoff: CurrentTimeCutoff | null;
  readonly mode: WorkTimeChartMode;
  readonly series: readonly ChartSeriesSpec[];
  readonly loading: boolean;
  readonly formatTooltipPeriod: (period: string) => string;
  readonly children: React.ReactNode;
}) {
  const [hoverFraction, setHoverFraction] = useState<number | null>(null);
  const plotRef = useRef<HTMLDivElement | null>(null);
  const tooltipRef = useRef<HTMLDivElement | null>(null);
  const hoverPositionRef = useRef<{ x: number; y: number } | null>(null);
  const maxHoverIndex = cutoff === null ? periods.length - 1 : cutoff.startedCount - 1;
  const hoverIndex =
    hoverFraction === null ||
    periods.length === 0 ||
    maxHoverIndex < 0 ||
    (cutoff !== null && hoverFraction > cutoff.fraction)
      ? null
      : Math.min(maxHoverIndex, Math.round(hoverFraction * (periods.length - 1)));

  const positionTooltip = () => {
    const plot = plotRef.current;
    const tooltip = tooltipRef.current;
    const hoverPosition = hoverPositionRef.current;
    if (plot === null || tooltip === null || hoverPosition === null) return;

    const gap = 12;
    const tooltipWidth = tooltip.offsetWidth;
    const tooltipHeight = tooltip.offsetHeight;
    const plotWidth = plot.clientWidth;
    const plotHeight = plot.clientHeight;
    const preferredLeft =
      hoverPosition.x + gap + tooltipWidth <= plotWidth
        ? hoverPosition.x + gap
        : hoverPosition.x - gap - tooltipWidth;
    const preferredTop =
      hoverPosition.y + gap + tooltipHeight <= plotHeight
        ? hoverPosition.y + gap
        : hoverPosition.y - gap - tooltipHeight;
    const left = Math.min(Math.max(0, preferredLeft), Math.max(0, plotWidth - tooltipWidth));
    const top = Math.min(Math.max(0, preferredTop), Math.max(0, plotHeight - tooltipHeight));
    plot.style.setProperty("--usage-tooltip-left", `${left}px`);
    plot.style.setProperty("--usage-tooltip-top", `${top}px`);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- positions the hover tooltip through plot CSS variables before paint and on ResizeObserver
  useLayoutEffect(() => {
    if (hoverIndex === null) return;
    positionTooltip();

    const plot = plotRef.current;
    const tooltip = tooltipRef.current;
    if (plot === null || tooltip === null) return;

    return observeResize([plot, tooltip], positionTooltip);
  }, [hoverIndex, positionTooltip]);

  const handleMove = (event: React.MouseEvent<HTMLDivElement>) => {
    const plot = plotRef.current;
    if (plot === null || periods.length === 0) return;
    const bounds = plot.getBoundingClientRect();
    if (bounds.width === 0) return;
    const localX = Math.min(bounds.width, Math.max(0, event.clientX - bounds.left));
    const localY = Math.min(bounds.height, Math.max(0, event.clientY - bounds.top));
    hoverPositionRef.current = { x: localX, y: localY };
    positionTooltip();
    setHoverFraction(localX / bounds.width);
  };

  const hoveredPeriod = hoverIndex === null ? undefined : periods[hoverIndex];

  return (
    <div
      ref={plotRef}
      className="relative h-56 flex-1"
      onMouseMove={handleMove}
      onMouseLeave={() => {
        hoverPositionRef.current = null;
        setHoverFraction(null);
      }}
    >
      <svg
        className="h-full w-full"
        viewBox={`0 0 ${VIEW_WIDTH} ${VIEW_HEIGHT}`}
        preserveAspectRatio="none"
        aria-hidden
      >
        {children}
        {cutoff?.showMarker ? (
          <line
            data-testid="usage-chart-now-line"
            x1={cutoff.x}
            x2={cutoff.x}
            y1={0}
            y2={VIEW_HEIGHT}
            stroke="currentColor"
            strokeWidth={1}
            strokeDasharray="3 3"
            className="text-muted-foreground/75"
            vectorEffect="non-scaling-stroke"
          />
        ) : null}
        {hoverIndex === null ? null : (
          <line
            x1={hoverIndex * stepX}
            x2={hoverIndex * stepX}
            y1={PLOT_TOP}
            y2={VIEW_HEIGHT}
            stroke="currentColor"
            strokeWidth={1}
            className="text-muted-foreground"
            vectorEffect="non-scaling-stroke"
          />
        )}
      </svg>

      {hoverIndex === null || hoveredPeriod === undefined ? null : (
        <WorkTimeChartTooltip
          tooltipRef={tooltipRef}
          label={formatTooltipPeriod(hoveredPeriod)}
          mode={mode}
          column={columns[hoverIndex]}
          series={series}
          loading={loading}
        />
      )}
    </div>
  );
}

export function UsageWorkTimeChart({
  mode,
  providers,
  loading = false,
  days,
  daily,
  hours,
  hourly,
  referenceTime,
  resolution,
  timeZone,
  hour12,
  now,
}: UsageWorkTimeChartProps) {
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();
  const currentNowMs = useHourlyChartNow(resolution, hours, now);
  const periods = resolution === "hour" ? hours : days;
  const totals = resolution === "hour" ? hourly : daily;
  const cutoff = resolution === "hour" ? resolveCurrentTimeCutoff(periods, currentNowMs) : null;
  const byPeriod = new Map(totals.map((entry) => [entry.key, entry]));

  const series: ChartSeriesSpec[] =
    mode === "role"
      ? [
          {
            key: "subagents",
            label: gt`Subagents`,
            color: ROLE_SUBAGENTS_COLOR,
            driverKind: null,
          },
          {
            key: "main",
            label: gt`Main agent`,
            color: ROLE_MAIN_COLOR,
            driverKind: null,
          },
        ]
      : providers.map((provider) => resolveWorkTimeProviderPresentation(provider, m));

  const columns: WorkTimeColumn[] = periods.map((period) => {
    const entry = byPeriod.get(period);
    const values =
      mode === "role"
        ? [entry?.subagentsDurationMs ?? 0, entry?.mainDurationMs ?? 0]
        : series.map((item) => entry?.byProvider.get(item.key)?.totalDurationMs ?? 0);
    return {
      values,
      totalDurationMs: entry?.totalDurationMs ?? 0,
      mainDurationMs: entry?.mainDurationMs ?? 0,
      subagentsDurationMs: entry?.subagentsDurationMs ?? 0,
      wallDurationMs: entry?.wallDurationMs ?? 0,
      sessionCount: entry?.sessionCount ?? 0,
      subagentCount: entry?.subagentCount ?? 0,
    };
  });

  const visibleColumns = cutoff === null ? columns : columns.slice(0, cutoff.startedCount);
  const peak = visibleColumns.reduce(
    (max, column) => column.values.reduce((inner, value) => Math.max(inner, value), max),
    0,
  );
  const scale =
    peak === 0 && loading
      ? { max: TICK_COUNT, ticks: PLACEHOLDER_TICKS, labeled: false }
      : { ...niceDurationScale(peak, TICK_COUNT), labeled: true };

  const stepX = periods.length < 2 ? 0 : VIEW_WIDTH / (periods.length - 1);
  const paths = series
    .map((item, seriesIndex) => {
      const points: Point[] = visibleColumns.map((column, periodIndex) => ({
        x: periodIndex * stepX,
        y: valueToY(column.values[seriesIndex] ?? 0, scale.max),
      }));
      if (cutoff !== null && points.length > 0) {
        const lastPoint = points[points.length - 1]!;
        if (cutoff.x > lastPoint.x + 0.01) {
          points.push({ x: cutoff.x, y: lastPoint.y });
        }
      }
      const line = curvePath(smoothCurve(points));
      const endX = points[points.length - 1]?.x ?? 0;
      const total = visibleColumns.reduce(
        (sum, column) => sum + (column.values[seriesIndex] ?? 0),
        0,
      );
      return {
        ...item,
        total,
        line,
        area: areaPath(line, endX),
      };
    })
    .toSorted((a, b) => b.total - a.total);

  const tablePeriods = cutoff === null ? periods : periods.slice(0, cutoff.startedCount);
  const nowLabel = cutoff?.showMarker
    ? gt`Now · ${{ time: formatClockTimeShort(currentNowMs, timeZone, hour12, locale) }}`
    : null;

  const toY = (value: number) => valueToY(value, scale.max);
  const seriesClassName = cn("transition-opacity", loading && "opacity-40 delay-150");
  const formatPeriod = (period: string) =>
    resolution === "hour"
      ? formatHourShort(period, timeZone, hour12, locale)
      : formatDayShort(period, locale);
  const formatTooltipPeriod = (period: string) =>
    resolution === "hour" && referenceTime !== undefined
      ? formatRelativeHourShort(period, referenceTime, timeZone, hour12, m, locale)
      : formatPeriod(period);

  return (
    <div className="flex flex-col gap-1">
      {cutoff?.showMarker && nowLabel !== null ? (
        <div aria-hidden className="relative h-4 pl-16">
          <div className="relative h-full w-full">
            <span
              data-testid="usage-chart-now-marker"
              className={cn(
                "pointer-events-none absolute bottom-0 whitespace-nowrap text-3xs font-medium text-muted-foreground tabular-nums",
                cutoff.fraction < 0.08
                  ? "translate-x-0"
                  : cutoff.fraction > 0.92
                    ? "-translate-x-full"
                    : "-translate-x-1/2",
              )}
              style={{ left: `${cutoff.fraction * 100}%` }}
            >
              {nowLabel}
            </span>
          </div>
        </div>
      ) : null}
      <div className="flex gap-2">
        <div aria-hidden className="relative h-56 w-14 shrink-0">
          {scale.labeled
            ? scale.ticks.map((tick) => (
                <span
                  key={tick}
                  className="absolute right-0 -translate-y-1/2 whitespace-nowrap text-3xs text-muted-foreground tabular-nums"
                  style={{ top: `${(toY(tick) / VIEW_HEIGHT) * 100}%` }}
                >
                  {tick === 0 ? "0" : formatWorkDurationCompact(tick, m)}
                </span>
              ))
            : null}
        </div>

        <WorkTimeChartPlot
          periods={periods}
          columns={columns}
          stepX={stepX}
          cutoff={cutoff}
          mode={mode}
          series={series}
          loading={loading}
          formatTooltipPeriod={formatTooltipPeriod}
        >
          {scale.ticks.map((tick) => {
            const y = toY(tick);
            return (
              <line
                key={tick}
                x1={0}
                x2={VIEW_WIDTH}
                y1={y}
                y2={y}
                stroke="currentColor"
                strokeWidth={1}
                className="text-border"
                vectorEffect="non-scaling-stroke"
              />
            );
          })}

          {paths.map(({ key, color, area }) => (
            <path key={key} d={area} className={seriesClassName} fill={color} fillOpacity={0.14} />
          ))}
          {paths.map(({ key, color, line }) => (
            <path
              key={key}
              d={line}
              className={seriesClassName}
              fill="none"
              stroke={color}
              strokeWidth={2}
              vectorEffect="non-scaling-stroke"
            />
          ))}
        </WorkTimeChartPlot>
      </div>

      <div
        aria-hidden
        className="flex justify-between pl-16 text-3xs text-muted-foreground uppercase"
      >
        <span>{periods[0] === undefined ? "" : formatPeriod(periods[0])}</span>
        <span>
          {periods[Math.floor(periods.length / 2)] === undefined
            ? ""
            : formatPeriod(periods[Math.floor(periods.length / 2)] ?? "")}
        </span>
        <span>
          {periods[periods.length - 1] === undefined
            ? ""
            : formatPeriod(periods[periods.length - 1] ?? "")}
        </span>
      </div>

      <div className="sr-only">
        <table>
          <caption>
            {resolution === "hour" ? gt`Hourly agent work time` : gt`Daily agent work time`}
          </caption>
          <thead>
            <tr>
              <th scope="col">{resolution === "hour" ? gt`Hour` : gt`Day`}</th>
              {series.map((item) => (
                <th key={item.key} scope="col">
                  {item.label}
                </th>
              ))}
              <th scope="col">
                <T>Total</T>
              </th>
            </tr>
          </thead>
          <tbody>
            {tablePeriods.map((period, index) => {
              const column = columns[index];
              return (
                <tr key={period}>
                  <th scope="row">{formatTooltipPeriod(period)}</th>
                  {series.map((item, seriesIndex) => (
                    <td key={item.key}>
                      {formatWorkDuration(column?.values[seriesIndex] ?? 0, m)}
                    </td>
                  ))}
                  <td>{formatWorkDuration(column?.totalDurationMs ?? 0, m)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
