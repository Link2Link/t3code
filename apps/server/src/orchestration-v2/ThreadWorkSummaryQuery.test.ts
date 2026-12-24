import { expect, it } from "@effect/vitest";
import {
  EventId,
  NodeId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as EventSink from "./EventSink.ts";
import * as ThreadWorkSummaryQuery from "./ThreadWorkSummaryQuery.ts";
import {
  makeProviderThread,
  makeRun,
  makeThread,
  providerThreadUpdatedEvent,
  runEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import { makePersistenceLayers } from "../../testkit/PersistenceLayers.ts";

const instanceId = ProviderInstanceId.make("claude");
const driver = ProviderDriverKind.make("claudeAgent");
const modelSelection = { instanceId, model: "claude-opus-4" };

const at = (base: DateTime.Utc, offsetMinutes: number) =>
  DateTime.add(base, { minutes: offsetMinutes });

it.effect(
  "ThreadWorkSummaryQuery aggregates main runs, archived/active subagent children, native child turns, and excludes waits and forks",
  () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const start = DateTime.subtract(now, { minutes: 40 });
      const rootThreadId = ThreadId.make("thread-work-root");
      const archivedChildId = ThreadId.make("thread-work-child-archived");
      const nativeChildId = ThreadId.make("thread-work-child-native");
      const forkThreadId = ThreadId.make("thread-work-fork");
      const rootRunId = RunId.make("run-root-1");
      const childRun1Id = RunId.make("run-child-1");
      const childRun2Id = RunId.make("run-child-2");
      const forkRunId = RunId.make("run-fork-1");
      const nativeProviderThreadId = ProviderThreadId.make("pt-native-child");
      const nativeTurnId = ProviderTurnId.make("turn-native-1");

      const events: Array<OrchestrationV2DomainEvent> = [
        threadCreatedEvent(
          "work:root",
          makeThread(rootThreadId, start, {
            title: "Coordinate release",
            providerInstanceId: instanceId,
            modelSelection,
          }),
          start,
        ),
        // Main run: 15m wall minus 5m blocking user_input = 10m actual work.
        runEvent(
          "work:root-run",
          "run.created",
          makeRun(rootThreadId, rootRunId, start, {
            providerInstanceId: instanceId,
            modelSelection,
            status: "completed",
            startedAt: start,
            completedAt: at(start, 15),
          }),
          at(start, 15),
        ),
        {
          id: EventId.make("work:root-req"),
          type: "runtime-request.updated",
          threadId: rootThreadId,
          runId: rootRunId,
          nodeId: NodeId.make("node-root-req"),
          driver,
          providerInstanceId: instanceId,
          occurredAt: at(start, 10),
          payload: {
            id: RuntimeRequestId.make("req-root-1"),
            nodeId: NodeId.make("node-root-req"),
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "user_input",
            status: "resolved",
            responseCapability: {
              type: "live",
              providerSessionId: ProviderSessionId.make("sess-1"),
            },
            createdAt: at(start, 5),
            resolvedAt: at(start, 10),
          },
        },
        // Archived delegated child with two runs (20m + 10m = 30m).
        threadCreatedEvent(
          "work:child-archived",
          makeThread(archivedChildId, at(start, 2), {
            title: "Build worker",
            providerInstanceId: instanceId,
            modelSelection,
            createdBy: "agent",
            creationSource: "mcp",
            archivedAt: at(start, 35),
            lineage: {
              rootThreadId,
              parentThreadId: rootThreadId,
              relationshipToParent: "subagent",
            },
          }),
          at(start, 2),
        ),
        runEvent(
          "work:child-r1",
          "run.created",
          makeRun(archivedChildId, childRun1Id, at(start, 2), {
            ordinal: 1,
            providerInstanceId: instanceId,
            modelSelection,
            status: "completed",
            startedAt: at(start, 2),
            completedAt: at(start, 22),
          }),
          at(start, 22),
        ),
        runEvent(
          "work:child-r2",
          "run.created",
          makeRun(archivedChildId, childRun2Id, at(start, 25), {
            ordinal: 2,
            providerInstanceId: instanceId,
            modelSelection,
            status: "completed",
            startedAt: at(start, 25),
            completedAt: at(start, 35),
          }),
          at(start, 35),
        ),
        {
          id: EventId.make("work:sub-delegated"),
          type: "subagent.updated",
          threadId: rootThreadId,
          runId: rootRunId,
          nodeId: NodeId.make("sub-delegated"),
          driver,
          providerInstanceId: instanceId,
          occurredAt: at(start, 22),
          payload: {
            id: NodeId.make("sub-delegated"),
            threadId: rootThreadId,
            runId: rootRunId,
            parentNodeId: NodeId.make("node-root"),
            origin: "app_owned",
            createdBy: "agent",
            driver,
            providerInstanceId: instanceId,
            providerThreadId: null,
            childThreadId: archivedChildId,
            nativeTaskRef: null,
            prompt: "Build release",
            title: "Build worker",
            model: "claude-sonnet-4",
            status: "completed",
            result: "ok",
            startedAt: at(start, 2),
            completedAt: at(start, 22),
            updatedAt: at(start, 22),
          },
        },
        // Provider-native child thread using runless provider_turn (12m).
        threadCreatedEvent(
          "work:child-native",
          makeThread(nativeChildId, at(start, 2), {
            title: "Codebase researcher",
            providerInstanceId: instanceId,
            modelSelection,
            createdBy: "agent",
            creationSource: "provider",
            lineage: {
              rootThreadId,
              parentThreadId: rootThreadId,
              relationshipToParent: "subagent",
            },
          }),
          at(start, 2),
        ),
        providerThreadUpdatedEvent(
          "work:native-pt",
          makeProviderThread(nativeChildId, nativeProviderThreadId, at(start, 2), {
            driver,
            providerInstanceId: instanceId,
          }),
          at(start, 2),
        ),
        {
          id: EventId.make("work:native-turn"),
          type: "provider-turn.updated",
          threadId: nativeChildId,
          nodeId: NodeId.make("node-native-turn"),
          driver,
          providerInstanceId: instanceId,
          occurredAt: at(start, 14),
          payload: {
            id: nativeTurnId,
            providerThreadId: nativeProviderThreadId,
            nodeId: NodeId.make("node-native-turn"),
            runAttemptId: null,
            nativeTurnRef: null,
            ordinal: 1,
            status: "completed",
            startedAt: at(start, 2),
            completedAt: at(start, 14),
          },
        },
        // Sibling fork thread must be excluded.
        threadCreatedEvent(
          "work:fork",
          makeThread(forkThreadId, at(start, 1), {
            title: "Exploratory fork",
            providerInstanceId: instanceId,
            modelSelection,
            lineage: {
              rootThreadId,
              parentThreadId: rootThreadId,
              relationshipToParent: "fork",
            },
          }),
          at(start, 1),
        ),
        runEvent(
          "work:fork-r1",
          "run.created",
          makeRun(forkThreadId, forkRunId, at(start, 1), {
            providerInstanceId: instanceId,
            modelSelection,
            status: "completed",
            startedAt: at(start, 1),
            completedAt: at(start, 39),
          }),
          at(start, 39),
        ),
      ];

      const persistence = makePersistenceLayers();
      const layer = Layer.mergeAll(
        persistence.layerAll,
        ThreadWorkSummaryQuery.layer.pipe(Layer.provide(persistence.layerDatabase)),
      );

      const summary = yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        yield* sink.write({ events });
        const query = yield* ThreadWorkSummaryQuery.ThreadWorkSummaryQuery;
        return yield* query.getThreadWorkSummary({ threadId: rootThreadId });
      }).pipe(Effect.provide(layer));

      const MIN = 60_000;
      expect(summary.mainDurationMs).toBe(10 * MIN);
      expect(summary.excludedWaitMs).toBe(5 * MIN);
      expect(summary.subagentsDurationMs).toBe((30 + 12) * MIN);
      expect(summary.totalDurationMs).toBe(52 * MIN);
      expect(summary.subagentCount).toBe(2);
      // Union of [0,5],[10,15],[2,22],[25,35],[2,14] = [0,22] U [25,35] = 32m.
      expect(summary.wallDurationMs).toBe(32 * MIN);
      expect(summary.peakConcurrency).toBe(3);
    }),
);

it.effect(
  "ThreadWorkSummaryQuery.getWorkTimeHistory aggregates daily and hourly work across threads and resolves provider drivers",
  () =>
    Effect.gen(function* () {
      const dayStart = DateTime.makeUnsafe("2026-04-18T00:00:00.000Z");
      yield* TestClock.setTime(DateTime.toEpochMillis(at(dayStart, 180)));
      const rootThreadId = ThreadId.make("hist-root-1");
      const subThreadId = ThreadId.make("hist-sub-1");
      const deletedThreadId = ThreadId.make("hist-deleted-1");
      const codexInstanceId = ProviderInstanceId.make("codex");
      const codexDriver = ProviderDriverKind.make("codex");
      const codexModelSelection = { instanceId: codexInstanceId, model: "gpt-5.4" };

      const events: Array<OrchestrationV2DomainEvent> = [
        threadCreatedEvent(
          "hist:root",
          makeThread(rootThreadId, at(dayStart, 60), {
            title: "Ship work-time history",
            providerInstanceId: instanceId,
            modelSelection,
          }),
          at(dayStart, 60),
        ),
        providerThreadUpdatedEvent(
          "hist:root-pt",
          makeProviderThread(
            rootThreadId,
            ProviderThreadId.make("pt-hist-root"),
            at(dayStart, 60),
            {
              driver,
              providerInstanceId: instanceId,
            },
          ),
          at(dayStart, 60),
        ),
        runEvent(
          "hist:root-r1",
          "run.created",
          makeRun(rootThreadId, RunId.make("run-hist-root-1"), at(dayStart, 60), {
            providerInstanceId: instanceId,
            modelSelection,
            status: "completed",
            startedAt: at(dayStart, 60),
            completedAt: at(dayStart, 90),
          }),
          at(dayStart, 90),
        ),
        // Archived subagent running on Codex overlapping [70..100] (30m).
        threadCreatedEvent(
          "hist:sub",
          makeThread(subThreadId, at(dayStart, 70), {
            title: "Codex reviewer",
            providerInstanceId: codexInstanceId,
            modelSelection: codexModelSelection,
            createdBy: "agent",
            creationSource: "mcp",
            archivedAt: at(dayStart, 105),
            lineage: {
              rootThreadId,
              parentThreadId: rootThreadId,
              relationshipToParent: "subagent",
            },
          }),
          at(dayStart, 70),
        ),
        providerThreadUpdatedEvent(
          "hist:sub-pt",
          makeProviderThread(subThreadId, ProviderThreadId.make("pt-hist-sub"), at(dayStart, 70), {
            driver: codexDriver,
            providerInstanceId: codexInstanceId,
          }),
          at(dayStart, 70),
        ),
        runEvent(
          "hist:sub-r1",
          "run.created",
          makeRun(subThreadId, RunId.make("run-hist-sub-1"), at(dayStart, 70), {
            providerInstanceId: codexInstanceId,
            modelSelection: codexModelSelection,
            status: "completed",
            startedAt: at(dayStart, 70),
            completedAt: at(dayStart, 100),
          }),
          at(dayStart, 100),
        ),
        // Deleted thread must be excluded from history.
        threadCreatedEvent(
          "hist:deleted",
          makeThread(deletedThreadId, at(dayStart, 120), {
            title: "Deleted scratch",
            providerInstanceId: instanceId,
            modelSelection,
            deletedAt: at(dayStart, 150),
          }),
          at(dayStart, 120),
        ),
        runEvent(
          "hist:deleted-r1",
          "run.created",
          makeRun(deletedThreadId, RunId.make("run-hist-del-1"), at(dayStart, 120), {
            providerInstanceId: instanceId,
            modelSelection,
            status: "completed",
            startedAt: at(dayStart, 120),
            completedAt: at(dayStart, 140),
          }),
          at(dayStart, 140),
        ),
      ];

      const persistence = makePersistenceLayers();
      const layer = Layer.mergeAll(
        persistence.layerAll,
        ThreadWorkSummaryQuery.layer.pipe(Layer.provide(persistence.layerDatabase)),
      );

      const history = yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        yield* sink.write({ events });
        const query = yield* ThreadWorkSummaryQuery.ThreadWorkSummaryQuery;
        return yield* query.getWorkTimeHistory({
          sinceDay: "2026-04-18",
          untilDay: "2026-04-18",
          timeZone: "UTC",
          resolution: "day",
        });
      }).pipe(Effect.provide(layer));

      const MIN = 60_000;
      expect(history.mainDurationMs).toBe(30 * MIN);
      expect(history.subagentsDurationMs).toBe(30 * MIN);
      expect(history.totalDurationMs).toBe(60 * MIN);
      // Union of [60..90] and [70..100] = [60..100] = 40m
      expect(history.wallDurationMs).toBe(40 * MIN);
      expect(history.peakConcurrency).toBe(2);
      expect(history.sessionCount).toBe(1);
      expect(history.subagentCount).toBe(1);
      expect(history.buckets.map((b) => [b.provider, b.totalDurationMs])).toEqual([
        ["claude", 30 * MIN],
        ["codex", 30 * MIN],
      ]);
    }),
);
