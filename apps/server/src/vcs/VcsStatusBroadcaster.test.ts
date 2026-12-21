import { SourceControlProviderKind } from "@t3tools/contracts";
import { assert, it, describe } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Scheduler from "effect/Scheduler";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import type {
  BackgroundScope,
  VcsBranchStatus,
  VcsStatusLocalResult,
  VcsStatusRemoteResult,
  VcsStatusResult,
  VcsStatusStreamEvent,
} from "@t3tools/contracts";
import { GitCommandError, GitManagerError } from "@t3tools/contracts";
import { applyGitStatusStreamEvent } from "@t3tools/shared/git";
import { resolveSpawnCommand } from "@t3tools/shared/shell";

import * as GitVcsDriver from "./GitVcsDriver.ts";
import { makeGitVcsDriverCore } from "./GitVcsDriverCore.ts";
import * as VcsAutomaticFetchInterval from "./VcsAutomaticFetchInterval.ts";
import * as VcsDriverRegistry from "./VcsDriverRegistry.ts";
import * as VcsProcess from "./VcsProcess.ts";
import * as VcsProjectConfig from "./VcsProjectConfig.ts";
import * as VcsStatusBroadcaster from "./VcsStatusBroadcaster.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ServerConfig from "../config.ts";
import * as GitManager from "../git/GitManager.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";

const TEST_EPOCH = DateTime.makeUnsafe("1970-01-01T00:00:00.000Z");

const baseLocalStatus: VcsStatusLocalResult = {
  isRepo: true,
  sourceControlProvider: {
    kind: SourceControlProviderKind.make("github"),
    name: "GitHub",
    baseUrl: "https://github.com",
  },
  hasPrimaryRemote: true,
  isDefaultRef: false,
  refName: "feature/status-broadcast",
  hasWorkingTreeChanges: false,
  workingTree: { files: [], insertions: 0, deletions: 0 },
};

const baseRemoteStatus: VcsStatusRemoteResult = {
  hasUpstream: true,
  aheadCount: 0,
  behindCount: 0,
  pr: null,
};

const remoteStatusWithPr: VcsStatusRemoteResult = {
  ...baseRemoteStatus,
  pr: {
    number: 2978,
    title: "[codex] Rewrite client connection architecture",
    url: "https://github.com/pingdotgg/t3code/pull/2978",
    baseRef: "main",
    headRef: "upstream-topic",
    state: "open",
  },
};

type WorkflowOverrides = Partial<GitWorkflowService.GitWorkflowService["Service"]>;

function layerTestFor(state: {
  currentLocalStatus: VcsStatusLocalResult;
  currentRemoteStatus: VcsStatusRemoteResult | null;
  currentDivergence?: Pick<VcsStatusRemoteResult, "aheadCount" | "behindCount">;
  localStatusCalls: number;
  remoteStatusCalls: number;
  localInvalidationCalls: number;
  remoteInvalidationCalls: number;
  remoteStatusRefreshUpstreamValues?: Array<boolean | undefined>;
  remoteStatusReusedDetails?: Array<boolean>;
  localStatusBranchChanges?: Array<boolean>;
  refSnapshot?: string | null;
  worktreeStamp?: string | null;
  remoteStatusError?: GitManagerError;
  backgroundWorkEnabled?: boolean;
  automaticFetchInterval?: Effect.Effect<Duration.Duration>;
  beforeRemoteStatus?: Effect.Effect<void, GitManagerError>;
  beforeLocalStatus?: Effect.Effect<void>;
  beforeCurrentBranch?: Effect.Effect<void>;
  beforeInvalidate?: Effect.Effect<void>;
  branchRead?: (cwd: string) => Effect.Effect<string | null, GitCommandError>;
  repositoryRoot?: (cwd: string) => string;
  fileSystem?: FileSystem.FileSystem;
  pullCurrentBranch?: GitWorkflowService.GitWorkflowService["Service"]["pullCurrentBranch"];
  headPath?: string | ((cwd: string) => string);
  headPathCalls?: number;
  failLocalStatus?: boolean;
  onLocalStatusFailure?: Effect.Effect<void>;
  workflowOverrides?: WorkflowOverrides;
}) {
  return VcsStatusBroadcaster.layer.pipe(
    Layer.provideMerge(
      state.fileSystem
        ? Layer.merge(Layer.succeed(FileSystem.FileSystem, state.fileSystem), Path.layer)
        : NodeServices.layer,
    ),
    Layer.provide(layerBackgroundPolicy(() => state.backgroundWorkEnabled !== false)),
    Layer.provide(
      Layer.succeed(
        VcsAutomaticFetchInterval.VcsAutomaticFetchInterval,
        state.automaticFetchInterval ?? Effect.succeed(Duration.seconds(30)),
      ),
    ),
    Layer.provide(
      Layer.mock(GitWorkflowService.GitWorkflowService)({
        localStatus: (_input, options) =>
          Effect.suspend(() => {
            state.localStatusCalls += 1;
            const includeBranchChanges = options?.includeBranchChanges !== false;
            state.localStatusBranchChanges?.push(includeBranchChanges);
            const { branchChanges: _branchChanges, ...withoutBranchChanges } =
              state.currentLocalStatus;
            if (state.failLocalStatus) {
              return (state.onLocalStatusFailure ?? Effect.void).pipe(
                Effect.andThen(
                  Effect.fail(
                    new GitManagerError({
                      operation: "VcsStatusBroadcaster.test",
                      cwd: "/repo",
                      detail: "index.lock is held",
                    }),
                  ),
                ),
              );
            }
            return (state.beforeLocalStatus ?? Effect.void).pipe(
              Effect.as(includeBranchChanges ? state.currentLocalStatus : withoutBranchChanges),
            );
          }),
        repositoryRoot: (cwd) =>
          Effect.sync(() =>
            state.currentLocalStatus.isRepo ? (state.repositoryRoot?.(cwd) ?? cwd) : null,
          ),
        currentBranch: (cwd) =>
          state.branchRead
            ? state.branchRead(cwd)
            : (state.beforeCurrentBranch ?? Effect.void).pipe(
                Effect.andThen(Effect.sync(() => state.currentLocalStatus.refName)),
              ),
        readLocalStatusRefSnapshot: () =>
          Effect.sync(() => (state.refSnapshot === undefined ? "refs" : state.refSnapshot)),
        readRefSnapshot: (_cwd, refs) =>
          Effect.sync(() => {
            const localRefs =
              refs ?? (state.refSnapshot === undefined ? "refs" : state.refSnapshot);
            return localRefs === null || state.worktreeStamp === null
              ? null
              : `${localRefs}\0${state.worktreeStamp ?? ""}`;
          }),
        upstreamDivergence: () =>
          Effect.sync(() => {
            const refName = state.currentLocalStatus.refName;
            if (!state.currentRemoteStatus?.hasUpstream || refName === null) return null;
            const { aheadCount, behindCount } =
              state.currentDivergence ?? state.currentRemoteStatus;
            return {
              refName,
              aheadCount,
              behindCount,
              details: {
                isRepo: true,
                hasPrimaryRemote: true,
                defaultBranch: "main",
                isDefaultBranch: false,
                branch: refName,
                upstreamRef: `origin/${refName}`,
                hasUpstream: true,
                aheadCount,
                behindCount,
                aheadOfDefaultCount: aheadCount,
              },
            };
          }),
        remoteStatus: (_input, options) =>
          Effect.suspend(() => {
            return (state.beforeRemoteStatus ?? Effect.void).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  state.remoteStatusCalls += 1;
                  state.remoteStatusRefreshUpstreamValues?.push(options?.refreshUpstream);
                  state.remoteStatusReusedDetails?.push(options?.statusDetails !== undefined);
                  return state.currentRemoteStatus;
                }),
              ),
              Effect.tap(() =>
                state.remoteStatusError ? Effect.fail(state.remoteStatusError) : Effect.void,
              ),
            );
          }),
        invalidateLocalStatus: () =>
          Effect.sync(() => {
            state.localInvalidationCalls += 1;
          }).pipe(Effect.andThen(state.beforeInvalidate ?? Effect.void)),
        invalidateRemoteStatus: () =>
          Effect.sync(() => {
            state.remoteInvalidationCalls += 1;
          }),
        invalidateStatus: () =>
          Effect.sync(() => {
            state.localInvalidationCalls += 1;
            state.remoteInvalidationCalls += 1;
          }),
        ...(state.pullCurrentBranch ? { pullCurrentBranch: state.pullCurrentBranch } : {}),
        headPath: (cwd) =>
          Effect.sync(() => {
            state.headPathCalls = (state.headPathCalls ?? 0) + 1;
            return typeof state.headPath === "function"
              ? state.headPath(cwd)
              : (state.headPath ?? null);
          }),
        ...state.workflowOverrides,
      }),
    ),
  );
}

function layerBackgroundPolicy(shouldRunScopeWork: (scope: BackgroundScope) => boolean) {
  return Layer.mock(BackgroundPolicy.BackgroundPolicy)({
    reportClientActivity: () => Effect.void,
    removeRpcClient: () => Effect.void,
    snapshot: Effect.succeed({
      hostPower: {
        source: "unknown",
        idle: "unknown",
        idleSeconds: null,
        locked: "unknown",
        suspended: false,
        onBattery: "unknown",
        lowPowerMode: "unknown",
        thermalState: "unknown",
        stale: true,
        updatedAt: TEST_EPOCH,
      },
      leases: [],
      activeForegroundLeaseCount: 0,
      activeScopeKeys: [],
      shouldRunOpportunisticWork: false,
      updatedAt: TEST_EPOCH,
    }),
    shouldRunScopeWork: (scope) => Effect.sync(() => shouldRunScopeWork(scope)),
    shouldRunOpportunisticWork: Effect.succeed(true),
  });
}

describe("VcsStatusBroadcaster", () => {
  it.effect.each(["passive subscriptions", "status reads", "local refreshes", "full refreshes"])(
    "bounds historical snapshots from %s while retaining recently read entries",
    (source) => {
      const state = {
        currentLocalStatus: baseLocalStatus,
        currentRemoteStatus: baseRemoteStatus,
        localStatusCalls: 0,
        remoteStatusCalls: 0,
        localInvalidationCalls: 0,
        remoteInvalidationCalls: 0,
      };

      return Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        yield* broadcaster.getStatus({ cwd: "/hot-repo" });
        for (let index = 0; index < 1_000; index += 1) {
          const cwd = `/visited-repo-${index}`;
          if (source === "passive subscriptions") {
            yield* Stream.runHead(broadcaster.streamStatus({ cwd, includeRemote: false }));
          } else if (source === "status reads") {
            yield* broadcaster.getStatus({ cwd });
          } else if (source === "local refreshes") {
            yield* broadcaster.refreshLocalStatus(cwd);
          } else {
            yield* broadcaster.refreshStatus(cwd);
          }
          const localCalls = state.localStatusCalls;
          const remoteCalls = state.remoteStatusCalls;
          yield* broadcaster.getStatus({ cwd: "/hot-repo" });
          assert.equal(state.localStatusCalls, localCalls);
          assert.equal(state.remoteStatusCalls, remoteCalls);
        }

        const localCalls = state.localStatusCalls;
        yield* Stream.runHead(
          broadcaster.streamStatus({ cwd: "/visited-repo-999", includeRemote: false }),
        );
        assert.equal(state.localStatusCalls, localCalls);
        yield* Stream.runHead(
          broadcaster.streamStatus({ cwd: "/visited-repo-0", includeRemote: false }),
        );
        assert.equal(state.localStatusCalls, localCalls + 1);
      }).pipe(Effect.provide(layerTestFor(state)));
    },
  );

  it.effect("keeps a watched cwd's snapshot until its last subscriber leaves", () => {
    const state = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: remoteStatusWithPr,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
      backgroundWorkEnabled: false,
      automaticFetchInterval: Effect.succeed(Duration.zero),
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const subscription = yield* Scope.make();
      const remoteLoaded = yield* Deferred.make<void>();
      yield* Stream.runForEach(broadcaster.streamStatus({ cwd: "/active-repo" }), (event) =>
        event._tag === "remoteUpdated" ? Deferred.succeed(remoteLoaded, undefined) : Effect.void,
      ).pipe(Effect.forkIn(subscription));
      yield* Deferred.await(remoteLoaded);
      for (let index = 0; index < 1_000; index += 1) {
        yield* broadcaster.getStatus({ cwd: `/visited-repo-${index}` });
      }

      // With fetching disabled, nothing would reload a remote dropped from the cache.
      const localCalls = state.localStatusCalls;
      const remoteCalls = state.remoteStatusCalls;
      const snapshot = yield* Stream.runHead(broadcaster.streamStatus({ cwd: "/active-repo" }));
      assert.deepStrictEqual(Option.getOrThrow(snapshot), {
        _tag: "snapshot",
        local: baseLocalStatus,
        remote: remoteStatusWithPr,
      });
      assert.equal(state.localStatusCalls, localCalls);
      assert.equal(state.remoteStatusCalls, remoteCalls);
      // Turn completion skips a cwd it has no snapshot for.
      const turnEndRemote = { ...remoteStatusWithPr, aheadCount: 1 };
      state.currentRemoteStatus = turnEndRemote;
      assert.deepStrictEqual(
        yield* broadcaster.refreshPullRequestStatus("/active-repo"),
        turnEndRemote,
      );

      yield* Scope.close(subscription, Exit.void);
      for (let index = 1_000; index < 2_000; index += 1) {
        yield* broadcaster.getStatus({ cwd: `/visited-repo-${index}` });
      }
      const releasedCalls = state.localStatusCalls;
      yield* broadcaster.getStatus({ cwd: "/active-repo" });
      assert.equal(state.localStatusCalls, releasedCalls + 1);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect("keeps an unwatched refresh coherent while other directories fill the cache", () => {
    const state = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: { ...remoteStatusWithPr, aheadCount: 2 },
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };
    const policyStarted = Deferred.makeUnsafe<void>();
    const releasePolicy = Deferred.makeUnsafe<void>();
    const layer = layerTestFor(state).pipe(
      Layer.provide(
        Layer.succeed(VcsStatusBroadcaster.VcsAutoPullPolicy, {
          isEnabled: () =>
            Deferred.succeed(policyStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releasePolicy)),
              Effect.as(false),
            ),
        }),
      ),
    );
    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const refresh = yield* broadcaster.refreshStatus("/refreshing-repo").pipe(Effect.forkScoped);
      yield* Deferred.await(policyStarted);
      for (let index = 0; index < 256; index += 1) {
        yield* broadcaster.refreshLocalStatus(`/other-repo-${index}`);
      }
      yield* Deferred.succeed(releasePolicy, undefined);
      const { refsDigest: _refsDigest, ...result } = yield* Fiber.join(refresh);
      assert.deepStrictEqual(result, { ...baseLocalStatus, ...state.currentRemoteStatus });
    }).pipe(Effect.provide(layer), Effect.scoped);
  });

  it.effect("trims excess snapshots when the last watched directories are released", () => {
    const state = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
      backgroundWorkEnabled: false,
    };
    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const scopes = [];
      for (let index = 0; index < 257; index += 1) {
        const scope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
          Scope.close(scope, Exit.void),
        );
        scopes.push(scope);
        const ready = yield* Deferred.make<void>();
        yield* Stream.runForEach(
          broadcaster.streamStatus({ cwd: `/watched-repo-${index}`, includeRemote: false }),
          () => Deferred.succeed(ready, undefined),
        ).pipe(Effect.forkIn(scope));
        yield* Deferred.await(ready);
      }
      for (const scope of scopes) yield* Scope.close(scope, Exit.void);
      const reads = state.localStatusCalls;
      // A cache read protects its own cwd before trimming; only teardown can evict this oldest cwd.
      yield* Stream.runHead(
        broadcaster.streamStatus({ cwd: "/watched-repo-0", includeRemote: false }),
      );
      assert.equal(state.localStatusCalls, reads + 1);
    }).pipe(Effect.provide(layerTestFor(state)), Effect.scoped);
  });

  it.effect("refreshes queued behind a running one share the next git status read", () => {
    const state: Parameters<typeof layerTestFor>[0] = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
      fileSystem: FileSystem.makeNoop({ realPath: (cwd) => Effect.succeed(cwd) }),
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      state.beforeLocalStatus = Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
      );
      const running = yield* broadcaster
        .refreshLocalStatus("/repo")
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.await(started);
      // Requested while the first read runs, so that read may predate their change.
      state.currentLocalStatus = { ...baseLocalStatus, hasWorkingTreeChanges: true };
      const queued = yield* Effect.all(
        [broadcaster.refreshLocalStatus("/repo"), broadcaster.refreshLocalStatus("/repo")],
        { concurrency: "unbounded" },
      ).pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.succeed(release, undefined);

      assert.isFalse((yield* Fiber.join(running)).hasWorkingTreeChanges);
      const [second, third] = yield* Fiber.join(queued);
      assert.isTrue(second.hasWorkingTreeChanges);
      assert.isTrue(third.hasWorkingTreeChanges);
      assert.strictEqual(state.localStatusCalls, 2);

      yield* broadcaster.refreshLocalStatus("/repo");
      assert.strictEqual(state.localStatusCalls, 3);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect(
    "streams fresh branch-only reads, detached HEAD, non-repositories, and detailed demand without mixing results",
    () => {
      const state: Parameters<typeof layerTestFor>[0] = {
        currentLocalStatus: baseLocalStatus,
        currentRemoteStatus: null,
        localStatusCalls: 0,
        remoteStatusCalls: 0,
        localInvalidationCalls: 0,
        remoteInvalidationCalls: 0,
        fileSystem: FileSystem.makeNoop({
          realPath: (cwd) => Effect.succeed(cwd === "/alias" ? "/repo" : cwd),
        }),
      };
      return Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        const branches = yield* Stream.toPull(broadcaster.streamBranchStatus({ cwd: "/repo" }));
        assert.deepEqual(yield* branches, [{ refName: baseLocalStatus.refName, isRepo: true }]);
        assert.equal(state.localStatusCalls, 0);
        state.currentLocalStatus = { ...baseLocalStatus, refName: "external" };
        yield* broadcaster.refreshBranchStatus({ cwd: "/repo" });
        assert.deepEqual(yield* branches, [{ refName: "external", isRepo: true }]);
        state.currentLocalStatus = { ...baseLocalStatus, refName: null };
        yield* broadcaster.refreshBranchStatus({ cwd: "/repo" });
        assert.deepEqual(yield* branches, [{ refName: null, isRepo: true }]);
        state.currentLocalStatus = { ...baseLocalStatus, isRepo: false, refName: null };
        yield* broadcaster.refreshBranchStatus({ cwd: "/repo" });
        assert.deepEqual(yield* branches, [{ refName: null, isRepo: false }]);
        assert.equal(state.localStatusCalls, 0);
        const detailScope = yield* Scope.make();
        const details = yield* Stream.toPull(
          broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }),
        ).pipe(Scope.provide(detailScope));
        assert.deepEqual(yield* details, [
          { _tag: "snapshot", local: state.currentLocalStatus, remote: null },
        ]);
        const callsWithDetail = state.localStatusCalls;
        const extraBranches = yield* Stream.toPull(
          broadcaster.streamBranchStatus({ cwd: "/repo" }),
        );
        yield* extraBranches;
        yield* broadcaster.refreshBranchStatus({ cwd: "/repo" });
        assert.equal(state.localStatusCalls, callsWithDetail);
        state.currentLocalStatus = {
          ...baseLocalStatus,
          refName: "changed",
          workingTree: { files: [], insertions: 12, deletions: 3 },
        };
        yield* broadcaster.refreshBranchStatus({ cwd: "/repo" });
        assert.deepEqual(yield* details, [
          { _tag: "localUpdated", local: state.currentLocalStatus },
        ]);
        assert.deepEqual(yield* branches, [{ refName: "changed", isRepo: true }]);
        const secondScope = yield* Scope.make();
        const secondDetails = yield* Stream.toPull(
          broadcaster.streamStatus({ cwd: "/alias", includeRemote: false }),
        ).pipe(Scope.provide(secondScope));
        yield* secondDetails;
        yield* Scope.close(detailScope, Exit.void);
        state.currentLocalStatus = {
          ...state.currentLocalStatus,
          workingTree: { files: [], insertions: 20, deletions: 4 },
        };
        yield* broadcaster.refreshLocalStatus("/repo");
        assert.deepEqual(yield* secondDetails, [
          { _tag: "localUpdated", local: state.currentLocalStatus },
        ]);
        yield* Scope.close(secondScope, Exit.void);
        const callsAfterRelease = state.localStatusCalls;
        state.currentLocalStatus = {
          ...state.currentLocalStatus,
          workingTree: { files: [], insertions: 30, deletions: 5 },
        };
        yield* broadcaster.refreshBranchStatus({ cwd: "/repo" });
        assert.equal(state.localStatusCalls, callsAfterRelease);
        const reopened = yield* Stream.toPull(
          broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }),
        );
        assert.deepEqual(yield* reopened, [
          { _tag: "snapshot", local: state.currentLocalStatus, remote: null },
        ]);
        state.currentLocalStatus = {
          ...baseLocalStatus,
          isRepo: false,
          refName: null,
        };
        yield* broadcaster.refreshBranchStatus({ cwd: "/repo" });
        assert.deepEqual(yield* reopened, [
          { _tag: "localUpdated", local: state.currentLocalStatus },
        ]);
        assert.deepEqual(yield* branches, [{ refName: null, isRepo: false }]);
        assert.equal(state.remoteStatusCalls, 0);
      }).pipe(Effect.provide(layerTestFor(state)));
    },
  );

  it.effect("publishes the new branch before pending detailed status completes", () => {
    const state = newState();
    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const branches = yield* Stream.toPull(broadcaster.streamBranchStatus({ cwd: "/repo" }));
      yield* branches;
      const reading = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      state.beforeLocalStatus = Deferred.succeed(reading, undefined).pipe(
        Effect.andThen(Deferred.await(resume)),
      );
      const details = yield* Stream.runHead(
        broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }),
      ).pipe(Effect.forkScoped);
      yield* Deferred.await(reading);
      state.currentLocalStatus = { ...baseLocalStatus, refName: "feature/next" };
      const update = yield* branches.pipe(Effect.forkScoped({ startImmediately: true }));
      yield* broadcaster.refreshBranchStatus({ cwd: "/repo" });
      assert.deepEqual(
        update.pollUnsafe(),
        Exit.succeed([{ refName: "feature/next", isRepo: true }]),
      );
      state.beforeLocalStatus = Effect.void;
      yield* Deferred.succeed(resume, undefined);
      yield* Fiber.join(details);
      yield* broadcaster.getStatus({ cwd: "/repo" });
      state.currentLocalStatus = { ...baseLocalStatus, refName: "feature/latest" };
      yield* broadcaster.refreshBranchStatus({ cwd: "/repo" });
      assert.deepEqual(yield* branches, [{ refName: "feature/latest", isRepo: true }]);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect("invalidates totals for a refresh arriving after detailed demand closes", () => {
    const state = newState();
    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const detailScope = yield* Scope.make();
      const details = yield* Stream.toPull(
        broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }),
      ).pipe(Scope.provide(detailScope));
      yield* details;
      const reading = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      state.currentLocalStatus = {
        ...baseLocalStatus,
        refName: "feature/next",
        workingTree: { files: [], insertions: 1, deletions: 0 },
      };
      state.beforeLocalStatus = Deferred.succeed(reading, undefined).pipe(
        Effect.andThen(Deferred.await(resume)),
      );
      yield* broadcaster.refreshBranchStatus({ cwd: "/repo" });
      yield* Deferred.await(reading);
      yield* Scope.close(detailScope, Exit.void);
      state.currentLocalStatus = {
        ...state.currentLocalStatus,
        workingTree: { files: [], insertions: 2, deletions: 0 },
      };
      const trailing = yield* broadcaster
        .refreshBranchStatus({ cwd: "/repo" })
        .pipe(Effect.forkScoped({ startImmediately: true }));
      state.beforeLocalStatus = Effect.void;
      yield* Deferred.succeed(resume, undefined);
      yield* Fiber.join(trailing);
      const reopened = yield* Stream.runHead(
        broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }),
      );
      assert.deepEqual(
        reopened,
        Option.some({ _tag: "snapshot" as const, local: state.currentLocalStatus, remote: null }),
      );
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect("upgrades an in-flight branch refresh when detailed demand arrives", () => {
    const state: Parameters<typeof layerTestFor>[0] = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: null,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };
    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const reading = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      state.beforeCurrentBranch = Deferred.succeed(reading, undefined).pipe(
        Effect.andThen(Deferred.await(resume)),
      );
      const refresh = yield* broadcaster
        .refreshBranchStatus({ cwd: "/repo" })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(reading);
      const detailsFiber = yield* Stream.runHead(
        broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }),
      ).pipe(Effect.forkScoped);
      state.currentLocalStatus = {
        ...baseLocalStatus,
        workingTree: { files: [], insertions: 8, deletions: 2 },
      };
      yield* Deferred.succeed(resume, undefined);
      yield* Fiber.join(refresh);
      assert.deepEqual(
        yield* Fiber.join(detailsFiber),
        Option.some({ _tag: "snapshot" as const, local: state.currentLocalStatus, remote: null }),
      );
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect("publishes terminal branch switches and validates cached status reads", () => {
    const state: Parameters<typeof layerTestFor>[0] = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: remoteStatusWithPr,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      yield* broadcaster.getStatus({ cwd: "/repo" });
      const branchEvents = yield* broadcaster.streamBranchChanges.pipe(
        Stream.take(2),
        Stream.runCollect,
        Effect.forkScoped({ startImmediately: true }),
      );
      const subscribed = yield* Deferred.make<void>();
      const events = yield* broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }).pipe(
        Stream.tap((event) =>
          event._tag === "snapshot" ? Deferred.succeed(subscribed, undefined) : Effect.void,
        ),
        Stream.take(3),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* Deferred.await(subscribed);

      state.currentLocalStatus = { ...baseLocalStatus, refName: "main" };
      state.currentRemoteStatus = baseRemoteStatus;
      const refreshed = yield* broadcaster.refreshStatus("/repo", { localOnly: true });
      assert.equal(refreshed.refName, "main");
      assert.isNull(refreshed.pr);
      assert.equal(state.localInvalidationCalls, 1);
      assert.equal(state.remoteStatusCalls, 1);
      assert.equal(state.remoteInvalidationCalls, 1);
      assert.deepStrictEqual((yield* Fiber.join(events)).slice(1), [
        { _tag: "remoteUpdated", remote: null },
        { _tag: "localUpdated", local: state.currentLocalStatus },
      ]);
      assert.isNull((yield* broadcaster.getStatus({ cwd: "/repo" })).pr);
      assert.equal(state.remoteStatusCalls, 2);
      state.currentLocalStatus = { ...state.currentLocalStatus, hasWorkingTreeChanges: true };
      yield* broadcaster.refreshLocalStatus("/repo");
      state.currentLocalStatus = { ...baseLocalStatus, refName: "union" };
      state.currentRemoteStatus = null;
      const queried = yield* broadcaster.getStatus({ cwd: "/repo" });
      assert.equal(queried.refName, "union");
      assert.isNull(queried.pr);
      const snapshot = yield* broadcaster
        .streamStatus({ cwd: "/repo", includeRemote: false })
        .pipe(Stream.take(1), Stream.runCollect);
      assert.deepStrictEqual(snapshot[0], {
        _tag: "snapshot",
        local: state.currentLocalStatus,
        remote: null,
      });
      assert.deepStrictEqual(yield* Fiber.join(branchEvents), [
        { cwd: "/repo", refName: "main" },
        { cwd: "/repo", refName: "union" },
      ]);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect(
    "preserves cached remote status when a local-only refresh stays on the same branch",
    () => {
      const state = {
        currentLocalStatus: baseLocalStatus,
        currentRemoteStatus: { ...remoteStatusWithPr, aheadCount: 2, behindCount: 3 },
        localStatusCalls: 0,
        remoteStatusCalls: 0,
        localInvalidationCalls: 0,
        remoteInvalidationCalls: 0,
      };

      return Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        const initial = yield* broadcaster.getStatus({ cwd: "/repo" });
        const { refsDigest, ...refreshed } = yield* broadcaster.refreshStatus("/repo", {
          localOnly: true,
        });
        assert.isString(refsDigest);
        assert.deepStrictEqual(refreshed, initial);
        assert.deepStrictEqual(yield* broadcaster.getStatus({ cwd: "/repo" }), refreshed);
        assert.equal(state.localInvalidationCalls, 1);
        assert.equal(state.remoteInvalidationCalls, 1);
        assert.equal(state.remoteStatusCalls, 1);
      }).pipe(Effect.provide(layerTestFor(state)));
    },
  );

  it.effect("a local-only refresh that overlaps the first remote poll keeps its PR", () => {
    const state: Parameters<typeof layerTestFor>[0] = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: remoteStatusWithPr,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const pollStarted = yield* Deferred.make<void>();
      const releasePoll = yield* Deferred.make<void>();
      state.beforeRemoteStatus = Deferred.succeed(pollStarted, undefined).pipe(
        Effect.andThen(Deferred.await(releasePoll)),
      );
      const localSeen = yield* Deferred.make<void>();
      yield* broadcaster.streamStatus({ cwd: "/repo" }).pipe(
        Stream.runForEach((event) =>
          event._tag === "localUpdated" ? Deferred.succeed(localSeen, undefined) : Effect.void,
        ),
        Effect.forkScoped,
      );
      yield* Deferred.await(pollStarted);
      state.beforeRemoteStatus = Effect.void;

      state.currentLocalStatus = { ...baseLocalStatus, hasWorkingTreeChanges: true };
      const refresh = yield* broadcaster
        .refreshStatus("/repo", { localOnly: true })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(localSeen);
      yield* Deferred.succeed(releasePoll, undefined);
      yield* Fiber.join(refresh);

      const status = yield* broadcaster.getStatus({ cwd: "/repo" });
      assert.deepStrictEqual(status.pr, remoteStatusWithPr.pr);
      assert.equal(state.remoteStatusCalls, 1);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect(
    "a local-only refresh before any remote read leaves the PR refresh able to read",
    () => {
      const state: Parameters<typeof layerTestFor>[0] = {
        currentLocalStatus: baseLocalStatus,
        currentRemoteStatus: remoteStatusWithPr,
        localStatusCalls: 0,
        remoteStatusCalls: 0,
        localInvalidationCalls: 0,
        remoteInvalidationCalls: 0,
      };

      return Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        yield* broadcaster.refreshStatus("/repo", { localOnly: true });

        const remote = yield* broadcaster.refreshPullRequestStatus("/repo");
        assert.deepStrictEqual(remote?.pr, remoteStatusWithPr.pr);
        assert.equal(state.remoteStatusCalls, 1);
      }).pipe(Effect.provide(layerTestFor(state)));
    },
  );

  it.effect("the turn-end PR lookup reuses the upstream read it follows, once", () => {
    const state: Parameters<typeof layerTestFor>[0] = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: remoteStatusWithPr,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
      remoteStatusReusedDetails: [],
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      yield* broadcaster.getStatus({ cwd: "/repo" });
      yield* broadcaster.refreshLocalStatus("/repo");
      yield* broadcaster.refreshPullRequestStatus("/repo");
      yield* broadcaster.refreshPullRequestStatus("/repo");
      assert.deepStrictEqual(state.remoteStatusReusedDetails, [false, true, false]);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect.each([0, 2])(
    "refreshes merge divergence while a lookup ends with %s commits behind",
    (behindAfterLookup) => {
      const state: Parameters<typeof layerTestFor>[0] = {
        currentLocalStatus: baseLocalStatus,
        currentRemoteStatus: { ...baseRemoteStatus, aheadCount: 2, behindCount: 3 },
        localStatusCalls: 0,
        remoteStatusCalls: 0,
        localInvalidationCalls: 0,
        remoteInvalidationCalls: 0,
        backgroundWorkEnabled: false,
      };
      return Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        yield* broadcaster.getStatus({ cwd: "/repo" });
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        state.beforeRemoteStatus = Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
        );
        const lookup = yield* broadcaster.refreshPullRequestStatus("/repo").pipe(Effect.forkScoped);
        yield* Deferred.await(started);
        state.currentRemoteStatus = { ...baseRemoteStatus, aheadCount: 4, behindCount: 0 };
        yield* broadcaster.refreshLocalStatus("/repo");
        const status = yield* broadcaster.getStatus({ cwd: "/repo" });
        assert.equal(status.aheadCount, 4);
        assert.equal(status.behindCount, 0);
        assert.equal(state.remoteStatusCalls, 1);
        state.currentDivergence = { aheadCount: 4, behindCount: behindAfterLookup };
        state.currentRemoteStatus =
          behindAfterLookup > 0
            ? { ...baseRemoteStatus, ...state.currentDivergence }
            : { ...baseRemoteStatus, aheadCount: 2, behindCount: 3 };
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(lookup);
        const afterLookup = yield* broadcaster.getStatus({ cwd: "/repo" });
        assert.equal(afterLookup.aheadCount, 4);
        assert.equal(afterLookup.behindCount, behindAfterLookup);
      }).pipe(Effect.provide(layerTestFor(state)));
    },
  );

  it.effect("a local-only refresh after a branch switch leaves the PR refresh able to read", () => {
    const state: Parameters<typeof layerTestFor>[0] = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: remoteStatusWithPr,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      yield* broadcaster.getStatus({ cwd: "/repo" });

      state.currentLocalStatus = { ...baseLocalStatus, refName: "feature/next" };
      const nextBranchRemote: VcsStatusRemoteResult = {
        ...baseRemoteStatus,
        pr: { ...remoteStatusWithPr.pr!, number: 3001, headRef: "feature/next" },
      };
      state.currentRemoteStatus = nextBranchRemote;
      yield* broadcaster.refreshStatus("/repo", { localOnly: true });

      const remote = yield* broadcaster.refreshPullRequestStatus("/repo");
      assert.deepStrictEqual(remote?.pr, nextBranchRemote.pr);
      assert.equal(state.remoteStatusCalls, 2);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect("clears the previous branch's remote status after an in-flight PR refresh", () => {
    const remoteReadStarted = Deferred.makeUnsafe<void>();
    const releaseRemoteRead = Deferred.makeUnsafe<void>();
    const state = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: remoteStatusWithPr,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
      beforeRemoteStatus: Effect.void,
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      yield* broadcaster.getStatus({ cwd: "/repo" });
      state.beforeRemoteStatus = Deferred.succeed(remoteReadStarted, undefined).pipe(
        Effect.andThen(Deferred.await(releaseRemoteRead)),
      );
      const remoteRefresh = yield* broadcaster
        .refreshPullRequestStatus("/repo")
        .pipe(Effect.forkScoped);
      yield* Deferred.await(remoteReadStarted);
      state.currentLocalStatus = { ...baseLocalStatus, refName: "main" };
      const localRefresh = yield* broadcaster
        .refreshStatus("/repo", { localOnly: true })
        .pipe(Effect.forkScoped);
      yield* Deferred.succeed(releaseRemoteRead, undefined);
      yield* Fiber.join(remoteRefresh);
      yield* Fiber.join(localRefresh);
      state.currentRemoteStatus = baseRemoteStatus;

      const status = yield* broadcaster.getStatus({ cwd: "/repo" });
      assert.equal(status.refName, "main");
      assert.isNull(status.pr);
      assert.equal(status.aheadCount, 0);
      assert.equal(status.behindCount, 0);
      assert.equal(state.remoteStatusCalls, 3);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect.skipIf(!symlinksSupported)(
    "automatically pulls an enabled clean default branch when status detects it is behind",
    () => {
      let remoteStatus: VcsStatusRemoteResult = { ...baseRemoteStatus, behindCount: 2 };
      let pullCalls = 0;
      let configuredWorkspaceRoot = "";
      const localStatus: VcsStatusLocalResult = {
        ...baseLocalStatus,
        isDefaultRef: true,
        refName: "main",
      };
      const layerTest = VcsStatusBroadcaster.layer.pipe(
        Layer.provideMerge(NodeServices.layer),
        Layer.provide(layerBackgroundPolicy(() => true)),
        Layer.provide(
          Layer.succeed(VcsStatusBroadcaster.VcsAutoPullPolicy, {
            isEnabled: (cwd) => Effect.succeed(cwd === configuredWorkspaceRoot),
          }),
        ),
        Layer.provide(
          Layer.mock(GitWorkflowService.GitWorkflowService)({
            repositoryRoot: Effect.succeed,
            localStatus: () => Effect.succeed(localStatus),
            currentBranch: () => Effect.succeed(localStatus.refName),
            readLocalStatusRefSnapshot: () => Effect.succeed("refs"),
            readRefSnapshot: () => Effect.succeed("refs"),
            remoteStatus: () => Effect.succeed(remoteStatus),
            invalidateLocalStatus: () => Effect.void,
            invalidateRemoteStatus: () => Effect.void,
            invalidateStatus: () => Effect.void,
            pullCurrentBranch: () =>
              Effect.sync(() => {
                pullCalls += 1;
                remoteStatus = { ...remoteStatus, behindCount: 0 };
                return {
                  status: "pulled" as const,
                  refName: "main",
                  upstreamRef: "origin/main",
                };
              }),
          }),
        ),
      );

      return Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const realDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-vcs-auto-pull-real-",
        });
        const linkParent = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-vcs-auto-pull-link-",
        });
        configuredWorkspaceRoot = path.join(linkParent, "repo-link");
        yield* fileSystem.symlink(realDir, configuredWorkspaceRoot);

        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        const status = yield* broadcaster.refreshStatus(configuredWorkspaceRoot);

        assert.equal(pullCalls, 1);
        assert.equal(status.behindCount, 0);
      }).pipe(Effect.provide(layerTest));
    },
  );

  it.effect("refreshes a loaded cwd without reusing a previous branch's PR", () => {
    const state: Parameters<typeof layerTestFor>[0] = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: { ...baseRemoteStatus, aheadCount: 3, behindCount: 5 },
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
      remoteStatusRefreshUpstreamValues: [],
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;

      assert.isNull(yield* broadcaster.refreshPullRequestStatus("/repo"));
      assert.equal(state.remoteStatusCalls, 0);

      yield* broadcaster.getStatus({ cwd: "/repo" });
      assert.equal(state.remoteStatusCalls, 1);

      state.backgroundWorkEnabled = false;
      state.currentRemoteStatus = { ...remoteStatusWithPr, aheadCount: 7 };
      yield* broadcaster.refreshBranchStatus({ cwd: "/repo" });
      const refreshed = yield* broadcaster.refreshPullRequestStatus("/repo");
      assert.deepStrictEqual(refreshed, state.currentRemoteStatus);
      const merged = yield* broadcaster.getStatus({ cwd: "/repo" });
      assert.equal(merged.aheadCount, 7);
      assert.equal(merged.behindCount, 0);
      assert.equal(state.remoteStatusRefreshUpstreamValues?.at(-1), false);
      assert.equal(state.remoteStatusCalls, 2);
      assert.equal(state.remoteInvalidationCalls, 2);

      state.currentLocalStatus = { ...baseLocalStatus, refName: "feature/next" };
      state.currentRemoteStatus = baseRemoteStatus;
      yield* broadcaster.refreshLocalStatus("/repo");
      const refreshedBranch = yield* broadcaster.refreshPullRequestStatus("/repo");
      assert.deepStrictEqual(refreshedBranch, baseRemoteStatus);
      assert.equal(state.remoteStatusCalls, 3);
      const refreshedStatus = yield* broadcaster.getStatus({ cwd: "/repo" });
      assert.equal(refreshedStatus.refName, "feature/next");
      assert.isNull(refreshedStatus.pr);
      assert.equal(state.remoteStatusCalls, 3);
      assert.equal(state.remoteInvalidationCalls, 3);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect("a poll that started before the turn-end refresh cannot overwrite its PR", () => {
    const releaseFirstPoll = Deferred.makeUnsafe<void>();
    const firstPollStarted = Deferred.makeUnsafe<void>();
    let remoteReads = 0;
    const layer = VcsStatusBroadcaster.layer.pipe(
      Layer.provideMerge(NodeServices.layer),
      Layer.provide(layerBackgroundPolicy(() => true)),
      Layer.provide(
        Layer.mock(GitWorkflowService.GitWorkflowService)({
          repositoryRoot: Effect.succeed,
          localStatus: () => Effect.succeed(baseLocalStatus),
          currentBranch: () => Effect.succeed(baseLocalStatus.refName),
          readLocalStatusRefSnapshot: () => Effect.succeed("refs"),
          readRefSnapshot: () => Effect.succeed("refs"),
          remoteStatus: () =>
            Effect.gen(function* () {
              remoteReads += 1;
              if (remoteReads === 2) {
                yield* Deferred.succeed(firstPollStarted, undefined);
                yield* Deferred.await(releaseFirstPoll);
                return baseRemoteStatus;
              }
              return remoteReads === 1 ? baseRemoteStatus : remoteStatusWithPr;
            }),
          invalidateLocalStatus: () => Effect.void,
          invalidateRemoteStatus: () => Effect.void,
          invalidateStatus: () => Effect.void,
        }),
      ),
    );

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      yield* broadcaster.getStatus({ cwd: "/repo" });

      const poll = yield* broadcaster.refreshStatus("/repo").pipe(Effect.forkScoped);
      yield* Deferred.await(firstPollStarted);
      const refresh = yield* broadcaster.refreshPullRequestStatus("/repo").pipe(Effect.forkScoped);
      yield* Deferred.succeed(releaseFirstPoll, undefined);
      yield* Fiber.join(poll);
      const refreshed = yield* Fiber.join(refresh);

      assert.deepStrictEqual(refreshed, remoteStatusWithPr);
      const final = yield* broadcaster.getStatus({ cwd: "/repo" });
      assert.deepStrictEqual(final.pr, remoteStatusWithPr.pr);
    }).pipe(Effect.provide(layer));
  });

  it.effect("an initial status read cannot overwrite an explicit refresh", () => {
    const firstReadStarted = Deferred.makeUnsafe<void>();
    const releaseFirstRead = Deferred.makeUnsafe<void>();
    let remoteReads = 0;
    const layer = VcsStatusBroadcaster.layer.pipe(
      Layer.provide(FileSystem.layerNoop({ realPath: (path) => Effect.succeed(path) })),
      Layer.provideMerge(NodeServices.layer),
      Layer.provide(layerBackgroundPolicy(() => true)),
      Layer.provide(
        Layer.mock(GitWorkflowService.GitWorkflowService)({
          repositoryRoot: Effect.succeed,
          localStatus: () => Effect.succeed(baseLocalStatus),
          currentBranch: () => Effect.succeed(baseLocalStatus.refName),
          readLocalStatusRefSnapshot: () => Effect.succeed("refs"),
          readRefSnapshot: () => Effect.succeed("refs"),
          remoteStatus: () =>
            Effect.gen(function* () {
              remoteReads += 1;
              if (remoteReads === 1) {
                yield* Deferred.succeed(firstReadStarted, undefined);
                yield* Deferred.await(releaseFirstRead);
                return baseRemoteStatus;
              }
              return remoteStatusWithPr;
            }),
          invalidateLocalStatus: () => Effect.void,
          invalidateRemoteStatus: () => Effect.void,
          invalidateStatus: () => Effect.void,
        }),
      ),
    );
    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const initial = yield* broadcaster.getStatus({ cwd: "/repo" }).pipe(Effect.forkScoped);
      yield* Deferred.await(firstReadStarted);
      const refresh = yield* broadcaster.refreshStatus("/repo").pipe(Effect.forkScoped);
      yield* TestClock.adjust(Duration.zero);
      yield* Deferred.succeed(releaseFirstRead, undefined);
      yield* Fiber.join(initial);
      yield* Fiber.join(refresh);
      assert.deepStrictEqual(
        (yield* broadcaster.getStatus({ cwd: "/repo" })).pr,
        remoteStatusWithPr.pr,
      );
    }).pipe(Effect.provide(layer));
  });

  it.effect("keeps the published local snapshot when a refresh remote read fails", () => {
    const state = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
      failRemoteStatus: false,
    };
    const layerTest = VcsStatusBroadcaster.layer.pipe(
      Layer.provideMerge(NodeServices.layer),
      Layer.provide(layerBackgroundPolicy(() => true)),
      Layer.provide(
        Layer.mock(GitWorkflowService.GitWorkflowService)({
          repositoryRoot: Effect.succeed,
          localStatus: () =>
            Effect.sync(() => {
              state.localStatusCalls += 1;
              return state.currentLocalStatus;
            }),
          currentBranch: () => Effect.succeed(state.currentLocalStatus.refName),
          readLocalStatusRefSnapshot: () => Effect.succeed("refs"),
          readRefSnapshot: () => Effect.succeed("refs"),
          remoteStatus: () =>
            Effect.suspend(() => {
              state.remoteStatusCalls += 1;
              return state.failRemoteStatus
                ? Effect.fail(
                    new GitManagerError({
                      operation: "VcsStatusBroadcaster.test",
                      cwd: "/repo",
                      detail: "remote status failed",
                    }),
                  )
                : Effect.succeed(state.currentRemoteStatus);
            }),
          invalidateLocalStatus: () =>
            Effect.sync(() => {
              state.localInvalidationCalls += 1;
            }),
          invalidateRemoteStatus: () =>
            Effect.sync(() => {
              state.remoteInvalidationCalls += 1;
            }),
          invalidateStatus: () =>
            Effect.sync(() => {
              state.localInvalidationCalls += 1;
              state.remoteInvalidationCalls += 1;
            }),
        }),
      ),
    );

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      yield* broadcaster.getStatus({ cwd: "/repo" });

      state.currentLocalStatus = {
        ...baseLocalStatus,
        refName: "feature/partial-refresh",
      };
      state.currentRemoteStatus = {
        ...baseRemoteStatus,
        aheadCount: 3,
      };
      state.failRemoteStatus = true;

      const refreshExit = yield* broadcaster.refreshStatus("/repo").pipe(Effect.exit);
      const snapshot = yield* Stream.runHead(
        broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }),
      );

      assert.isTrue(Exit.isFailure(refreshExit));
      assert.isTrue(Option.isSome(snapshot));
      const event = Option.getOrThrow(snapshot);
      assert.equal(event._tag, "snapshot");
      if (event._tag === "snapshot") {
        assert.equal(event.local.refName, "feature/partial-refresh");
        assert.isNull(event.remote);
      }
    }).pipe(Effect.provide(layerTest));
  });

  it.effect.skipIf(!symlinksSupported)(
    "normalizes symlinked CWDs before cache lookup and workflow calls",
    () => {
      const seenCwds: string[] = [];
      const state = {
        currentLocalStatus: baseLocalStatus,
        currentRemoteStatus: baseRemoteStatus,
        localStatusCalls: 0,
        remoteStatusCalls: 0,
        localInvalidationCalls: 0,
        remoteInvalidationCalls: 0,
      };
      const layerTest = VcsStatusBroadcaster.layer.pipe(
        Layer.provideMerge(NodeServices.layer),
        Layer.provide(layerBackgroundPolicy(() => true)),
        Layer.provide(
          Layer.mock(GitWorkflowService.GitWorkflowService)({
            repositoryRoot: Effect.succeed,
            localStatus: (input) =>
              Effect.sync(() => {
                seenCwds.push(input.cwd);
                state.localStatusCalls += 1;
                return state.currentLocalStatus;
              }),
            currentBranch: () => Effect.succeed(state.currentLocalStatus.refName),
            remoteStatus: (input) =>
              Effect.sync(() => {
                seenCwds.push(input.cwd);
                state.remoteStatusCalls += 1;
                return state.currentRemoteStatus;
              }),
            invalidateLocalStatus: () =>
              Effect.sync(() => {
                state.localInvalidationCalls += 1;
              }),
            invalidateRemoteStatus: () =>
              Effect.sync(() => {
                state.remoteInvalidationCalls += 1;
              }),
          } satisfies Partial<GitWorkflowService.GitWorkflowService["Service"]>),
        ),
      );

      return Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const realDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-vcs-status-real-",
        });
        const linkParent = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-vcs-status-link-",
        });
        const linkDir = path.join(linkParent, "repo-link");
        yield* fileSystem.symlink(realDir, linkDir);
        const realPath = yield* fileSystem.realPath(realDir);

        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        yield* broadcaster.getStatus({ cwd: linkDir });
        yield* broadcaster.getStatus({ cwd: realDir });

        assert.deepStrictEqual(seenCwds, [realPath, realPath]);
        assert.equal(state.localStatusCalls, 1);
        assert.equal(state.remoteStatusCalls, 1);
      }).pipe(Effect.provide(layerTest));
    },
  );

  it.effect("publishes a checkout's branch before returning, ahead of the remote read", () => {
    const state: Parameters<typeof layerTestFor>[0] = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      yield* broadcaster.getStatus({ cwd: "/repo" });
      const subscribed = yield* Deferred.make<void>();
      const localPublished = yield* Deferred.make<VcsStatusLocalResult>();
      const remotePublished = yield* Deferred.make<VcsStatusRemoteResult | null>();
      yield* broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }).pipe(
        Stream.runForEach((event) => {
          if (event._tag === "snapshot") return Deferred.succeed(subscribed, undefined);
          if (event._tag === "localUpdated") return Deferred.succeed(localPublished, event.local);
          return event.remote === null
            ? Effect.void
            : Deferred.succeed(remotePublished, event.remote);
        }),
        Effect.forkScoped,
      );
      yield* Deferred.await(subscribed);

      const releaseRemote = yield* Deferred.make<void>();
      state.beforeRemoteStatus = Deferred.await(releaseRemote);
      state.currentLocalStatus = { ...baseLocalStatus, refName: "main" };
      state.currentRemoteStatus = remoteStatusWithPr;
      yield* broadcaster.refreshAfterCheckout("/repo");

      assert.equal((yield* Deferred.await(localPublished)).refName, "main");
      assert.isFalse(yield* Deferred.isDone(remotePublished));

      yield* Deferred.succeed(releaseRemote, undefined);
      assert.deepStrictEqual(yield* Deferred.await(remotePublished), remoteStatusWithPr);
      assert.equal((yield* broadcaster.getStatus({ cwd: "/repo" })).pr?.number, 2978);
    }).pipe(Effect.provide(layerTestFor(state)), Effect.scoped);
  });

  it.effect("a remote poll refreshes Changes totals when divergence counts stay the same", () => {
    const state: Parameters<typeof layerTestFor>[0] = {
      currentLocalStatus: {
        ...baseLocalStatus,
        branchChanges: { baseRef: "origin/main", insertions: 745, deletions: 24 },
      },
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      yield* broadcaster.getStatus({ cwd: "/repo" });
      const subscribed = yield* Deferred.make<void>();
      const polled = yield* Deferred.make<void>();
      yield* broadcaster.streamStatus({ cwd: "/repo" }).pipe(
        Stream.runForEach((event) => {
          if (event._tag === "snapshot") return Deferred.succeed(subscribed, undefined);
          if (event._tag === "remoteUpdated") return Deferred.succeed(polled, undefined);
          return Effect.void;
        }),
        Effect.forkScoped,
      );
      yield* Deferred.await(subscribed);
      state.currentLocalStatus = {
        ...baseLocalStatus,
        branchChanges: { baseRef: "origin/main", insertions: 107, deletions: 4 },
      };
      state.currentRemoteStatus = remoteStatusWithPr;
      yield* TestClock.adjust("30 seconds");
      yield* Deferred.await(polled);
      const status = yield* broadcaster.getStatus({ cwd: "/repo" });
      assert.deepStrictEqual(status.branchChanges, state.currentLocalStatus.branchChanges);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect("a remote poll that moves no ref does not re-read local status", () => {
    const state: Parameters<typeof layerTestFor>[0] = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      yield* broadcaster.getStatus({ cwd: "/repo" });
      const subscribed = yield* Deferred.make<void>();
      const remoteUpdates = yield* Queue.unbounded<void>();
      yield* broadcaster.streamStatus({ cwd: "/repo" }).pipe(
        Stream.runForEach((event) => {
          if (event._tag === "snapshot") return Deferred.succeed(subscribed, undefined);
          if (event._tag === "remoteUpdated") return Queue.offer(remoteUpdates, undefined);
          return Effect.void;
        }),
        Effect.forkScoped,
      );
      yield* Deferred.await(subscribed);
      state.currentRemoteStatus = remoteStatusWithPr;
      yield* TestClock.adjust("30 seconds");
      yield* Queue.take(remoteUpdates);
      const localCalls = state.localStatusCalls;
      const remoteCalls = state.remoteStatusCalls;

      state.currentRemoteStatus = baseRemoteStatus;
      yield* TestClock.adjust("30 seconds");
      yield* Queue.take(remoteUpdates);
      assert.equal(state.remoteStatusCalls, remoteCalls + 1);
      assert.equal(state.localStatusCalls, localCalls);

      state.refSnapshot = "fetched";
      state.currentRemoteStatus = remoteStatusWithPr;
      yield* TestClock.adjust("30 seconds");
      yield* Queue.take(remoteUpdates);
      assert.equal(state.localStatusCalls, localCalls + 1);
    }).pipe(Effect.provide(layerTestFor(state)), Effect.scoped);
  });

  it.effect("reads Changes totals only while a subscriber shows them", () => {
    const branchChanges = { baseRef: "origin/main", insertions: 3, deletions: 1 };
    const state: Parameters<typeof layerTestFor>[0] = {
      currentLocalStatus: { ...baseLocalStatus, branchChanges },
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
      localStatusBranchChanges: [],
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const paletteEvents = yield* Queue.unbounded<VcsStatusStreamEvent>();
      yield* broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }).pipe(
        Stream.runForEach((event) => Queue.offer(paletteEvents, event)),
        Effect.forkScoped,
      );
      const paletteSnapshot = yield* Queue.take(paletteEvents);
      assert.strictEqual(paletteSnapshot._tag, "snapshot");
      if (paletteSnapshot._tag === "snapshot") {
        assert.isUndefined(paletteSnapshot.local.branchChanges);
      }
      yield* broadcaster.refreshLocalStatus("/repo");
      assert.deepStrictEqual(state.localStatusBranchChanges, [false, false]);

      const headerScope = yield* Scope.make();
      const headerEvents = yield* Queue.unbounded<VcsStatusStreamEvent>();
      yield* broadcaster.streamStatus({ cwd: "/repo" }).pipe(
        Stream.runForEach((event) => Queue.offer(headerEvents, event)),
        Effect.forkIn(headerScope),
      );
      const headerSnapshot = yield* Queue.take(headerEvents);
      assert.strictEqual(headerSnapshot._tag, "snapshot");
      if (headerSnapshot._tag === "snapshot") {
        assert.deepStrictEqual(headerSnapshot.local.branchChanges, branchChanges);
      }
      const paletteUpdate = yield* Queue.take(paletteEvents);
      assert.strictEqual(paletteUpdate._tag, "localUpdated");
      if (paletteUpdate._tag === "localUpdated") {
        assert.deepStrictEqual(paletteUpdate.local.branchChanges, branchChanges);
      }
      // The header's first remote poll also rereads local status.
      while ((yield* Queue.take(headerEvents))._tag !== "remoteUpdated") {}
      const turnEnd = yield* broadcaster.refreshLocalStatus("/repo");
      assert.deepStrictEqual(turnEnd.branchChanges, branchChanges);

      yield* Scope.close(headerScope, Exit.void);
      yield* broadcaster.refreshLocalStatus("/repo");
      assert.deepStrictEqual(state.localStatusBranchChanges, [
        false,
        false,
        true,
        true,
        true,
        false,
      ]);
    }).pipe(Effect.provide(layerTestFor(state)), Effect.scoped);
  });

  it.effect("a light refresh that a header joins mid-read publishes Changes totals", () => {
    const branchChanges = { baseRef: "origin/main", insertions: 3, deletions: 1 };
    const state: Parameters<typeof layerTestFor>[0] = {
      currentLocalStatus: { ...baseLocalStatus, branchChanges },
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
      localStatusBranchChanges: [],
      fileSystem: FileSystem.makeNoop({ realPath: (cwd) => Effect.succeed(cwd) }),
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const subscribeHeader = Effect.fn("subscribeHeader")(function* (scope: Scope.Scope) {
        const events = yield* Queue.unbounded<VcsStatusStreamEvent>();
        yield* broadcaster.streamStatus({ cwd: "/repo" }).pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkIn(scope, { startImmediately: true }),
        );
        return events;
      });
      const firstHeader = yield* Scope.make();
      const firstEvents = yield* subscribeHeader(firstHeader);
      while ((yield* Queue.take(firstEvents))._tag !== "remoteUpdated") {}
      yield* Scope.close(firstHeader, Exit.void);

      const readStarted = yield* Deferred.make<void>();
      const finishRead = yield* Deferred.make<void>();
      state.beforeLocalStatus = Deferred.succeed(readStarted, undefined).pipe(
        Effect.andThen(Deferred.await(finishRead)),
      );
      const turnEnd = yield* broadcaster.refreshLocalStatus("/repo").pipe(Effect.forkScoped);
      yield* Deferred.await(readStarted);
      // Starting immediately registers the header's demand before it waits behind the read.
      const secondEvents = yield* subscribeHeader(yield* Scope.make());
      yield* Deferred.succeed(finishRead, undefined);
      const snapshot = yield* Queue.take(secondEvents);
      assert.strictEqual(snapshot._tag, "snapshot");
      if (snapshot._tag === "snapshot") {
        assert.deepStrictEqual(snapshot.local.branchChanges, branchChanges);
      }

      assert.deepStrictEqual((yield* Fiber.join(turnEnd)).branchChanges, branchChanges);
      assert.deepStrictEqual(state.localStatusBranchChanges?.slice(-2), [false, true]);
    }).pipe(Effect.provide(layerTestFor(state)), Effect.scoped);
  });

  it.effect("an explicit refresh reads local totals after the fetch", () => {
    return Effect.gen(function* () {
      const fetchStarted = yield* Deferred.make<void>();
      const finishFetch = yield* Deferred.make<void>();
      let local: VcsStatusLocalResult = {
        ...baseLocalStatus,
        branchChanges: { baseRef: "origin/main", insertions: 745, deletions: 24 },
      };
      let cachedLocal: VcsStatusLocalResult | undefined;
      let refSnapshot = "before";
      const readLocalStatus = () => Effect.sync(() => (cachedLocal ??= local));
      const layerTest = VcsStatusBroadcaster.layer.pipe(
        Layer.provideMerge(NodeServices.layer),
        Layer.provide(layerBackgroundPolicy(() => true)),
        Layer.provide(
          Layer.mock(GitWorkflowService.GitWorkflowService)({
            repositoryRoot: Effect.succeed,
            localStatus: readLocalStatus,
            invalidateStatus: () =>
              Effect.sync(() => {
                cachedLocal = undefined;
              }),
            invalidateLocalStatus: () =>
              Effect.sync(() => {
                cachedLocal = undefined;
              }),
            currentBranch: () => Effect.succeed(baseLocalStatus.refName),
            invalidateRemoteStatus: () => Effect.void,
            readLocalStatusRefSnapshot: () => Effect.sync(() => refSnapshot),
            readRefSnapshot: () => Effect.sync(() => refSnapshot),
            remoteStatus: () =>
              Deferred.succeed(fetchStarted, undefined).pipe(
                Effect.andThen(Deferred.await(finishFetch)),
                Effect.as(baseRemoteStatus),
              ),
          }),
        ),
      );
      yield* Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        const refresh = yield* broadcaster.refreshStatus("/repo").pipe(Effect.forkScoped);
        yield* Deferred.await(fetchStarted);
        // Another reader can refill the local cache while fetch is still running.
        yield* readLocalStatus();
        local = {
          ...baseLocalStatus,
          branchChanges: { baseRef: "origin/main", insertions: 0, deletions: 0 },
        };
        refSnapshot = "after";
        yield* Deferred.succeed(finishFetch, undefined);
        const status = yield* Fiber.join(refresh);
        assert.deepStrictEqual(status.branchChanges, local.branchChanges);
      }).pipe(Effect.provide(layerTest));
    });
  });

  it.effect("an explicit refresh re-reads local totals only after refs moved", () => {
    const totals = (insertions: number): VcsStatusLocalResult => ({
      ...baseLocalStatus,
      branchChanges: { baseRef: "origin/main", insertions, deletions: 0 },
    });
    const state: Parameters<typeof layerTestFor>[0] = {
      currentLocalStatus: totals(745),
      currentRemoteStatus: remoteStatusWithPr,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };
    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const subscribed = yield* Deferred.make<void>();
      const events = yield* broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }).pipe(
        Stream.tap((event) =>
          event._tag === "snapshot" ? Deferred.succeed(subscribed, undefined) : Effect.void,
        ),
        Stream.filter((event) => event._tag !== "snapshot"),
        Stream.take(4),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* Deferred.await(subscribed);

      state.localStatusCalls = 0;
      const unmoved = yield* broadcaster.refreshStatus("/repo");
      assert.equal(state.localStatusCalls, 1);
      assert.isString(unmoved.refsDigest);

      state.localStatusCalls = 0;
      state.beforeRemoteStatus = Effect.sync(() => {
        state.worktreeStamp = "feature in /linked";
      });
      const worktreeChanged = yield* broadcaster.refreshStatus("/repo");
      assert.equal(state.localStatusCalls, 1);
      assert.isString(worktreeChanged.refsDigest);
      assert.notEqual(worktreeChanged.refsDigest, unmoved.refsDigest);

      state.localStatusCalls = 0;
      state.beforeRemoteStatus = Effect.sync(() => {
        state.worktreeStamp = null;
      });
      const worktreesUnreadable = yield* broadcaster.refreshStatus("/repo");
      assert.equal(state.localStatusCalls, 1);
      assert.isUndefined(worktreesUnreadable.refsDigest);
      state.worktreeStamp = "feature in /linked";

      state.localStatusCalls = 0;
      state.currentRemoteStatus = baseRemoteStatus;
      state.beforeRemoteStatus = Effect.sync(() => {
        state.currentLocalStatus = totals(0);
        state.refSnapshot = "moved";
      });
      const moved = yield* broadcaster.refreshStatus("/repo");
      assert.equal(state.localStatusCalls, 2);
      assert.deepStrictEqual(moved.branchChanges, totals(0).branchChanges);
      assert.isString(moved.refsDigest);
      assert.notEqual(moved.refsDigest, unmoved.refsDigest);
      assert.deepStrictEqual(
        [...(yield* Fiber.join(events))].map((event) => event._tag),
        // The first refresh adds the totals this palette-style subscription skipped.
        ["localUpdated", "remoteUpdated", "remoteUpdated", "localUpdated"],
      );

      state.localStatusCalls = 0;
      state.refSnapshot = null;
      const unreadable = yield* broadcaster.refreshStatus("/repo");
      assert.equal(state.localStatusCalls, 2);
      assert.isUndefined(unreadable.refsDigest);
    }).pipe(Effect.provide(layerTestFor(state)), Effect.scoped);
  });

  it.effect("publishes local status while an earlier lookup holds the remote lock", () => {
    const state: Parameters<typeof layerTestFor>[0] = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      yield* broadcaster.getStatus({ cwd: "/repo" });
      const subscribed = yield* Deferred.make<void>();
      const published = yield* Deferred.make<VcsStatusLocalResult>();
      yield* broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }).pipe(
        Stream.runForEach((event) => {
          if (event._tag === "snapshot") return Deferred.succeed(subscribed, undefined);
          if (event._tag === "localUpdated") return Deferred.succeed(published, event.local);
          return Effect.void;
        }),
        Effect.forkScoped,
      );
      yield* Deferred.await(subscribed);
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      state.beforeRemoteStatus = Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
      );
      const earlier = yield* broadcaster.refreshPullRequestStatus("/repo").pipe(Effect.forkScoped);
      yield* Deferred.await(started);
      state.currentLocalStatus = { ...baseLocalStatus, hasWorkingTreeChanges: true };
      const completed = yield* Deferred.make<void>();
      const refresh = yield* broadcaster
        .refreshStatus("/repo")
        .pipe(Effect.ensuring(Deferred.succeed(completed, undefined)), Effect.forkScoped);

      assert.deepStrictEqual(yield* Deferred.await(published), state.currentLocalStatus);
      assert.isFalse(yield* Deferred.isDone(completed));
      assert.isFalse(yield* Deferred.isDone(release));
      state.currentRemoteStatus = remoteStatusWithPr;
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(earlier);
      const status = yield* Fiber.join(refresh);
      assert.isTrue(status.hasWorkingTreeChanges);
      assert.deepStrictEqual(status.pr, remoteStatusWithPr.pr);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect("publishes local changes before a remote error and propagates that error", () => {
    const remoteError = new GitManagerError({
      operation: "VcsStatusBroadcaster.remoteStatus",
      cwd: "/repo",
      detail: "The controlled remote lookup failed.",
    });
    const state: Parameters<typeof layerTestFor>[0] = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: remoteStatusWithPr,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      yield* broadcaster.getStatus({ cwd: "/repo" });
      const subscribed = yield* Deferred.make<void>();
      const published = yield* Deferred.make<VcsStatusLocalResult>();
      yield* broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }).pipe(
        Stream.runForEach((event) => {
          if (event._tag === "snapshot") return Deferred.succeed(subscribed, undefined);
          if (event._tag === "localUpdated") return Deferred.succeed(published, event.local);
          return Effect.void;
        }),
        Effect.forkScoped,
      );
      yield* Deferred.await(subscribed);
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const completed = yield* Deferred.make<void>();
      state.beforeRemoteStatus = Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
      );
      state.currentLocalStatus = { ...baseLocalStatus, hasWorkingTreeChanges: true };
      state.remoteStatusError = remoteError;
      const refresh = yield* broadcaster
        .refreshStatus("/repo")
        .pipe(
          Effect.result,
          Effect.ensuring(Deferred.succeed(completed, undefined)),
          Effect.forkScoped,
        );
      yield* Deferred.await(started);
      assert.isFalse(yield* Deferred.isDone(completed));
      const pending = Option.getOrThrow(
        yield* Stream.runHead(broadcaster.streamStatus({ cwd: "/repo", includeRemote: false })),
      );
      assert.equal(pending._tag, "snapshot");
      if (pending._tag === "snapshot") assert.isTrue(pending.local.hasWorkingTreeChanges);
      yield* Deferred.succeed(release, undefined);
      const result = yield* Fiber.join(refresh);
      assert.equal(result._tag, "Failure");
      if (result._tag === "Failure") assert.strictEqual(result.failure, remoteError);
      const cached = yield* broadcaster.getStatus({ cwd: "/repo" });
      assert.isTrue(cached.hasWorkingTreeChanges);
      assert.deepStrictEqual(cached.pr, remoteStatusWithPr.pr);
      assert.deepStrictEqual(yield* Deferred.await(published), state.currentLocalStatus);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect.each(["getStatus", "refreshStatus", "autoPull", "autoPullFailure"] as const)(
    "%s keeps response parts consistent when local state changes after the remote cache write",
    (operation) => {
      const state: Parameters<typeof layerTestFor>[0] = {
        currentLocalStatus: baseLocalStatus,
        currentRemoteStatus: { ...remoteStatusWithPr, aheadCount: 3, behindCount: 5 },
        localStatusCalls: 0,
        remoteStatusCalls: 0,
        localInvalidationCalls: 0,
        remoteInvalidationCalls: 0,
        fileSystem: FileSystem.makeNoop({ realPath: (cwd) => Effect.succeed(cwd) }),
      };
      const autoPull = operation === "autoPull" || operation === "autoPullFailure";
      if (autoPull) {
        state.currentLocalStatus = { ...baseLocalStatus, isDefaultRef: true };
        state.currentRemoteStatus = { ...remoteStatusWithPr, aheadCount: 0, behindCount: 5 };
        state.pullCurrentBranch = () =>
          operation === "autoPullFailure"
            ? Effect.fail(
                new GitCommandError({
                  operation: "test.pull",
                  command: "pull",
                  cwd: "/repo",
                  detail: "Pull failed.",
                }),
              )
            : Effect.succeed({
                status: "pulled",
                refName: "feature/status-broadcast",
                upstreamRef: "origin/main",
              });
      }
      const layerTest = layerTestFor(state).pipe(
        Layer.provide(
          Layer.succeed(VcsStatusBroadcaster.VcsAutoPullPolicy, {
            isEnabled: () => Effect.succeed(autoPull),
          }),
        ),
      );
      return Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        let switched = false;
        let remoteWritten = false;
        const writeCompleted = yield* Deferred.make<void>();
        const localRefresh = yield* Effect.gen(function* () {
          yield* Deferred.await(writeCompleted);
          state.currentLocalStatus = { ...baseLocalStatus, refName: "feature/next-status" };
          yield* broadcaster.refreshLocalStatus("/repo");
          switched = true;
        }).pipe(Effect.forkScoped);
        const scheduler = new Scheduler.MixedScheduler();
        const shouldYield = scheduler.shouldYield.bind(scheduler);
        scheduler.shouldYield = (fiber) => (remoteWritten && !switched) || shouldYield(fiber);
        const tracer = Tracer.make({
          span: (options) => {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (time, exit) => {
              end(time, exit);
              if (
                options.name !== "VcsStatusBroadcaster.updateCachedRemoteStatus" ||
                remoteWritten
              ) {
                return;
              }
              // Yield this reader after its write until the local refresh finishes.
              remoteWritten = true;
              Deferred.doneUnsafe(writeCompleted, Effect.void);
            };
            return span;
          },
        });
        const status = yield* (
          operation === "getStatus"
            ? broadcaster.getStatus({ cwd: "/repo" })
            : broadcaster.refreshStatus("/repo")
        ).pipe(Effect.withTracer(tracer), Effect.provideService(Scheduler.Scheduler, scheduler));
        yield* Fiber.join(localRefresh);
        assert.isTrue(switched);
        assert.equal(status.refName, "feature/next-status");
        assert.isNull(status.pr);
        assert.equal(status.aheadCount, 0);
        assert.equal(status.behindCount, 0);
      }).pipe(Effect.provide(layerTest));
    },
  );

  it.effect("recovers a discarded branch lookup on the next turn-end refresh", () => {
    const state: Parameters<typeof layerTestFor>[0] = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: { ...remoteStatusWithPr, aheadCount: 3, behindCount: 5 },
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      state.beforeRemoteStatus = Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
      );
      const lookup = yield* broadcaster.getStatus({ cwd: "/repo" }).pipe(Effect.forkScoped);
      yield* Deferred.await(started);
      state.currentLocalStatus = { ...baseLocalStatus, refName: "feature/next-status" };
      yield* Deferred.succeed(release, undefined);
      const discarded = yield* Fiber.join(lookup);
      assert.equal(discarded.refName, state.currentLocalStatus.refName);
      assert.isNull(discarded.pr);
      assert.equal(discarded.aheadCount, 0);
      assert.equal(discarded.behindCount, 0);
      const snapshot = Option.getOrThrow(
        yield* Stream.runHead(broadcaster.streamStatus({ cwd: "/repo", includeRemote: false })),
      );
      assert.equal(snapshot._tag, "snapshot");
      if (snapshot._tag === "snapshot") assert.isNull(snapshot.remote);

      state.beforeRemoteStatus = Effect.void;
      state.currentRemoteStatus = {
        ...baseRemoteStatus,
        aheadCount: 2,
        pr: { ...remoteStatusWithPr.pr!, number: 2979, headRef: "feature/next-status" },
      };
      state.backgroundWorkEnabled = false;
      const recovered = yield* broadcaster.refreshPullRequestStatus("/repo");
      assert.deepStrictEqual(recovered, state.currentRemoteStatus);
      const cached = yield* broadcaster.getStatus({ cwd: "/repo" });
      assert.equal(cached.refName, state.currentLocalStatus.refName);
      assert.deepStrictEqual(cached.pr, state.currentRemoteStatus.pr);
      assert.equal(cached.aheadCount, 2);
      assert.equal(state.remoteStatusCalls, 2);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect("a terminal checkout publishes the new branch without waiting for a poll", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const gitDir = yield* fs.makeTempDirectoryScoped({ prefix: "vcs-head-watch-" });
      const headPath = path.join(gitDir, "HEAD");
      yield* fs.writeFileString(headPath, "ref: refs/heads/main\n");
      const state = {
        currentLocalStatus: { ...baseLocalStatus, isDefaultRef: true, refName: "main" },
        currentRemoteStatus: remoteStatusWithPr as VcsStatusRemoteResult | null,
        localStatusCalls: 0,
        remoteStatusCalls: 0,
        localInvalidationCalls: 0,
        remoteInvalidationCalls: 0,
        remoteStatusRefreshUpstreamValues: [] as Array<boolean | undefined>,
        headPath,
      };

      yield* Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        yield* broadcaster.getStatus({ cwd: "/repo" });
        const clientStates: Array<VcsStatusResult> = [];
        const subscribed = yield* Deferred.make<void>();
        const checkedOut = yield* Deferred.make<void>();
        yield* Stream.runForEach(broadcaster.streamStatus({ cwd: "/repo" }), (event) =>
          Effect.gen(function* () {
            const next = applyGitStatusStreamEvent(clientStates.at(-1) ?? null, event);
            clientStates.push(next);
            yield* Deferred.succeed(subscribed, undefined);
            // The refresh ends with the new branch's remote, after its local update.
            if (event._tag === "remoteUpdated" && event.remote && next.refName === "repro") {
              yield* Deferred.succeed(checkedOut, undefined);
            }
          }),
        ).pipe(Effect.forkScoped);
        yield* Deferred.await(subscribed);

        // What `git switch -c repro` does to HEAD, with the test clock never advanced.
        state.currentLocalStatus = { ...baseLocalStatus, isDefaultRef: false, refName: "repro" };
        state.currentRemoteStatus = { ...baseRemoteStatus, hasUpstream: false };
        const lockPath = path.join(gitDir, "HEAD.lock");
        yield* fs.writeFileString(lockPath, "ref: refs/heads/repro\n");
        yield* fs.rename(lockPath, headPath);
        yield* Deferred.await(checkedOut);

        assert.deepStrictEqual(
          clientStates.filter((status) => status.refName === "repro").map((status) => status.pr),
          [null, null],
        );
        // A checkout must not trigger a network fetch.
        assert.deepStrictEqual(state.remoteStatusRefreshUpstreamValues.slice(1), [false]);
      }).pipe(Effect.provide(layerTestFor(state)), Effect.scoped);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("a terminal checkout updates branch-only subscribers without full status", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const checkout = yield* fs.makeTempDirectoryScoped({ prefix: "vcs-head-watch-" });
      const cwd = path.join(checkout, "nested");
      const gitDir = path.join(checkout, ".git");
      const headPath = path.join(gitDir, "HEAD");
      yield* fs.makeDirectory(cwd);
      yield* fs.makeDirectory(gitDir);
      yield* fs.writeFileString(headPath, "ref: refs/heads/main\n");
      let branchReads = 0;
      const state: Parameters<typeof layerTestFor>[0] = {
        currentLocalStatus: { ...baseLocalStatus, refName: "main" },
        currentRemoteStatus: null,
        localStatusCalls: 0,
        remoteStatusCalls: 0,
        localInvalidationCalls: 0,
        remoteInvalidationCalls: 0,
        headPath,
        branchRead: () =>
          Effect.sync(() => {
            branchReads++;
            return state.currentLocalStatus.refName;
          }),
      };

      yield* Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        const branches = yield* Stream.toPull(broadcaster.streamBranchStatus({ cwd }));
        assert.deepEqual(yield* branches, [{ refName: "main", isRepo: true }]);
        const beforePassive = branchReads;
        const passive = { cwd, passive: true };
        assert.equal((yield* broadcaster.refreshBranchStatus(passive)).refName, "main");
        assert.equal((yield* broadcaster.refreshBranchStatus(passive)).refName, "main");
        assert.equal(branchReads - beforePassive, 2);

        state.currentLocalStatus = { ...baseLocalStatus, refName: "repro" };
        const lockPath = path.join(gitDir, "HEAD.lock");
        yield* fs.writeFileString(lockPath, "ref: refs/heads/repro\n");
        yield* fs.rename(lockPath, headPath);

        assert.deepEqual(yield* branches, [{ refName: "repro", isRepo: true }]);
        assert.equal(state.localStatusCalls, 0);
      }).pipe(Effect.provide(layerTestFor(state)), Effect.scoped);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("a terminal checkout updates the branch before pending detailed status completes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "vcs-head-watch-" });
      const gitDir = path.join(cwd, ".git");
      const headPath = path.join(gitDir, "HEAD");
      yield* fs.makeDirectory(gitDir);
      yield* fs.writeFileString(headPath, "ref: refs/heads/main\n");
      const state: Parameters<typeof layerTestFor>[0] = {
        currentLocalStatus: { ...baseLocalStatus, refName: "main" },
        currentRemoteStatus: null,
        localStatusCalls: 0,
        remoteStatusCalls: 0,
        localInvalidationCalls: 0,
        remoteInvalidationCalls: 0,
        headPath,
      };

      yield* Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        const branches = yield* Stream.toPull(broadcaster.streamBranchStatus({ cwd }));
        yield* branches;
        const details = yield* Stream.toPull(
          broadcaster.streamStatus({ cwd, includeRemote: false }),
        );
        yield* details;

        const resume = yield* Deferred.make<void>();
        state.beforeLocalStatus = Deferred.await(resume);
        state.currentLocalStatus = { ...baseLocalStatus, refName: "repro" };
        const lockPath = path.join(gitDir, "HEAD.lock");
        yield* fs.writeFileString(lockPath, "ref: refs/heads/repro\n");
        yield* fs.rename(lockPath, headPath);

        assert.deepEqual(yield* branches, [
          { refName: "repro", isRepo: true, headWatchActive: true },
        ]);
        state.currentLocalStatus = { ...baseLocalStatus, refName: "second" };
        yield* fs.writeFileString(lockPath, "ref: refs/heads/second\n");
        yield* fs.rename(lockPath, headPath);
        assert.deepEqual(yield* branches, [
          { refName: "second", isRepo: true, headWatchActive: true },
        ]);
        yield* Deferred.succeed(resume, undefined);
      }).pipe(Effect.provide(layerTestFor(state)), Effect.scoped);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("a checkout read that fails while index.lock is held retries until it succeeds", () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<FileSystem.WatchEvent>();
      const headPath = "/repo/.git/HEAD";
      const failed = yield* Deferred.make<void>();
      const state: Parameters<typeof layerTestFor>[0] = {
        currentLocalStatus: { ...baseLocalStatus, isDefaultRef: true, refName: "main" },
        currentRemoteStatus: null,
        localStatusCalls: 0,
        remoteStatusCalls: 0,
        localInvalidationCalls: 0,
        remoteInvalidationCalls: 0,
        headPath,
        fileSystem: FileSystem.makeNoop({
          realPath: (target) => Effect.succeed(target),
          exists: () => Effect.succeed(true),
          watch: (_target, options) =>
            Stream.fromQueue(events).pipe(Stream.onStart(Effect.sync(() => options?.onReady?.()))),
        }),
        failLocalStatus: false,
        onLocalStatusFailure: Deferred.succeed(failed, undefined).pipe(Effect.asVoid),
      };

      yield* Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        const subscribed = yield* Deferred.make<void>();
        const checkedOut = yield* Deferred.make<void>();
        let clientState: VcsStatusResult | null = null;
        yield* Stream.runForEach(
          broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }),
          (event) =>
            Effect.gen(function* () {
              clientState = applyGitStatusStreamEvent(clientState, event);
              yield* Deferred.succeed(subscribed, undefined);
              if (clientState.refName === "repro") yield* Deferred.succeed(checkedOut, undefined);
            }),
        ).pipe(Effect.forkScoped);
        yield* Deferred.await(subscribed);

        // A terminal commit holds index.lock across the checkout, so the HEAD event's read fails.
        state.failLocalStatus = true;
        state.currentLocalStatus = { ...baseLocalStatus, isDefaultRef: false, refName: "repro" };
        yield* Queue.offer(events, { _tag: "Update", path: "HEAD" });
        yield* Deferred.await(failed);

        // Removing index.lock moves no HEAD, and no remote poll runs for this subscriber.
        state.failLocalStatus = false;
        // A subscriber joining before the retry must not get the cached pre-checkout branch.
        const joined = yield* broadcaster
          .streamStatus({ cwd: "/repo", includeRemote: false })
          .pipe(Stream.take(1), Stream.runCollect);
        assert.strictEqual(joined[0]?._tag === "snapshot" && joined[0].local.refName, "repro");
        const failedCalls = state.localStatusCalls;
        yield* TestClock.adjust(Duration.seconds(30));
        yield* Deferred.await(checkedOut);
        assert.strictEqual(state.localStatusCalls, failedCalls + 1);
      }).pipe(Effect.provide(layerTestFor(state)), Effect.scoped);
    }),
  );

  it.effect("a branch read that a checkout overtakes does not confirm the old branch", () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<FileSystem.WatchEvent>();
      const failures = yield* Queue.unbounded<void>();
      const readStarted = yield* Deferred.make<void>();
      const releaseRead = yield* Deferred.make<void>();
      let gateNextRead = false;
      const state: Parameters<typeof layerTestFor>[0] = {
        currentLocalStatus: { ...baseLocalStatus, isDefaultRef: true, refName: "main" },
        currentRemoteStatus: null,
        localStatusCalls: 0,
        remoteStatusCalls: 0,
        localInvalidationCalls: 0,
        remoteInvalidationCalls: 0,
        headPath: "/repo/.git/HEAD",
        fileSystem: FileSystem.makeNoop({
          realPath: (target) => Effect.succeed(target),
          exists: () => Effect.succeed(true),
          watch: (_target, options) =>
            Stream.fromQueue(events).pipe(Stream.onStart(Effect.sync(() => options?.onReady?.()))),
        }),
        failLocalStatus: false,
        onLocalStatusFailure: Queue.offer(failures, undefined).pipe(Effect.asVoid),
        branchRead: () => {
          const refName = state.currentLocalStatus.refName;
          if (!gateNextRead) return Effect.succeed(refName);
          gateNextRead = false;
          return Deferred.succeed(readStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseRead)),
            Effect.as(refName),
          );
        },
      };
      const snapshotBranch = (broadcaster: VcsStatusBroadcaster.VcsStatusBroadcaster["Service"]) =>
        broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }).pipe(
          Stream.take(1),
          Stream.runCollect,
          Effect.map(([event]) => (event?._tag === "snapshot" ? event.local.refName : null)),
        );

      yield* Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        const subscribed = yield* Deferred.make<void>();
        yield* Stream.runForEach(
          broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }),
          () => Deferred.succeed(subscribed, undefined),
        ).pipe(Effect.forkScoped);
        yield* Deferred.await(subscribed);
        const sawRepro = yield* Deferred.make<void>();
        yield* broadcaster.streamBranchChanges.pipe(
          Stream.runForEach((change) =>
            change.refName === "repro" ? Deferred.succeed(sawRepro, undefined) : Effect.void,
          ),
          Effect.forkScoped({ startImmediately: true }),
        );

        // index.lock is held, so every reconcile read fails and the cache keeps "main".
        state.failLocalStatus = true;
        yield* Queue.offer(events, { _tag: "Update", path: "HEAD" });
        yield* Queue.take(failures);

        // A joining subscriber's branch read starts on "main"; the checkout lands before it ends.
        gateNextRead = true;
        const overtaken = yield* snapshotBranch(broadcaster).pipe(Effect.forkScoped);
        yield* Deferred.await(readStarted);
        state.currentLocalStatus = { ...baseLocalStatus, isDefaultRef: false, refName: "repro" };
        yield* Queue.offer(events, { _tag: "Update", path: "HEAD" });
        yield* Deferred.await(sawRepro);
        yield* Deferred.succeed(releaseRead, undefined);
        yield* Fiber.join(overtaken);

        // The reconcile retry is still backing off, so only a fresh branch check finds "repro".
        state.failLocalStatus = false;
        assert.strictEqual(yield* snapshotBranch(broadcaster), "repro");
      }).pipe(Effect.provide(layerTestFor(state)), Effect.scoped);
    }),
  );

  it.effect("a HEAD change while a checkout publish backs off unconfirms the branch", () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<FileSystem.WatchEvent>();
      const pulls = yield* Queue.unbounded<void>();
      const failedRead = yield* Deferred.make<void>();
      let failBranchRead = false;
      const state: Parameters<typeof layerTestFor>[0] = {
        currentLocalStatus: { ...baseLocalStatus, isDefaultRef: true, refName: "main" },
        currentRemoteStatus: null,
        localStatusCalls: 0,
        remoteStatusCalls: 0,
        localInvalidationCalls: 0,
        remoteInvalidationCalls: 0,
        headPath: "/repo/.git/HEAD",
        fileSystem: FileSystem.makeNoop({
          realPath: (target) => Effect.succeed(target),
          exists: () => Effect.succeed(true),
          // One event per pull: the next pull starts only after the last event passed the
          // invalidation and reached the first buffer.
          watch: (_target, options) =>
            Stream.fromEffectRepeat(
              Queue.offer(pulls, undefined).pipe(Effect.andThen(Queue.take(events))),
            ).pipe(Stream.onStart(Effect.sync(() => options?.onReady?.()))),
        }),
        branchRead: () =>
          failBranchRead
            ? Deferred.succeed(failedRead, undefined).pipe(
                Effect.andThen(
                  Effect.fail(
                    new GitCommandError({
                      operation: "VcsStatusBroadcaster.test",
                      command: "git symbolic-ref",
                      cwd: "/repo",
                      detail: "HEAD is being rewritten",
                    }),
                  ),
                ),
              )
            : Effect.sync(() => state.currentLocalStatus.refName),
      };
      const snapshotBranch = (broadcaster: VcsStatusBroadcaster.VcsStatusBroadcaster["Service"]) =>
        broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }).pipe(
          Stream.take(1),
          Stream.runCollect,
          Effect.map(([event]) => (event?._tag === "snapshot" ? event.local.refName : null)),
        );
      const checkout = (refName: string) =>
        Effect.gen(function* () {
          state.currentLocalStatus = { ...baseLocalStatus, isDefaultRef: false, refName };
          yield* Queue.offer(events, { _tag: "Update", path: "HEAD" });
          yield* Queue.take(pulls);
        });

      yield* Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        const subscribed = yield* Deferred.make<void>();
        yield* Stream.runForEach(
          broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }),
          () => Deferred.succeed(subscribed, undefined),
        ).pipe(Effect.forkScoped);
        yield* Deferred.await(subscribed);
        yield* Queue.take(pulls);

        // The checkout's own HEAD read fails, so its publish backs off on the test clock.
        failBranchRead = true;
        yield* checkout("one");
        yield* Deferred.await(failedRead);
        failBranchRead = false;
        assert.strictEqual(yield* snapshotBranch(broadcaster), "one");

        // The next checkout waits behind that retry, yet a joining subscriber must not get "one".
        yield* checkout("two");
        assert.strictEqual(yield* snapshotBranch(broadcaster), "two");
      }).pipe(Effect.provide(layerTestFor(state)), Effect.scoped);
    }),
  );

  it.effect("subscribers share one HEAD watch and branch check until the last leaves", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const gitDir = yield* fs.makeTempDirectoryScoped({ prefix: "vcs-head-watch-" });
      const headPath = path.join(gitDir, "HEAD");
      yield* fs.writeFileString(headPath, "ref: refs/heads/main\n");
      let branchReads = 0;
      const state: Parameters<typeof layerTestFor>[0] = {
        currentLocalStatus: baseLocalStatus,
        currentRemoteStatus: baseRemoteStatus,
        localStatusCalls: 0,
        remoteStatusCalls: 0,
        localInvalidationCalls: 0,
        remoteInvalidationCalls: 0,
        headPath,
        headPathCalls: 0,
        branchRead: () =>
          Effect.sync(() => {
            branchReads += 1;
            return baseLocalStatus.refName;
          }),
      };

      yield* Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        const subscribe = Effect.gen(function* () {
          const received = yield* Deferred.make<void>();
          const fiber = yield* Stream.runForEach(
            broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }),
            () => Deferred.succeed(received, undefined),
          ).pipe(Effect.forkScoped);
          yield* Deferred.await(received);
          return fiber;
        });

        const first = yield* subscribe;
        const second = yield* subscribe;
        assert.strictEqual(state.headPathCalls, 1);
        // The live watch reports any checkout, so the cached branch needs no re-check.
        assert.strictEqual(branchReads, 0);

        yield* Fiber.interrupt(first);
        yield* Fiber.interrupt(second);
        yield* subscribe;
        yield* subscribe;
        assert.strictEqual(state.headPathCalls, 2);
        assert.strictEqual(branchReads, 1);
      }).pipe(Effect.provide(layerTestFor(state)), Effect.scoped);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("a HEAD watch that ended restarts for the next subscriber and keeps earlier ones", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const gitDir = yield* fs.makeTempDirectoryScoped({ prefix: "vcs-head-watch-" });
      const headPath = path.join(gitDir, "HEAD");
      yield* fs.writeFileString(headPath, "ref: refs/heads/main\n");
      const state: Parameters<typeof layerTestFor>[0] = {
        currentLocalStatus: { ...baseLocalStatus, isDefaultRef: true, refName: "main" },
        currentRemoteStatus: null,
        localStatusCalls: 0,
        remoteStatusCalls: 0,
        localInvalidationCalls: 0,
        remoteInvalidationCalls: 0,
        headPathCalls: 0,
      };

      yield* Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        const subscribe = Effect.gen(function* () {
          const subscribed = yield* Deferred.make<void>();
          const refs = new Map<string, Deferred.Deferred<void>>();
          const sawRef = (refName: string) => {
            const existing = refs.get(refName);
            if (existing) return existing;
            const created = Deferred.makeUnsafe<void>();
            refs.set(refName, created);
            return created;
          };
          let clientState: VcsStatusResult | null = null;
          const fiber = yield* Stream.runForEach(
            broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }),
            (event) =>
              Effect.gen(function* () {
                clientState = applyGitStatusStreamEvent(clientState, event);
                yield* Deferred.succeed(subscribed, undefined);
                yield* Deferred.succeed(sawRef(clientState.refName ?? ""), undefined);
              }),
          ).pipe(Effect.forkScoped);
          yield* Deferred.await(subscribed);
          return { fiber, sawRef };
        });
        const checkout = (refName: string) =>
          Effect.gen(function* () {
            state.currentLocalStatus = { ...baseLocalStatus, isDefaultRef: false, refName };
            const lockPath = path.join(gitDir, "HEAD.lock");
            yield* fs.writeFileString(lockPath, `ref: refs/heads/${refName}\n`);
            yield* fs.rename(lockPath, headPath);
          });

        // The repository has no HEAD yet, so the first watch ends at once.
        const first = yield* subscribe;
        state.headPath = headPath;
        const second = yield* subscribe;
        assert.strictEqual(state.headPathCalls, 2);

        yield* checkout("one");
        yield* Deferred.await(first.sawRef("one"));
        yield* Deferred.await(second.sawRef("one"));

        // The replacement belongs to both subscribers, so the second leaving keeps it.
        yield* Fiber.interrupt(second.fiber);
        yield* checkout("two");
        yield* Deferred.await(first.sawRef("two"));
      }).pipe(Effect.provide(layerTestFor(state)), Effect.scoped);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("a HEAD watch ends when its git directory is removed", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const marker = yield* fs.makeTempDirectoryScoped({ prefix: "vcs-watch-marker-" });
      const markerInfo = yield* fs.stat(marker);
      const emptyFileSystem = FileSystem.makeNoop({});
      const gitDir = "/repo/.git/worktrees/feature";
      const events = yield* Queue.unbounded<FileSystem.WatchEvent>();
      const closed = yield* Deferred.make<void>();
      let gitDirExists = true;
      const state: Parameters<typeof layerTestFor>[0] = {
        currentLocalStatus: { ...baseLocalStatus, refName: "main" },
        currentRemoteStatus: null,
        localStatusCalls: 0,
        remoteStatusCalls: 0,
        localInvalidationCalls: 0,
        remoteInvalidationCalls: 0,
        headPath: `${gitDir}/HEAD`,
        fileSystem: FileSystem.makeNoop({
          realPath: (target) => Effect.succeed(target),
          stat: (target) =>
            target === "/repo/.git" ? Effect.succeed(markerInfo) : emptyFileSystem.stat(target),
          exists: (target) => Effect.succeed(target !== gitDir || gitDirExists),
          watch: (_target, options) =>
            Stream.fromQueue(events).pipe(
              Stream.onStart(Effect.sync(() => options?.onReady?.())),
              Stream.ensuring(Deferred.succeed(closed, undefined)),
            ),
        }),
      };

      yield* Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        const branches = yield* Stream.toPull(broadcaster.streamBranchStatus({ cwd: "/repo" }));
        assert.deepEqual(yield* branches, [
          { refName: "main", isRepo: true, headWatchActive: true },
        ]);

        // Every checkout removes HEAD.lock, which leaves the watch running.
        state.currentLocalStatus = { ...baseLocalStatus, refName: "other" };
        yield* Queue.offer(events, { _tag: "Remove", path: "HEAD.lock" });
        yield* Queue.offer(events, { _tag: "Update", path: "HEAD" });
        assert.deepEqual(yield* branches, [
          { refName: "other", isRepo: true, headWatchActive: true },
        ]);

        // `git worktree remove` deletes the watched directory; Windows keeps reporting it.
        gitDirExists = false;
        yield* Queue.offer(events, { _tag: "Remove", path: gitDir });
        yield* Deferred.await(closed);
        assert.deepEqual(yield* branches, [{ refName: "other", isRepo: true }]);
      }).pipe(Effect.provide(layerTestFor(state)), Effect.scoped);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("releases remote demand while passive observers remain", () => {
    const state = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };
    let remoteInterruptedDeferred: Deferred.Deferred<void, never> | null = null;
    let remoteStartedDeferred: Deferred.Deferred<void, never> | null = null;
    const layerTest = VcsStatusBroadcaster.layer.pipe(
      Layer.provideMerge(NodeServices.layer),
      Layer.provide(layerBackgroundPolicy(() => true)),
      Layer.provide(
        Layer.mock(GitWorkflowService.GitWorkflowService)({
          repositoryRoot: Effect.succeed,
          localStatus: () =>
            Effect.sync(() => {
              state.localStatusCalls += 1;
              return state.currentLocalStatus;
            }),
          currentBranch: () => Effect.succeed(state.currentLocalStatus.refName),
          remoteStatus: () =>
            Effect.sync(() => {
              state.remoteStatusCalls += 1;
            }).pipe(
              Effect.andThen(
                remoteStartedDeferred
                  ? Deferred.succeed(remoteStartedDeferred, undefined).pipe(Effect.ignore)
                  : Effect.void,
              ),
              Effect.andThen(Effect.never as Effect.Effect<VcsStatusRemoteResult | null, never>),
              Effect.onInterrupt(() =>
                remoteInterruptedDeferred
                  ? Deferred.succeed(remoteInterruptedDeferred, undefined).pipe(Effect.ignore)
                  : Effect.void,
              ),
            ),
          invalidateLocalStatus: () =>
            Effect.sync(() => {
              state.localInvalidationCalls += 1;
            }),
          invalidateRemoteStatus: () =>
            Effect.sync(() => {
              state.remoteInvalidationCalls += 1;
            }),
        } satisfies Partial<GitWorkflowService.GitWorkflowService["Service"]>),
      ),
    );

    return Effect.gen(function* () {
      const remoteInterrupted = yield* Deferred.make<void>();
      const remoteStarted = yield* Deferred.make<void>();
      remoteInterruptedDeferred = remoteInterrupted;
      remoteStartedDeferred = remoteStarted;

      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const firstSnapshot = yield* Deferred.make<VcsStatusStreamEvent>();
      const secondSnapshot = yield* Deferred.make<VcsStatusStreamEvent>();
      const firstScope = yield* Scope.make();
      const secondScope = yield* Scope.make();
      const passiveSnapshot = yield* Deferred.make<VcsStatusStreamEvent>();
      yield* Stream.runForEach(
        broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }),
        (event) =>
          event._tag === "snapshot"
            ? Deferred.succeed(passiveSnapshot, event).pipe(Effect.ignore)
            : Effect.void,
      ).pipe(Effect.forkScoped);
      yield* Deferred.await(passiveSnapshot);
      assert.equal(state.remoteStatusCalls, 0);
      yield* Stream.runForEach(broadcaster.streamStatus({ cwd: "/repo" }), (event) =>
        event._tag === "snapshot"
          ? Deferred.succeed(firstSnapshot, event).pipe(Effect.ignore)
          : Effect.void,
      ).pipe(Effect.forkIn(firstScope));
      yield* Stream.runForEach(broadcaster.streamStatus({ cwd: "/repo" }), (event) =>
        event._tag === "snapshot"
          ? Deferred.succeed(secondSnapshot, event).pipe(Effect.ignore)
          : Effect.void,
      ).pipe(Effect.forkIn(secondScope));

      yield* Deferred.await(firstSnapshot);
      yield* Deferred.await(secondSnapshot);
      yield* Deferred.await(remoteStarted);

      assert.equal(state.remoteStatusCalls, 1);

      yield* Scope.close(firstScope, Exit.void);
      assert.isTrue(Option.isNone(yield* Deferred.poll(remoteInterrupted)));

      yield* Scope.close(secondScope, Exit.void).pipe(Effect.forkScoped);
      yield* Deferred.await(remoteInterrupted);
      assert.isTrue(Option.isSome(yield* Deferred.poll(remoteInterrupted)));
    }).pipe(Effect.provide(layerTest));
  });

  it.effect("refreshes requested during a refresh share one follow-up refresh", () => {
    const state: Parameters<typeof layerTestFor>[0] = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const fetchStarted = yield* Deferred.make<void>();
      const finishFetch = yield* Deferred.make<void>();
      state.beforeRemoteStatus = Deferred.succeed(fetchStarted, undefined).pipe(
        Effect.andThen(Deferred.await(finishFetch)),
      );
      const first = yield* broadcaster.refreshStatus("/repo").pipe(Effect.forkScoped);
      yield* Deferred.await(fetchStarted);
      // Every read after the first sees a PR, so a caller that reused the
      // first refresh would get a status from before its own request.
      state.beforeRemoteStatus = Effect.sync(() => {
        state.currentRemoteStatus = remoteStatusWithPr;
      });
      const later = yield* Effect.all(
        [broadcaster.refreshStatus("/repo"), broadcaster.refreshStatus("/repo")],
        { concurrency: "unbounded" },
      ).pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.succeed(finishFetch, undefined);

      assert.isNull((yield* Fiber.join(first)).pr);
      const [second, third] = yield* Fiber.join(later);
      assert.deepStrictEqual(second.pr, remoteStatusWithPr.pr);
      assert.deepStrictEqual(third.pr, remoteStatusWithPr.pr);
      assert.equal(state.remoteStatusCalls, 2);

      yield* broadcaster.refreshStatus("/repo");
      assert.equal(state.remoteStatusCalls, 3);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect.each(["same cohort", "newer request"] as const)(
    "shares the forced follow-up even if a repeated checkout lookup would stall (%s)",
    (arrival) =>
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const finishFirst = yield* Deferred.make<void>();
        const finishPath = yield* Deferred.make<void>();
        let pathReads = 0;
        const state: Parameters<typeof layerTestFor>[0] = {
          ...newState(),
          fileSystem: FileSystem.makeNoop({
            realPath: (cwd) =>
              Effect.suspend(() =>
                ++pathReads === 3
                  ? Deferred.await(finishPath).pipe(Effect.as(cwd))
                  : Effect.succeed(cwd),
              ),
          }),
          beforeRemoteStatus: Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Deferred.await(finishFirst)),
          ),
        };

        yield* Effect.gen(function* () {
          const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
          const first = yield* broadcaster.refreshStatus("/repo").pipe(Effect.forkScoped);
          yield* Deferred.await(entered);
          state.beforeRemoteStatus = Effect.sync(() => {
            state.currentRemoteStatus = remoteStatusWithPr;
          });
          const second = yield* broadcaster
            .refreshStatus("/repo")
            .pipe(Effect.forkScoped({ startImmediately: true }));
          const third = yield* broadcaster
            .refreshStatus("/repo")
            .pipe(Effect.forkScoped({ startImmediately: true }));
          yield* Deferred.succeed(finishFirst, undefined);

          assert.isNull((yield* Fiber.join(first)).pr);
          assert.deepEqual((yield* Fiber.join(second)).pr, remoteStatusWithPr.pr);
          assert.equal(state.remoteStatusCalls, 2);
          assert.isUndefined(third.pollUnsafe());
          const newerRequest = arrival === "newer request";
          if (newerRequest) {
            state.beforeRemoteStatus = Effect.void;
            state.currentRemoteStatus = { ...remoteStatusWithPr, aheadCount: 2 };
            assert.equal((yield* broadcaster.refreshStatus("/repo")).aheadCount, 2);
          }
          yield* Deferred.succeed(finishPath, undefined);
          const result = yield* Fiber.join(third);
          assert.deepEqual(result.pr, remoteStatusWithPr.pr);
          assert.equal(result.aheadCount, newerRequest ? 2 : 0);
          assert.equal(state.remoteStatusCalls, newerRequest ? 3 : 2);
          assert.equal(pathReads, newerRequest ? 4 : 3);
        }).pipe(Effect.provide(layerTestFor(state)));
      }),
  );

  it.effect("a failed refresh releases interrupted waiters and runs the shared follow-up", () => {
    const state: Parameters<typeof layerTestFor>[0] = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: remoteStatusWithPr,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      state.beforeRemoteStatus = Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
        Effect.andThen(
          Effect.fail(
            new GitManagerError({
              operation: "VcsStatusBroadcaster.test",
              cwd: "/repo",
              detail: "remote status failed",
            }),
          ),
        ),
      );
      const first = yield* broadcaster.refreshStatus("/repo").pipe(Effect.exit, Effect.forkScoped);
      yield* Deferred.await(started);
      const interrupted = yield* broadcaster
        .refreshStatus("/repo")
        .pipe(Effect.forkScoped({ startImmediately: true }));
      const remaining = yield* broadcaster
        .refreshStatus("/repo")
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Fiber.interrupt(interrupted);
      state.beforeRemoteStatus = Effect.void;
      yield* Deferred.succeed(release, undefined);
      assert.isTrue(Exit.isFailure(yield* Fiber.join(first)));
      assert.deepStrictEqual((yield* Fiber.join(remaining)).pr, remoteStatusWithPr.pr);
      assert.equal(state.remoteStatusCalls, 1);
      yield* broadcaster.refreshStatus("/repo");
      assert.equal(state.remoteStatusCalls, 2);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect.each(["unstarted current read", "queued successor"] as const)(
    "keeps passive auto Pull policy out of the %s",
    (position) =>
      Effect.gen(function* () {
        const repo = "/repo";
        const project = "/repo-alias";
        const pulls: string[] = [];
        const state: Parameters<typeof layerTestFor>[0] = {
          ...newState(),
          currentLocalStatus: { ...baseLocalStatus, refName: "main", isDefaultRef: true },
          currentRemoteStatus: { ...baseRemoteStatus, behindCount: 1 },
          fileSystem: FileSystem.makeNoop({
            realPath: (cwd) => Effect.succeed(cwd === project ? repo : cwd),
          }),
          pullCurrentBranch: (cwd) =>
            Effect.sync(() => {
              pulls.push(cwd);
              state.currentRemoteStatus = baseRemoteStatus;
              return { status: "pulled", refName: "main", upstreamRef: "origin/main" };
            }),
        };
        const layer = layerTestFor(state).pipe(
          Layer.provide(
            Layer.succeed(VcsStatusBroadcaster.VcsAutoPullPolicy, {
              isEnabled: (cwd) => Effect.succeed(cwd === project),
            }),
          ),
        );
        yield* Effect.gen(function* () {
          const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
          const readPassive = broadcaster.refreshStatus(project, { passive: true });
          const readForced = broadcaster.refreshStatus(repo);
          assert.equal((yield* readForced).behindCount, 1);
          assert.equal((yield* readPassive).behindCount, 1);
          assert.deepEqual(pulls, []);

          const previousReads = state.remoteStatusCalls;
          const merged = yield* position === "unstarted current read"
            ? Effect.gen(function* () {
                const held = new Scheduler.MixedScheduler("sync", () => () => {});
                const dispatcher = held.makeDispatcher();
                const passive = yield* readPassive.pipe(
                  Effect.provideService(Scheduler.Scheduler, {
                    executionMode: "sync",
                    shouldYield: () => false,
                    makeDispatcher: () => dispatcher,
                  }),
                  Effect.forkScoped({ startImmediately: true }),
                );
                const forced = yield* readForced.pipe(
                  Effect.forkScoped({ startImmediately: true }),
                );
                assert.equal(state.remoteStatusCalls, previousReads);
                dispatcher.flush();
                return [yield* Fiber.join(forced), yield* Fiber.join(passive)];
              })
            : Effect.gen(function* () {
                const entered = yield* Deferred.make<void>();
                const release = yield* Deferred.make<void>();
                state.beforeRemoteStatus = Deferred.succeed(entered, undefined).pipe(
                  Effect.andThen(Deferred.await(release)),
                );
                const active = yield* broadcaster
                  .refreshStatus(repo, { passive: true })
                  .pipe(Effect.forkScoped);
                yield* Deferred.await(entered);
                state.beforeRemoteStatus = Effect.void;
                const forced = yield* readForced.pipe(
                  Effect.forkScoped({ startImmediately: true }),
                );
                const passive = yield* readPassive.pipe(
                  Effect.forkScoped({ startImmediately: true }),
                );
                yield* Deferred.succeed(release, undefined);
                assert.equal((yield* Fiber.join(active)).behindCount, 1);
                return [yield* Fiber.join(forced), yield* Fiber.join(passive)];
              });

          assert.deepEqual(
            { pulls, behind: merged.map((status) => status.behindCount) },
            { pulls: [], behind: [1, 1] },
          );
          assert.equal(
            state.remoteStatusCalls - previousReads,
            position === "unstarted current read" ? 1 : 2,
          );
          const enabledForce = yield* broadcaster.refreshStatus(project);
          assert.equal(enabledForce.behindCount, 0);
          assert.deepEqual(pulls, [repo]);
        }).pipe(Effect.provide(layer));
      }),
  );
});

const newState = (): Parameters<typeof layerTestFor>[0] => ({
  fileSystem: FileSystem.makeNoop({ realPath: (cwd) => Effect.succeed(cwd) }),
  currentLocalStatus: baseLocalStatus,
  currentRemoteStatus: null,
  localStatusCalls: 0,
  remoteStatusCalls: 0,
  localInvalidationCalls: 0,
  remoteInvalidationCalls: 0,
});

it.live("refreshes a new nested Git repo while its parent's passive read is still pending", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const resolvedGit = yield* resolveSpawnCommand("git", []);
    const executable = resolvedGit.shell ? "git" : resolvedGit.command;
    const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "vcs-routing-" }));
    const outer = path.join(root, "outer");
    const nested = path.join(outer, "project");
    const bare = path.join(root, "origin.git");
    const seed = path.join(root, "seed");
    const git = (cwd: string, args: ReadonlyArray<string>) =>
      spawner
        .string(
          ChildProcess.make(executable, args, {
            cwd,
            windowsHide: true,
            env: {
              GIT_AUTHOR_NAME: "VCS Fixture",
              GIT_AUTHOR_EMAIL: "vcs-fixture@example.invalid",
              GIT_COMMITTER_NAME: "VCS Fixture",
              GIT_COMMITTER_EMAIL: "vcs-fixture@example.invalid",
              GIT_CONFIG_GLOBAL: path.join(root, "unused.gitconfig"),
              GIT_CONFIG_NOSYSTEM: "1",
              GIT_ALLOW_PROTOCOL: "file",
              GIT_OPTIONAL_LOCKS: "0",
              GIT_TERMINAL_PROMPT: "0",
            },
          }),
        )
        .pipe(
          Effect.map((stdout) => stdout.trim()),
          Effect.orDie,
        );
    yield* git(root, ["init", "-b", "outer-main", seed]);
    yield* git(seed, ["commit", "--allow-empty", "-m", "initial"]);
    yield* git(seed, ["commit", "--allow-empty", "-m", "advance upstream"]);
    yield* git(root, ["clone", "--bare", seed, bare]);
    yield* git(root, ["clone", "--branch", "outer-main", bare, outer]);
    yield* git(outer, ["reset", "--soft", "HEAD~1"]);
    yield* fs.makeDirectory(nested);
    yield* fs.writeFileString(path.join(outer, ".git", "info", "exclude"), "/project/\n");
    const originalHead = yield* git(outer, ["rev-parse", "HEAD"]);
    assert.equal(yield* git(outer, ["rev-list", "--count", "HEAD..@{upstream}"]), "1");

    const registry = yield* VcsDriverRegistry.make.pipe(
      Effect.provide(VcsProcess.layer),
      Effect.provideService(VcsProjectConfig.VcsProjectConfig, {
        resolveKind: () => Effect.succeed("git"),
      }),
    );
    const repositoryRoot = (cwd: string) =>
      registry.detect({ cwd }).pipe(
        Effect.map((handle) => handle?.repository.rootPath ?? null),
        Effect.orDie,
      );
    const parentRoot = yield* repositoryRoot(nested);
    assert.isNotNull(parentRoot);
    assert.equal(yield* fs.realPath(parentRoot!), outer);

    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const pulls: string[] = [];
    const readBranch = (cwd: string) => git(cwd, ["symbolic-ref", "--short", "HEAD"]);
    const { fileSystem: _fileSystem, ...state } = newState();
    const layer = layerTestFor({
      ...state,
      workflowOverrides: {
        repositoryRoot,
        currentBranch: readBranch,
        localStatus: ({ cwd }) =>
          Effect.gen(function* () {
            const refName = yield* readBranch(cwd);
            const changes = yield* git(cwd, ["status", "--porcelain"]);
            return {
              ...baseLocalStatus,
              hasPrimaryRemote: cwd === outer,
              refName,
              isDefaultRef: refName === "outer-main",
              hasWorkingTreeChanges: changes !== "",
            };
          }),
        remoteStatus: ({ cwd }) =>
          Effect.gen(function* () {
            if (cwd !== outer) return null;
            yield* Deferred.succeed(entered, undefined);
            yield* Deferred.await(release);
            const behind = yield* git(cwd, ["rev-list", "--count", "HEAD..@{upstream}"]);
            return { ...baseRemoteStatus, behindCount: Number(behind) };
          }),
        pullCurrentBranch: (cwd) =>
          Effect.gen(function* () {
            pulls.push(cwd);
            yield* git(cwd, ["pull", "--ff-only"]);
            return {
              status: "pulled",
              refName: yield* readBranch(cwd),
              upstreamRef: "origin/outer-main",
            };
          }),
      },
    }).pipe(
      Layer.provide(
        Layer.succeed(VcsStatusBroadcaster.VcsAutoPullPolicy, {
          isEnabled: (cwd) => Effect.succeed(cwd === nested),
        }),
      ),
    );

    yield* Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const parent = yield* broadcaster
        .refreshStatus(outer, { passive: true })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(entered);
      yield* git(nested, ["init", "-b", "inner-main"]);
      assert.equal(yield* git(outer, ["status", "--porcelain"]), "");
      const nestedRoot = yield* repositoryRoot(nested);
      assert.isNotNull(nestedRoot);
      assert.equal(yield* fs.realPath(nestedRoot!), nested);

      assert.equal((yield* broadcaster.refreshBranchStatus({ cwd: nested })).refName, "inner-main");
      assert.equal((yield* broadcaster.refreshStatus(nested)).refName, "inner-main");
      assert.isUndefined(parent.pollUnsafe());
      yield* Deferred.succeed(release, undefined);
      assert.equal((yield* Fiber.join(parent)).behindCount, 1);
      assert.equal(yield* git(outer, ["rev-parse", "HEAD"]), originalHead);
      assert.deepEqual(pulls, []);
    }).pipe(Effect.provide(layer), Effect.scoped);
  }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
);

it.live.each([
  "explicit",
  "full status",
  "local status",
  "passive first",
  "degraded replacement",
  "focus fallback",
  "ancestor focus fallback",
] as const)("updates the real HEAD watch when a nested repository appears (%s)", (mode) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "vcs-rebind-" }));
    const ancestorFallback = mode === "ancestor focus fallback";
    const focusFallback = mode === "focus fallback" || ancestorFallback;
    const checkout = path.join(root, "project");
    const nested = ancestorFallback ? path.join(checkout, "leaf") : checkout;
    const outerGitDir = path.join(root, ".git");
    const innerGitDir = path.join(checkout, ".git");
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    let branchReads = 0;
    let headPathReads = 0;
    const trackedSpawner = ChildProcessSpawner.make((command) =>
      Effect.sync(() => {
        if (ChildProcess.isStandardCommand(command)) {
          if (command.args[0] === "symbolic-ref") branchReads++;
          if (command.args.includes("--git-path")) headPathReads++;
        }
      }).pipe(Effect.andThen(spawner.spawn(command))),
    );
    const driver = yield* makeGitVcsDriverCore().pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, trackedSpawner),
      Effect.provide(ServerConfig.layerTest(root, { prefix: "vcs-rebind-server-" })),
    );
    const git = (cwd: string, args: ReadonlyArray<string>) =>
      driver.execute({ operation: "VcsStatusBroadcaster.rebindFixture", cwd, args });
    yield* git(root, ["init", "-b", "outer-main"]);
    const outerHead = path.join(outerGitDir, "HEAD");
    const originalOuterHead = yield* fs.readFileString(outerHead);
    yield* fs.makeDirectory(nested, { recursive: true });

    const registry = yield* VcsDriverRegistry.make.pipe(
      Effect.provide(VcsProcess.layer),
      Effect.provideService(VcsProjectConfig.VcsProjectConfig, {
        resolveKind: () => Effect.succeed("git"),
      }),
    );
    const workflow = yield* GitWorkflowService.make.pipe(
      Effect.provideService(VcsDriverRegistry.VcsDriverRegistry, registry),
      Effect.provideService(GitVcsDriver.GitVcsDriver, driver),
      Effect.provide(
        Layer.mock(GitManager.GitManager)({
          localStatus: ({ cwd }) =>
            driver.statusDetailsLocal(cwd, { includeBranchChanges: false }).pipe(
              Effect.map((details) => ({
                ...baseLocalStatus,
                isRepo: details.isRepo,
                refName: details.branch,
                hasWorkingTreeChanges: details.hasWorkingTreeChanges,
                workingTree: details.workingTree,
              })),
            ),
          remoteStatus: () => Effect.succeed(null),
          invalidateLocalStatus: () => Effect.void,
          invalidateRemoteStatus: () => Effect.void,
          invalidateStatus: () => Effect.void,
        }),
      ),
    );
    const started: string[] = [];
    const stopped: string[] = [];
    const watchingFileSystem = FileSystem.make({
      ...fs,
      watch: (directory, options) =>
        Stream.suspend(() => {
          const canonical = path.normalize(directory);
          started.push(canonical);
          const watch =
            mode === "degraded replacement" && canonical === innerGitDir
              ? Stream.empty
              : fs.watch(directory, options);
          return watch.pipe(Stream.ensuring(Effect.sync(() => void stopped.push(canonical))));
        }),
    });
    const layer = VcsStatusBroadcaster.layer.pipe(
      Layer.provide(Layer.succeed(FileSystem.FileSystem, watchingFileSystem)),
      Layer.provide(Layer.succeed(Path.Path, path)),
      Layer.provide(Layer.succeed(GitWorkflowService.GitWorkflowService, workflow)),
      Layer.provide(layerBackgroundPolicy(() => true)),
    );
    yield* Effect.gen(function* () {
      const updates = yield* Queue.unbounded<VcsBranchStatus>();
      const findBranch = (refName: string) =>
        Stream.fromQueue(updates).pipe(
          Stream.filter((status) => status.refName === refName),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      yield* broadcaster.streamBranchStatus({ cwd: nested }).pipe(
        Stream.runForEach((status) => Queue.offer(updates, status)),
        Effect.forkScoped,
      );
      const initialBranch = yield* findBranch("outer-main");
      assert.deepEqual(started, [outerGitDir]);

      yield* git(checkout, ["init", "-b", "inner-main"]);
      yield* git(checkout, [
        "-c",
        "user.email=t@t",
        "-c",
        "user.name=Fixture",
        "commit",
        "--allow-empty",
        "-m",
        "initial",
      ]);
      yield* git(
        checkout,
        focusFallback ? ["switch", "-c", "inner-topic"] : ["branch", "inner-topic"],
      );
      const newRoot = yield* workflow.repositoryRoot(nested);
      assert.isNotNull(newRoot);
      assert.equal(yield* fs.realPath(newRoot!), checkout);
      assert.equal(yield* fs.readFileString(outerHead), originalOuterHead);
      assert.deepEqual(started, [outerGitDir]);
      assert.isNotTrue(
        initialBranch.headWatchActive,
        "an ancestor watch must leave focus fallback enabled",
      );

      const firstRef = focusFallback ? "inner-topic" : "inner-main";
      const nextRef = focusFallback ? "inner-followup" : "inner-topic";
      const refreshed =
        mode === "full status"
          ? yield* broadcaster.refreshStatus(nested)
          : mode === "local status"
            ? yield* broadcaster.refreshLocalStatus(nested)
            : yield* broadcaster.refreshBranchStatus({
                cwd: nested,
                passive: mode === "passive first" || focusFallback,
              });
      assert.equal(refreshed.refName, firstRef);
      assert.deepEqual(started, [outerGitDir, innerGitDir]);
      assert.include(stopped, outerGitDir);
      const liveWatch = mode !== "degraded replacement";
      const healthy = liveWatch && !ancestorFallback;
      assert.equal((yield* findBranch(firstRef)).headWatchActive === true, healthy);

      yield* git(checkout, focusFallback ? ["switch", "-c", nextRef] : ["switch", nextRef]);
      if (liveWatch) {
        assert.equal((yield* findBranch(nextRef)).headWatchActive === true, healthy);
      }
      const readsBeforePassive = branchReads;
      const passive = { cwd: nested, passive: true };
      assert.equal((yield* broadcaster.refreshBranchStatus(passive)).refName, nextRef);
      if (!liveWatch) {
        assert.isNotTrue((yield* findBranch(nextRef)).headWatchActive);
      }
      if (!healthy) assert.isAbove(branchReads, readsBeforePassive);
      const recentBranchReads = branchReads;
      const recentHeadPathReads = headPathReads;
      assert.equal((yield* broadcaster.refreshBranchStatus(passive)).refName, nextRef);
      if (healthy) {
        assert.equal(branchReads, recentBranchReads);
        assert.equal(headPathReads, recentHeadPathReads);
      } else {
        assert.isAbove(branchReads, recentBranchReads);
      }
      assert.equal(yield* fs.readFileString(outerHead), originalOuterHead);
    }).pipe(Effect.provide(layer), Effect.scoped);
  }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
);

it.live.each(["removed", "recreated"] as const)(
  "updates the original branch subscription when a linked worktree moves (%s)",
  (topology) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const fixture = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "vcs-worktree-move-" }),
      );
      const root = path.join(fixture, "repo");
      const linked = path.join(fixture, "linked");
      const moved = path.join(fixture, "moved");
      yield* fs.makeDirectory(root);
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      let gitProcesses = 0;
      const trackedSpawner = ChildProcessSpawner.make((command) =>
        Effect.sync(() => void gitProcesses++).pipe(Effect.andThen(spawner.spawn(command))),
      );
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, trackedSpawner),
        Effect.provide(ServerConfig.layerTest(fixture, { prefix: "vcs-worktree-move-server-" })),
      );
      const git = (args: ReadonlyArray<string>, cwd = root) =>
        driver.execute({ operation: "VcsStatusBroadcaster.worktreeMoveFixture", cwd, args });
      yield* git(["init", "-b", "main"]);
      yield* git([
        "-c",
        "user.email=t@t",
        "-c",
        "user.name=Fixture",
        "commit",
        "--allow-empty",
        "-m",
        "initial",
      ]);
      yield* git(["worktree", "add", "-b", "linked-main", "--", linked]);

      const registry = yield* VcsDriverRegistry.make.pipe(
        Effect.provide(VcsProcess.layer),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, trackedSpawner),
        Effect.provideService(VcsProjectConfig.VcsProjectConfig, {
          resolveKind: () => Effect.succeed("git"),
        }),
      );
      const workflow = yield* GitWorkflowService.make.pipe(
        Effect.provideService(VcsDriverRegistry.VcsDriverRegistry, registry),
        Effect.provideService(GitVcsDriver.GitVcsDriver, driver),
        Effect.provide(
          Layer.mock(GitManager.GitManager)({
            invalidateLocalStatus: () => Effect.void,
            invalidateStatus: () => Effect.void,
          }),
        ),
      );
      const headPath = yield* workflow.headPath(linked);
      assert.isNotNull(headPath);
      const adminDirectory = yield* fs.realPath(path.dirname(headPath!));
      const adminHead = path.join(adminDirectory, "HEAD");
      const adminGitdir = path.join(adminDirectory, "gitdir");
      const originalHead = yield* fs.readFileString(adminHead);
      assert.equal(
        path.normalize((yield* fs.readFileString(adminGitdir)).trim()),
        path.join(linked, ".git"),
      );
      const gitdirEvent = yield* Deferred.make<void>();
      const allowRebind = yield* Deferred.make<void>();
      const watchStopped = yield* Deferred.make<void>();
      const watchedDirectories: string[] = [];
      const watchingFileSystem = FileSystem.make({
        ...fs,
        watch: (directory, options) =>
          Stream.suspend(() => {
            watchedDirectories.push(directory);
            return fs.watch(directory, options).pipe(
              Stream.tap((event) =>
                directory === adminDirectory && path.basename(event.path) === "gitdir"
                  ? Deferred.succeed(gitdirEvent, undefined).pipe(
                      Effect.andThen(
                        topology === "recreated" ? Deferred.await(allowRebind) : Effect.void,
                      ),
                    )
                  : Effect.void,
              ),
              Stream.ensuring(
                directory === adminDirectory
                  ? Deferred.succeed(watchStopped, undefined)
                  : Effect.void,
              ),
            );
          }),
      });
      const layer = VcsStatusBroadcaster.layer.pipe(
        Layer.provide(Layer.succeed(FileSystem.FileSystem, watchingFileSystem)),
        Layer.provide(Layer.succeed(Path.Path, path)),
        Layer.provide(Layer.succeed(GitWorkflowService.GitWorkflowService, workflow)),
        Layer.provide(layerBackgroundPolicy(() => true)),
      );

      yield* Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        const updates = yield* Queue.unbounded<VcsBranchStatus>();
        yield* broadcaster.streamBranchStatus({ cwd: linked }).pipe(
          Stream.runForEach((status) => Queue.offer(updates, status)),
          Effect.forkScoped,
        );
        assert.deepEqual(yield* Queue.take(updates), {
          refName: "linked-main",
          isRepo: true,
          headWatchActive: true,
        });
        assert.deepEqual(watchedDirectories, [adminDirectory]);
        const beforePassive = gitProcesses;
        for (let read = 0; read < 3; read++) {
          assert.equal(
            (yield* broadcaster.refreshBranchStatus({ cwd: linked, passive: true })).refName,
            "linked-main",
          );
        }
        assert.equal(gitProcesses, beforePassive);
        assert.deepEqual(watchedDirectories, [adminDirectory]);

        assert.equal(path.dirname(yield* fs.realPath(linked)), fixture);
        assert.equal(path.dirname(path.resolve(moved)), fixture);
        assert.isFalse(yield* fs.exists(moved));
        yield* git(["worktree", "move", "--", linked, moved]);
        yield* Deferred.await(gitdirEvent);
        assert.isFalse(yield* fs.exists(linked));
        assert.isNull(yield* workflow.repositoryRoot(linked));
        assert.equal(yield* fs.readFileString(adminHead), originalHead);
        assert.equal(
          path.normalize((yield* fs.readFileString(adminGitdir)).trim()),
          path.join(moved, ".git"),
        );

        const recreated = topology === "recreated";
        if (recreated) {
          yield* fs.makeDirectory(linked);
          yield* git(["init", "-b", "rebuilt-main"], linked);
        }
        yield* Deferred.succeed(allowRebind, undefined);
        const update = yield* Stream.fromQueue(updates).pipe(
          Stream.filter((status) => status.refName === (recreated ? "rebuilt-main" : null)),
          Stream.runHead,
          Effect.onInterrupt(() =>
            Effect.logWarning(
              "Native gitdir event arrived, but the original worktree subscription did not update",
            ),
          ),
        );
        assert.deepEqual(
          update,
          Option.some(
            recreated
              ? { refName: "rebuilt-main", isRepo: true, headWatchActive: true }
              : { refName: null, isRepo: false },
          ),
        );
        assert.isTrue(yield* Deferred.isDone(watchStopped));
        assert.deepEqual(
          watchedDirectories,
          recreated ? [adminDirectory, path.join(linked, ".git")] : [adminDirectory],
        );
      }).pipe(Effect.provide(layer), Effect.scoped);
    }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("does not rebind a stable linked worktree's HEAD watch", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const fixture = yield* fs.makeTempDirectoryScoped({ prefix: "vcs-stable-gitfile-" });
    const cwd = path.join(fixture, "worktree");
    const gitDir = path.join(fixture, "admin");
    const headPath = path.join(gitDir, "HEAD");
    yield* fs.makeDirectory(cwd);
    yield* fs.makeDirectory(gitDir);
    yield* fs.writeFileString(path.join(cwd, ".git"), `gitdir: ${gitDir}\n`);
    yield* fs.writeFileString(headPath, "ref: refs/heads/topic\n");
    const { fileSystem: _fileSystem, ...defaults } = newState();
    let branchReads = 0;
    const state = {
      ...defaults,
      currentLocalStatus: { ...baseLocalStatus, refName: "topic" },
      headPath,
      headPathCalls: 0,
      branchRead: () =>
        Effect.sync(() => {
          branchReads++;
          return "topic";
        }),
    };
    yield* Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const branch = yield* Stream.toPull(broadcaster.streamBranchStatus({ cwd }));
      assert.isTrue((yield* branch)[0]?.headWatchActive);
      const passive = { cwd, passive: true };
      assert.equal((yield* broadcaster.refreshBranchStatus(passive)).refName, "topic");
      assert.equal(branchReads, 1);
      yield* TestClock.adjust("6 seconds");
      assert.equal((yield* broadcaster.refreshBranchStatus(passive)).refName, "topic");
      assert.equal(branchReads, 2);
      assert.equal((yield* broadcaster.refreshBranchStatus({ cwd })).refName, "topic");
      assert.equal(state.headPathCalls, 1);
    }).pipe(Effect.provide(layerTestFor(state)));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each(["\\\\fileserver\\share\\repo", "\\\\wsl.localhost\\Ubuntu\\repo"])(
  "keeps passive branch reads live on an unwatchable checkout %s",
  (cwd) => {
    let reads = 0;
    let refName = "main";
    const state = {
      ...newState(),
      headPath: `${cwd}\\.git\\HEAD`,
      headPathCalls: 0,
      branchRead: () =>
        Effect.sync(() => {
          reads++;
          return refName;
        }),
    };
    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const branch = yield* Stream.toPull(broadcaster.streamBranchStatus({ cwd }));
      assert.deepEqual(yield* branch, [{ refName: "main", isRepo: true }]);
      assert.equal(state.headPathCalls, 0);
      const passive = { cwd, passive: true };
      refName = "next";
      assert.equal((yield* broadcaster.refreshBranchStatus(passive)).refName, "next");
      refName = "latest";
      assert.equal((yield* broadcaster.refreshBranchStatus(passive)).refName, "latest");
      assert.equal(reads, 3);
    }).pipe(Effect.provide(layerTestFor(state)));
  },
);

it.effect("keeps distinct project directories separate even when Git finds the same root", () =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const reads: string[] = [];
    let rootLookups = 0;
    const state = {
      ...newState(),
      repositoryRoot: () => {
        rootLookups++;
        return "/repo";
      },
      branchRead: (cwd: string) =>
        Effect.gen(function* () {
          reads.push(cwd);
          if (reads.length === 1) {
            yield* Deferred.succeed(entered, undefined);
            yield* Deferred.await(release);
          }
          return "main";
        }),
    };
    yield* Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const active = yield* broadcaster
        .refreshBranchStatus({ cwd: "/repo", passive: true })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(entered);
      const nested = yield* broadcaster
        .refreshBranchStatus({ cwd: "/repo/project" })
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(active);
      yield* Fiber.join(nested);
      assert.deepEqual(reads, ["/repo", "/repo/project"]);
      assert.equal(rootLookups, 0);
    }).pipe(Effect.provide(layerTestFor(state)));
  }),
);

it.effect(
  "joins concurrent passive reads for the same directory and queues a forced successor",
  () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      let branchReads = 0;
      const state = {
        ...newState(),
        fileSystem: FileSystem.makeNoop({
          realPath: (cwd) => Effect.succeed(cwd === "/repo-alias" ? "/repo" : cwd),
        }),
        branchRead: () =>
          Effect.suspend(() =>
            ++branchReads === 1
              ? Deferred.succeed(entered, undefined).pipe(
                  Effect.andThen(Deferred.await(finish)),
                  Effect.as("old"),
                )
              : Effect.succeed("new"),
          ),
      };
      yield* Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        const first = yield* broadcaster
          .refreshBranchStatus({ cwd: "/repo", passive: true })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(entered);
        const alias = yield* broadcaster
          .refreshBranchStatus({ cwd: "/repo-alias", passive: true })
          .pipe(Effect.forkScoped({ startImmediately: true }));
        const forced = yield* broadcaster
          .refreshBranchStatus({ cwd: "/repo" })
          .pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Deferred.succeed(finish, undefined);
        assert.equal((yield* Fiber.join(first)).refName, "old");
        assert.equal((yield* Fiber.join(alias)).refName, "old");
        assert.equal((yield* Fiber.join(forced)).refName, "new");
        assert.equal(branchReads, 2);
        state.currentLocalStatus = { ...baseLocalStatus, refName: "new" };

        const remoteEntered = yield* Deferred.make<void>();
        const remoteFinish = yield* Deferred.make<void>();
        state.beforeRemoteStatus = Deferred.succeed(remoteEntered, undefined).pipe(
          Effect.andThen(Deferred.await(remoteFinish)),
        );
        state.remoteStatusRefreshUpstreamValues = [];
        const active = yield* broadcaster
          .refreshStatus("/repo", { passive: true })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(remoteEntered);
        const sameCheckout = yield* broadcaster
          .refreshStatus("/repo-alias", { passive: true })
          .pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Deferred.succeed(remoteFinish, undefined);
        assert.deepEqual(yield* Fiber.join(active), yield* Fiber.join(sameCheckout));
        assert.equal(state.remoteStatusCalls, 1);
        assert.deepEqual(state.remoteStatusRefreshUpstreamValues, [false]);
        state.currentRemoteStatus = { ...baseRemoteStatus, aheadCount: 3 };
        assert.equal((yield* broadcaster.refreshStatus("/repo")).aheadCount, 3);
        assert.deepEqual(state.remoteStatusRefreshUpstreamValues, [false, true]);
      }).pipe(Effect.provide(layerTestFor(state)), Effect.scoped);
    }),
);

it.effect("interrupts active, queued, and late refreshes when the broadcaster scope closes", () =>
  Effect.gen(function* () {
    const serviceScope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
      Scope.close(scope, Exit.void),
    );
    const entered = yield* Deferred.make<void>();
    let branchReads = 0;
    let unresolvedReads = 0;
    const state = {
      ...newState(),
      fileSystem: FileSystem.makeNoop({
        realPath: (cwd) =>
          Effect.suspend(() => {
            if (cwd !== "/resolving") {
              return Effect.succeed(cwd === "/repo-alias" ? "/repo" : cwd);
            }
            unresolvedReads++;
            return Effect.never;
          }),
      }),
      branchRead: () =>
        Effect.sync(() => branchReads++).pipe(
          Effect.andThen(Deferred.succeed(entered, undefined)),
          Effect.andThen(Effect.never),
        ),
    };
    const services = yield* Layer.buildWithScope(layerTestFor(state), serviceScope);
    const broadcaster = Context.get(services, VcsStatusBroadcaster.VcsStatusBroadcaster);
    const active = yield* broadcaster
      .refreshBranchStatus({ cwd: "/repo", passive: true })
      .pipe(Effect.forkScoped);
    yield* Deferred.await(entered);
    const passive = yield* broadcaster
      .refreshBranchStatus({ cwd: "/repo-alias", passive: true })
      .pipe(Effect.forkScoped({ startImmediately: true }));
    const forced = yield* broadcaster
      .refreshBranchStatus({ cwd: "/repo" })
      .pipe(Effect.forkScoped({ startImmediately: true }));
    const queuedAlias = yield* broadcaster
      .refreshBranchStatus({ cwd: "/repo-alias" })
      .pipe(Effect.forkScoped({ startImmediately: true }));
    const unresolved = yield* Effect.forEach([true, true, false, false], (passive) =>
      broadcaster
        .refreshBranchStatus({ cwd: "/resolving", passive })
        .pipe(Effect.forkScoped({ startImmediately: true })),
    );

    yield* Scope.close(serviceScope, Exit.void);
    const late = yield* broadcaster
      .refreshBranchStatus({ cwd: "/repo" })
      .pipe(Effect.forkScoped({ startImmediately: true }));
    yield* Effect.yieldNow;

    const lookups = unresolved.map(
      (fiber, index) => [`unresolved lookup ${index + 1}`, fiber] as const,
    );
    for (const [label, fiber] of [
      ...Object.entries({ active, passive, forced, queuedAlias, late }),
      ...lookups,
    ]) {
      const exit = fiber.pollUnsafe();
      assert.isTrue(
        exit !== undefined && Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause),
        `${label} refresh must end with interruption`,
      );
    }
    assert.equal(branchReads, 1);
    assert.equal(unresolvedReads, 3);
  }),
);

it.effect("does not resolve checkout paths for refreshes requested after scope closure", () =>
  Effect.gen(function* () {
    const serviceScope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
      Scope.close(scope, Exit.void),
    );
    let pathReads = 0;
    let rootReads = 0;
    const state = {
      ...newState(),
      repositoryRoot: (cwd: string) => {
        rootReads++;
        return cwd;
      },
      fileSystem: FileSystem.makeNoop({
        realPath: () =>
          Effect.suspend(() => {
            pathReads++;
            return Effect.never;
          }),
      }),
    };
    const services = yield* Layer.buildWithScope(layerTestFor(state), serviceScope);
    const broadcaster = Context.get(services, VcsStatusBroadcaster.VcsStatusBroadcaster);
    yield* Scope.close(serviceScope, Exit.void);

    const requests = {
      branch: broadcaster.refreshBranchStatus({ cwd: "/repo" }).pipe(Effect.asVoid),
      full: broadcaster.refreshStatus("/repo").pipe(Effect.asVoid),
      localOnly: broadcaster.refreshStatus("/repo", { localOnly: true }).pipe(Effect.asVoid),
      local: broadcaster.refreshLocalStatus("/repo").pipe(Effect.asVoid),
      checkout: broadcaster.refreshAfterCheckout("/repo").pipe(Effect.asVoid),
      pullRequest: broadcaster.refreshPullRequestStatus("/repo").pipe(Effect.asVoid),
    };
    const fibers = yield* Effect.forEach(Object.entries(requests), ([label, request]) =>
      Effect.forkScoped(request, { startImmediately: true }).pipe(
        Effect.map((fiber) => [label, fiber] as const),
      ),
    );
    yield* Effect.yieldNow;

    assert.equal(pathReads, 0);
    assert.equal(rootReads, 0);
    for (const [label, fiber] of fibers) {
      const exit = fiber.pollUnsafe();
      assert.isTrue(
        exit !== undefined && Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause),
        `${label} refresh must interrupt without path I/O`,
      );
    }
  }),
);

it.effect("bounds real Git branch processes on focus across fourteen watched repositories", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const parent = yield* fs.makeTempDirectoryScoped({ prefix: "vcs-focus-" });
    let gitProcesses = 0;
    const git = (cwd: string, args: ReadonlyArray<string>) =>
      Effect.suspend(() => {
        gitProcesses++;
        return spawner.string(ChildProcess.make("git", args, { cwd })).pipe(Effect.orDie);
      });
    const cwds = yield* Effect.forEach(
      Array.from({ length: 14 }, (_, index) => path.join(parent, `repo-${index}`)),
      (cwd) =>
        fs
          .makeDirectory(cwd)
          .pipe(Effect.andThen(git(cwd, ["init", "-b", "main"])), Effect.as(cwd)),
      { concurrency: 4 },
    );
    const { fileSystem: _fileSystem, ...stateDefaults } = newState();
    const state = {
      ...stateDefaults,
      branchRead: (cwd: string) =>
        git(cwd, ["symbolic-ref", "--short", "HEAD"]).pipe(Effect.map((stdout) => stdout.trim())),
      workflowOverrides: {
        headPath: (cwd: string) =>
          git(cwd, ["rev-parse", "--path-format=absolute", "--git-path", "HEAD"]).pipe(
            Effect.map((stdout) => stdout.trim()),
          ),
      },
    };
    yield* Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const watched = yield* Effect.forEach(cwds, (cwd) =>
        Stream.toPull(broadcaster.streamBranchStatus({ cwd })).pipe(Effect.flatten),
      );
      yield* TestClock.adjust("6 seconds");
      gitProcesses = 0;
      yield* Effect.forEach(
        cwds,
        (cwd, index) => {
          const branch = watched[index]![0];
          const input = { cwd, passive: true };
          return index === 0 || branch.headWatchActive !== true
            ? broadcaster.refreshBranchStatus(input)
            : Effect.void;
        },
        { concurrency: "unbounded", discard: true },
      );
      assert.equal(
        gitProcesses,
        1,
        "one Git subprocess, including HEAD probes, for one window return",
      );

      const passive = { cwd: cwds[0]!, passive: true };
      yield* Effect.forEach([passive, passive, passive], broadcaster.refreshBranchStatus, {
        concurrency: "unbounded",
        discard: true,
      });
      assert.equal(gitProcesses, 1, "recent passive requests reuse the watched result");
      yield* broadcaster.refreshBranchStatus({ cwd: passive.cwd });
      assert.equal(gitProcesses, 2, "an explicit refresh only reads the branch");
    }).pipe(Effect.provide(layerTestFor(state)), Effect.scoped);
  }).pipe(Effect.provide(NodeServices.layer)),
);
it.effect("detail join during invalidation must get fresh totals", () => {
  const state = newState();
  return Effect.gen(function* () {
    const b = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
    const oldScope = yield* Scope.make();
    const old = yield* Stream.toPull(b.streamStatus({ cwd: "/repo", includeRemote: false })).pipe(
      Scope.provide(oldScope),
    );
    yield* old;
    yield* Scope.close(oldScope, Exit.void);
    state.currentLocalStatus = {
      ...baseLocalStatus,
      workingTree: { files: [], insertions: 42, deletions: 0 },
    };
    const entered = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    state.beforeInvalidate = Deferred.succeed(entered, undefined).pipe(
      Effect.andThen(Deferred.await(resume)),
    );
    const refresh = yield* b.refreshBranchStatus({ cwd: "/repo" }).pipe(Effect.forkScoped);
    yield* Deferred.await(entered);
    const snapshotFiber = yield* Stream.runHead(
      b.streamStatus({ cwd: "/repo", includeRemote: false }),
    ).pipe(Effect.forkScoped({ startImmediately: true }));
    yield* Deferred.succeed(resume, undefined);
    yield* Fiber.join(refresh);
    assert.deepEqual(
      yield* Fiber.join(snapshotFiber),
      Option.some({ _tag: "snapshot" as const, local: state.currentLocalStatus, remote: null }),
    );
  }).pipe(Effect.provide(layerTestFor(state)));
});
it.effect("serializes branch reads with detailed refresh publication", () => {
  const state = newState();
  return Effect.gen(function* () {
    const b = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
    const entered = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    state.branchRead = () =>
      Deferred.succeed(entered, undefined).pipe(
        Effect.andThen(Deferred.await(resume)),
        Effect.as("old"),
      );
    const older = yield* b.refreshBranchStatus({ cwd: "/repo" }).pipe(Effect.forkScoped);
    yield* Deferred.await(entered);
    state.currentLocalStatus = { ...baseLocalStatus, refName: "new" };
    const newer = yield* b
      .refreshLocalStatus("/repo")
      .pipe(Effect.forkScoped({ startImmediately: true }));
    yield* Deferred.succeed(resume, undefined);
    yield* Fiber.join(older);
    yield* Fiber.join(newer);
    state.branchRead = () => Effect.succeed("new");
    const result = yield* b
      .streamStatus({ cwd: "/repo", includeRemote: false })
      .pipe(Stream.runHead, Effect.flatMap(Effect.fromOption));
    assert.equal(result._tag === "snapshot" && result.local.refName, "new");
    assert.equal(state.localStatusCalls, 1);
  }).pipe(Effect.provide(layerTestFor(state)));
});

it.effect("publishes overlapping branch reads in checkout order", () => {
  const state = newState();
  return Effect.gen(function* () {
    const b = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
    const branches = yield* Stream.toPull(b.streamBranchStatus({ cwd: "/repo" }));
    yield* branches;
    const entered = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    let reads = 0;
    state.branchRead = () =>
      ++reads === 1
        ? Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Deferred.await(resume)),
            Effect.as("old"),
          )
        : Effect.succeed("new");
    const older = yield* b.refreshBranchStatus({ cwd: "/repo" }).pipe(Effect.forkScoped);
    yield* Deferred.await(entered);
    const newer = yield* b
      .refreshBranchStatus({ cwd: "/repo" })
      .pipe(Effect.forkScoped({ startImmediately: true }));
    yield* Deferred.succeed(resume, undefined);
    yield* Fiber.join(older);
    yield* Fiber.join(newer);
    const first = yield* branches;
    const changes = first.length === 1 ? [...first, ...(yield* branches)] : first;
    assert.deepEqual(changes, [
      { refName: "old", isRepo: true },
      { refName: "new", isRepo: true },
    ]);
  }).pipe(Effect.provide(layerTestFor(state)));
});

it.effect("does not replay older queued branches after a new subscriber snapshot", () => {
  const state = newState();
  return Effect.gen(function* () {
    const b = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
    const entered = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    const values = yield* Queue.unbounded<VcsBranchStatus>();
    let reads = 0;
    state.branchRead = () =>
      ++reads === 1
        ? Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Deferred.await(resume)),
            Effect.as("old"),
          )
        : Effect.succeed("new");
    const older = yield* b.refreshBranchStatus({ cwd: "/repo" }).pipe(Effect.forkScoped);
    yield* Deferred.await(entered);
    const subscriber = yield* b.streamBranchStatus({ cwd: "/repo" }).pipe(
      Stream.tap((value) => Queue.offer(values, value)),
      Stream.take(2),
      Stream.runDrain,
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* Deferred.succeed(resume, undefined);
    yield* Fiber.join(older);
    assert.deepEqual(yield* Queue.take(values), { refName: "new", isRepo: true });
    state.branchRead = () => Effect.succeed("latest");
    yield* b.refreshBranchStatus({ cwd: "/repo" });
    assert.deepEqual(yield* Queue.take(values), { refName: "latest", isRepo: true });
    yield* Fiber.join(subscriber);
  }).pipe(Effect.provide(layerTestFor(state)));
});
