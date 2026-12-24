import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import {
  computeThreadWorkSummary,
  projectLiveAgentDurationMs,
  projectLiveThreadWorkSummary,
  type ThreadWorkThreadRecord,
} from "./threadWorkSummary.ts";

const MIN = 60_000;
const BASE = 1_700_000_000_000;

function makeThread(
  overrides: Partial<ThreadWorkThreadRecord> & { readonly id: ThreadId },
): ThreadWorkThreadRecord {
  return {
    title: overrides.id,
    parentThreadId: null,
    relationshipToParent: null,
    sideChat: false,
    isProviderNativeSubagent: false,
    model: "claude-opus-4",
    runs: [],
    providerTurns: [],
    rootNodes: [],
    runtimeRequests: [],
    subagents: [],
    ...overrides,
  };
}

describe("computeThreadWorkSummary", () => {
  it("sums parallel subagents cumulatively with main agent work and computes wall time and peak concurrency", () => {
    const mainId = ThreadId.make("thread-main");
    const c1 = ThreadId.make("thread-c1");
    const c2 = ThreadId.make("thread-c2");
    const c3 = ThreadId.make("thread-c3");

    // Main works 5m, dispatches 3 parallel subagents that each work 30m, then main wraps up for 5m.
    const summary = computeThreadWorkSummary({
      rootThreadId: mainId,
      nowMs: BASE + 40 * MIN,
      threads: [
        makeThread({
          id: mainId,
          title: "Refactor auth",
          runs: [
            { id: "r1", status: "completed", startedAtMs: BASE, completedAtMs: BASE + 5 * MIN },
            {
              id: "r2",
              status: "completed",
              startedAtMs: BASE + 35 * MIN,
              completedAtMs: BASE + 40 * MIN,
            },
          ],
          subagents: [c1, c2, c3].map((childId, i) => ({
            id: `sub-${i + 1}`,
            runId: "r1",
            origin: "app_owned",
            status: "completed",
            title: `Worker ${i + 1}`,
            prompt: `Task ${i + 1}`,
            model: "claude-sonnet-4",
            childThreadId: childId,
            startedAtMs: BASE + 5 * MIN,
            completedAtMs: BASE + 35 * MIN,
          })),
        }),
        ...[c1, c2, c3].map((childId, i) =>
          makeThread({
            id: childId,
            title: `Worker ${i + 1}`,
            parentThreadId: mainId,
            relationshipToParent: "subagent",
            runs: [
              {
                id: `cr-${i + 1}`,
                status: "completed",
                startedAtMs: BASE + 5 * MIN,
                completedAtMs: BASE + 35 * MIN,
              },
            ],
          }),
        ),
      ],
    });

    expect(summary.mainDurationMs).toBe(10 * MIN);
    expect(summary.subagentsDurationMs).toBe(90 * MIN);
    expect(summary.totalDurationMs).toBe(100 * MIN);
    expect(summary.wallDurationMs).toBe(40 * MIN);
    expect(summary.peakConcurrency).toBe(3);
    expect(summary.subagentCount).toBe(3);
    expect(summary.mainTurnCount).toBe(2);
    expect(summary.agents).toHaveLength(4);
  });

  it("excludes resolved and pending blocking user waits while keeping non-blocking requests", () => {
    const mainId = ThreadId.make("thread-wait");
    // Run 1: 25m total with a 15m blocking user_input pause -> 10m real work.
    // Run 2 (still running): started at +30m, blocking pending request at +32m, now is +40m -> 2m real work, paused.
    const summary = computeThreadWorkSummary({
      rootThreadId: mainId,
      nowMs: BASE + 40 * MIN,
      threads: [
        makeThread({
          id: mainId,
          runs: [
            { id: "r1", status: "completed", startedAtMs: BASE, completedAtMs: BASE + 25 * MIN },
            { id: "r2", status: "running", startedAtMs: BASE + 30 * MIN, completedAtMs: null },
          ],
          runtimeRequests: [
            {
              status: "resolved",
              blocking: true,
              createdAtMs: BASE + 3 * MIN,
              resolvedAtMs: BASE + 18 * MIN,
            },
            {
              status: "resolved",
              blocking: false,
              createdAtMs: BASE + 19 * MIN,
              resolvedAtMs: BASE + 21 * MIN,
            },
            {
              status: "pending",
              blocking: true,
              createdAtMs: BASE + 32 * MIN,
              resolvedAtMs: null,
            },
          ],
        }),
      ],
    });

    expect(summary.mainDurationMs).toBe(12 * MIN);
    expect(summary.wallDurationMs).toBe(12 * MIN);
    expect(summary.excludedWaitMs).toBe(23 * MIN);
    expect(summary.mainWaitingForUser).toBe(true);
    expect(summary.mainActiveCount).toBe(0);
    expect(summary.activeAgentCount).toBe(0);
    expect(summary.agents[0]?.status).toBe("waiting");
  });

  it("counts multi-turn children, nested grandchildren, workflows without double counting, and ignores forks/side-chats/rolled-back work", () => {
    const mainId = ThreadId.make("thread-root");
    const childId = ThreadId.make("thread-child");
    const grandChildId = ThreadId.make("thread-grandchild");
    const wfCoordId = ThreadId.make("thread-wf-coord");
    const forkId = ThreadId.make("thread-fork");
    const sideChatId = ThreadId.make("thread-side");
    const remoteEnv = EnvironmentId.make("env-vps");
    const remoteThread = ThreadId.make("thread-remote");

    const summary = computeThreadWorkSummary({
      rootThreadId: mainId,
      nowMs: BASE + 30 * MIN,
      threads: [
        makeThread({
          id: mainId,
          runs: [
            { id: "r1", status: "completed", startedAtMs: BASE, completedAtMs: BASE + 2 * MIN },
            {
              id: "r-rolled",
              status: "rolled_back",
              startedAtMs: BASE + 20 * MIN,
              completedAtMs: BASE + 25 * MIN,
            },
          ],
          subagents: [
            {
              id: "sub-child",
              runId: "r1",
              origin: "app_owned",
              status: "completed",
              title: "Delegated child",
              prompt: "Do part 1",
              model: "sonnet",
              childThreadId: childId,
              startedAtMs: BASE + 2 * MIN,
              completedAtMs: BASE + 7 * MIN,
            },
            {
              id: "sub-wf",
              runId: "r1",
              origin: "provider_native",
              status: "completed",
              title: "Audit workflow",
              prompt: "Run workflow",
              model: "opus",
              childThreadId: wfCoordId,
              workflow: {
                name: "Audit",
                agents: [
                  {
                    index: 0,
                    label: "Security",
                    state: "completed",
                    startedAtMs: BASE + 2 * MIN,
                    completedAtMs: BASE + 6 * MIN,
                  },
                  {
                    index: 1,
                    label: "Cached step",
                    state: "completed",
                    cached: true,
                    durationMs: 99 * MIN,
                  },
                ],
              },
              startedAtMs: BASE + 2 * MIN,
              completedAtMs: BASE + 6 * MIN,
            },
            {
              id: "sub-remote-1",
              runId: "r1",
              origin: "app_owned",
              status: "completed",
              title: "VPS builder",
              prompt: "Build",
              model: "codex",
              childThreadId: null,
              remoteChild: {
                environmentId: remoteEnv,
                threadId: remoteThread,
                label: "vps",
              },
              startedAtMs: BASE + 2 * MIN,
              completedAtMs: BASE + 5 * MIN,
            },
            {
              id: "sub-remote-2",
              runId: "r1",
              origin: "app_owned",
              status: "completed",
              title: "VPS builder",
              prompt: "Test",
              model: "codex",
              childThreadId: null,
              remoteChild: {
                environmentId: remoteEnv,
                threadId: remoteThread,
                label: "vps",
              },
              startedAtMs: BASE + 6 * MIN,
              completedAtMs: BASE + 8 * MIN,
            },
            {
              id: "sub-rolled",
              runId: "r-rolled",
              origin: "provider_native",
              status: "completed",
              title: "Rolled back subagent",
              prompt: "Reverted",
              model: null,
              childThreadId: null,
              startedAtMs: BASE + 20 * MIN,
              completedAtMs: BASE + 25 * MIN,
            },
          ],
        }),
        makeThread({
          id: childId,
          title: "Delegated child",
          parentThreadId: mainId,
          relationshipToParent: "subagent",
          // Two runs on child (5m + 3m = 8m), proving child runs are the source of truth.
          runs: [
            {
              id: "c-r1",
              status: "completed",
              startedAtMs: BASE + 2 * MIN,
              completedAtMs: BASE + 7 * MIN,
            },
            {
              id: "c-r2",
              status: "completed",
              startedAtMs: BASE + 10 * MIN,
              completedAtMs: BASE + 13 * MIN,
            },
          ],
          subagents: [
            {
              id: "sub-grand",
              runId: "c-r1",
              origin: "provider_native",
              status: "completed",
              title: "Grandchild researcher",
              prompt: "Research",
              model: "haiku",
              childThreadId: grandChildId,
              startedAtMs: BASE + 3 * MIN,
              completedAtMs: BASE + 6 * MIN,
            },
          ],
        }),
        makeThread({
          id: grandChildId,
          title: "Grandchild researcher",
          parentThreadId: childId,
          relationshipToParent: "subagent",
          isProviderNativeSubagent: true,
          providerTurns: [
            {
              id: "pt-1",
              runAttemptId: null,
              status: "completed",
              startedAtMs: BASE + 3 * MIN,
              completedAtMs: BASE + 6 * MIN,
            },
          ],
        }),
        makeThread({
          id: wfCoordId,
          title: "Workflow coordinator",
          parentThreadId: mainId,
          relationshipToParent: "subagent",
          isProviderNativeSubagent: true,
          subagents: [
            {
              id: "mirrored-security",
              runId: null,
              origin: "provider_native",
              status: "completed",
              title: "Security",
              prompt: "Mirrored member",
              model: null,
              childThreadId: null,
              startedAtMs: BASE + 2 * MIN,
              completedAtMs: BASE + 6 * MIN,
            },
          ],
        }),
        makeThread({
          id: forkId,
          title: "User fork",
          parentThreadId: mainId,
          relationshipToParent: "fork",
          runs: [
            {
              id: "fork-r1",
              status: "completed",
              startedAtMs: BASE,
              completedAtMs: BASE + 50 * MIN,
            },
          ],
        }),
        makeThread({
          id: sideChatId,
          title: "Side chat",
          parentThreadId: mainId,
          relationshipToParent: "subagent",
          sideChat: true,
          runs: [
            {
              id: "side-r1",
              status: "completed",
              startedAtMs: BASE,
              completedAtMs: BASE + 50 * MIN,
            },
          ],
        }),
      ],
    });

    // Main: 2m. Child: 8m. Grandchild (depth 2): 3m. Workflow Security: 4m (Cached skipped). Remote grouped: 5m.
    expect(summary.mainDurationMs).toBe(2 * MIN);
    expect(summary.subagentsDurationMs).toBe((8 + 3 + 4 + 5) * MIN);
    expect(summary.totalDurationMs).toBe(22 * MIN);
    expect(summary.subagentCount).toBe(4);
    const grandchild = summary.agents.find((entry) => entry.threadId === grandChildId);
    expect(grandchild?.depth).toBe(2);
    expect(grandchild?.durationMs).toBe(3 * MIN);
    const remote = summary.agents.find((entry) => entry.origin === "remote");
    expect(remote?.durationMs).toBe(5 * MIN);
    expect(remote?.turnCount).toBe(2);
  });

  it("projects live ticking deltas cleanly without clock skew", () => {
    const snap = projectLiveThreadWorkSummary(
      {
        totalDurationMs: 60_000,
        mainDurationMs: 20_000,
        subagentsDurationMs: 40_000,
        wallDurationMs: 30_000,
        mainActiveCount: 1,
        activeSubagentCount: 2,
        activeAgentCount: 3,
      },
      1_000_000,
      1_010_000,
    );

    expect(snap.mainDurationMs).toBe(30_000);
    expect(snap.subagentsDurationMs).toBe(60_000);
    expect(snap.totalDurationMs).toBe(90_000);
    expect(snap.wallDurationMs).toBe(40_000);
    expect(snap.parallelism).toBeCloseTo(2.25);
    expect(
      projectLiveAgentDurationMs({ durationMs: 20_000, activeCount: 1 }, 1_000_000, 1_010_000),
    ).toBe(30_000);
  });
});
