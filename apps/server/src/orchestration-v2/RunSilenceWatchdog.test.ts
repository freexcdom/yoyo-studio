import { assert, describe, it } from "@effect/vitest";
import {
  NodeId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type ModelSelection,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as CommandOutputHub from "./CommandOutputHub.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as RunSilenceWatchdog from "./RunSilenceWatchdog.ts";

const START_MS = Date.parse("2026-12-24T10:00:00.000Z");
const THRESHOLD_MS = 10 * 60_000;
const PROJECT_ID = ProjectId.make("project:watchdog");
const MODEL_SELECTION: ModelSelection = {
  instanceId: ProviderInstanceId.make("antigravity"),
  model: "gemini-4-neon",
};

function makeThread(
  id: ThreadId,
  overrides: Partial<OrchestrationV2AppThread> = {},
): OrchestrationV2AppThread {
  const now = DateTime.makeUnsafe(START_MS);
  return {
    createdBy: "user",
    creationSource: "web",
    id,
    projectId: PROJECT_ID,
    title: "Test Thread",
    providerInstanceId: MODEL_SELECTION.instanceId,
    modelSelection: MODEL_SELECTION,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    branchPullRequest: null,
    activeOrderKey: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    ...overrides,
  };
}

function makeShell(
  id: ThreadId,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell {
  const now = DateTime.makeUnsafe(START_MS);
  return {
    createdBy: "user",
    creationSource: "web",
    id,
    projectId: PROJECT_ID,
    title: "Test Thread",
    providerInstanceId: MODEL_SELECTION.instanceId,
    modelSelection: MODEL_SELECTION,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    forkedFrom: null,
    activeProviderThreadId: null,
    latestRunId: RunId.make("run:1"),
    activeRunId: RunId.make("run:1"),
    activityRunStatus: "running",
    status: "running",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: now,
    hasActionableProposedPlan: false,
    pendingBackgroundTasks: [],
    providerInstanceHistory: [MODEL_SELECTION.instanceId],
    itemCount: 1,
    visibleItemCount: 1,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
    ...overrides,
  };
}

function makeRun(
  threadId: ThreadId,
  id: RunId,
  status: OrchestrationV2Run["status"],
  overrides: Partial<OrchestrationV2Run> = {},
): OrchestrationV2Run {
  const now = DateTime.makeUnsafe(START_MS);
  return {
    id,
    threadId,
    ordinal: 1,
    rootNodeId: NodeId.make(`node:${id}`),
    status,
    mode: "normal",
    interactionMode: "default",
    runtimeMode: "full-access",
    modelSelection: MODEL_SELECTION,
    userMessageId: null,
    assistantMessageId: null,
    createdAt: now,
    updatedAt: now,
    startedAt: now,
    completedAt: null,
    ...overrides,
  } as OrchestrationV2Run;
}

type DispatchedOrchestratorCommand = Parameters<
  Orchestrator.OrchestratorV2["Service"]["dispatch"]
>[0];

function makeSubagent(
  fields: Pick<
    OrchestrationV2Subagent,
    "id" | "threadId" | "runId" | "childThreadId" | "title" | "prompt" | "status" | "completionWake"
  >,
): OrchestrationV2Subagent {
  const now = DateTime.makeUnsafe(START_MS);
  return {
    origin: "app_owned",
    createdAt: now,
    updatedAt: now,
    ...fields,
  } as unknown as OrchestrationV2Subagent;
}

interface HarnessState {
  readonly shells: Map<ThreadId, OrchestrationV2ThreadShell>;
  readonly threads: Map<ThreadId, OrchestrationV2AppThread>;
  readonly runs: Map<ThreadId, Array<OrchestrationV2Run>>;
  readonly subagents: Map<ThreadId, Array<OrchestrationV2Subagent>>;
  readonly dispatched: Array<DispatchedOrchestratorCommand>;
  readonly outputAt: Map<ThreadId, number>;
  readonly outputListeners: Set<CommandOutputHub.CommandOutputActivityListener>;
  onBeforeDispatch?: (command: DispatchedOrchestratorCommand) => Effect.Effect<void>;
}

function makeHarness(options?: RunSilenceWatchdog.RunSilenceWatchdogOptions) {
  const state: HarnessState = {
    shells: new Map(),
    threads: new Map(),
    runs: new Map(),
    subagents: new Map(),
    dispatched: [],
    outputAt: new Map(),
    outputListeners: new Set(),
  };

  const layer = RunSilenceWatchdog.layerWithOptions({
    thresholdMs: THRESHOLD_MS,
    sweepIntervalMs: 30_000,
    ...options,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(Orchestrator.OrchestratorV2)({
          streamDomainEvents: Stream.never,
          dispatch: (command) =>
            Effect.gen(function* () {
              if (state.onBeforeDispatch !== undefined) {
                yield* state.onBeforeDispatch(command);
              }
              state.dispatched.push(command);
              if (command.type === "message.dispatch") {
                const queuedRun = makeRun(
                  command.threadId,
                  RunId.make(`run:queued:${state.dispatched.length}`),
                  "queued",
                  { userMessageId: command.messageId },
                );
                const list = state.runs.get(command.threadId) ?? [];
                list.push(queuedRun);
                state.runs.set(command.threadId, list);
              }
              return { storedEvents: [] } as never;
            }),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getShellSnapshot: () =>
            Effect.sync(() => ({
              schemaVersion: 1,
              snapshotSequence: 1,
              threads: [...state.shells.values()],
              archivedThreads: [],
            })),
          getThreadShell: (threadId) => Effect.sync(() => state.shells.get(threadId) ?? null),
          getThread: (threadId) =>
            Effect.sync(() => {
              const thread = state.threads.get(threadId);
              if (!thread) throw new Error(`missing thread ${threadId}`);
              return thread;
            }),
          getThreadRecords: (threadId) =>
            Effect.sync(() => ({
              thread: state.threads.get(threadId) ?? makeThread(threadId),
              runs: state.runs.get(threadId) ?? [],
              subagents: state.subagents.get(threadId) ?? [],
            })) as never,
        }),
        Layer.mock(CommandOutputHub.CommandOutputHub)({
          lastOutputAt: (threadId) => Effect.sync(() => state.outputAt.get(threadId) ?? null),
          onActivity: (listener) =>
            Effect.sync(() => {
              state.outputListeners.add(listener);
              return () => {
                state.outputListeners.delete(listener);
              };
            }),
        }),
      ),
    ),
  );

  const emitCommandOutput = (threadId: ThreadId, atMs: number) =>
    Effect.gen(function* () {
      state.outputAt.set(threadId, atMs);
      for (const listener of state.outputListeners) {
        yield* listener(threadId, atMs);
      }
    });

  return { state, layer, emitCommandOutput };
}

describe("RunSilenceWatchdog pure helpers", () => {
  it("excludes non-running, archived, waiting, pending-request, limit-recovery, and active-subagent shells", () => {
    const threadId = ThreadId.make("thread:pure");
    const runId = RunId.make("run:1");
    const base = makeShell(threadId, { activeRunId: runId, status: "running" });

    assert.deepEqual(
      RunSilenceWatchdog.evaluateRunStallEligibility({
        shell: base,
        trackedRunId: runId,
        hasActiveSubagent: false,
      }),
      { eligible: true },
    );
    assert.deepEqual(
      RunSilenceWatchdog.evaluateRunStallEligibility({
        shell: { ...base, archivedAt: DateTime.makeUnsafe(START_MS) },
        trackedRunId: runId,
        hasActiveSubagent: false,
      }),
      { eligible: false, untrack: true },
    );
    assert.deepEqual(
      RunSilenceWatchdog.evaluateRunStallEligibility({
        shell: { ...base, blockedOnThreadWait: true },
        trackedRunId: runId,
        hasActiveSubagent: false,
      }),
      { eligible: false, untrack: false },
    );
    assert.deepEqual(
      RunSilenceWatchdog.evaluateRunStallEligibility({
        shell: {
          ...base,
          pendingRuntimeRequest: {
            id: RuntimeRequestId.make("req:1"),
            kind: "command",
            createdAt: DateTime.makeUnsafe(START_MS),
          },
        },
        trackedRunId: runId,
        hasActiveSubagent: false,
      }),
      { eligible: false, untrack: false },
    );
    assert.deepEqual(
      RunSilenceWatchdog.evaluateRunStallEligibility({
        shell: base,
        trackedRunId: runId,
        hasActiveSubagent: true,
      }),
      { eligible: false, untrack: false },
    );
    assert.deepEqual(
      RunSilenceWatchdog.evaluateRunStallEligibility({
        shell: {
          ...base,
          pendingBackgroundTasks: [
            {
              taskId: "bg:1",
              kind: "monitor",
              description: "Watch build",
              awaited: true,
            },
          ],
        },
        trackedRunId: runId,
        hasActiveSubagent: false,
      }),
      { eligible: false, untrack: false },
    );
  });

  it("annotates stalledSince only when present and strips it when cleared", () => {
    const threadId = ThreadId.make("thread:annotate");
    const base = makeShell(threadId);
    const stalledAt = DateTime.makeUnsafe(START_MS);

    assert.strictEqual(RunSilenceWatchdog.annotateThreadShellWithStall(base, null), base);
    const annotated = RunSilenceWatchdog.annotateThreadShellWithStall(base, stalledAt);
    assert.equal(annotated.stalledSince, stalledAt);
    const cleared = RunSilenceWatchdog.annotateThreadShellWithStall(annotated, null);
    assert.isUndefined(cleared.stalledSince);
  });
});

describe("RunSilenceWatchdog service", () => {
  it.effect(
    "flags a silent running top-level thread after 10m without killing it, ignores thread.visited, and clears on CommandOutputHub output",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(START_MS);
        const { state, layer, emitCommandOutput } = makeHarness();
        const threadId = ThreadId.make("thread:top");
        const runId = RunId.make("run:top-1");
        state.threads.set(threadId, makeThread(threadId));
        state.shells.set(threadId, makeShell(threadId, { latestRunId: runId, activeRunId: runId }));
        state.runs.set(threadId, [makeRun(threadId, runId, "running")]);

        yield* Effect.scoped(
          Effect.gen(function* () {
            const watchdog = yield* RunSilenceWatchdog.RunSilenceWatchdog;
            yield* watchdog.start();
            const changes = yield* watchdog.subscribeChanges;

            yield* TestClock.adjust("5 minutes");
            // UI-only visit must NOT reset the silence clock.
            yield* watchdog.handleEvent({
              id: "event:visit" as never,
              type: "thread.visited",
              threadId,
              occurredAt: DateTime.makeUnsafe(START_MS + 5 * 60_000),
              payload: state.threads.get(threadId)!,
            } as OrchestrationV2DomainEvent);

            yield* TestClock.adjust("5 minutes");
            yield* watchdog.sweepNow();

            const stalled = yield* watchdog.stalledSince(threadId);
            assert.isNotNull(stalled);
            assert.equal(DateTime.toEpochMillis(stalled!), START_MS);
            assert.equal(yield* PubSub.take(changes), threadId);
            // Never auto-kills or dispatches commands for top-level user threads.
            assert.lengthOf(state.dispatched, 0);

            // Live stdout via CommandOutputHub immediately clears the stall.
            yield* TestClock.adjust("10 seconds");
            yield* emitCommandOutput(threadId, START_MS + 10 * 60_000 + 10_000);

            assert.isNull(yield* watchdog.stalledSince(threadId));
            assert.equal(yield* PubSub.take(changes), threadId);
          }),
        ).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "does not flag a thread that streams CommandOutputHub chunks every 3 minutes across 15 minutes",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(START_MS);
        const { state, layer, emitCommandOutput } = makeHarness();
        const threadId = ThreadId.make("thread:streaming");
        const runId = RunId.make("run:stream-1");
        state.threads.set(threadId, makeThread(threadId));
        state.shells.set(threadId, makeShell(threadId, { latestRunId: runId, activeRunId: runId }));
        state.runs.set(threadId, [makeRun(threadId, runId, "running")]);

        yield* Effect.scoped(
          Effect.gen(function* () {
            const watchdog = yield* RunSilenceWatchdog.RunSilenceWatchdog;
            yield* watchdog.start();

            for (let step = 1; step <= 5; step++) {
              yield* TestClock.adjust("3 minutes");
              yield* emitCommandOutput(threadId, START_MS + step * 3 * 60_000);
              yield* watchdog.sweepNow();
              assert.isNull(yield* watchdog.stalledSince(threadId));
            }
          }),
        ).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "sends exactly one non-destructive parent check-in reminder when a delegated child stalls, and auto-cancels it if the child resumes",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(START_MS);
        const { state, layer } = makeHarness();
        const parentId = ThreadId.make("thread:parent");
        const childId = ThreadId.make("thread:child");
        const parentRunId = RunId.make("run:parent-1");
        const childRunId = RunId.make("run:child-1");
        const taskId = NodeId.make("node:delegated-1");

        state.threads.set(parentId, makeThread(parentId, { title: "Main PM" }));
        state.threads.set(
          childId,
          makeThread(childId, {
            title: "Independent Review",
            lineage: {
              parentThreadId: parentId,
              relationshipToParent: "subagent",
              rootThreadId: parentId,
            },
            forkedFrom: { type: "node", nodeId: taskId },
          }),
        );
        state.shells.set(
          parentId,
          makeShell(parentId, {
            latestRunId: parentRunId,
            activeRunId: null,
            activityRunStatus: null,
            status: "completed",
          }),
        );
        state.shells.set(
          childId,
          makeShell(childId, {
            latestRunId: childRunId,
            activeRunId: childRunId,
            activityRunStatus: "running",
            status: "running",
            lineage: {
              parentThreadId: parentId,
              relationshipToParent: "subagent",
              rootThreadId: parentId,
            },
          }),
        );
        state.runs.set(parentId, [makeRun(parentId, parentRunId, "completed")]);
        state.runs.set(childId, [
          makeRun(childId, childRunId, "running", { delegatedTaskId: taskId }),
        ]);
        state.subagents.set(parentId, [
          makeSubagent({
            id: taskId,
            threadId: parentId,
            runId: parentRunId,
            childThreadId: childId,
            title: "Independent Review",
            prompt: "Review diff",
            status: "running",
            completionWake: "always",
          }),
        ]);

        yield* Effect.scoped(
          Effect.gen(function* () {
            const watchdog = yield* RunSilenceWatchdog.RunSilenceWatchdog;
            yield* watchdog.start();

            yield* TestClock.adjust("10 minutes");
            yield* watchdog.sweepNow();
            // Sweeping repeatedly must NOT spam duplicate reminders.
            yield* TestClock.adjust("2 minutes");
            yield* watchdog.sweepNow();
            yield* TestClock.adjust("2 minutes");
            yield* watchdog.sweepNow();

            const dispatches = state.dispatched.filter((cmd) => cmd.type === "message.dispatch");
            assert.lengthOf(dispatches, 1);
            const reminder = dispatches[0]!;
            assert.equal(reminder.type, "message.dispatch");
            if (reminder.type === "message.dispatch") {
              assert.equal(reminder.threadId, parentId);
              assert.deepEqual(reminder.dispatchMode, { type: "queue_after_active" });
              assert.isTrue(reminder.text.includes("NOT been stopped automatically"));
              assert.isTrue(reminder.text.includes(childId));
              assert.isTrue(reminder.text.includes(taskId));
            }

            // When the child resumes activity while the reminder is still queued, cancel the queued reminder.
            yield* TestClock.adjust("10 seconds");
            yield* watchdog.handleEvent({
              id: "event:progress" as never,
              type: "turn-item.updated",
              threadId: childId,
              runId: childRunId,
              occurredAt: DateTime.makeUnsafe(START_MS + 14 * 60_000 + 10_000),
              payload: { id: TurnItemId.make("item:1") },
            } as unknown as OrchestrationV2DomainEvent);

            assert.isNull(yield* watchdog.stalledSince(childId));
            const cancels = state.dispatched.filter((cmd) => cmd.type === "queued-run.cancel");
            assert.lengthOf(cancels, 1);
            assert.equal(cancels[0]?.threadId, parentId);

            // If the same run stalls a SECOND time later, send one fresh episode-2 reminder.
            yield* TestClock.adjust("10 minutes");
            yield* watchdog.sweepNow();
            const allDispatches = state.dispatched.filter((cmd) => cmd.type === "message.dispatch");
            assert.lengthOf(allDispatches, 2);
            assert.notEqual(allDispatches[0]?.commandId, allDispatches[1]?.commandId);
          }),
        ).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "defers reminder for settled_only blocking wait until parent run settles, then catches up",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(START_MS);
        const { state, layer } = makeHarness();
        const parentId = ThreadId.make("thread:parent-wait");
        const childId = ThreadId.make("thread:child-wait");
        const parentRunId = RunId.make("run:parent-wait-1");
        const childRunId = RunId.make("run:child-wait-1");
        const taskId = NodeId.make("node:delegated-wait-1");

        state.threads.set(parentId, makeThread(parentId));
        state.threads.set(
          childId,
          makeThread(childId, {
            lineage: {
              parentThreadId: parentId,
              relationshipToParent: "subagent",
              rootThreadId: parentId,
            },
            forkedFrom: { type: "node", nodeId: taskId },
          }),
        );
        state.shells.set(
          parentId,
          makeShell(parentId, {
            latestRunId: parentRunId,
            activeRunId: parentRunId,
            status: "running",
          }),
        );
        state.shells.set(
          childId,
          makeShell(childId, {
            latestRunId: childRunId,
            activeRunId: childRunId,
            status: "running",
            lineage: {
              parentThreadId: parentId,
              relationshipToParent: "subagent",
              rootThreadId: parentId,
            },
          }),
        );
        state.runs.set(parentId, [makeRun(parentId, parentRunId, "running")]);
        state.runs.set(childId, [
          makeRun(childId, childRunId, "running", { delegatedTaskId: taskId }),
        ]);
        state.subagents.set(parentId, [
          makeSubagent({
            id: taskId,
            threadId: parentId,
            runId: parentRunId,
            childThreadId: childId,
            title: "Wait Task",
            prompt: "Wait",
            status: "running",
            completionWake: "settled_only",
          }),
        ]);

        yield* Effect.scoped(
          Effect.gen(function* () {
            const watchdog = yield* RunSilenceWatchdog.RunSilenceWatchdog;
            yield* watchdog.start();

            yield* TestClock.adjust("10 minutes");
            yield* watchdog.sweepNow();

            // Child is flagged as stalled, parent is NOT flagged (has active subagent), and no wake sent yet.
            assert.isNotNull(yield* watchdog.stalledSince(childId));
            assert.isNull(yield* watchdog.stalledSince(parentId));
            assert.lengthOf(state.dispatched, 0);

            // Parent's blocking run settles -> catch-up dispatches the check-in reminder.
            state.runs.set(parentId, [makeRun(parentId, parentRunId, "completed")]);
            yield* watchdog.handleEvent({
              id: "event:parent-settled" as never,
              type: "run.updated",
              threadId: parentId,
              runId: parentRunId,
              occurredAt: DateTime.makeUnsafe(START_MS + 10 * 60_000),
              payload: makeRun(parentId, parentRunId, "completed"),
            } as OrchestrationV2DomainEvent);

            assert.lengthOf(
              state.dispatched.filter((cmd) => cmd.type === "message.dispatch"),
              1,
            );
          }),
        ).pipe(Effect.provide(layer));
      }),
  );

  it.effect("does not dispatch reminders to an archived parent", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(START_MS);
      const { state, layer } = makeHarness();
      const parentId = ThreadId.make("thread:parent-archived");
      const childId = ThreadId.make("thread:child-archived");
      const parentRunId = RunId.make("run:pa-1");
      const childRunId = RunId.make("run:ca-1");
      const taskId = NodeId.make("node:da-1");

      state.threads.set(
        parentId,
        makeThread(parentId, { archivedAt: DateTime.makeUnsafe(START_MS) }),
      );
      state.threads.set(
        childId,
        makeThread(childId, {
          lineage: {
            parentThreadId: parentId,
            relationshipToParent: "subagent",
            rootThreadId: parentId,
          },
          forkedFrom: { type: "node", nodeId: taskId },
        }),
      );
      state.shells.set(
        childId,
        makeShell(childId, { latestRunId: childRunId, activeRunId: childRunId }),
      );
      state.runs.set(parentId, [makeRun(parentId, parentRunId, "completed")]);
      state.runs.set(childId, [
        makeRun(childId, childRunId, "running", { delegatedTaskId: taskId }),
      ]);
      state.subagents.set(parentId, [
        makeSubagent({
          id: taskId,
          threadId: parentId,
          runId: parentRunId,
          childThreadId: childId,
          title: "Archived parent task",
          prompt: "Check",
          status: "running",
          completionWake: "always",
        }),
      ]);

      yield* Effect.scoped(
        Effect.gen(function* () {
          const watchdog = yield* RunSilenceWatchdog.RunSilenceWatchdog;
          yield* watchdog.start();

          yield* TestClock.adjust("10 minutes");
          yield* watchdog.sweepNow();

          assert.isNotNull(yield* watchdog.stalledSince(childId));
          assert.lengthOf(state.dispatched, 0);
        }),
      ).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "cancels the queued parent reminder immediately if the child recovers while message.dispatch is in flight",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(START_MS);
        const { state, layer } = makeHarness();
        const parentId = ThreadId.make("thread:parent-race");
        const childId = ThreadId.make("thread:child-race");
        const parentRunId = RunId.make("run:pr-1");
        const childRunId = RunId.make("run:cr-1");
        const taskId = NodeId.make("node:dr-1");

        state.threads.set(parentId, makeThread(parentId));
        state.threads.set(
          childId,
          makeThread(childId, {
            lineage: {
              parentThreadId: parentId,
              relationshipToParent: "subagent",
              rootThreadId: parentId,
            },
            forkedFrom: { type: "node", nodeId: taskId },
          }),
        );
        state.shells.set(
          parentId,
          makeShell(parentId, { latestRunId: parentRunId, activeRunId: null, status: "completed" }),
        );
        state.shells.set(
          childId,
          makeShell(childId, {
            latestRunId: childRunId,
            activeRunId: childRunId,
            status: "running",
            lineage: {
              parentThreadId: parentId,
              relationshipToParent: "subagent",
              rootThreadId: parentId,
            },
          }),
        );
        state.runs.set(parentId, [makeRun(parentId, parentRunId, "completed")]);
        state.runs.set(childId, [
          makeRun(childId, childRunId, "running", { delegatedTaskId: taskId }),
        ]);
        state.subagents.set(parentId, [
          makeSubagent({
            id: taskId,
            threadId: parentId,
            runId: parentRunId,
            childThreadId: childId,
            title: "Race Review",
            prompt: "Review",
            status: "running",
            completionWake: "always",
          }),
        ]);

        const dispatchStarted = yield* Deferred.make<void>();
        const releaseDispatch = yield* Deferred.make<void>();
        state.onBeforeDispatch = (command) =>
          command.type === "message.dispatch"
            ? Deferred.succeed(dispatchStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseDispatch)),
              )
            : Effect.void;

        yield* Effect.scoped(
          Effect.gen(function* () {
            const watchdog = yield* RunSilenceWatchdog.RunSilenceWatchdog;
            yield* watchdog.start();

            yield* TestClock.adjust("10 minutes");
            const sweepFiber = yield* Effect.forkChild(watchdog.sweepNow());
            yield* Deferred.await(dispatchStarted);

            // Child resumes while message.dispatch is still in flight.
            yield* TestClock.adjust("5 seconds");
            yield* watchdog.handleEvent({
              id: "event:race-progress" as never,
              type: "turn-item.updated",
              threadId: childId,
              runId: childRunId,
              occurredAt: DateTime.makeUnsafe(START_MS + 10 * 60_000 + 5_000),
              payload: { id: TurnItemId.make("item:race") },
            } as unknown as OrchestrationV2DomainEvent);

            // Let the in-flight dispatch finish; watchdog must immediately cancel the orphaned queued reminder.
            yield* Deferred.succeed(releaseDispatch, undefined);
            yield* Fiber.join(sweepFiber);

            assert.isNull(yield* watchdog.stalledSince(childId));
            assert.lengthOf(
              state.dispatched.filter((cmd) => cmd.type === "message.dispatch"),
              1,
            );
            assert.lengthOf(
              state.dispatched.filter((cmd) => cmd.type === "queued-run.cancel"),
              1,
            );
          }),
        ).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "caps persistent dispatch failures at 3 attempts per episode and resets on next episode",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(START_MS);
        const { state, layer } = makeHarness();
        const parentId = ThreadId.make("thread:parent-fail");
        const childId = ThreadId.make("thread:child-fail");
        const parentRunId = RunId.make("run:pf-1");
        const childRunId = RunId.make("run:cf-1");
        const taskId = NodeId.make("node:df-1");

        state.threads.set(parentId, makeThread(parentId));
        state.threads.set(
          childId,
          makeThread(childId, {
            lineage: {
              parentThreadId: parentId,
              relationshipToParent: "subagent",
              rootThreadId: parentId,
            },
            forkedFrom: { type: "node", nodeId: taskId },
          }),
        );
        state.shells.set(
          parentId,
          makeShell(parentId, { latestRunId: parentRunId, activeRunId: null, status: "completed" }),
        );
        state.shells.set(
          childId,
          makeShell(childId, {
            latestRunId: childRunId,
            activeRunId: childRunId,
            status: "running",
            lineage: {
              parentThreadId: parentId,
              relationshipToParent: "subagent",
              rootThreadId: parentId,
            },
          }),
        );
        state.runs.set(parentId, [makeRun(parentId, parentRunId, "completed")]);
        state.runs.set(childId, [
          makeRun(childId, childRunId, "running", { delegatedTaskId: taskId }),
        ]);
        state.subagents.set(parentId, [
          makeSubagent({
            id: taskId,
            threadId: parentId,
            runId: parentRunId,
            childThreadId: childId,
            title: "Failing Dispatch Review",
            prompt: "Review",
            status: "running",
            completionWake: "always",
          }),
        ]);

        let attempts = 0;
        let shouldFail = true;
        state.onBeforeDispatch = (command) =>
          command.type === "message.dispatch"
            ? Effect.suspend(() => {
                attempts += 1;
                return shouldFail
                  ? Effect.fail(new Error("parent unreachable") as never)
                  : Effect.void;
              })
            : Effect.void;

        yield* Effect.scoped(
          Effect.gen(function* () {
            const watchdog = yield* RunSilenceWatchdog.RunSilenceWatchdog;
            yield* watchdog.start();

            yield* TestClock.adjust("10 minutes");
            for (let i = 0; i < 5; i++) {
              yield* watchdog.sweepNow();
              yield* TestClock.adjust("30 seconds");
            }
            assert.equal(attempts, 3);

            // Recovery opens a new episode, allowing reminder dispatch again.
            shouldFail = false;
            yield* watchdog.handleEvent({
              id: "event:recover-fail" as never,
              type: "turn-item.updated",
              threadId: childId,
              runId: childRunId,
              occurredAt: DateTime.makeUnsafe(START_MS + 13 * 60_000),
              payload: { id: TurnItemId.make("item:recover") },
            } as unknown as OrchestrationV2DomainEvent);

            yield* TestClock.adjust("10 minutes");
            yield* watchdog.sweepNow();
            assert.equal(attempts, 4);
            assert.lengthOf(
              state.dispatched.filter((cmd) => cmd.type === "message.dispatch"),
              1,
            );
          }),
        ).pipe(Effect.provide(layer));
      }),
  );
});
