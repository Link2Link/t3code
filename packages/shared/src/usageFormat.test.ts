// oxlint-disable effecttsgo/global-date -- A fixed instant keeps calendar-window assertions deterministic.
import { describe, expect, it, vi } from "vite-plus/test";
import type { UsageSource } from "@t3tools/contracts/usage";

import {
  buildMonthCalendar,
  calendarHeatLevel,
  enumerateHourStarts,
  formatClockTimeShort,
  formatRelativeHourShort,
  formatTokens,
  makeDayWindow,
  makeMonthWindow,
  makeTodayWindow,
  makeWindow,
  resolveHourlyNowCutoff,
  usageSourceMessages,
} from "./usageFormat.ts";

function malformedSource(count: number, overrides: Partial<UsageSource> = {}): UsageSource {
  return {
    fingerprint: {
      hostId: "demo-host",
      provider: "codex",
      resolvedHomePath: "/demo/codex",
      volumeId: "demo-volume",
    },
    status: "partial",
    scannedFiles: 1,
    skippedFiles: 0,
    malformedRecords: count,
    distinctSessions: 1,
    message: `${count} malformed or inconsistent usage record(s) were skipped; usage may be incomplete.`,
    ...overrides,
  };
}

describe("usage source messages", () => {
  it("combines different skipped-record counts into one warning", () => {
    const codex = malformedSource(1);
    const claude = malformedSource(11, {
      fingerprint: { ...codex.fingerprint, provider: "claude", resolvedHomePath: "/demo/claude" },
    });

    expect(usageSourceMessages([codex, claude])).toEqual([
      "12 malformed or inconsistent usage record(s) were skipped; usage may be incomplete.",
    ]);
  });
});

describe("token formatting", () => {
  it("uses the app language's decimal separator and keeps English unchanged", () => {
    expect([1_500, 1_250_000, 12_300, 999_999].map((n) => formatTokens(n))).toEqual([
      "1.50K",
      "1.25M",
      "12.3K",
      "1M",
    ]);
    expect([1_500, 1_250_000, 12_300, 999_999].map((n) => formatTokens(n, "de"))).toEqual([
      "1,50K",
      "1,25M",
      "12,3K",
      "1M",
    ]);
  });

  it("rounds halfway values up in every unit", () => {
    expect(
      [2_665, 2_675, 10_350, 100_500, 10_350_000, 999_500, -10_350].map((n) => formatTokens(n)),
    ).toEqual(["2.67K", "2.68K", "10.4K", "101K", "10.4M", "1M", "-10.4K"]);
  });
});

describe("hourly usage formatting", () => {
  it("uses ISO day keys when Intl formats Canadian dates month first", () => {
    const DateTimeFormat = Intl.DateTimeFormat;
    using _legacyFormat = vi
      .spyOn(Intl, "DateTimeFormat")
      .mockImplementation(function (locale, options) {
        return new DateTimeFormat(locale === "en-CA" ? "en-US" : locale, options);
      });

    const now = new Date(2026, 7, 11, 12, 37);
    expect(makeWindow(2, now)).toMatchObject({
      sinceDay: "2026-08-10",
      untilDay: "2026-08-11",
    });
    expect(makeWindow(1, now, "hour")).toMatchObject({
      sinceDay: "2026-08-10",
      untilDay: "2026-08-11",
    });
    expect(
      formatRelativeHourShort(
        "2026-08-11T00:00:00Z",
        "2026-08-11T08:00:00Z",
        "America/Los_Angeles",
      ),
    ).toBe("5 PM yesterday");
  });

  it("builds an exact minute-aligned 24-hour request", () => {
    const window = makeWindow(1, new Date("2026-08-11T12:37:42.123Z"), "hour");

    expect(window.resolution).toBe("hour");
    expect(window.sinceTime).toBe("2026-08-10T12:37:00.000Z");
    expect(window.untilTime).toBe("2026-08-11T12:37:00.000Z");
  });

  it("builds a full local calendar day from 00:00 to 24:00 for today", () => {
    const shanghai = makeTodayWindow(new Date("2026-12-12T00:49:37.000Z"), "Asia/Shanghai");
    expect(shanghai).toEqual({
      sinceDay: "2026-12-12",
      untilDay: "2026-12-12",
      timeZone: "Asia/Shanghai",
      resolution: "hour",
      sinceTime: "2026-12-11T16:00:00.000Z",
      untilTime: "2026-12-12T16:00:00.000Z",
    });
    expect(enumerateHourStarts(shanghai.sinceTime!, shanghai.untilTime!)).toHaveLength(24);

    // DST spring-forward (23 hours) and fall-back (25 hours) in America/New_York.
    const springForward = makeTodayWindow(new Date("2026-03-08T15:00:00.000Z"), "America/New_York");
    expect(springForward.sinceDay).toBe("2026-03-08");
    expect(springForward.untilDay).toBe("2026-03-08");
    expect(springForward.sinceTime).toBe("2026-03-08T05:00:00.000Z");
    expect(springForward.untilTime).toBe("2026-03-09T04:00:00.000Z");
    expect(enumerateHourStarts(springForward.sinceTime!, springForward.untilTime!)).toHaveLength(
      23,
    );

    const fallBack = makeTodayWindow(new Date("2026-11-01T15:00:00.000Z"), "America/New_York");
    expect(fallBack.sinceDay).toBe("2026-11-01");
    expect(fallBack.untilDay).toBe("2026-11-01");
    expect(fallBack.sinceTime).toBe("2026-11-01T04:00:00.000Z");
    expect(fallBack.untilTime).toBe("2026-11-02T05:00:00.000Z");
    expect(enumerateHourStarts(fallBack.sinceTime!, fallBack.untilTime!)).toHaveLength(25);
  });

  it("builds a calendar month window, Monday-first grid, and heat levels", () => {
    expect(makeMonthWindow(2026, 11, "Asia/Shanghai")).toEqual({
      sinceDay: "2026-12-01",
      untilDay: "2026-12-31",
      timeZone: "Asia/Shanghai",
      resolution: "day",
    });
    // Leap-year February.
    expect(makeMonthWindow(2024, 1, "UTC")).toEqual({
      sinceDay: "2024-02-01",
      untilDay: "2024-02-29",
      timeZone: "UTC",
      resolution: "day",
    });
    // 2026-12-01 is a Tuesday -> 1 leading null in Monday-first calendar.
    const dec2026 = buildMonthCalendar(2026, 11);
    expect(dec2026[0]).toBeNull();
    expect(dec2026[1]).toBe("2026-12-01");
    expect(dec2026[31]).toBe("2026-12-31");
    expect(dec2026.length % 7).toBe(0);

    expect(calendarHeatLevel(0, 100)).toBe(0);
    expect(calendarHeatLevel(1, 100)).toBe(1);
    expect(calendarHeatLevel(100, 100)).toBe(5);

    const specificDay = makeDayWindow("2026-12-03", "Asia/Shanghai");
    expect(specificDay.sinceTime).toBe("2026-12-02T16:00:00.000Z");
    expect(specificDay.untilTime).toBe("2026-12-03T16:00:00.000Z");
  });

  it("formats clock times with timezone, hour12, and locale", () => {
    const instant = "2026-12-13T00:20:00.000Z";
    expect(formatClockTimeShort(instant, "Asia/Shanghai", false, "en")).toBe("08:20");
    expect(formatClockTimeShort(instant, "Asia/Shanghai", true, "en")).toBe("8:20 AM");
    expect(formatClockTimeShort(instant, "Asia/Shanghai", false, "zh")).toBe("08:20");
    expect(formatClockTimeShort(instant, "Asia/Shanghai", true, "zh")).toBe("上午8:20");
  });

  it("cuts off unreached hours on an in-progress day while leaving completed windows intact", () => {
    const today = makeDayWindow("2026-12-13", "Asia/Shanghai");
    const todayHours = enumerateHourStarts(today.sinceTime!, today.untilTime!);

    // 08:20 Asia/Shanghai: 00:00..08:00 started (9 buckets), marker at (8 + 20/60) / 23.
    const at0820 = resolveHourlyNowCutoff(todayHours, Date.parse("2026-12-13T00:20:00.000Z"));
    expect(at0820?.startedCount).toBe(9);
    expect(at0820?.showMarker).toBe(true);
    expect(at0820?.fraction).toBeCloseTo((8 + 20 / 60) / 23, 6);

    // 00:20 Asia/Shanghai: first hour started (1 bucket), marker at (20/60) / 23.
    const at0020 = resolveHourlyNowCutoff(todayHours, Date.parse("2026-12-12T16:20:00.000Z"));
    expect(at0020?.startedCount).toBe(1);
    expect(at0020?.showMarker).toBe(true);
    expect(at0020?.fraction).toBeCloseTo(20 / 60 / 23, 6);

    // Past the last hour bucket (23:20) and rolling 24h windows draw all buckets with no cutoff.
    expect(resolveHourlyNowCutoff(todayHours, Date.parse("2026-12-13T15:20:00.000Z"))).toBeNull();
    const rollingNow = new Date("2026-12-13T00:20:30.000Z");
    const rolling = makeWindow(1, rollingNow, "hour");
    const rollingHours = enumerateHourStarts(rolling.sinceTime!, rolling.untilTime!);
    expect(resolveHourlyNowCutoff(rollingHours, rollingNow.getTime())).toBeNull();

    // Future day draws nothing and shows no marker.
    expect(resolveHourlyNowCutoff(todayHours, Date.parse("2026-12-12T15:00:00.000Z"))).toEqual({
      startedCount: 0,
      fraction: 0,
      showMarker: false,
    });
  });
});
