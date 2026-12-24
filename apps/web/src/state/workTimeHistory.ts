import { useAtomValue } from "@effect/atom-react";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2GetWorkTimeHistoryInput,
  OrchestrationV2GetWorkTimeHistoryResult,
} from "@t3tools/contracts/orchestrationV2";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import {
  mergeWorkTimeHistories,
  type MergedWorkTimeHistory,
} from "@t3tools/shared/workTimeHistory";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg, useLocale, useMessages } from "gt-react";
import { useState } from "react";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { orchestrationEnvironment } from "./orchestration";
import { environmentPresentations } from "./presentation";
import { environmentSession, readEnvironmentScope, sessionHasScope } from "./session";

export interface EnvironmentWorkTimeStatus {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly pinned: boolean;
  readonly isConnected: boolean;
  readonly isPending: boolean;
  readonly canReadOrchestration: boolean;
  readonly error: string | null;
  readonly history: OrchestrationV2GetWorkTimeHistoryResult | null;
}

interface RawEnvironmentWorkTimeStatus extends Omit<EnvironmentWorkTimeStatus, "error"> {
  readonly error: string | null;
}

const EMPTY_STATUSES_ATOM = Atom.make<readonly RawEnvironmentWorkTimeStatus[]>(() => []);

const workTimeHistoryByWindowAtom = Atom.family((windowKey: string) =>
  Atom.make((get): readonly RawEnvironmentWorkTimeStatus[] => {
    const input = JSON.parse(windowKey) as OrchestrationV2GetWorkTimeHistoryInput;
    const presentations = get(environmentPresentations.presentationsAtom);

    const statuses: RawEnvironmentWorkTimeStatus[] = [];
    for (const [environmentId, presentation] of presentations) {
      const isConnected = presentation.connection.phase === "connected";
      const sessionResult = get(environmentSession.sessionStateAtom(environmentId));
      const canReadOrchestration =
        isConnected && sessionHasScope(sessionResult, AuthOrchestrationReadScope);
      if (!canReadOrchestration) {
        statuses.push({
          environmentId,
          label: presentation.entry.target.label,
          pinned: presentation.entry.pinned === true,
          isConnected,
          isPending: isConnected && sessionResult.waiting,
          canReadOrchestration: false,
          error: isConnected ? null : msg("Offline"),
          history: null,
        });
        continue;
      }

      const result = get(
        orchestrationEnvironment.workTimeHistory({
          environmentId,
          input,
        }),
      );
      const history = AsyncResult.getOrElse(result, () => null);
      statuses.push({
        environmentId,
        label: presentation.entry.target.label,
        pinned: presentation.entry.pinned === true,
        isConnected,
        isPending: result.waiting,
        canReadOrchestration: true,
        error:
          result._tag === "Failure"
            ? msg("This environment could not report agent work time.")
            : null,
        history,
      });
    }
    return statuses;
  }).pipe(Atom.withLabel(`web-work-time:window:${windowKey}`)),
);

const NO_HIDDEN_PROVIDERS: ReadonlySet<string> = new Set();

function sameSet<T>(a: ReadonlySet<T> | null, b: ReadonlySet<T> | null): boolean {
  if (a === b) return true;
  if (a === null || b === null || a.size !== b.size) return false;
  for (const value of a) {
    if (!b.has(value)) return false;
  }
  return true;
}

export interface WorkTimeHistoryView {
  readonly merged: MergedWorkTimeHistory;
  readonly environments: readonly EnvironmentWorkTimeStatus[];
  readonly selectedEnvironments: readonly EnvironmentWorkTimeStatus[];
  readonly isPending: boolean;
  readonly isPartial: boolean;
  readonly shown: {
    readonly window: OrchestrationV2GetWorkTimeHistoryInput;
    readonly merged: MergedWorkTimeHistory;
    readonly environments: readonly EnvironmentWorkTimeStatus[];
  } | null;
  readonly refresh: (input?: OrchestrationV2GetWorkTimeHistoryInput) => Promise<void>;
}

export function useWorkTimeHistory(
  input: OrchestrationV2GetWorkTimeHistoryInput,
  selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null = null,
  hiddenProviders: ReadonlySet<string> = NO_HIDDEN_PROVIDERS,
  enabled = true,
): WorkTimeHistoryView {
  const windowKey = JSON.stringify({
    sinceDay: input.sinceDay,
    untilDay: input.untilDay,
    timeZone: input.timeZone,
    resolution: input.resolution ?? "day",
    ...(input.sinceTime === undefined ? {} : { sinceTime: input.sinceTime }),
    ...(input.untilTime === undefined ? {} : { untilTime: input.untilTime }),
  });

  const atom = enabled ? workTimeHistoryByWindowAtom(windowKey) : EMPTY_STATUSES_ATOM;
  const marked = useAtomValue(atom);
  const m = useMessages();
  const locale = useLocale();

  const derive = () => {
    const environments: EnvironmentWorkTimeStatus[] = marked.map((environment) => ({
      ...environment,
      error: environment.error === null ? null : m(environment.error),
    }));
    const selectedEnvironments =
      selectedEnvironmentIds === null
        ? environments
        : environments.filter((environment) =>
            selectedEnvironmentIds.has(environment.environmentId),
          );
    const sources = selectedEnvironments.flatMap((environment) =>
      environment.history === null
        ? []
        : [
            {
              environmentId: environment.environmentId,
              environmentLabel: environment.label,
              history: environment.history,
            },
          ],
    );
    return {
      marked,
      locale,
      selectedEnvironmentIds,
      hiddenProviders,
      environments,
      selectedEnvironments,
      merged: mergeWorkTimeHistories(sources, hiddenProviders),
    };
  };

  // Identity-based render sync retains derived merge results across identical renders.
  const [derived, setDerived] = useState(derive);
  let current = derived;
  if (
    derived.marked !== marked ||
    derived.locale !== locale ||
    !sameSet(derived.selectedEnvironmentIds, selectedEnvironmentIds) ||
    !sameSet(derived.hiddenProviders, hiddenProviders)
  ) {
    current = derive();
    setDerived(current);
  }
  const { environments, selectedEnvironments, merged } = current;

  const refresh = async (nextInput?: OrchestrationV2GetWorkTimeHistoryInput) => {
    const targetInput =
      nextInput ?? (JSON.parse(windowKey) as OrchestrationV2GetWorkTimeHistoryInput);
    const readableEnvironments = selectedEnvironments.filter(
      (environment) =>
        environment.canReadOrchestration &&
        readEnvironmentScope(environment.environmentId, AuthOrchestrationReadScope),
    );
    await Promise.all(
      readableEnvironments.map(async ({ environmentId }) => {
        const query = orchestrationEnvironment.workTimeHistory({
          environmentId,
          input: targetInput,
        });
        appAtomRegistry.refresh(query);
        await executeAtomQuery(appAtomRegistry, query, { reportFailure: false });
      }),
    );
  };

  const answeredCount = selectedEnvironments.filter(
    (environment) => environment.history !== null,
  ).length;
  const stillReporting = selectedEnvironments.filter(
    (environment) => environment.history === null && environment.error === null,
  ).length;
  const isPending = enabled && answeredCount === 0 && stillReporting > 0;

  const [lastAnswered, setLastAnswered] = useState<
    | (NonNullable<WorkTimeHistoryView["shown"]> & {
        readonly selection: typeof selectedEnvironmentIds;
        readonly hidden: typeof hiddenProviders;
      })
    | null
  >(null);
  if (
    enabled &&
    answeredCount > 0 &&
    (lastAnswered?.merged !== merged ||
      lastAnswered.window !== input ||
      !sameSet(lastAnswered.selection, selectedEnvironmentIds) ||
      !sameSet(lastAnswered.hidden, hiddenProviders))
  ) {
    setLastAnswered({
      window: input,
      merged,
      environments: selectedEnvironments,
      selection: selectedEnvironmentIds,
      hidden: hiddenProviders,
    });
  }
  const kept =
    lastAnswered !== null &&
    sameSet(lastAnswered.selection, selectedEnvironmentIds) &&
    sameSet(lastAnswered.hidden, hiddenProviders)
      ? lastAnswered
      : null;
  const fresh = { window: input, merged, environments: selectedEnvironments };
  const shown = isPending ? kept : fresh;

  return {
    merged,
    environments,
    selectedEnvironments,
    isPending,
    isPartial: enabled && answeredCount > 0 && stillReporting > 0,
    shown,
    refresh,
  };
}
