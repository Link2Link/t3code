import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2GetThreadWorkSummaryInput,
  OrchestrationV2GetThreadWorkSummaryResult,
  OrchestrationV2GetWorkTimeHistoryInput,
  OrchestrationV2GetWorkTimeHistoryResult,
} from "@t3tools/contracts/orchestrationV2";
import {
  computeThreadWorkSummary,
  type ThreadWorkProviderTurnRecord,
  type ThreadWorkRootNodeRecord,
  type ThreadWorkRunRecord,
  type ThreadWorkRuntimeRequestRecord,
  type ThreadWorkSubagentRecord,
  type ThreadWorkThreadRecord,
  type ThreadWorkWorkflowAgentRecord,
} from "@t3tools/shared/threadWorkSummary";
import {
  computeWorkTimeHistory,
  resolveWorkTimeWindowBoundsMs,
  type WorkTimeHistoryRunRecord,
  type WorkTimeHistorySubagentRecord,
  type WorkTimeHistoryThreadRecord,
} from "@t3tools/shared/workTimeHistory";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

export class ThreadWorkSummaryQueryError extends Schema.TaggedError<ThreadWorkSummaryQueryError>()(
  "ThreadWorkSummaryQueryError",
  {
    threadId: ThreadId,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Failed to compute thread work summary.";
  }
}

export class WorkTimeHistoryQueryError extends Schema.TaggedError<WorkTimeHistoryQueryError>()(
  "WorkTimeHistoryQueryError",
  {
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Failed to compute agent work time history.";
  }
}

export class ThreadWorkSummaryQuery extends Context.Service<
  ThreadWorkSummaryQuery,
  {
    readonly getThreadWorkSummary: (
      input: OrchestrationV2GetThreadWorkSummaryInput,
    ) => Effect.Effect<OrchestrationV2GetThreadWorkSummaryResult, ThreadWorkSummaryQueryError>;
    readonly getWorkTimeHistory: (
      input: OrchestrationV2GetWorkTimeHistoryInput,
    ) => Effect.Effect<OrchestrationV2GetWorkTimeHistoryResult, WorkTimeHistoryQueryError>;
  }
>()("t3/orchestration-v2/ThreadWorkSummaryQuery") {}

interface ThreadSqlRow {
  readonly thread_id: string;
  readonly title: string;
  readonly parent_thread_id: string | null;
  readonly relationship_to_parent: string | null;
  readonly side_chat: number | boolean | null;
  readonly creation_source: string | null;
  readonly model: string | null;
}

interface RunSqlRow {
  readonly run_id: string;
  readonly thread_id: string;
  readonly status: string;
  readonly started_at: string | null;
  readonly completed_at: string | null;
  readonly model: string | null;
}

interface ProviderTurnSqlRow {
  readonly provider_turn_id: string;
  readonly thread_id: string;
  readonly run_attempt_id: string | null;
  readonly status: string;
  readonly started_at: string | null;
  readonly completed_at: string | null;
  readonly model: string | null;
}

interface RootNodeSqlRow {
  readonly node_id: string;
  readonly thread_id: string;
  readonly run_id: string | null;
  readonly status: string;
  readonly started_at: string | null;
  readonly completed_at: string | null;
}

interface RuntimeRequestSqlRow {
  readonly thread_id: string;
  readonly status: string;
  readonly created_at: string;
  readonly resolved_at: string | null;
  readonly capability_type: string | null;
}

interface SubagentSqlRow {
  readonly subagent_id: string;
  readonly thread_id: string;
  readonly run_id: string | null;
  readonly origin: string;
  readonly status: string;
  readonly child_thread_id: string | null;
  readonly started_at: string | null;
  readonly completed_at: string | null;
  readonly payload_json: string;
}

interface HistoryThreadSqlRow {
  readonly thread_id: string;
  readonly title: string;
  readonly default_provider: string;
  readonly provider_instance_id: string | null;
  readonly deleted_at: string | null;
  readonly parent_thread_id: string | null;
  readonly relationship_to_parent: string | null;
  readonly side_chat: number | boolean | null;
  readonly creation_source: string | null;
}

interface HistoryRunSqlRow extends RunSqlRow {
  readonly provider: string;
  readonly provider_instance_id: string | null;
}

interface HistorySubagentSqlRow extends SubagentSqlRow {
  readonly provider: string;
  readonly driver: string | null;
  readonly provider_instance_id: string | null;
}

interface ProviderDriverRow {
  readonly provider_instance_id: string;
  readonly driver: string;
}

interface RolledBackRunSqlRow {
  readonly run_id: string;
  readonly thread_id: string;
}

const HISTORY_QUERY_PADDING_MS = 24 * 60 * 60 * 1000;

function parseIsoMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function readNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function parseWorkflowAgents(raw: unknown): Array<ThreadWorkWorkflowAgentRecord> {
  if (!Array.isArray(raw)) return [];
  const agents: Array<ThreadWorkWorkflowAgentRecord> = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const index = readNumber(item.index);
    const label = readString(item.label);
    const state = item.state;
    if (
      index === undefined ||
      label === undefined ||
      (state !== "queued" && state !== "running" && state !== "completed" && state !== "failed")
    ) {
      continue;
    }
    const childThreadId = readString(item.childThreadId);
    agents.push({
      index,
      label,
      state,
      ...(item.stopped === true ? { stopped: true } : {}),
      ...(item.cached === true ? { cached: true } : {}),
      ...(childThreadId !== undefined ? { childThreadId: ThreadId.make(childThreadId) } : {}),
      ...(readString(item.model) !== undefined ? { model: readString(item.model) } : {}),
      ...(readNumber(item.durationMs) !== undefined
        ? { durationMs: readNumber(item.durationMs) }
        : {}),
      ...(readNumber(item.startedAt) !== undefined
        ? { startedAtMs: readNumber(item.startedAt) }
        : {}),
      ...(readNumber(item.completedAt) !== undefined
        ? { completedAtMs: readNumber(item.completedAt) }
        : {}),
    });
  }
  return agents;
}

function parseSubagentRow(row: SubagentSqlRow): ThreadWorkSubagentRecord {
  let parsed: Record<string, unknown> = {};
  try {
    const json = JSON.parse(row.payload_json) as unknown;
    if (isRecord(json)) parsed = json;
  } catch {
    parsed = {};
  }

  const modelSelection = isRecord(parsed.modelSelection) ? parsed.modelSelection : null;
  const model =
    readString(parsed.executedModel) ??
    readString(modelSelection?.model) ??
    readString(parsed.model) ??
    null;

  const rawRemote = isRecord(parsed.remoteChild) ? parsed.remoteChild : null;
  const remoteEnvId = readString(rawRemote?.environmentId);
  const remoteThreadId = readString(rawRemote?.threadId);
  const remoteLabel = typeof rawRemote?.label === "string" ? rawRemote.label : undefined;

  const rawWorkflow = isRecord(parsed.workflow) ? parsed.workflow : null;

  return {
    id: row.subagent_id,
    runId: row.run_id,
    origin: row.origin === "app_owned" ? "app_owned" : "provider_native",
    status: row.status,
    ...(parsed.parked === true ? { parked: true } : {}),
    title: typeof parsed.title === "string" ? parsed.title : null,
    prompt: typeof parsed.prompt === "string" ? parsed.prompt : "",
    model,
    childThreadId: row.child_thread_id === null ? null : ThreadId.make(row.child_thread_id),
    ...(remoteEnvId !== undefined && remoteThreadId !== undefined && remoteLabel !== undefined
      ? {
          remoteChild: {
            environmentId: EnvironmentId.make(remoteEnvId),
            threadId: ThreadId.make(remoteThreadId),
            label: remoteLabel,
            ...(typeof rawRemote?.title === "string" ? { title: rawRemote.title } : {}),
          },
        }
      : {}),
    ...(rawWorkflow !== null
      ? {
          workflow: {
            ...(readString(rawWorkflow.name) !== undefined
              ? { name: readString(rawWorkflow.name) }
              : {}),
            agents: parseWorkflowAgents(rawWorkflow.agents),
          },
        }
      : {}),
    startedAtMs: parseIsoMs(row.started_at),
    completedAtMs: parseIsoMs(row.completed_at),
  };
}

const encodeStringArrayJson = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

function pushToMap<K, V>(map: Map<K, Array<V>>, key: K, value: V): void {
  const existing = map.get(key);
  if (existing) existing.push(value);
  else map.set(key, [value]);
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const getThreadWorkSummary = Effect.fn("ThreadWorkSummaryQuery.getThreadWorkSummary")(
    function* (input: OrchestrationV2GetThreadWorkSummaryInput) {
      const nowMs = yield* Clock.currentTimeMillis;

      const familyRows = yield* sql<ThreadSqlRow>`
        SELECT
          t.thread_id,
          t.title,
          CASE WHEN json_valid(t.payload_json)
            THEN json_extract(t.payload_json, '$.lineage.parentThreadId') END AS parent_thread_id,
          CASE WHEN json_valid(t.payload_json)
            THEN json_extract(t.payload_json, '$.lineage.relationshipToParent') END AS relationship_to_parent,
          CASE WHEN json_valid(t.payload_json)
            THEN json_extract(t.payload_json, '$.lineage.sideChat') END AS side_chat,
          CASE WHEN json_valid(t.payload_json)
            THEN json_extract(t.payload_json, '$.creationSource') END AS creation_source,
          CASE WHEN json_valid(t.payload_json)
            THEN json_extract(t.payload_json, '$.modelSelection.model') END AS model
        FROM orchestration_v2_projection_threads t
        WHERE t.deleted_at IS NULL
          AND (
            t.thread_id = ${input.threadId}
            OR CASE WHEN json_valid(t.payload_json)
              THEN json_extract(t.payload_json, '$.lineage.rootThreadId') END = (
              SELECT CASE WHEN json_valid(member.payload_json)
                THEN json_extract(member.payload_json, '$.lineage.rootThreadId') END
              FROM orchestration_v2_projection_threads member
              WHERE member.thread_id = ${input.threadId}
                AND member.deleted_at IS NULL
            )
          )
      `;

      const rowById = new Map<string, ThreadSqlRow>();
      const childrenByParent = new Map<string, Array<ThreadSqlRow>>();
      for (const row of familyRows) {
        rowById.set(row.thread_id, row);
        if (
          row.parent_thread_id !== null &&
          row.parent_thread_id !== row.thread_id &&
          row.relationship_to_parent === "subagent" &&
          row.side_chat !== 1 &&
          row.side_chat !== true
        ) {
          pushToMap(childrenByParent, row.parent_thread_id, row);
        }
      }

      if (!rowById.has(input.threadId)) {
        return computeThreadWorkSummary({
          rootThreadId: input.threadId,
          threads: [],
          nowMs,
        });
      }

      // Limit downstream table reads to the requested thread and its subagent subtree.
      const subtreeIds: Array<string> = [];
      const seen = new Set<string>();
      const queue: Array<string> = [input.threadId];
      while (queue.length > 0) {
        const currentId = queue.shift()!;
        if (seen.has(currentId)) continue;
        seen.add(currentId);
        subtreeIds.push(currentId);
        for (const child of childrenByParent.get(currentId) ?? []) {
          if (!seen.has(child.thread_id)) {
            queue.push(child.thread_id);
          }
        }
      }

      const idsJson = encodeStringArrayJson(subtreeIds);

      const [runRows, turnRows, rootNodeRows, requestRows, subagentRows] = yield* Effect.all([
        sql<RunSqlRow>`
          SELECT
            run_id,
            thread_id,
            status,
            CASE WHEN json_valid(payload_json)
              THEN json_extract(payload_json, '$.startedAt') END AS started_at,
            completed_at,
            CASE WHEN json_valid(payload_json)
              THEN json_extract(payload_json, '$.modelSelection.model') END AS model
          FROM orchestration_v2_projection_runs
          WHERE thread_id IN (SELECT value FROM json_each(${idsJson}))
          ORDER BY ordinal ASC
        `,
        sql<ProviderTurnSqlRow>`
          SELECT
            provider_turn_id,
            thread_id,
            run_attempt_id,
            status,
            started_at,
            completed_at,
            CASE WHEN json_valid(payload_json)
              THEN json_extract(payload_json, '$.model') END AS model
          FROM orchestration_v2_projection_provider_turns
          WHERE thread_id IN (SELECT value FROM json_each(${idsJson}))
            AND run_attempt_id IS NULL
          ORDER BY ordinal ASC
        `,
        sql<RootNodeSqlRow>`
          SELECT
            node_id,
            thread_id,
            run_id,
            status,
            started_at,
            completed_at
          FROM orchestration_v2_projection_nodes
          WHERE thread_id IN (SELECT value FROM json_each(${idsJson}))
            AND run_id IS NULL
            AND kind = 'root_turn'
        `,
        sql<RuntimeRequestSqlRow>`
          SELECT
            thread_id,
            status,
            created_at,
            resolved_at,
            CASE WHEN json_valid(payload_json)
              THEN json_extract(payload_json, '$.responseCapability.type') END AS capability_type
          FROM orchestration_v2_projection_runtime_requests
          WHERE thread_id IN (SELECT value FROM json_each(${idsJson}))
        `,
        sql<SubagentSqlRow>`
          SELECT
            subagent_id,
            thread_id,
            run_id,
            origin,
            status,
            child_thread_id,
            started_at,
            completed_at,
            payload_json
          FROM orchestration_v2_projection_subagents
          WHERE thread_id IN (SELECT value FROM json_each(${idsJson}))
          ORDER BY started_at ASC, subagent_id ASC
        `,
      ]);

      const runsByThread = new Map<string, Array<ThreadWorkRunRecord>>();
      for (const row of runRows) {
        pushToMap(runsByThread, row.thread_id, {
          id: row.run_id,
          status: row.status,
          startedAtMs: parseIsoMs(row.started_at),
          completedAtMs: parseIsoMs(row.completed_at),
          model: row.model,
        });
      }

      const turnsByThread = new Map<string, Array<ThreadWorkProviderTurnRecord>>();
      for (const row of turnRows) {
        pushToMap(turnsByThread, row.thread_id, {
          id: row.provider_turn_id,
          runAttemptId: row.run_attempt_id,
          status: row.status,
          startedAtMs: parseIsoMs(row.started_at),
          completedAtMs: parseIsoMs(row.completed_at),
          model: row.model,
        });
      }

      const nodesByThread = new Map<string, Array<ThreadWorkRootNodeRecord>>();
      for (const row of rootNodeRows) {
        pushToMap(nodesByThread, row.thread_id, {
          id: row.node_id,
          runId: row.run_id,
          status: row.status,
          startedAtMs: parseIsoMs(row.started_at),
          completedAtMs: parseIsoMs(row.completed_at),
        });
      }

      const requestsByThread = new Map<string, Array<ThreadWorkRuntimeRequestRecord>>();
      for (const row of requestRows) {
        const createdAtMs = parseIsoMs(row.created_at);
        if (createdAtMs === null) continue;
        pushToMap(requestsByThread, row.thread_id, {
          status: row.status,
          blocking: row.capability_type !== "message",
          createdAtMs,
          resolvedAtMs: parseIsoMs(row.resolved_at),
        });
      }

      const subagentsByThread = new Map<string, Array<ThreadWorkSubagentRecord>>();
      for (const row of subagentRows) {
        pushToMap(subagentsByThread, row.thread_id, parseSubagentRow(row));
      }

      const threads: Array<ThreadWorkThreadRecord> = subtreeIds.map((threadId) => {
        const row = rowById.get(threadId)!;
        const sideChat = row.side_chat === 1 || row.side_chat === true;
        return {
          id: ThreadId.make(row.thread_id),
          title: row.title,
          parentThreadId:
            row.parent_thread_id === null ? null : ThreadId.make(row.parent_thread_id),
          relationshipToParent: row.relationship_to_parent,
          sideChat,
          isProviderNativeSubagent:
            row.relationship_to_parent === "subagent" && row.creation_source === "provider",
          model: row.model,
          runs: runsByThread.get(threadId) ?? [],
          providerTurns: turnsByThread.get(threadId) ?? [],
          rootNodes: nodesByThread.get(threadId) ?? [],
          runtimeRequests: requestsByThread.get(threadId) ?? [],
          subagents: subagentsByThread.get(threadId) ?? [],
        };
      });

      return computeThreadWorkSummary({
        rootThreadId: input.threadId,
        threads,
        nowMs,
      });
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError(
          (cause) => new ThreadWorkSummaryQueryError({ threadId: input.threadId, cause }),
        ),
      ),
  );

  const getWorkTimeHistory = Effect.fn("ThreadWorkSummaryQuery.getWorkTimeHistory")(
    function* (input: OrchestrationV2GetWorkTimeHistoryInput) {
      const nowMs = yield* Clock.currentTimeMillis;
      const resolution = input.resolution ?? "day";
      const { windowStartMs, windowEndMs } = resolveWorkTimeWindowBoundsMs(input);
      const queryStartIso = DateTime.formatIso(
        DateTime.makeUnsafe(Math.max(0, windowStartMs - HISTORY_QUERY_PADDING_MS)),
      );
      const queryEndIso = DateTime.formatIso(
        DateTime.makeUnsafe(windowEndMs + HISTORY_QUERY_PADDING_MS),
      );

      const [runRows, turnRows, rootNodeRows, subagentRows, driverRows] = yield* Effect.all([
        sql<HistoryRunSqlRow>`
          SELECT
            run_id,
            thread_id,
            status,
            provider,
            provider_instance_id,
            CASE WHEN json_valid(payload_json)
              THEN json_extract(payload_json, '$.startedAt') END AS started_at,
            completed_at,
            CASE WHEN json_valid(payload_json)
              THEN json_extract(payload_json, '$.modelSelection.model') END AS model
          FROM orchestration_v2_projection_runs
          WHERE json_valid(payload_json)
            AND json_extract(payload_json, '$.startedAt') IS NOT NULL
            AND json_extract(payload_json, '$.startedAt') <= ${queryEndIso}
            AND (completed_at IS NULL OR completed_at >= ${queryStartIso})
          ORDER BY ordinal ASC
        `,
        sql<ProviderTurnSqlRow>`
          SELECT
            provider_turn_id,
            thread_id,
            run_attempt_id,
            status,
            started_at,
            completed_at,
            CASE WHEN json_valid(payload_json)
              THEN json_extract(payload_json, '$.model') END AS model
          FROM orchestration_v2_projection_provider_turns
          WHERE run_attempt_id IS NULL
            AND started_at IS NOT NULL
            AND started_at <= ${queryEndIso}
            AND (completed_at IS NULL OR completed_at >= ${queryStartIso})
          ORDER BY ordinal ASC
        `,
        sql<RootNodeSqlRow>`
          SELECT
            node_id,
            thread_id,
            run_id,
            status,
            started_at,
            completed_at
          FROM orchestration_v2_projection_nodes
          WHERE run_id IS NULL
            AND kind = 'root_turn'
            AND started_at IS NOT NULL
            AND started_at <= ${queryEndIso}
            AND (completed_at IS NULL OR completed_at >= ${queryStartIso})
        `,
        sql<HistorySubagentSqlRow>`
          SELECT
            subagent_id,
            thread_id,
            run_id,
            provider,
            driver,
            provider_instance_id,
            origin,
            status,
            child_thread_id,
            started_at,
            completed_at,
            payload_json
          FROM orchestration_v2_projection_subagents
          WHERE (
              started_at IS NOT NULL
              AND started_at <= ${queryEndIso}
              AND (completed_at IS NULL OR completed_at >= ${queryStartIso})
            )
            OR (
              started_at IS NULL
              AND updated_at >= ${queryStartIso}
              AND updated_at <= ${queryEndIso}
            )
          ORDER BY started_at ASC, subagent_id ASC
        `,
        sql<ProviderDriverRow>`
          SELECT DISTINCT provider_instance_id, driver
          FROM orchestration_v2_projection_provider_threads
          WHERE provider_instance_id IS NOT NULL
            AND driver IS NOT NULL
        `,
      ]);

      if (
        runRows.length === 0 &&
        turnRows.length === 0 &&
        rootNodeRows.length === 0 &&
        subagentRows.length === 0
      ) {
        return computeWorkTimeHistory({
          sinceDay: input.sinceDay,
          untilDay: input.untilDay,
          timeZone: input.timeZone,
          resolution,
          sinceTime: input.sinceTime,
          untilTime: input.untilTime,
          nowMs,
          threads: [],
        });
      }

      const seedThreadIds = new Set<string>();
      for (const row of runRows) seedThreadIds.add(row.thread_id);
      for (const row of turnRows) seedThreadIds.add(row.thread_id);
      for (const row of rootNodeRows) seedThreadIds.add(row.thread_id);
      for (const row of subagentRows) {
        seedThreadIds.add(row.thread_id);
        if (row.child_thread_id !== null) seedThreadIds.add(row.child_thread_id);
      }
      const seedIdsJson = encodeStringArrayJson([...seedThreadIds]);

      const [threadRows, requestRows, rolledBackRunRows] = yield* Effect.all([
        sql<HistoryThreadSqlRow>`
          WITH RECURSIVE ancestor_threads(thread_id) AS (
            SELECT value FROM json_each(${seedIdsJson})
            UNION
            SELECT json_extract(t.payload_json, '$.lineage.parentThreadId')
            FROM orchestration_v2_projection_threads t
            JOIN ancestor_threads a ON t.thread_id = a.thread_id
            WHERE json_valid(t.payload_json)
              AND json_extract(t.payload_json, '$.lineage.parentThreadId') IS NOT NULL
          )
          SELECT
            t.thread_id,
            t.title,
            t.default_provider,
            t.provider_instance_id,
            t.deleted_at,
            CASE WHEN json_valid(t.payload_json)
              THEN json_extract(t.payload_json, '$.lineage.parentThreadId') END AS parent_thread_id,
            CASE WHEN json_valid(t.payload_json)
              THEN json_extract(t.payload_json, '$.lineage.relationshipToParent') END AS relationship_to_parent,
            CASE WHEN json_valid(t.payload_json)
              THEN json_extract(t.payload_json, '$.lineage.sideChat') END AS side_chat,
            CASE WHEN json_valid(t.payload_json)
              THEN json_extract(t.payload_json, '$.creationSource') END AS creation_source
          FROM orchestration_v2_projection_threads t
          WHERE t.thread_id IN (SELECT thread_id FROM ancestor_threads)
        `,
        sql<RuntimeRequestSqlRow>`
          SELECT
            thread_id,
            status,
            created_at,
            resolved_at,
            CASE WHEN json_valid(payload_json)
              THEN json_extract(payload_json, '$.responseCapability.type') END AS capability_type
          FROM orchestration_v2_projection_runtime_requests
          WHERE thread_id IN (SELECT value FROM json_each(${seedIdsJson}))
            AND created_at <= ${queryEndIso}
            AND (resolved_at IS NULL OR resolved_at >= ${queryStartIso})
        `,
        sql<RolledBackRunSqlRow>`
          SELECT run_id, thread_id
          FROM orchestration_v2_projection_runs
          WHERE thread_id IN (SELECT value FROM json_each(${seedIdsJson}))
            AND status = 'rolled_back'
        `,
      ]);

      const threadRowById = new Map<string, HistoryThreadSqlRow>();
      for (const row of threadRows) {
        threadRowById.set(row.thread_id, row);
      }

      const isThreadDeleted = (threadId: string): boolean => {
        const visited = new Set<string>();
        let currentId: string | null = threadId;
        while (currentId !== null && !visited.has(currentId)) {
          visited.add(currentId);
          const row = threadRowById.get(currentId);
          if (row === undefined || row.deleted_at !== null) return true;
          if (
            row.relationship_to_parent !== "subagent" ||
            row.side_chat === 1 ||
            row.side_chat === true
          ) {
            return false;
          }
          currentId = row.parent_thread_id;
        }
        return false;
      };

      const runsByThread = new Map<string, Array<WorkTimeHistoryRunRecord>>();
      const seenRunIds = new Set<string>();
      for (const row of runRows) {
        seenRunIds.add(row.run_id);
        pushToMap(runsByThread, row.thread_id, {
          id: row.run_id,
          status: row.status,
          startedAtMs: parseIsoMs(row.started_at),
          completedAtMs: parseIsoMs(row.completed_at),
          model: row.model,
          provider: row.provider_instance_id ?? row.provider,
        });
      }
      for (const row of rolledBackRunRows) {
        if (seenRunIds.has(row.run_id)) continue;
        pushToMap(runsByThread, row.thread_id, {
          id: row.run_id,
          status: "rolled_back",
          startedAtMs: null,
          completedAtMs: null,
          provider: "",
        });
      }

      const turnsByThread = new Map<string, Array<ThreadWorkProviderTurnRecord>>();
      for (const row of turnRows) {
        pushToMap(turnsByThread, row.thread_id, {
          id: row.provider_turn_id,
          runAttemptId: row.run_attempt_id,
          status: row.status,
          startedAtMs: parseIsoMs(row.started_at),
          completedAtMs: parseIsoMs(row.completed_at),
          model: row.model,
        });
      }

      const nodesByThread = new Map<string, Array<ThreadWorkRootNodeRecord>>();
      for (const row of rootNodeRows) {
        pushToMap(nodesByThread, row.thread_id, {
          id: row.node_id,
          runId: row.run_id,
          status: row.status,
          startedAtMs: parseIsoMs(row.started_at),
          completedAtMs: parseIsoMs(row.completed_at),
        });
      }

      const requestsByThread = new Map<string, Array<ThreadWorkRuntimeRequestRecord>>();
      for (const row of requestRows) {
        const createdAtMs = parseIsoMs(row.created_at);
        if (createdAtMs === null) continue;
        pushToMap(requestsByThread, row.thread_id, {
          status: row.status,
          blocking: row.capability_type !== "message",
          createdAtMs,
          resolvedAtMs: parseIsoMs(row.resolved_at),
        });
      }

      const subagentsByThread = new Map<string, Array<WorkTimeHistorySubagentRecord>>();
      for (const row of subagentRows) {
        pushToMap(subagentsByThread, row.thread_id, {
          ...parseSubagentRow(row),
          driver: row.driver ?? "",
          providerInstanceId: row.provider_instance_id ?? row.provider,
        });
      }

      const driverByInstance = new Map<string, string>();
      for (const row of driverRows) {
        driverByInstance.set(row.provider_instance_id, row.driver);
      }

      const threads: Array<WorkTimeHistoryThreadRecord> = [];
      for (const row of threadRows) {
        if (isThreadDeleted(row.thread_id)) continue;
        const sideChat = row.side_chat === 1 || row.side_chat === true;
        threads.push({
          id: ThreadId.make(row.thread_id),
          title: row.title,
          parentThreadId:
            row.parent_thread_id === null ? null : ThreadId.make(row.parent_thread_id),
          relationshipToParent: row.relationship_to_parent,
          sideChat,
          isProviderNativeSubagent:
            row.relationship_to_parent === "subagent" && row.creation_source === "provider",
          provider: row.provider_instance_id ?? row.default_provider,
          runs: runsByThread.get(row.thread_id) ?? [],
          providerTurns: turnsByThread.get(row.thread_id) ?? [],
          rootNodes: nodesByThread.get(row.thread_id) ?? [],
          runtimeRequests: requestsByThread.get(row.thread_id) ?? [],
          subagents: subagentsByThread.get(row.thread_id) ?? [],
        });
      }

      return computeWorkTimeHistory({
        sinceDay: input.sinceDay,
        untilDay: input.untilDay,
        timeZone: input.timeZone,
        resolution,
        sinceTime: input.sinceTime,
        untilTime: input.untilTime,
        nowMs,
        threads,
        driverByInstance,
      });
    },
    (effect) => effect.pipe(Effect.mapError((cause) => new WorkTimeHistoryQueryError({ cause }))),
  );

  return ThreadWorkSummaryQuery.of({ getThreadWorkSummary, getWorkTimeHistory });
});

export const layer = Layer.effect(ThreadWorkSummaryQuery, make);
