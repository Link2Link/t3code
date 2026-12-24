// oxlint-disable effecttsgo/global-date -- Usage windows are calendar days in the viewer's zone, derived from wall-clock "now" via Intl.
import {
  UsageDay,
  type UsageResolution,
  type UsageSource,
  type UsageSummaryInput,
} from "@t3tools/contracts/usage";

import { sourceIdentity } from "./usageMerge.ts";

let currencyFormatter: Intl.NumberFormat | undefined;
let integerFormatter: Intl.NumberFormat | undefined;

function getCurrencyFormatter(): Intl.NumberFormat {
  return (currencyFormatter ??= new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }));
}

function getIntegerFormatter(): Intl.NumberFormat {
  return (integerFormatter ??= new Intl.NumberFormat("en-US"));
}

// Clients pass their UI locale; English (and the server, which passes none) keeps en-US.
function formatLocale(locale: string | undefined): string {
  return locale === undefined || locale === "en" ? "en-US" : locale;
}

const numberFormatters = new Map<string, Intl.NumberFormat>();

function numberFormatter(locale: string, currency: boolean): Intl.NumberFormat {
  if (locale === "en-US") return currency ? getCurrencyFormatter() : getIntegerFormatter();
  const key = `${locale}:${currency}`;
  let formatter = numberFormatters.get(key);
  if (formatter === undefined) {
    formatter = currency
      ? new Intl.NumberFormat(locale, {
          style: "currency",
          currency: "USD",
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        })
      : new Intl.NumberFormat(locale);
    numberFormatters.set(key, formatter);
  }
  return formatter;
}

export function formatMalformedUsageWarning(count: number): string {
  return `${count} malformed or inconsistent usage record(s) were skipped; usage may be incomplete.`;
}

export function usageSourceMessages(
  sources: readonly UsageSource[],
  malformedWarning: (count: number) => string = formatMalformedUsageWarning,
): readonly string[] {
  const sourceKey = sourceIdentity(sources.map((source) => source.fingerprint));
  const messages = new Set<string>();
  const malformedBySource = new Map<string, number>();
  for (const source of sources) {
    if (
      source.status !== "partial" &&
      source.status !== "failed" &&
      source.fingerprint.provider !== "cursor" &&
      !(source.status === "missing" && source.malformedRecords > 0)
    ) {
      continue;
    }
    let message = source.message;
    if (source.malformedRecords > 0) {
      const key = sourceKey(source.fingerprint);
      malformedBySource.set(
        key,
        Math.max(malformedBySource.get(key) ?? 0, source.malformedRecords),
      );
      // Servers also append this warning to message; retain any preceding read failure.
      const warning = formatMalformedUsageWarning(source.malformedRecords);
      if (message?.endsWith(warning)) message = message.slice(0, -warning.length).trim();
    }
    if (message) messages.add(message);
  }
  const malformedRecords = [...malformedBySource.values()].reduce(
    (total, count) => total + count,
    0,
  );
  if (malformedRecords > 0) messages.add(malformedWarning(malformedRecords));
  return [...messages];
}

export function formatUsd(value: number, locale?: string): string {
  return numberFormatter(formatLocale(locale), true).format(value);
}

export function formatCount(value: number, locale?: string): string {
  return numberFormatter(formatLocale(locale), false).format(Math.round(value));
}

const TOKEN_SUFFIXES = ["K", "M", "B", "T"] as const;

export function formatTokens(value: number, locale?: string): string {
  if (Math.abs(Math.round(value)) < 1e3) return getIntegerFormatter().format(Math.round(value));
  let unit = 0;
  // Choose the unit after rounding, so 999,999 reads 1M rather than 1000K.
  while (Math.abs(value) / 1e3 ** (unit + 1) >= 999.5 && unit < TOKEN_SUFFIXES.length - 1) {
    unit += 1;
  }
  const abs = Math.abs(value) / 1e3 ** (unit + 1);
  const digits = abs >= 100 ? 0 : abs >= 10 ? 1 : 2;
  // Round the count itself half-up: toFixed rounds the binary value, and Hermes on iOS
  // rounds Intl.NumberFormat half-even.
  const rounded =
    (Math.sign(value) * Math.round(Math.abs(value) / 10 ** (3 * (unit + 1) - digits))) /
    10 ** digits;
  return `${trim(rounded, digits, formatLocale(locale))}${TOKEN_SUFFIXES[unit]}`;
}

const tokenFormatters = new Map<string, Intl.NumberFormat>();

function tokenFormatter(locale: string, digits: number): Intl.NumberFormat {
  const key = `${locale}:${digits}`;
  let formatter = tokenFormatters.get(key);
  if (formatter === undefined) {
    formatter = new Intl.NumberFormat(locale, {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
      useGrouping: false,
    });
    tokenFormatters.set(key, formatter);
  }
  return formatter;
}

function trim(value: number, digits: number, locale: string): string {
  const fixed = value.toFixed(digits).replace(/\.0+$/, "");
  if (locale === "en-US") return fixed;
  return tokenFormatter(locale, fixed.includes(".") ? digits : 0).format(Number(fixed));
}

const percentFormatters = new Map<string, Intl.NumberFormat>();

function percentFormatter(locale: string, digits: number): Intl.NumberFormat {
  const key = `${locale}:${digits}`;
  let formatter = percentFormatters.get(key);
  if (formatter === undefined) {
    formatter = new Intl.NumberFormat(locale, {
      style: "percent",
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    });
    percentFormatters.set(key, formatter);
  }
  return formatter;
}

export function formatPercent(share: number, digits = 1, locale?: string): string {
  const format = (percent: number) =>
    percentFormatter(formatLocale(locale), digits).format(Number(percent.toFixed(digits)) / 100);
  const percent = share * 100;
  const smallest = 10 ** -digits;
  if (percent > 0 && percent < smallest) return `<${format(smallest)}`;
  // A share short of the whole must not round up to 100%, as a nonzero one must not read 0%.
  const largest = 100 - smallest;
  if (percent < 100 && percent > largest) return `>${format(largest)}`;
  return format(percent);
}

export function formatDayShort(day: string, locale?: string): string {
  const [year, month, dayOfMonth] = day.split("-").map((part) => Number(part));
  if (year === undefined || month === undefined || dayOfMonth === undefined) return day;
  const intlLocale = formatLocale(locale);
  if (intlLocale !== "en-US") {
    const date = new Date(Date.UTC(year, month - 1, dayOfMonth));
    return Number.isNaN(date.getTime())
      ? day
      : dateTimeFormatter(intlLocale, { timeZone: "UTC", month: "short", day: "numeric" }).format(
          date,
        );
  }
  const MONTHS = [
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
  ];
  return `${MONTHS[month - 1] ?? ""} ${dayOfMonth}`;
}

export function enumerateDays(sinceDay: string, untilDay: string): readonly string[] {
  const days: string[] = [];
  const start = Date.parse(`${sinceDay}T00:00:00Z`);
  const end = Date.parse(`${untilDay}T00:00:00Z`);
  if (Number.isNaN(start) || Number.isNaN(end) || end < start) return days;

  for (let cursor = start; cursor <= end; cursor += 86_400_000) {
    days.push(new Date(cursor).toISOString().slice(0, 10));
  }
  return days;
}

const HOUR_MS = 60 * 60 * 1000;

const dateTimeFormatters = new Map<string, Intl.DateTimeFormat>();

function dateTimeFormatter(
  locale: string,
  options: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat {
  if (options.timeZone === undefined) return new Intl.DateTimeFormat(locale, options);
  const key = JSON.stringify([locale, options]);
  let formatter = dateTimeFormatters.get(key);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat(locale, options);
    if (dateTimeFormatters.size >= 16) dateTimeFormatters.clear();
    dateTimeFormatters.set(key, formatter);
  }
  return formatter;
}

// Even en-CA can put the month first, depending on the runtime's locale data.
export function formatUsageDay(formatter: Intl.DateTimeFormat, at: Date | number): string {
  const parts = formatter.formatToParts(at);
  const year = parts.find((part) => part.type === "year")!.value;
  const month = parts.find((part) => part.type === "month")!.value;
  const day = parts.find((part) => part.type === "day")!.value;
  return `${year}-${month}-${day}`;
}

export function enumerateHourStarts(sinceTime: string, untilTime: string): readonly string[] {
  const starts: string[] = [];
  const start = Date.parse(sinceTime);
  const end = Date.parse(untilTime);
  if (Number.isNaN(start) || Number.isNaN(end) || end <= start) return starts;

  for (let cursor = start; cursor < end; cursor += HOUR_MS) {
    starts.push(new Date(cursor).toISOString());
  }
  return starts;
}

export interface HourlyNowCutoff {
  /** Number of started hour buckets (`0..hours.length`). */
  readonly startedCount: number;
  /** Position of `nowMs` across the axis (`0..1`). */
  readonly fraction: number;
  /** True when `nowMs` falls inside `[hours[0], hours[last])` and should show a marker. */
  readonly showMarker: boolean;
}

export function resolveHourlyNowCutoff(
  hours: readonly string[],
  nowMs: number,
): HourlyNowCutoff | null {
  if (hours.length < 2 || !Number.isFinite(nowMs)) return null;
  const hourMs = hours.map((hour) => Date.parse(hour));
  if (hourMs.some((ms) => Number.isNaN(ms))) return null;
  const firstMs = hourMs[0]!;
  const lastMs = hourMs[hourMs.length - 1]!;
  if (nowMs >= lastMs) return null;
  if (nowMs < firstMs) {
    return { startedCount: 0, fraction: 0, showMarker: false };
  }

  let currentIndex = 0;
  for (let index = 1; index < hourMs.length; index += 1) {
    if (hourMs[index]! <= nowMs) currentIndex = index;
    else break;
  }
  const startMs = hourMs[currentIndex]!;
  const nextMs = hourMs[currentIndex + 1]!;
  const span = nextMs - startMs;
  const offset = span > 0 ? Math.min(1, Math.max(0, (nowMs - startMs) / span)) : 0;
  return {
    startedCount: currentIndex + 1,
    fraction: (currentIndex + offset) / (hours.length - 1),
    showMarker: true,
  };
}

function hourOptions(hour12: boolean): Intl.DateTimeFormatOptions {
  return hour12 ? { hour: "numeric", hour12: true } : { hour: "2-digit", hourCycle: "h23" };
}

function formatHour(formatter: Intl.DateTimeFormat, date: Date, hour12: boolean): string {
  if (hour12) return formatter.format(date);
  // Rolling buckets can start between whole hours, but their labels always name the hour.
  return formatter
    .formatToParts(date)
    .map((part) => (part.type === "hour" ? `${part.value}:00` : part.value))
    .join("");
}

/**
 * Repeated wall-clock hours during a fall-back transition include their short zone name so the
 * two distinct buckets remain distinguishable.
 */
export function formatHourShort(
  hourStart: string,
  timeZone?: string,
  hour12 = true,
  locale?: string,
): string {
  const instant = new Date(hourStart);
  if (Number.isNaN(instant.getTime())) return hourStart;
  const options = timeZone === undefined ? {} : { timeZone };
  const intlLocale = formatLocale(locale);
  const hourFormat = dateTimeFormatter(intlLocale, {
    ...options,
    ...hourOptions(hour12),
  });
  const wallHourFormat = dateTimeFormatter("en-CA", {
    ...options,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
  });
  const wallHour = wallHourFormat.format(instant);
  const isRepeatedHour = [-HOUR_MS, HOUR_MS].some(
    (offset) => wallHourFormat.format(new Date(instant.getTime() + offset)) === wallHour,
  );

  if (!isRepeatedHour) return formatHour(hourFormat, instant, hour12);
  const zonedHourFormat = dateTimeFormatter(intlLocale, {
    ...options,
    ...hourOptions(hour12),
    timeZoneName: "short",
  });
  return formatHour(zonedHourFormat, instant, hour12);
}

export function formatClockTimeShort(
  instant: number | string,
  timeZone?: string,
  hour12 = true,
  locale?: string,
): string {
  const date = new Date(instant);
  if (Number.isNaN(date.getTime())) return String(instant);
  const formatter = dateTimeFormatter(formatLocale(locale), {
    ...(timeZone === undefined ? {} : { timeZone }),
    ...(hour12
      ? { hour: "numeric", minute: "2-digit", hour12: true }
      : { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }),
  });
  return formatter.format(date);
}

export function formatDateTimeShort(
  instant: string,
  timeZone?: string,
  hour12 = true,
  locale?: string,
): string {
  const date = new Date(instant);
  if (Number.isNaN(date.getTime())) return instant;
  const dateHourFormat = dateTimeFormatter(formatLocale(locale), {
    ...(timeZone === undefined ? {} : { timeZone }),
    month: "short",
    day: "numeric",
    ...hourOptions(hour12),
  });
  return formatHour(dateHourFormat, date, hour12);
}

export function formatRelativeHourShort(
  hourStart: string,
  relativeTo: string,
  timeZone?: string,
  hour12 = true,
  relativeDay: (hour: string, daysAgo: 0 | 1) => string = (hour, daysAgo) =>
    daysAgo === 0 ? `${hour} today` : `${hour} yesterday`,
  locale?: string,
): string {
  const instant = new Date(hourStart);
  const reference = new Date(relativeTo);
  if (Number.isNaN(instant.getTime()) || Number.isNaN(reference.getTime())) {
    return formatDateTimeShort(hourStart, timeZone, hour12, locale);
  }

  const dayFormat = dateTimeFormatter("en-CA", {
    ...(timeZone === undefined ? {} : { timeZone }),
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const instantDay = Date.parse(`${formatUsageDay(dayFormat, instant)}T00:00:00Z`);
  const referenceDay = Date.parse(`${formatUsageDay(dayFormat, reference)}T00:00:00Z`);
  const calendarDaysAgo = Math.round((referenceDay - instantDay) / (24 * HOUR_MS));
  const hour = formatHourShort(hourStart, timeZone, hour12, locale);

  if (calendarDaysAgo === 0 || calendarDaysAgo === 1) return relativeDay(hour, calendarDaysAgo);
  return formatDateTimeShort(hourStart, timeZone, hour12, locale);
}

function resolveTimeZoneAndDayFormatter(requestedTimeZone?: string): {
  readonly timeZone: string;
  readonly format: Intl.DateTimeFormat;
} {
  let timeZone = requestedTimeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  try {
    return {
      timeZone,
      format: dateTimeFormatter("en-CA", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }),
    };
  } catch {
    timeZone = "UTC";
    return {
      timeZone,
      format: dateTimeFormatter("en-CA", {
        timeZone: "UTC",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }),
    };
  }
}

function zonedWallClockAsUtcMs(ms: number, format: Intl.DateTimeFormat): number {
  let year = 0;
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;
  let second = 0;
  for (const part of format.formatToParts(new Date(ms))) {
    if (part.type === "year") year = Number.parseInt(part.value, 10);
    else if (part.type === "month") month = Number.parseInt(part.value, 10);
    else if (part.type === "day") day = Number.parseInt(part.value, 10);
    else if (part.type === "hour") hour = Number.parseInt(part.value, 10);
    else if (part.type === "minute") minute = Number.parseInt(part.value, 10);
    else if (part.type === "second") second = Number.parseInt(part.value, 10);
  }
  return Date.UTC(year, month - 1, day, hour, minute, second);
}

function startOfLocalDayMs(
  day: string,
  dayFormat: Intl.DateTimeFormat,
  partsFormat: Intl.DateTimeFormat,
): number {
  const [year = 0, month = 1, dayOfMonth = 1] = day
    .split("-")
    .map((part) => Number.parseInt(part, 10));
  const targetWallUtc = Date.UTC(year, month - 1, dayOfMonth, 0, 0, 0);
  const firstGuess =
    targetWallUtc - (zonedWallClockAsUtcMs(targetWallUtc, partsFormat) - targetWallUtc);
  const secondGuess = targetWallUtc - (zonedWallClockAsUtcMs(firstGuess, partsFormat) - firstGuess);
  // If local midnight itself was skipped by spring-forward, secondGuess lands on the prior day;
  // firstGuess is already the first existing instant of `day`.
  return formatUsageDay(dayFormat, new Date(secondGuess)) < day ? firstGuess : secondGuess;
}

export function currentLocalDateParts(
  now = new Date(),
  requestedTimeZone?: string,
): {
  readonly timeZone: string;
  readonly today: string;
  readonly year: number;
  readonly month: number;
} {
  const { timeZone, format } = resolveTimeZoneAndDayFormatter(requestedTimeZone);
  const today = formatUsageDay(format, now);
  const [year = 0, month = 1] = today.split("-").map((part) => Number.parseInt(part, 10));
  return { timeZone, today, year, month: month - 1 };
}

export function makeDayWindow(day: string, requestedTimeZone?: string): UsageSummaryInput {
  const { timeZone, format } = resolveTimeZoneAndDayFormatter(requestedTimeZone);
  const [year = 0, month = 1, dayOfMonth = 1] = day
    .split("-")
    .map((part) => Number.parseInt(part, 10));
  const nextDay = new Date(Date.UTC(year, month - 1, dayOfMonth + 1)).toISOString().slice(0, 10);
  const partsFormat = dateTimeFormatter("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const sinceTimeMs = startOfLocalDayMs(day, format, partsFormat);
  const untilTimeMs = startOfLocalDayMs(nextDay, format, partsFormat);
  const targetDay = UsageDay.make(day);
  return {
    sinceDay: targetDay,
    untilDay: targetDay,
    timeZone,
    resolution: "hour",
    sinceTime: new Date(sinceTimeMs).toISOString(),
    untilTime: new Date(untilTimeMs).toISOString(),
  };
}

export function makeTodayWindow(now = new Date(), requestedTimeZone?: string): UsageSummaryInput {
  const { timeZone, today } = currentLocalDateParts(now, requestedTimeZone);
  return makeDayWindow(today, timeZone);
}

export function makeMonthWindow(
  year: number,
  monthIndex: number,
  requestedTimeZone?: string,
): UsageSummaryInput {
  const { timeZone } = resolveTimeZoneAndDayFormatter(requestedTimeZone);
  const normalized = new Date(Date.UTC(year, monthIndex, 1));
  const resolvedYear = normalized.getUTCFullYear();
  const resolvedMonth = normalized.getUTCMonth();
  const lastDay = new Date(Date.UTC(resolvedYear, resolvedMonth + 1, 0)).getUTCDate();
  const monthPrefix = `${resolvedYear}-${String(resolvedMonth + 1).padStart(2, "0")}`;
  return {
    sinceDay: UsageDay.make(`${monthPrefix}-01`),
    untilDay: UsageDay.make(`${monthPrefix}-${String(lastDay).padStart(2, "0")}`),
    timeZone,
    resolution: "day",
  };
}

/** Monday-first calendar cells for a month (`monthIndex` is 0-based). */
export function buildMonthCalendar(year: number, monthIndex: number): readonly (string | null)[] {
  const first = new Date(Date.UTC(year, monthIndex, 1));
  const resolvedYear = first.getUTCFullYear();
  const resolvedMonth = first.getUTCMonth();
  const length = new Date(Date.UTC(resolvedYear, resolvedMonth + 1, 0)).getUTCDate();
  const leading = (first.getUTCDay() + 6) % 7;
  const monthPrefix = `${resolvedYear}-${String(resolvedMonth + 1).padStart(2, "0")}`;
  const dates: (string | null)[] = Array.from({ length: leading }, () => null);
  for (let day = 1; day <= length; day += 1) {
    dates.push(`${monthPrefix}-${String(day).padStart(2, "0")}`);
  }
  while (dates.length % 7 !== 0) dates.push(null);
  return dates;
}

export function calendarHeatLevel(value: number, peak: number): 0 | 1 | 2 | 3 | 4 | 5 {
  if (value <= 0 || peak <= 0) return 0;
  return Math.min(5, Math.max(1, Math.ceil(Math.sqrt(value / peak) * 5))) as 1 | 2 | 3 | 4 | 5;
}

export function makeWindow(
  days: number,
  now = new Date(),
  resolution: UsageResolution = "day",
): UsageSummaryInput {
  const { timeZone, format } = resolveTimeZoneAndDayFormatter();
  const untilDay = formatUsageDay(format, now);
  if (resolution === "hour") {
    const untilTimeMs = Math.floor(now.getTime() / 60_000) * 60_000;
    const sinceTimeMs = untilTimeMs - 24 * HOUR_MS;
    const sinceTime = new Date(sinceTimeMs);
    const untilTime = new Date(untilTimeMs);
    return {
      sinceDay: UsageDay.make(formatUsageDay(format, sinceTime)),
      untilDay: UsageDay.make(formatUsageDay(format, untilTime)),
      timeZone,
      resolution,
      sinceTime: sinceTime.toISOString(),
      untilTime: untilTime.toISOString(),
    };
  }
  // Use calendar arithmetic in UTC; fixed millisecond subtraction crosses DST days incorrectly.
  const [year = 0, month = 1, dayOfMonth = 1] = untilDay
    .split("-")
    .map((part) => Number.parseInt(part, 10));
  const start = new Date(Date.UTC(year, month - 1, dayOfMonth - (days - 1)));
  return {
    sinceDay: UsageDay.make(start.toISOString().slice(0, 10)),
    untilDay: UsageDay.make(untilDay),
    timeZone,
    resolution,
  };
}
