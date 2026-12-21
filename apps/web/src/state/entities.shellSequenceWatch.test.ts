import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  acknowledgeOptimisticCompletedRead,
  attachOptimisticCompletedReadCleanup,
  clearOptimisticCompletedRead,
  deriveAgentIslandSummary,
  getOptimisticCompletedReadsSnapshot,
  reconcileOptimisticCompletedReads,
  recordOptimisticCompletedRead,
  shouldClearOptimisticReadFromAuthoritativeShell,
  startBoundedAuthoritativeReadCheck,
} from "../components/island/agentIslandLogic";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { makeThreadFixture } from "../test-fixtures";
import { watchEnvironmentShellSequenceAtLeast } from "./entities";
import { environmentShell } from "./shell";

describe("watchEnvironmentShellSequenceAtLeast", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("restores unread when a deduplicated coalesced batch times out and the authoritative shell is unread", () => {
    vi.useFakeTimers();
    const env = EnvironmentId.make("env-dedupe");
    const threadId = ThreadId.make("t-dedupe");
    const key = `${env}:${threadId}`;
    const completedAt = "2026-11-01T00:05:00.000Z";
    const markUnreadWatermark = "2026-11-01T00:04:59.999Z";
    const rewoundThread = makeThreadFixture({
      environmentId: env,
      projectId: ProjectId.make("proj-1"),
      id: threadId,
      title: "Coalesced dedupe thread",
      lastVisitedAt: markUnreadWatermark,
      latestRun: {
        runId: RunId.make("run-dedupe"),
        status: "completed",
        requestedAt: null,
        startedAt: null,
        completedAt,
        assistantMessageId: null,
      },
    });

    const atom = environmentShell.stateValueAtom(env);
    let subscribed = 0;
    const realGet = appAtomRegistry.get.bind(appAtomRegistry);
    vi.spyOn(appAtomRegistry, "get").mockImplementation((target) => {
      if (target === atom) {
        return {
          snapshot: Option.some({ snapshotSequence: 10 }),
          status: "live",
          error: Option.none(),
          generation: 1,
          removedAt: new Map(),
        } as never;
      }
      return realGet(target);
    });
    vi.spyOn(appAtomRegistry, "subscribe").mockImplementation((target) => {
      if (target === atom) {
        subscribed += 1;
        return () => {
          subscribed -= 1;
        };
      }
      return () => undefined;
    });

    const opId = recordOptimisticCompletedRead(key, {
      environmentId: env,
      baselineLastVisitedAt: markUnreadWatermark,
      completedAt,
      acknowledgedSequence: null,
    });
    expect(acknowledgeOptimisticCompletedRead(key, opId, 11, 10)).toBe(true);
    const cancel = watchEnvironmentShellSequenceAtLeast(env, 11, {
      onReached: () => clearOptimisticCompletedRead(key, opId),
      onTimeout: () => {
        if (
          shouldClearOptimisticReadFromAuthoritativeShell({
            snapshotSequence: 12,
            acknowledgedSequence: 11,
            completedAt,
            authoritativeLastVisitedAt: markUnreadWatermark,
          })
        ) {
          clearOptimisticCompletedRead(key, opId);
        }
      },
    });
    attachOptimisticCompletedReadCleanup(key, opId, cancel);

    expect(subscribed).toBe(1);
    expect(
      deriveAgentIslandSummary([rewoundThread], {
        optimisticReadByKey: getOptimisticCompletedReadsSnapshot(),
      }).completedUnreadCount,
    ).toBe(0);

    vi.advanceTimersByTime(1_500);

    expect(subscribed).toBe(0);
    expect(getOptimisticCompletedReadsSnapshot().size).toBe(0);
    expect(
      deriveAgentIslandSummary([rewoundThread], {
        optimisticReadByKey: getOptimisticCompletedReadsSnapshot(),
      }).completedUnreadCount,
    ).toBe(1);
  });

  it("keeps the read turn hidden when a slow stream is delayed or another client started a new run", () => {
    vi.useFakeTimers();
    const env = EnvironmentId.make("env-slow");
    const threadId = ThreadId.make("t-slow");
    const key = `${env}:${threadId}`;
    const completedAt = "2026-11-01T00:05:00.000Z";
    const visitedBefore = "2026-11-01T00:01:00.000Z";
    const staleShell = makeThreadFixture({
      environmentId: env,
      projectId: ProjectId.make("proj-1"),
      id: threadId,
      title: "Slow stream thread",
      lastVisitedAt: visitedBefore,
      latestRun: {
        runId: RunId.make("run-slow"),
        status: "completed",
        requestedAt: null,
        startedAt: null,
        completedAt,
        assistantMessageId: null,
      },
    });

    const atom = environmentShell.stateValueAtom(env);
    let subscribed = 0;
    const realGet = appAtomRegistry.get.bind(appAtomRegistry);
    vi.spyOn(appAtomRegistry, "get").mockImplementation((target) => {
      if (target === atom) {
        return {
          snapshot: Option.some({ snapshotSequence: 10 }),
          status: "live",
          error: Option.none(),
          generation: 1,
          removedAt: new Map(),
        } as never;
      }
      return realGet(target);
    });
    vi.spyOn(appAtomRegistry, "subscribe").mockImplementation((target) => {
      if (target === atom) {
        subscribed += 1;
        return () => {
          subscribed -= 1;
        };
      }
      return () => undefined;
    });

    const opId = recordOptimisticCompletedRead(key, {
      environmentId: env,
      baselineLastVisitedAt: visitedBefore,
      completedAt,
      acknowledgedSequence: null,
    });
    expect(acknowledgeOptimisticCompletedRead(key, opId, 11, 10)).toBe(true);
    const cancel = watchEnvironmentShellSequenceAtLeast(env, 11, {
      onReached: () => clearOptimisticCompletedRead(key, opId),
      onTimeout: () => {
        // Server is at seq 12 (another client started a new turn; previous turn is already read at completedAt).
        if (
          shouldClearOptimisticReadFromAuthoritativeShell({
            snapshotSequence: 12,
            acknowledgedSequence: 11,
            completedAt,
            authoritativeLastVisitedAt: completedAt,
          })
        ) {
          clearOptimisticCompletedRead(key, opId);
        }
      },
    });
    attachOptimisticCompletedReadCleanup(key, opId, cancel);

    // At 1500ms, subscription releases; old turn stays read (0) instead of falsely flashing back on stale shell 10.
    vi.advanceTimersByTime(1_500);
    expect(subscribed).toBe(0);
    expect(
      deriveAgentIslandSummary([staleShell], {
        optimisticReadByKey: getOptimisticCompletedReadsSnapshot(),
      }).completedUnreadCount,
    ).toBe(0);

    // At 1800ms, the delayed shell arrives -> reconciler prunes optimistic record and stays 0.
    const confirmedShell = { ...staleShell, lastVisitedAt: completedAt };
    reconcileOptimisticCompletedReads([confirmedShell]);
    expect(getOptimisticCompletedReadsSnapshot().size).toBe(0);
    expect(
      deriveAgentIslandSummary([confirmedShell], {
        optimisticReadByKey: getOptimisticCompletedReadsSnapshot(),
      }).completedUnreadCount,
    ).toBe(0);
  });

  it("retries transient authoritative read failures and restores unread once the retry succeeds", async () => {
    vi.useFakeTimers();
    const env = EnvironmentId.make("env-retry");
    const threadId = ThreadId.make("t-retry");
    const key = `${env}:${threadId}`;
    const completedAt = "2026-11-01T00:05:00.000Z";
    const markUnreadWatermark = "2026-11-01T00:04:59.999Z";
    const rewoundThread = makeThreadFixture({
      environmentId: env,
      projectId: ProjectId.make("proj-1"),
      id: threadId,
      title: "Transient failure thread",
      lastVisitedAt: markUnreadWatermark,
      latestRun: {
        runId: RunId.make("run-retry"),
        status: "completed",
        requestedAt: null,
        startedAt: null,
        completedAt,
        assistantMessageId: null,
      },
    });

    const opId = recordOptimisticCompletedRead(key, {
      environmentId: env,
      baselineLastVisitedAt: markUnreadWatermark,
      completedAt,
      acknowledgedSequence: 11,
    });

    let calls = 0;
    const onExhausted = vi.fn();
    const cancel = startBoundedAuthoritativeReadCheck({
      key,
      operationId: opId,
      acknowledgedSequence: 11,
      completedAt,
      fetchAuthoritative: async () => {
        calls += 1;
        if (calls === 1) return null; // Transient RPC failure on first attempt
        return {
          snapshotSequence: 12,
          authoritativeLastVisitedAt: markUnreadWatermark,
        };
      },
      onExhausted,
    });
    attachOptimisticCompletedReadCleanup(key, opId, cancel);

    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);
    expect(
      deriveAgentIslandSummary([rewoundThread], {
        optimisticReadByKey: getOptimisticCompletedReadsSnapshot(),
      }).completedUnreadCount,
    ).toBe(0);

    await vi.advanceTimersByTimeAsync(1_500);
    expect(calls).toBe(2);
    expect(onExhausted).not.toHaveBeenCalled();
    expect(getOptimisticCompletedReadsSnapshot().size).toBe(0);
    expect(
      deriveAgentIslandSummary([rewoundThread], {
        optimisticReadByKey: getOptimisticCompletedReadsSnapshot(),
      }).completedUnreadCount,
    ).toBe(1);
  });

  it("aborts hanging authoritative reads per attempt, keeps stale snapshot 10 hidden on exhaustion, and hands off to shell resync", async () => {
    vi.useFakeTimers();
    const env = EnvironmentId.make("env-hang");
    const threadId = ThreadId.make("t-hang");
    const key = `${env}:${threadId}`;
    const completedAt = "2026-11-01T00:05:00.000Z";
    const visitedBefore = "2026-11-01T00:01:00.000Z";
    const staleShell = makeThreadFixture({
      environmentId: env,
      projectId: ProjectId.make("proj-1"),
      id: threadId,
      title: "Hanging query thread",
      lastVisitedAt: visitedBefore,
      latestRun: {
        runId: RunId.make("run-hang"),
        status: "completed",
        requestedAt: null,
        startedAt: null,
        completedAt,
        assistantMessageId: null,
      },
    });

    const opId = recordOptimisticCompletedRead(key, {
      environmentId: env,
      baselineLastVisitedAt: visitedBefore,
      completedAt,
      acknowledgedSequence: 11,
    });

    const abortedSignals: boolean[] = [];
    const onExhausted = vi.fn();
    const cancel = startBoundedAuthoritativeReadCheck({
      key,
      operationId: opId,
      acknowledgedSequence: 11,
      completedAt,
      fetchAuthoritative: (signal) =>
        new Promise(() => {
          signal.addEventListener("abort", () => {
            abortedSignals.push(true);
          });
        }),
      onExhausted,
    });
    attachOptimisticCompletedReadCleanup(key, opId, cancel);

    // Attempt 1 hangs -> aborted after 4s; retry 2 at +1.5s hangs -> aborted after 4s; retry 3 at +3s hangs -> aborted after 4s -> onExhausted.
    await vi.advanceTimersByTimeAsync(20_000);

    expect(abortedSignals).toHaveLength(3);
    expect(onExhausted).toHaveBeenCalledOnce();
    // Stale snapshot 10 must NOT falsely re-surface as unread before authoritative resync arrives.
    expect(
      deriveAgentIslandSummary([staleShell], {
        optimisticReadByKey: getOptimisticCompletedReadsSnapshot(),
      }).completedUnreadCount,
    ).toBe(0);

    // During shell refresh (snapshot temporarily Option.none()), reconciler must keep the optimistic read alive.
    reconcileOptimisticCompletedReads([], undefined, () => false);
    expect(getOptimisticCompletedReadsSnapshot().has(key)).toBe(true);

    // Cached snapshot 10 returns before server snapshot 11 -> still hidden (no flicker to 1).
    reconcileOptimisticCompletedReads([staleShell], undefined, () => true);
    expect(
      deriveAgentIslandSummary([staleShell], {
        optimisticReadByKey: getOptimisticCompletedReadsSnapshot(),
      }).completedUnreadCount,
    ).toBe(0);

    clearOptimisticCompletedRead(key, opId);
  });
});
