import { msg, type Msg } from "gt-react";
import type { KeybindingCommand, ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import type { UsageChartMetric } from "./UsageProviderChart";
import { resolveShortcutCommand, type ShortcutEventLike } from "../../keybindings";

export type UsageMetric = UsageChartMetric | "time" | "limits";
export const METRIC_OPTIONS = [
  { value: "cost", label: msg("Cost"), command: "usage.cost" },
  { value: "tokens", label: msg("Tokens"), command: "usage.tokens" },
  {
    value: "time",
    label: msg({ context: "usage metric: agent work duration" })`Time`,
    command: undefined,
  },
  { value: "limits", label: msg("Limits"), command: "usage.limits" },
] as const satisfies readonly {
  value: UsageMetric;
  label: string | Msg;
  command: KeybindingCommand | undefined;
}[];

export const WINDOW_OPTIONS = [
  { value: "today", label: msg("Today"), command: undefined },
  { value: 1, label: msg("Past 24h"), command: "usage.period.day" },
  { value: 7, label: msg("7 days"), command: "usage.period.week" },
  { value: "month", label: msg("This month"), command: undefined },
  { value: 30, label: msg("30 days"), command: "usage.period.month" },
  { value: 90, label: msg("90 days"), command: "usage.period.quarter" },
] as const satisfies readonly {
  value: "today" | "month" | 1 | 7 | 30 | 90;
  label: string;
  command: KeybindingCommand | undefined;
}[];

export type UsageWindowValue = (typeof WINDOW_OPTIONS)[number]["value"];

export function resolveUsageShortcut(
  event: ShortcutEventLike & { target: EventTarget | null },
  keybindings: ResolvedKeybindingsConfig,
) {
  const target = event.target;
  if (
    target instanceof HTMLElement &&
    (target.tagName === "INPUT" ||
      target.tagName === "TEXTAREA" ||
      target.tagName === "SELECT" ||
      target.isContentEditable ||
      target.closest(
        '[role="dialog"]:not([data-app-modal]), [aria-modal="true"]:not([data-app-modal]), [data-slot$="popup"]:not([data-app-modal])',
      ))
  ) {
    return null;
  }

  return resolveShortcutCommand(event, keybindings, {
    context: { usagePageOpen: true },
  });
}
