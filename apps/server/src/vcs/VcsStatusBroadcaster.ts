// @effect-diagnostics-next-line nodeBuiltinImport:off -- A synchronous digest of the ref snapshot already in memory.
import * as NodeCrypto from "node:crypto";

import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SynchronizedRef from "effect/SynchronizedRef";
import type {
  GitManagerServiceError,
  VcsStatusInput,
  VcsRefreshBranchInput,
  VcsBranchStatus,
  VcsStatusLocalResult,
  VcsStatusRemoteResult,
  VcsRefreshStatusResult,
  VcsStatusResult,
  VcsStatusStreamEvent,
  VcsStatusSubscriptionInput,
} from "@t3tools/contracts";
import { DEFAULT_AUTOMATIC_GIT_FETCH_INTERVAL } from "@t3tools/contracts";
import { mergeGitStatusParts } from "@t3tools/shared/git";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { isNetworkPath } from "@t3tools/shared/path";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import type * as GitVcsDriver from "./GitVcsDriver.ts";
import { VcsAutomaticFetchInterval } from "./VcsAutomaticFetchInterval.ts";

const VCS_STATUS_REFRESH_FAILURE_BASE_DELAY = Duration.seconds(30);
const VCS_STATUS_REFRESH_FAILURE_MAX_DELAY = Duration.minutes(15);
const VCS_STATUS_CACHE_CAPACITY = 256;
const PASSIVE_REFRESH_COOLDOWN_MS = 5_000;
const MAX_FAILURE_DIAGNOSTIC_VALUES = 8;
// A held index.lock fails the read, and its removal moves no HEAD to trigger another.
const CHECKOUT_REFRESH_RETRY = Schedule.exponential(Duration.seconds(1)).pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.seconds(30))),
  ),
);
const MAX_FAILURE_DIAGNOSTIC_VALUE_LENGTH = 128;

function boundedDiagnosticValue(value: string): string {
  return value.slice(0, MAX_FAILURE_DIAGNOSTIC_VALUE_LENGTH);
}

function diagnosticValueTag(value: unknown): string {
  try {
    if (
      typeof value === "object" &&
      value !== null &&
      "_tag" in value &&
      typeof value._tag === "string"
    ) {
      return boundedDiagnosticValue(value._tag);
    }
    if (value instanceof Error) {
      return boundedDiagnosticValue(value.name);
    }
    return typeof value;
  } catch {
    return "Uninspectable";
  }
}

function diagnosticFailureOperation(value: unknown): string | undefined {
  try {
    if (
      typeof value === "object" &&
      value !== null &&
      "operation" in value &&
      typeof value.operation === "string"
    ) {
      return boundedDiagnosticValue(value.operation);
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function addUniqueDiagnosticValue(values: Array<string>, value: string | undefined): void {
  if (
    value !== undefined &&
    values.length < MAX_FAILURE_DIAGNOSTIC_VALUES &&
    !values.includes(value)
  ) {
    values.push(value);
  }
}

function remoteRefreshFailureDiagnostics(cause: Cause.Cause<unknown>) {
  const failureTags: Array<string> = [];
  const failureOperations: Array<string> = [];
  const defectTags: Array<string> = [];
  let failureCount = 0;
  let defectCount = 0;
  let interruptionCount = 0;

  for (const reason of cause.reasons) {
    if (Cause.isFailReason(reason)) {
      failureCount += 1;
      addUniqueDiagnosticValue(failureTags, diagnosticValueTag(reason.error));
      addUniqueDiagnosticValue(failureOperations, diagnosticFailureOperation(reason.error));
      continue;
    }
    if (Cause.isDieReason(reason)) {
      defectCount += 1;
      addUniqueDiagnosticValue(defectTags, diagnosticValueTag(reason.defect));
      continue;
    }
    interruptionCount += 1;
  }

  return {
    reasonCount: cause.reasons.length,
    failureCount,
    failureTags,
    failureOperations,
    defectCount,
    defectTags,
    interruptionCount,
  };
}

interface VcsStatusChange {
  readonly cwd: string;
  readonly event: VcsStatusStreamEvent;
}

interface CachedValue<T> {
  readonly fingerprint: string;
  readonly value: T;
}

interface CachedRemoteStatus extends CachedValue<VcsStatusRemoteResult | null> {
  readonly branch: string | null;
}

interface CachedLocalStatus extends CachedValue<VcsStatusLocalResult> {
  readonly includesBranchChanges: boolean;
}

interface CachedVcsStatus {
  readonly local: CachedLocalStatus | null;
  readonly remote: CachedRemoteStatus | null;
}

interface ActiveHeadWatcher {
  readonly fiber: Fiber.Fiber<void, never>;
  readonly ready: Deferred.Deferred<void>;
  readonly binding: HeadWatchBinding;
  readonly subscriberCount: number;
}

interface HeadWatchBinding {
  headPath: string | null;
  topology: HeadWatchTopology | null;
  retired: boolean;
}

interface HeadWatchTopology {
  readonly stamp: string;
  readonly ownsGitMarker: boolean;
}

interface ActiveRemotePoller {
  readonly fiber: Fiber.Fiber<void, never>;
  readonly subscriberCount: number;
  readonly demandCwds: Ref.Ref<ReadonlyMap<string, number>>;
}

export class VcsAutoPullPolicy extends Context.Reference<{
  readonly isEnabled: (cwd: string) => Effect.Effect<boolean, never>;
}>("t3/vcs/VcsAutoPullPolicy", {
  defaultValue: () => ({ isEnabled: () => Effect.succeed(false) }),
}) {}

export const layerAutoPullPolicy = Layer.effect(
  VcsAutoPullPolicy,
  Effect.gen(function* () {
    const projects = yield* ProjectStore.ProjectStoreV2;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    return {
      isEnabled: Effect.fn("VcsAutoPullPolicy.isEnabled")(
        function* (cwd: string) {
          const project = yield* projects.findActiveByWorkspaceRoot(cwd);
          if (project._tag === "None") return false;
          const settings = yield* serverSettings.getSettings;
          return resolveProjectSettings(settings, project.value.projectId).settings.defaultAutoPull;
        },
        Effect.orElseSucceed(() => false),
      ),
    };
  }),
);

function remoteRefreshFailureDelay(
  consecutiveFailures: number,
  configuredInterval: Duration.Duration,
) {
  const exponent = Math.max(0, consecutiveFailures - 1);
  const backoffMs =
    Duration.toMillis(VCS_STATUS_REFRESH_FAILURE_BASE_DELAY) * Math.pow(2, exponent);
  const cappedBackoff = Duration.min(
    Duration.millis(backoffMs),
    VCS_STATUS_REFRESH_FAILURE_MAX_DELAY,
  );
  return Duration.max(configuredInterval, cappedBackoff);
}

export class VcsStatusBroadcaster extends Context.Service<
  VcsStatusBroadcaster,
  {
    readonly streamBranchStatus: (
      input: VcsStatusInput,
    ) => Stream.Stream<VcsBranchStatus, GitManagerServiceError>;
    readonly refreshBranchStatus: (
      input: VcsRefreshBranchInput,
    ) => Effect.Effect<VcsBranchStatus, GitManagerServiceError>;
    readonly streamBranchChanges: Stream.Stream<{
      readonly cwd: string;
      readonly refName: string | null;
    }>;
    readonly getStatus: (
      input: VcsStatusInput,
    ) => Effect.Effect<VcsStatusResult, GitManagerServiceError>;
    readonly refreshLocalStatus: (
      cwd: string,
    ) => Effect.Effect<VcsStatusLocalResult, GitManagerServiceError>;
    /**
     * For a checkout someone is waiting on. Returns once the new branch is published, so the
     * caller's reply does not outrun it, and finishes the slower remote read in the background.
     */
    readonly refreshAfterCheckout: (cwd: string) => Effect.Effect<void>;
    readonly refreshStatus: (
      cwd: string,
      options?: { readonly localOnly?: boolean; readonly passive?: boolean },
    ) => Effect.Effect<VcsRefreshStatusResult, GitManagerServiceError>;
    readonly refreshPullRequestStatus: (
      cwd: string,
    ) => Effect.Effect<VcsStatusRemoteResult | null, GitManagerServiceError>;
    readonly streamStatus: (
      input: VcsStatusSubscriptionInput,
    ) => Stream.Stream<VcsStatusStreamEvent, GitManagerServiceError>;
  }
>()("t3/vcs/VcsStatusBroadcaster") {}

function fingerprintStatusPart(status: unknown): string {
  return JSON.stringify(status);
}

const normalizeCwd = (cwd: string) =>
  Effect.service(FileSystem.FileSystem).pipe(
    Effect.flatMap((fs) => fs.realPath(cwd)),
    Effect.orElseSucceed(() => cwd),
  );

/** @public */
export const make = Effect.gen(function* () {
  const automaticFetchInterval = yield* VcsAutomaticFetchInterval;
  const autoPullPolicy = yield* VcsAutoPullPolicy;
  const workflow = yield* GitWorkflowService.GitWorkflowService;
  const backgroundPolicy = yield* BackgroundPolicy.BackgroundPolicy;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const changesPubSub = yield* Effect.acquireRelease(
    PubSub.unbounded<VcsStatusChange>(),
    (pubsub) => PubSub.shutdown(pubsub),
  );
  const branchChangesPubSub = yield* Effect.acquireRelease(
    PubSub.unbounded<
      | { readonly cwd: string }
      | {
          readonly cwd: string;
          readonly refName: string | null;
          readonly isRepo: boolean;
          readonly revision: number;
        }
    >(),
    (pubsub) => PubSub.shutdown(pubsub),
  );
  const broadcasterScope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
    Scope.close(scope, Exit.void),
  );
  const detailedSubscribers = new Map<string, number>();
  const branches = new Map<
    string,
    {
      readonly refName: string | null;
      readonly isRepo: boolean;
      readonly revision: number;
      readonly observation: number;
    }
  >();
  let branchRevision = 0;
  // A slow detailed read must not replace a newer HEAD-only observation.
  let branchObservation = 0;
  const publishBranch = Effect.fn("VcsStatusBroadcaster.publishBranch")(function* (
    cwd: string,
    { refName, isRepo }: { readonly refName: string | null; readonly isRepo: boolean },
    observation: number,
  ) {
    const previous = branches.get(cwd);
    if (previous && previous.observation > observation) return;
    if (previous?.refName === refName && previous.isRepo === isRepo) {
      branches.set(cwd, { ...previous, observation });
      return;
    }
    const revision = ++branchRevision;
    branches.set(cwd, { refName, isRepo, revision, observation });
    yield* PubSub.publish(branchChangesPubSub, { cwd, refName, isRepo, revision });
  });
  const localRefreshLocks = yield* KeyedLock.make<string>();
  const cacheRef = yield* Ref.make(new Map<string, CachedVcsStatus>());
  // One permit per cwd for remote reads that write the cache. Without it a
  // periodic poll that started before an agent creates a PR can finish after the
  // turn-end refresh and overwrite the fresh PR with its stale `pr: null`.
  const remoteWriteLocks = yield* KeyedLock.make<string>();
  const activeRemoteReads = new Map<string, number>();
  const withRemoteWriteLock = <A, E, R>(cwd: string, effect: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => activeRemoteReads.set(cwd, (activeRemoteReads.get(cwd) ?? 0) + 1)),
      () => remoteWriteLocks.withLock(cwd, effect),
      () =>
        Effect.sync(() => {
          const remaining = (activeRemoteReads.get(cwd) ?? 1) - 1;
          if (remaining === 0) activeRemoteReads.delete(cwd);
          else activeRemoteReads.set(cwd, remaining);
        }).pipe(Effect.andThen(trimCachedStatuses)),
    );
  const pollersRef = yield* SynchronizedRef.make(new Map<string, ActiveRemotePoller>());
  const headWatchersRef = yield* SynchronizedRef.make(new Map<string, ActiveHeadWatcher>());
  const liveHeadWatches = new Set<Deferred.Deferred<void>>();
  // A refresh that started after a request saw every change that request could mean, so queued
  // callers share it instead of each running git status again.
  const localRefreshRequests = new Map<string, number>();
  // Upstream details the turn-end refreshLocalStatus just read, handed once to the PR lookup that
  // follows it so the same no-fetch read is not repeated. Any remote write in between drops them.
  const upstreamReads = new Map<string, GitVcsDriver.GitRemoteStatusDetails>();
  const localRefreshResults = new Map<
    string,
    {
      readonly startedAt: number;
      readonly local: VcsStatusLocalResult;
      readonly includesBranchChanges: boolean;
    }
  >();

  // Keep watched snapshots and remote operations coherent until their consumers finish.
  const evictExcessStatuses = (cache: Map<string, CachedVcsStatus>, retainedCwd?: string) => {
    for (const candidate of cache.keys()) {
      if (cache.size <= VCS_STATUS_CACHE_CAPACITY) break;
      if (
        candidate === retainedCwd ||
        detailedSubscribers.has(candidate) ||
        activeRemoteReads.has(candidate)
      )
        continue;
      cache.delete(candidate);
      // A queued caller can read git again. Keep the monotonic request counter so it cannot
      // mistake an older result for a later request.
      localRefreshResults.delete(candidate);
      recentStatusReads.delete(candidate);
      upstreamReads.delete(candidate);
    }
    return cache;
  };
  const trimCachedStatuses = Ref.update(cacheRef, (cache) => evictExcessStatuses(new Map(cache)));
  const retainCachedStatus = (
    cache: ReadonlyMap<string, CachedVcsStatus>,
    cwd: string,
    status: CachedVcsStatus,
  ) => {
    const next = new Map(cache);
    next.delete(cwd);
    next.set(cwd, status);
    return evictExcessStatuses(next, cwd);
  };

  const getCachedStatus = Effect.fn("VcsStatusBroadcaster.getCachedStatus")(function* (
    cwd: string,
  ) {
    return yield* Ref.modify(cacheRef, (cache) => {
      const cached = cache.get(cwd) ?? null;
      return [cached, cached ? retainCachedStatus(cache, cwd, cached) : cache] as const;
    });
  });

  // Only full subscribers and direct reads show Changes totals. Command palette rows subscribe
  // without remote status and skip them, which halves the git processes a burst of rows spawns.
  const branchChangesDemand = new Map<string, number>();
  const wantsBranchChanges = (cwd: string) => branchChangesDemand.has(cwd);
  const acquireBranchChangesDemand = (cwd: string) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        branchChangesDemand.set(cwd, (branchChangesDemand.get(cwd) ?? 0) + 1);
      }),
      () =>
        Effect.sync(() => {
          const count = (branchChangesDemand.get(cwd) ?? 1) - 1;
          if (count > 0) branchChangesDemand.set(cwd, count);
          else branchChangesDemand.delete(cwd);
        }),
    );

  const readLocalStatus = Effect.fn("VcsStatusBroadcaster.readLocalStatus")(function* (
    cwd: string,
  ) {
    const includeBranchChanges = wantsBranchChanges(cwd);
    const local = yield* workflow.localStatus({ cwd }, { includeBranchChanges });
    // A subscriber that shows totals arrived during the read and must not receive it without them.
    if (!includeBranchChanges && wantsBranchChanges(cwd)) {
      return {
        local: yield* workflow.localStatus({ cwd }, { includeBranchChanges: true }),
        includesBranchChanges: true,
      };
    }
    return { local, includesBranchChanges: includeBranchChanges };
  });

  const updateCachedLocalStatus = Effect.fn("VcsStatusBroadcaster.updateCachedLocalStatus")(
    function* (
      cwd: string,
      read: { readonly local: VcsStatusLocalResult; readonly includesBranchChanges: boolean },
      observation: number,
      options?: { publish?: boolean },
    ) {
      const { local, includesBranchChanges } = read;
      const nextLocal = {
        fingerprint: fingerprintStatusPart(local),
        value: local,
        includesBranchChanges,
      };
      const [localChanged, remoteCleared] = yield* Ref.modify(cacheRef, (cache) => {
        const previous = cache.get(cwd) ?? { local: null, remote: null };
        const remote = previous.remote?.branch === local.refName ? previous.remote : null;
        return [
          [previous.local?.fingerprint !== nextLocal.fingerprint, previous.remote !== remote],
          retainCachedStatus(cache, cwd, { local: nextLocal, remote }),
        ] as const;
      });
      if (localChanged || remoteCleared) recentStatusReads.delete(cwd);
      yield* publishBranch(cwd, local, observation);
      if (options?.publish && remoteCleared) {
        yield* PubSub.publish(changesPubSub, {
          cwd,
          event: { _tag: "remoteUpdated", remote: null },
        });
      }
      if (options?.publish && localChanged) {
        yield* PubSub.publish(changesPubSub, {
          cwd,
          event: { _tag: "localUpdated", local },
        });
      }
      return local;
    },
  );

  const updateCachedRemoteStatus = Effect.fn("VcsStatusBroadcaster.updateCachedRemoteStatus")(
    function* (cwd: string, remote: CachedRemoteStatus | null, options?: { publish?: boolean }) {
      upstreamReads.delete(cwd);
      const [changed, value] = yield* Ref.modify(cacheRef, (cache) => {
        const previous = cache.get(cwd) ?? { local: null, remote: null };
        const next = remote?.branch === previous.local?.value.refName ? remote : null;
        return [
          [previous.remote?.fingerprint !== next?.fingerprint, next?.value ?? null],
          retainCachedStatus(cache, cwd, { ...previous, remote: next }),
        ] as const;
      });
      if (changed) recentStatusReads.delete(cwd);
      if (options?.publish && changed) {
        yield* PubSub.publish(changesPubSub, {
          cwd,
          event: { _tag: "remoteUpdated", remote: value },
        });
      }
      return value;
    },
  );

  const loadLocalStatus = Effect.fn("VcsStatusBroadcaster.loadLocalStatus")(function* (
    cwd: string,
    options?: { publish?: boolean },
  ) {
    const observation = ++branchObservation;
    return yield* updateCachedLocalStatus(cwd, yield* readLocalStatus(cwd), observation, options);
  });

  // A branch read while a HEAD watch was ready stays current for that watch's lifetime: any
  // checkout after it reaches the cache through the watch. A reconnect burst then forks git once.
  const branchConfirmedUnder = new Map<string, Fiber.Fiber<void, never>>();
  // Bumped on every HEAD event, so a read that a checkout overtook cannot confirm its branch.
  const headGenerations = new Map<string, number>();
  let headGeneration = 0;
  const readyHeadWatch = (cwd: string, requireOwnMarker = false) =>
    SynchronizedRef.get(headWatchersRef).pipe(
      Effect.map((watchers) => {
        const watcher = watchers.get(cwd);
        return watcher &&
          watcher.fiber.pollUnsafe() === undefined &&
          liveHeadWatches.has(watcher.ready) &&
          (!requireOwnMarker || watcher.binding.topology?.ownsGitMarker === true)
          ? watcher.fiber
          : undefined;
      }),
    );
  const readyOwnedHeadWatch = (cwd: string) => readyHeadWatch(cwd, true);

  const headReadStamp = Effect.fnUntraced(function* (cwd: string) {
    const watch = yield* readyOwnedHeadWatch(cwd);
    return watch === undefined
      ? null
      : {
          watch,
          generation: headGenerations.get(cwd),
          startedAt: yield* Clock.currentTimeMillis,
        };
  });
  type HeadReadStamp = Effect.Success<ReturnType<typeof headReadStamp>>;
  const recentBranchReads = new Map<string, NonNullable<HeadReadStamp>>();
  const recentStatusReads = new Map<
    string,
    {
      readonly localOnly: boolean;
      readonly stamp: NonNullable<HeadReadStamp>;
      readonly result: VcsRefreshStatusResult;
    }
  >();
  const invalidateHeadObservations = (cwd: string) => {
    branchConfirmedUnder.delete(cwd);
    recentBranchReads.delete(cwd);
    recentStatusReads.delete(cwd);
    headGenerations.set(cwd, ++headGeneration);
  };
  const isFreshHeadRead = Effect.fnUntraced(function* (cwd: string, stamp?: HeadReadStamp) {
    if (!stamp) return false;
    const watch = yield* readyOwnedHeadWatch(cwd);
    const elapsed = (yield* Clock.currentTimeMillis) - stamp.startedAt;
    return (
      watch === stamp.watch &&
      headGenerations.get(cwd) === stamp.generation &&
      elapsed >= 0 &&
      elapsed < PASSIVE_REFRESH_COOLDOWN_MS
    );
  });

  const getOrLoadLocalStatusUnlocked = Effect.fn("VcsStatusBroadcaster.getOrLoadLocalStatus")(
    function* (cwd: string) {
      const watch = yield* readyHeadWatch(cwd);
      const generation = headGenerations.get(cwd);
      const confirm = <A>(value: A) => {
        if (watch !== undefined && headGenerations.get(cwd) === generation) {
          branchConfirmedUnder.set(cwd, watch);
        }
        return value;
      };
      const cached = yield* getCachedStatus(cwd);
      if (cached?.local) {
        if (cached.local.includesBranchChanges || !wantsBranchChanges(cwd)) {
          if (watch !== undefined && branchConfirmedUnder.get(cwd) === watch) {
            return cached.local.value;
          }
          const branch = yield* workflow.currentBranch(cwd);
          if (branch === cached.local.value.refName) return confirm(cached.local.value);
        }
        yield* workflow.invalidateLocalStatus(cwd);
        return confirm(yield* loadLocalStatus(cwd, { publish: true }));
      }
      return confirm(yield* loadLocalStatus(cwd));
    },
  );

  const getOrLoadLocalStatus = (cwd: string) =>
    localRefreshLocks.withLock(cwd, getOrLoadLocalStatusUnlocked(cwd));

  const getStatusParts = Effect.fn("VcsStatusBroadcaster.getStatusParts")(function* (cwd: string) {
    const cached = yield* getCachedStatus(cwd);
    if (cached?.local) {
      return { local: cached.local.value, remote: cached.remote?.value ?? null };
    }
    return { local: yield* getOrLoadLocalStatus(cwd), remote: null };
  });

  const withFileSystem = Effect.provideService(FileSystem.FileSystem, fs);
  const ensureOpen = Effect.suspend(() =>
    broadcasterScope.state._tag === "Closed" ? Effect.interrupt : Effect.void,
  );
  const normalizeOpenCwd = Effect.fn("VcsStatusBroadcaster.normalizeOpenCwd")(function* (
    rawCwd: string,
  ) {
    yield* ensureOpen;
    const cwd = yield* withFileSystem(normalizeCwd(rawCwd));
    yield* ensureOpen;
    return cwd;
  });

  const getStatus: VcsStatusBroadcaster["Service"]["getStatus"] = Effect.fn(
    "VcsStatusBroadcaster.getStatus",
  )(function* (input) {
    const cwd = yield* normalizeOpenCwd(input.cwd);
    yield* revalidateHeadWatcher(cwd);
    yield* acquireBranchChangesDemand(cwd);
    yield* getOrLoadLocalStatus(cwd);
    const cached = yield* getCachedStatus(cwd);
    if (cached?.local && cached.remote) {
      return mergeGitStatusParts(cached.local.value, cached.remote.value);
    }
    return yield* withRemoteWriteLock(
      cwd,
      Effect.gen(function* () {
        const latest = yield* getCachedStatus(cwd);
        const refreshUpstream = !Duration.isZero(yield* automaticFetchInterval);
        const remote = latest?.remote ?? (yield* readRemoteStatus(cwd, { refreshUpstream }));
        yield* updateCachedRemoteStatus(cwd, remote);
        const parts = yield* getStatusParts(cwd);
        return mergeGitStatusParts(parts.local, parts.remote);
      }),
    );
  }, Effect.scoped);

  const refreshLocalStatusCore = Effect.fn("VcsStatusBroadcaster.refreshLocalStatusCore")(
    function* (cwd: string) {
      const requestedAt = (localRefreshRequests.get(cwd) ?? 0) + 1;
      localRefreshRequests.set(cwd, requestedAt);
      return yield* localRefreshLocks.withLock(
        cwd,
        Effect.gen(function* () {
          const shared = localRefreshResults.get(cwd);
          if (
            shared !== undefined &&
            shared.startedAt >= requestedAt &&
            (shared.includesBranchChanges || !wantsBranchChanges(cwd))
          ) {
            return shared.local;
          }
          const startedAt = localRefreshRequests.get(cwd) ?? requestedAt;
          recentStatusReads.delete(cwd);
          yield* workflow.invalidateLocalStatus(cwd);
          const observation = ++branchObservation;
          const read = yield* readLocalStatus(cwd);
          localRefreshResults.set(cwd, { startedAt, ...read });
          return yield* updateCachedLocalStatus(cwd, read, observation, { publish: true });
        }),
      );
    },
  );

  const refreshLocalStatus: VcsStatusBroadcaster["Service"]["refreshLocalStatus"] = Effect.fn(
    "VcsStatusBroadcaster.refreshLocalStatus",
  )(function* (rawCwd) {
    const cwd = yield* normalizeOpenCwd(rawCwd);
    yield* revalidateHeadWatcher(cwd);
    upstreamReads.delete(cwd);
    const local = yield* refreshLocalStatusCore(cwd);
    const cached = yield* getCachedStatus(cwd);
    // Divergence is local Git data; a slow forge lookup must not delay turn-end updates.
    if (cached?.remote?.value?.hasUpstream) {
      const divergence = yield* workflow.upstreamDivergence(cwd);
      const latest = yield* getCachedStatus(cwd);
      if (divergence && latest?.remote?.value && latest.remote.branch === divergence.refName) {
        const value = {
          ...latest.remote.value,
          aheadCount: divergence.aheadCount,
          behindCount: divergence.behindCount,
        };
        yield* updateCachedRemoteStatus(
          cwd,
          {
            branch: divergence.refName,
            value,
            fingerprint: fingerprintStatusPart(value),
          },
          { publish: true },
        );
        upstreamReads.set(cwd, divergence.details);
      }
    }
    return local;
  });

  const readRemoteStatus = Effect.fn("VcsStatusBroadcaster.readRemoteStatus")(function* (
    cwd: string,
    options?: Parameters<GitWorkflowService.GitWorkflowService["Service"]["remoteStatus"]>[1],
  ) {
    const branch = yield* workflow.currentBranch(cwd);
    // GitManager's remote TTL cache is keyed by cwd, not the checked-out branch.
    yield* workflow.invalidateRemoteStatus(cwd);
    const previousRemote = (yield* getCachedStatus(cwd))?.remote;
    const { statusDetails, ...remoteOptions } = options ?? {};
    const remote = yield* workflow.remoteStatus(
      { cwd },
      statusDetails?.branch === branch ? { ...remoteOptions, statusDetails } : remoteOptions,
    );
    const latest = yield* getCachedStatus(cwd);
    // An overlapping turn refresh and fetch can both move divergence during the forge lookup.
    const refreshed =
      remote?.hasUpstream && latest?.remote !== previousRemote && latest?.remote?.branch === branch
        ? yield* workflow.upstreamDivergence(cwd)
        : null;
    const value =
      remote && refreshed?.refName === branch
        ? { ...remote, aheadCount: refreshed.aheadCount, behindCount: refreshed.behindCount }
        : remote;
    const currentBranch = yield* workflow.currentBranch(cwd);
    const cached = yield* getCachedStatus(cwd);
    if (branch !== currentBranch || cached?.local?.value.refName !== currentBranch) {
      yield* refreshLocalStatusCore(cwd);
    }
    return branch === currentBranch
      ? { branch, value, fingerprint: fingerprintStatusPart(value) }
      : null;
  });

  const maybeAutoPull = Effect.fn("VcsStatusBroadcaster.maybeAutoPull")(function* (
    cwd: string,
    remoteRead: CachedRemoteStatus | null,
    policyCwds: ReadonlyArray<string>,
  ) {
    const remote = remoteRead?.value ?? null;
    let pullAttempted = false;
    return yield* Effect.gen(function* () {
      const autoPullEnabled = (yield* Effect.forEach(policyCwds, autoPullPolicy.isEnabled, {
        concurrency: "unbounded",
      })).some(Boolean);
      if (
        remote === null ||
        !remote.hasUpstream ||
        remote.aheadCount > 0 ||
        remote.behindCount <= 0 ||
        !autoPullEnabled
      ) {
        return null;
      }

      yield* workflow.invalidateLocalStatus(cwd);
      const local = yield* workflow.localStatus({ cwd });
      if (
        !local.isRepo ||
        !local.isDefaultRef ||
        local.hasWorkingTreeChanges ||
        local.refName !== remoteRead?.branch
      )
        return null;

      pullAttempted = true;
      yield* workflow.pullCurrentBranch(cwd);
      yield* workflow.invalidateStatus(cwd);
      yield* refreshLocalStatusCore(cwd);
      const refreshedRemote = yield* readRemoteStatus(cwd, { refreshUpstream: false });
      yield* updateCachedRemoteStatus(cwd, refreshedRemote, { publish: true });
      return yield* getStatusParts(cwd);
    }).pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          yield* Effect.logWarning("Automatic project pull failed", {
            cwdLength: cwd.length,
            errorTag: error._tag,
          });
          if (!pullAttempted) return null;
          // A pull or its follow-up reads can fail after local state has changed.
          // Let a failed reconciliation reach the caller instead of publishing old status.
          yield* refreshLocalStatusCore(cwd);
          yield* updateCachedRemoteStatus(cwd, remoteRead, { publish: true });
          return yield* getStatusParts(cwd);
        }),
      ),
    );
  });

  const refreshRemoteStatus = Effect.fn("VcsStatusBroadcaster.refreshRemoteStatus")(function* (
    cwd: string,
    options?: {
      readonly refreshUpstream?: boolean;
      readonly policyCwds?: ReadonlyArray<string>;
      /** Refs seen by this caller's last local read; skips the re-read while they hold. */
      readonly refsAtLocalRead?: Ref.Ref<string | null>;
    },
  ) {
    return yield* withRemoteWriteLock(
      cwd,
      Effect.gen(function* () {
        const remoteRead = yield* readRemoteStatus(cwd, options);
        const pulled =
          options?.refreshUpstream === false
            ? null
            : yield* maybeAutoPull(cwd, remoteRead, options?.policyCwds ?? [cwd]);
        if (pulled !== null) return pulled.remote;
        // Base refs and merge bases can move without changing divergence counts.
        const refsAtLocalRead = options?.refsAtLocalRead;
        if (refsAtLocalRead === undefined) {
          yield* refreshLocalStatusCore(cwd);
        } else {
          const refs = yield* workflow.readLocalStatusRefSnapshot(cwd);
          if (refs === null || refs !== (yield* Ref.get(refsAtLocalRead))) {
            yield* Ref.set(refsAtLocalRead, null);
            yield* refreshLocalStatusCore(cwd);
            yield* Ref.set(refsAtLocalRead, refs);
          }
        }
        return yield* updateCachedRemoteStatus(cwd, remoteRead, { publish: true });
      }),
    );
  });

  const refreshRemoteAndLocalTotals = Effect.fn("VcsStatusBroadcaster.refreshRemoteAndLocalTotals")(
    function* (
      cwd: string,
      policyCwds: ReadonlyArray<string>,
      refsBeforeLocalRead: string | null,
      passive = false,
    ) {
      return yield* withRemoteWriteLock(
        cwd,
        Effect.gen(function* () {
          const refreshUpstream = !passive && !Duration.isZero(yield* automaticFetchInterval);
          // Bump the PR lookup epoch after earlier remote writers have finished.
          yield* workflow.invalidateStatus(cwd);
          const remoteRead = yield* readRemoteStatus(cwd, { refreshUpstream });
          // Without a fetch, the cached behind count cannot justify an automatic pull.
          const pulled = refreshUpstream ? yield* maybeAutoPull(cwd, remoteRead, policyCwds) : null;
          if (pulled !== null) {
            return { status: mergeGitStatusParts(pulled.local, pulled.remote), refs: null };
          }
          yield* updateCachedRemoteStatus(cwd, remoteRead, { publish: true });
          // A fetch, ours or not, can move the base used for local Changes totals.
          const refs =
            refsBeforeLocalRead === null ? null : yield* workflow.readLocalStatusRefSnapshot(cwd);
          if (refs === null || refs !== refsBeforeLocalRead) {
            yield* refreshLocalStatusCore(cwd);
          }
          const parts = yield* getStatusParts(cwd);
          return { status: mergeGitStatusParts(parts.local, parts.remote), refs };
        }),
      );
    },
  );

  const refreshStatus = Effect.fn("VcsStatusBroadcaster.refreshStatus")(function* (
    cwd: string,
    localOnly: boolean,
    passive: boolean,
    policyCwds: ReadonlyArray<string>,
  ) {
    yield* acquireBranchChangesDemand(cwd);
    // Lets the client keep its cached branch list when refs and worktree paths match its last refresh.
    const withRefsDigest = (status: VcsStatusResult, refs: string | null) =>
      refs === null
        ? status
        : {
            ...status,
            refsDigest: NodeCrypto.createHash("sha256").update(refs).digest("hex").slice(0, 32),
          };
    if (localOnly) {
      const [refs] = yield* Effect.all(
        [workflow.readRefSnapshot(cwd), refreshLocalStatusCore(cwd)],
        { concurrency: "unbounded" },
      );
      // Never cache a remote here: readers take `value: null` as "read and found no PR".
      const parts = yield* getStatusParts(cwd);
      return withRefsDigest(mergeGitStatusParts(parts.local, parts.remote), refs);
    }
    const refsBeforeLocalRead = yield* workflow.readLocalStatusRefSnapshot(cwd);
    yield* refreshLocalStatusCore(cwd);
    const { status, refs } = yield* refreshRemoteAndLocalTotals(
      cwd,
      policyCwds,
      refsBeforeLocalRead,
      passive,
    );
    return withRefsDigest(
      status,
      refs === null ? null : yield* workflow.readRefSnapshot(cwd, refs),
    );
  }, Effect.scoped);

  const refreshAfterCheckout: VcsStatusBroadcaster["Service"]["refreshAfterCheckout"] = Effect.fn(
    "VcsStatusBroadcaster.refreshAfterCheckout",
  )(function* (rawCwd) {
    const cwd = yield* normalizeOpenCwd(rawCwd);
    yield* revalidateHeadWatcher(cwd);
    const localDone = yield* Deferred.make<void>();
    // Owned by the broadcaster so a client disconnecting mid-switch still leaves status correct.
    yield* refreshLocalStatusCore(cwd).pipe(
      Effect.ensuring(Deferred.succeed(localDone, undefined)),
      Effect.andThen(refreshRemoteAndLocalTotals(cwd, [rawCwd], null)),
      Effect.ignoreCause({ log: true }),
      Effect.forkIn(broadcasterScope),
    );
    yield* Deferred.await(localDone);
  });

  const refreshPullRequestStatus: VcsStatusBroadcaster["Service"]["refreshPullRequestStatus"] =
    Effect.fn("VcsStatusBroadcaster.refreshPullRequestStatus")(function* (rawCwd) {
      const cwd = yield* normalizeOpenCwd(rawCwd);
      yield* revalidateHeadWatcher(cwd);
      return yield* withRemoteWriteLock(
        cwd,
        Effect.gen(function* () {
          const cached = yield* getCachedStatus(cwd);
          if (!cached || cached.remote?.value === null) return null;
          // Turn completion must update divergence even when background polling is paused.
          const statusDetails = upstreamReads.get(cwd);
          upstreamReads.delete(cwd);
          const remoteRead = yield* readRemoteStatus(cwd, {
            refreshUpstream: false,
            refreshMissingPullRequest: true,
            ...(statusDetails ? { statusDetails } : {}),
          });
          return yield* updateCachedRemoteStatus(cwd, remoteRead, { publish: true });
        }),
      );
    });

  // A subscription owns this loop; keep each poll's spans out of a never-ending parent span.
  const makeRemoteRefreshLoop = Effect.fnUntraced(function* (
    cwd: string,
    demandCwdsRef: Ref.Ref<ReadonlyMap<string, number>>,
    refreshImmediately: boolean,
  ) {
    const consecutiveFailuresRef = yield* Ref.make(0);
    const needsInitialRefreshRef = yield* Ref.make(refreshImmediately);
    const refsAtLocalReadRef = yield* Ref.make<string | null>(null);
    const refreshRemoteStatusIfEnabled = Effect.gen(function* () {
      const configuredInterval = yield* automaticFetchInterval;
      const activeInterval = Duration.isZero(configuredInterval)
        ? DEFAULT_AUTOMATIC_GIT_FETCH_INTERVAL
        : configuredInterval;
      const needsInitialRefresh = yield* Ref.get(needsInitialRefreshRef);
      if (Duration.isZero(configuredInterval) && !needsInitialRefresh) {
        return activeInterval;
      }

      const demandCwds = yield* Ref.get(demandCwdsRef);
      const shouldRun =
        needsInitialRefresh ||
        (yield* Effect.forEach(
          [...demandCwds.keys()],
          (demandCwd) =>
            backgroundPolicy.shouldRunScopeWork({
              type: "vcs-status",
              cwd: demandCwd,
            }),
          { concurrency: "unbounded" },
        )).some(Boolean);
      if (!shouldRun) {
        return activeInterval;
      }

      yield* revalidateHeadWatcher(cwd);
      const exit = yield* refreshRemoteStatus(cwd, {
        refreshUpstream: !Duration.isZero(configuredInterval),
        policyCwds: [...demandCwds.keys()],
        refsAtLocalRead: refsAtLocalReadRef,
      }).pipe(Effect.exit);
      if (Exit.isSuccess(exit)) {
        yield* Ref.set(needsInitialRefreshRef, false);
        yield* Ref.set(consecutiveFailuresRef, 0);
        return activeInterval;
      }

      const interruptionReasons = exit.cause.reasons.filter(Cause.isInterruptReason);
      if (interruptionReasons.length > 0) {
        return yield* Effect.failCause(Cause.fromReasons<never>(interruptionReasons));
      }

      const consecutiveFailures = yield* Ref.updateAndGet(
        consecutiveFailuresRef,
        (count) => count + 1,
      );
      const nextDelay = remoteRefreshFailureDelay(consecutiveFailures, activeInterval);
      yield* Effect.logWarning("VCS remote status refresh failed", {
        cwdLength: cwd.length,
        ...remoteRefreshFailureDiagnostics(exit.cause),
        consecutiveFailures,
        nextDelayMs: Duration.toMillis(nextDelay),
      });
      return nextDelay;
    });

    if (!refreshImmediately) {
      const configuredInterval = yield* automaticFetchInterval;
      yield* Effect.sleep(
        Duration.isZero(configuredInterval)
          ? DEFAULT_AUTOMATIC_GIT_FETCH_INTERVAL
          : configuredInterval,
      );
    }

    return yield* refreshRemoteStatusIfEnabled.pipe(
      Effect.repeat(
        Schedule.identity<Duration.Duration>().pipe(
          Schedule.addDelay(({ output: delay }) => Effect.succeed(delay)),
        ),
      ),
      Effect.asVoid,
    );
  });

  const retainRemotePoller = Effect.fn("VcsStatusBroadcaster.retainRemotePoller")(function* (
    cwd: string,
    demandCwd: string,
    refreshImmediately: boolean,
  ) {
    yield* SynchronizedRef.modifyEffect(pollersRef, (activePollers) => {
      const existing = activePollers.get(cwd);
      if (existing) {
        return Ref.update(existing.demandCwds, (demandCwds) => {
          const next = new Map(demandCwds);
          next.set(demandCwd, (next.get(demandCwd) ?? 0) + 1);
          return next;
        }).pipe(
          Effect.map(() => {
            const nextPollers = new Map(activePollers);
            nextPollers.set(cwd, {
              ...existing,
              subscriberCount: existing.subscriberCount + 1,
            });
            return [undefined, nextPollers] as const;
          }),
        );
      }

      return Ref.make<ReadonlyMap<string, number>>(new Map([[demandCwd, 1]])).pipe(
        Effect.flatMap((demandCwds) =>
          makeRemoteRefreshLoop(cwd, demandCwds, refreshImmediately).pipe(
            Effect.forkIn(broadcasterScope),
            Effect.map((fiber) => {
              const nextPollers = new Map(activePollers);
              nextPollers.set(cwd, {
                fiber,
                subscriberCount: 1,
                demandCwds,
              });
              return [undefined, nextPollers] as const;
            }),
          ),
        ),
      );
    });
  });

  const releaseRemotePoller = Effect.fn("VcsStatusBroadcaster.releaseRemotePoller")(function* (
    cwd: string,
    demandCwd: string,
  ) {
    const pollerToInterrupt = yield* SynchronizedRef.modifyEffect(pollersRef, (activePollers) => {
      const existing = activePollers.get(cwd);
      if (!existing) {
        return Effect.succeed([null, activePollers] as const);
      }

      if (existing.subscriberCount > 1) {
        return Ref.update(existing.demandCwds, (demandCwds) => {
          const nextDemandCwds = new Map(demandCwds);
          const count = nextDemandCwds.get(demandCwd) ?? 0;
          if (count <= 1) {
            nextDemandCwds.delete(demandCwd);
          } else {
            nextDemandCwds.set(demandCwd, count - 1);
          }
          return nextDemandCwds;
        }).pipe(
          Effect.as([
            null,
            new Map(activePollers).set(cwd, {
              ...existing,
              subscriberCount: existing.subscriberCount - 1,
            }),
          ] as const),
        );
      }

      return Effect.succeed([
        existing.fiber,
        new Map([...activePollers].filter(([activeCwd]) => activeCwd !== cwd)),
      ] as const);
    });

    if (pollerToInterrupt) {
      yield* Fiber.interrupt(pollerToInterrupt).pipe(Effect.ignore);
    }
  });

  // Forced refreshes may follow a write and share only a read that starts after the request. Passive
  // callers can also join the current read until a HEAD event makes its observation obsolete.
  let nextRefreshOrder = 0;
  const shareRefresh = <A>(
    run: (
      cwd: string,
      passive: boolean,
      policyCwds: ReadonlyArray<string>,
    ) => Effect.Effect<A, GitManagerServiceError>,
  ) => {
    type Shared = Deferred.Deferred<A, GitManagerServiceError>;
    type Job = {
      readonly result: Shared;
      readonly policyCwds: Set<string>;
      headGeneration: number | undefined;
      startedOrder?: number;
    };
    type Pending = { current: Job; next?: Job };
    type Request = { readonly passive: boolean; readonly enteredOrder: number };
    type CompletedRead = {
      readonly result: Shared;
      readonly startedOrder: number;
      readonly headGeneration: number | undefined;
    };
    type AwaitingCwd = {
      readonly orders: Set<number>;
      readonly completedByCwd: Map<string, CompletedRead>;
    };
    const refreshes = new Map<string, Pending>();
    const passiveLookups = new Map<string, Deferred.Deferred<Shared>>();
    const awaitingForcedCwds = new Map<string, AwaitingCwd>();
    const removeQueue = (cwd: string, queue: Pending) => {
      if (refreshes.get(cwd) !== queue) return false;
      refreshes.delete(cwd);
      return true;
    };
    const rememberCompletedRead = (cwd: string, job: Job, startedOrder: number) => {
      for (const rawCwd of job.policyCwds) {
        const awaiting = awaitingForcedCwds.get(rawCwd);
        if (awaiting === undefined) continue;
        const earliestOrder = awaiting.orders.values().next().value;
        if (earliestOrder !== undefined && earliestOrder <= startedOrder) {
          awaiting.completedByCwd.set(cwd, {
            result: job.result,
            startedOrder,
            headGeneration: job.headGeneration,
          });
        }
      }
    };
    const runQueue = Effect.fnUntraced(function* (cwd: string, queue: Pending) {
      while (true) {
        const hasNext = yield* Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const job = queue.current;
            job.headGeneration = headGenerations.get(cwd);
            const startedOrder = nextRefreshOrder++;
            job.startedOrder = startedOrder;
            const policies = [...job.policyCwds];
            const passive = policies.length === 0;
            const exit = yield* Effect.exit(restore(run(cwd, passive, policies)));
            if (
              !passive &&
              Exit.isSuccess(exit) &&
              job.headGeneration === headGenerations.get(cwd)
            ) {
              rememberCompletedRead(cwd, job, startedOrder);
            }
            const next = queue.next;
            if (next === undefined) removeQueue(cwd, queue);
            else {
              queue.current = next;
              delete queue.next;
            }
            yield* Deferred.done(job.result, exit);
            return next !== undefined;
          }),
        );
        if (!hasNext) return;
      }
    });
    const register = (
      cwd: string,
      rawCwd: string,
      { passive, enteredOrder }: Request,
    ): Pick<Job, "result"> | Pending | null => {
      if (broadcasterScope.state._tag === "Closed") return null;
      const headGeneration = headGenerations.get(cwd);
      if (!passive) {
        const completed = awaitingForcedCwds.get(rawCwd)?.completedByCwd.get(cwd);
        if (
          completed !== undefined &&
          completed.startedOrder >= enteredOrder &&
          completed.headGeneration === headGeneration
        ) {
          return completed;
        }
      }
      const queue = refreshes.get(cwd);
      const newJob = (): Job => ({
        result: Deferred.makeUnsafe(),
        policyCwds: new Set(passive ? [] : [rawCwd]),
        headGeneration,
      });
      if (queue === undefined) {
        const pending: Pending = { current: newJob() };
        refreshes.set(cwd, pending);
        return pending;
      }
      const current = queue.current;
      if (current.startedOrder === undefined) {
        if (!passive) current.policyCwds.add(rawCwd);
        return current;
      }
      if (
        queue.next === undefined &&
        current.headGeneration === headGeneration &&
        (passive || (current.startedOrder >= enteredOrder && current.policyCwds.has(rawCwd)))
      ) {
        return current;
      }
      const next = (queue.next ??= newJob());
      if (!passive) next.policyCwds.add(rawCwd);
      return next;
    };
    const startQueueIfNeeded = Effect.fnUntraced(function* (
      cwd: string,
      queued: Pick<Job, "result"> | Pending | null,
    ) {
      if (queued === null) return yield* Effect.interrupt;
      if ("result" in queued) return queued.result;
      const first = queued.current;
      const worker = yield* runQueue(cwd, queued).pipe(
        Effect.interruptible,
        Effect.forkIn(broadcasterScope),
      );
      worker.addObserver((exit) => {
        if (!removeQueue(cwd, queued)) return;
        const { current, next } = queued;
        delete queued.next;
        const terminalExit = Exit.isFailure(exit)
          ? Exit.failCause(exit.cause)
          : Exit.interrupt(worker.id);
        Deferred.doneUnsafe(current.result, terminalExit);
        if (next !== undefined) Deferred.doneUnsafe(next.result, terminalExit);
      });
      return first.result;
    });
    const awaitLookup = (registered: Deferred.Deferred<Shared>) =>
      Deferred.await(registered).pipe(Effect.flatMap(Deferred.await));
    return Effect.fnUntraced(function* (rawCwd: string, passive: boolean) {
      const waitForResult = yield* Effect.uninterruptible(
        Effect.suspend(() => {
          if (broadcasterScope.state._tag === "Closed") return Effect.interrupt;
          const enteredOrder = nextRefreshOrder++;
          const pending = passive ? passiveLookups.get(rawCwd) : undefined;
          if (pending !== undefined) return Effect.succeed(awaitLookup(pending));
          const registered = Deferred.makeUnsafe<Shared>();
          if (passive) {
            passiveLookups.set(rawCwd, registered);
          } else {
            const awaiting = awaitingForcedCwds.get(rawCwd) ?? {
              orders: new Set<number>(),
              completedByCwd: new Map<string, CompletedRead>(),
            };
            awaiting.orders.add(enteredOrder);
            awaitingForcedCwds.set(rawCwd, awaiting);
          }
          const removeLookup = () => {
            if (passive) {
              if (passiveLookups.get(rawCwd) === registered) passiveLookups.delete(rawCwd);
              return;
            }
            const awaiting = awaitingForcedCwds.get(rawCwd);
            if (awaiting?.orders.delete(enteredOrder) && awaiting.orders.size === 0) {
              awaitingForcedCwds.delete(rawCwd);
            }
          };
          return normalizeOpenCwd(rawCwd).pipe(
            Effect.tap((cwd) => revalidateHeadWatcher(cwd, true)),
            Effect.flatMap((cwd) =>
              Effect.uninterruptible(
                Effect.suspend(() => {
                  const queued = register(cwd, rawCwd, { passive, enteredOrder });
                  removeLookup();
                  return startQueueIfNeeded(cwd, queued);
                }),
              ),
            ),
            Effect.interruptible,
            Effect.forkIn(broadcasterScope, { startImmediately: true }),
            Effect.map((worker) => {
              worker.addObserver((exit) => {
                removeLookup();
                Deferred.doneUnsafe(registered, exit);
              });
              return awaitLookup(registered);
            }),
          );
        }),
      );
      return yield* waitForResult;
    });
  };

  const shareStatusRefresh = (localOnly: boolean) =>
    shareRefresh(
      Effect.fnUntraced(function* (cwd, passive, policyCwds) {
        const recent = recentStatusReads.get(cwd);
        if (
          passive &&
          recent?.localOnly === localOnly &&
          (yield* isFreshHeadRead(cwd, recent.stamp)) &&
          recentStatusReads.get(cwd) === recent
        )
          return recent.result;
        yield* revalidateHeadWatcher(cwd);
        const stamp = yield* headReadStamp(cwd);
        const result = yield* refreshStatus(cwd, localOnly, passive, policyCwds);
        if (stamp !== null && (yield* isFreshHeadRead(cwd, stamp))) {
          recentStatusReads.set(cwd, { localOnly, stamp, result });
        }
        return result;
      }),
    );
  const shareFullStatus = shareStatusRefresh(false);
  const shareLocalStatus = shareStatusRefresh(true);

  const shareQueuedRefreshStatus: VcsStatusBroadcaster["Service"]["refreshStatus"] = Effect.fn(
    "VcsStatusBroadcaster.shareQueuedRefreshStatus",
  )((rawCwd, options) => {
    const share = options?.localOnly === true ? shareLocalStatus : shareFullStatus;
    return share(rawCwd, options?.passive === true);
  });

  const readHeadBranch = Effect.fn("VcsStatusBroadcaster.readHeadBranch")(function* (cwd: string) {
    const observation = ++branchObservation;
    const refName = yield* workflow.currentBranch(cwd);
    // A null branch is a detached HEAD or a checkout that is gone, such as a removed worktree.
    const isRepo = refName !== null || (yield* workflow.repositoryRoot(cwd)) !== null;
    return { observation, refName, isRepo };
  });

  // Keep cache invalidation serialized with detailed reads and refreshes.
  const refreshBranchStatusCore = Effect.fn("VcsStatusBroadcaster.refreshBranchStatusCore")(
    (cwd: string) =>
      localRefreshLocks.withLock(
        cwd,
        Effect.gen(function* () {
          if (detailedSubscribers.has(cwd)) {
            const local = yield* getOrLoadLocalStatusUnlocked(cwd);
            return (
              branches.get(cwd) ?? { refName: local.refName, isRepo: local.isRepo, revision: 0 }
            );
          }
          const { observation, refName, isRepo } = yield* readHeadBranch(cwd);
          // HEAD cannot certify working-tree totals, even when it has not moved.
          localRefreshResults.delete(cwd);
          recentStatusReads.delete(cwd);
          yield* workflow.invalidateLocalStatus(cwd);
          yield* Ref.update(cacheRef, (cache) => {
            const previous = cache.get(cwd);
            return previous ? new Map(cache).set(cwd, { ...previous, local: null }) : cache;
          });
          if (detailedSubscribers.has(cwd)) {
            const local = yield* loadLocalStatus(cwd, { publish: true });
            return (
              branches.get(cwd) ?? { refName: local.refName, isRepo: local.isRepo, revision: 0 }
            );
          }
          yield* publishBranch(cwd, { refName, isRepo }, observation);
          return branches.get(cwd) ?? { refName, isRepo, revision: 0 };
        }),
      ),
  );

  const readBranchWithWatch = Effect.fnUntraced(function* <A>(
    cwd: string,
    read: Effect.Effect<A, GitManagerServiceError>,
  ) {
    const stamp = yield* headReadStamp(cwd);
    const branch = yield* read;
    if (stamp !== null && (yield* isFreshHeadRead(cwd, stamp))) recentBranchReads.set(cwd, stamp);
    return branch;
  });

  // A checkout outside T3 Code, such as `git switch` in the terminal, calls no refresh RPC.
  // Rereading remote too, without a fetch, sends the new branch with its own PR and counts.
  const publishCheckedOutRef = Effect.fn("VcsStatusBroadcaster.publishCheckedOutRef")(function* (
    cwd: string,
  ) {
    if (!detailedSubscribers.has(cwd)) return yield* refreshBranchStatusCore(cwd);
    const { observation, refName, isRepo } = yield* readHeadBranch(cwd);
    yield* publishBranch(cwd, { refName, isRepo }, observation);
  });

  const reconcileCheckedOutRef = Effect.fn("VcsStatusBroadcaster.reconcileCheckedOutRef")(
    function* (cwd: string) {
      if (!detailedSubscribers.has(cwd)) return;
      if ((yield* getCachedStatus(cwd))?.remote) {
        yield* refreshRemoteStatus(cwd, { refreshUpstream: false });
      } else {
        yield* refreshLocalStatusCore(cwd);
      }
    },
  );

  const retryCheckedOutRef = <E>(cwd: string, refresh: Effect.Effect<unknown, E>) =>
    refresh.pipe(
      Effect.retry(CHECKOUT_REFRESH_RETRY),
      Effect.catchCause((cause) =>
        Effect.logWarning("VCS checked-out ref refresh failed", {
          cwdLength: cwd.length,
          ...remoteRefreshFailureDiagnostics(cause),
        }),
      ),
    );

  const readHeadTopology = Effect.fnUntraced(
    function* (cwd: string) {
      let directory = cwd;
      while (true) {
        const marker = path.join(directory, ".git");
        const info = yield* fs
          .stat(marker)
          .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));
        if (info?.type === "Directory") {
          return {
            stamp: `${marker}\0directory\0${info.dev}:${Option.getOrUndefined(info.ino) ?? ""}`,
            ownsGitMarker: directory === cwd,
          };
        }
        if (info?.type === "File" && info.size <= 8_192n) {
          return {
            stamp: `${marker}\0file\0${(yield* fs.readFileString(marker)).trim()}`,
            ownsGitMarker: directory === cwd,
          };
        }
        if (info !== null) return null;
        const parent = path.dirname(directory);
        if (parent === directory) return { stamp: "", ownsGitMarker: false };
        directory = parent;
      }
    },
    Effect.orElseSucceed(() => null),
  );

  const isDirectHead = (cwd: string, headPath: string) =>
    path.relative(path.join(cwd, ".git", "HEAD"), headPath) === "";

  // Runs for the subscription lifetime, so tracing would leave a span open indefinitely.
  const watchHead = Effect.fnUntraced(function* (
    cwd: string,
    ready: Deferred.Deferred<void>,
    binding: HeadWatchBinding,
  ) {
    binding.topology = yield* readHeadTopology(cwd);
    if (binding.topology === null) return;
    const reported = yield* workflow.headPath(cwd);
    if (reported === null || isNetworkPath(reported)) return;
    const headPath = path.normalize(yield* withFileSystem(normalizeCwd(reported)));
    if (isNetworkPath(headPath) || binding.retired) return;
    binding.headPath = headPath;
    const headDirectory = path.dirname(headPath);
    const directHead = isDirectHead(cwd, headPath);
    // Git replaces HEAD by renaming HEAD.lock, which a watch on the file itself would lose.
    yield* fs
      .watch(headDirectory, {
        onReady: () => {
          if (binding.retired) return;
          liveHeadWatches.add(ready);
          Deferred.doneUnsafe(ready, Exit.void);
        },
      })
      .pipe(
        // On Windows a watch outlives its deleted directory and reports it ~150k times a second.
        Stream.takeUntilEffect((event) =>
          event._tag === "Remove"
            ? fs.exists(headDirectory).pipe(Effect.map((exists) => !exists))
            : Effect.succeed(false),
        ),
        Stream.filter((event) => {
          const file = path.basename(event.path);
          return !binding.retired && (file === "HEAD" || (!directHead && file === "gitdir"));
        }),
        // On arrival: the cache keeps the old branch until reads below land, and they can retry.
        Stream.tap(() =>
          Effect.sync(() => {
            if (!binding.retired) invalidateHeadObservations(cwd);
          }),
        ),
        // A rebase moves HEAD many times; refresh once for whatever arrived during a refresh.
        Stream.buffer({ capacity: 1, strategy: "sliding" }),
        Stream.mapEffect(
          Effect.fnUntraced(function* () {
            if (binding.retired) return false;
            if (!directHead && (yield* readHeadTopology(cwd))?.stamp !== binding.topology?.stamp) {
              yield* revalidateHeadWatcher(cwd).pipe(
                Effect.andThen(
                  retryCheckedOutRef(cwd, readBranchWithWatch(cwd, publishCheckedOutRef(cwd))),
                ),
                Effect.andThen(retryCheckedOutRef(cwd, reconcileCheckedOutRef(cwd))),
                Effect.forkIn(broadcasterScope),
              );
              return false;
            }
            yield* retryCheckedOutRef(cwd, readBranchWithWatch(cwd, publishCheckedOutRef(cwd)));
            return true;
          }),
        ),
        Stream.filter(Boolean),
        // Detailed status waits behind its own reads; the branch keeps up on the stage above.
        Stream.buffer({ capacity: 1, strategy: "sliding" }),
        Stream.runForEach(() => retryCheckedOutRef(cwd, reconcileCheckedOutRef(cwd))),
      );
  });

  const retireHeadWatcher = (watcher: ActiveHeadWatcher) => {
    watcher.binding.retired = true;
    liveHeadWatches.delete(watcher.ready);
  };

  const startHeadWatcher = Effect.fnUntraced(function* (
    cwd: string,
    subscriberCount: number,
    previous?: ActiveHeadWatcher,
  ): Effect.fn.Return<ActiveHeadWatcher> {
    const ready = yield* Deferred.make<void>();
    const binding: HeadWatchBinding = { headPath: null, topology: null, retired: false };
    const prepare =
      previous === undefined
        ? Effect.void
        : Fiber.interrupt(previous.fiber).pipe(Effect.andThen(workflow.invalidateStatus(cwd)));
    const fiber = yield* prepare.pipe(
      Effect.andThen(watchHead(cwd, ready, binding)),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : Effect.logWarning("VCS HEAD watch failed", {
              cwdLength: cwd.length,
              ...remoteRefreshFailureDiagnostics(cause),
            }),
      ),
      Effect.ensuring(
        Effect.gen(function* () {
          if (liveHeadWatches.delete(ready)) {
            invalidateHeadObservations(cwd);
            yield* PubSub.publish(branchChangesPubSub, { cwd });
          }
        }),
      ),
      Effect.forkIn(broadcasterScope),
    );
    fiber.addObserver(() => Deferred.doneUnsafe(ready, Exit.void));
    return { fiber, ready, binding, subscriberCount };
  });

  const revalidateHeadWatcher = Effect.fnUntraced(function* (
    cwd: string,
    checkingReuse = false,
  ): Effect.fn.Return<void> {
    while (true) {
      const watcher = (yield* SynchronizedRef.get(headWatchersRef)).get(cwd);
      if (watcher === undefined) return;
      yield* Deferred.await(watcher.ready);
      if (watcher.binding.retired) continue;
      const headPath = watcher.binding.headPath;
      const live = liveHeadWatches.has(watcher.ready);
      if (checkingReuse && live && headPath !== null && isDirectHead(cwd, headPath)) return;

      const topology = yield* readHeadTopology(cwd);
      const sameTarget =
        topology?.stamp === watcher.binding.topology?.stamp &&
        (!live ||
          topology?.stamp === "" ||
          (headPath !== null &&
            (yield* fs.exists(headPath).pipe(Effect.orElseSucceed(() => false)))));
      if (watcher.binding.retired) continue;
      if (sameTarget) return;

      const next = yield* SynchronizedRef.modifyEffect(headWatchersRef, (activeWatchers) =>
        Effect.gen(function* () {
          const previous = activeWatchers.get(cwd);
          if (previous?.binding !== watcher.binding) return [null, activeWatchers] as const;
          retireHeadWatcher(previous);
          invalidateHeadObservations(cwd);
          localRefreshResults.delete(cwd);
          upstreamReads.delete(cwd);
          yield* Ref.update(cacheRef, (cache) => {
            const nextCache = new Map(cache);
            nextCache.delete(cwd);
            return nextCache;
          });
          const replacement = yield* startHeadWatcher(cwd, previous.subscriberCount, previous);
          return [replacement, new Map(activeWatchers).set(cwd, replacement)] as const;
        }),
      );
      if (next === null) continue;
      yield* Deferred.await(next.ready);
      yield* PubSub.publish(branchChangesPubSub, { cwd });
      return;
    }
  });

  const retainHeadWatcher = Effect.fn("VcsStatusBroadcaster.retainHeadWatcher")(function* (
    cwd: string,
  ) {
    if (isNetworkPath(cwd)) return;
    const ready = yield* SynchronizedRef.modifyEffect(headWatchersRef, (activeWatchers) => {
      const existing = activeWatchers.get(cwd);
      if (existing && existing.fiber.pollUnsafe() === undefined) {
        const nextWatchers = new Map(activeWatchers).set(cwd, {
          ...existing,
          subscriberCount: existing.subscriberCount + 1,
        });
        return Effect.succeed([existing.ready, nextWatchers] as const);
      }
      // A watch that ended, say before the repository existed, restarts for everyone holding it.
      return Effect.gen(function* () {
        invalidateHeadObservations(cwd);
        const watcher = yield* startHeadWatcher(cwd, (existing?.subscriberCount ?? 0) + 1);
        return [watcher.ready, new Map(activeWatchers).set(cwd, watcher)] as const;
      });
    });
    yield* Deferred.await(ready);
    yield* revalidateHeadWatcher(cwd, true);
    if (liveHeadWatches.has(ready)) yield* PubSub.publish(branchChangesPubSub, { cwd });
  });

  const releaseHeadWatcher = Effect.fn("VcsStatusBroadcaster.releaseHeadWatcher")(function* (
    cwd: string,
  ) {
    const watcherToInterrupt = yield* SynchronizedRef.modify(headWatchersRef, (activeWatchers) => {
      const existing = activeWatchers.get(cwd);
      if (!existing) return [null, activeWatchers] as const;
      const nextWatchers = new Map(activeWatchers);
      if (existing.subscriberCount > 1) {
        nextWatchers.set(cwd, { ...existing, subscriberCount: existing.subscriberCount - 1 });
        return [null, nextWatchers] as const;
      }
      nextWatchers.delete(cwd);
      retireHeadWatcher(existing);
      // In this step, so a watch that registers next for cwd cannot lose its generation.
      if (branchConfirmedUnder.get(cwd) === existing.fiber) branchConfirmedUnder.delete(cwd);
      headGenerations.delete(cwd);
      recentBranchReads.delete(cwd);
      recentStatusReads.delete(cwd);
      return [existing.fiber, nextWatchers] as const;
    });
    if (watcherToInterrupt) {
      yield* Fiber.interrupt(watcherToInterrupt).pipe(Effect.ignore);
    }
  });

  const streamStatus: VcsStatusBroadcaster["Service"]["streamStatus"] = (input) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const cwd = yield* normalizeOpenCwd(input.cwd);
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            const previous = detailedSubscribers.get(cwd) ?? 0;
            detailedSubscribers.set(cwd, previous + 1);
          }),
          () =>
            Effect.sync(() => {
              const remaining = (detailedSubscribers.get(cwd) ?? 1) - 1;
              if (remaining === 0) detailedSubscribers.delete(cwd);
              else detailedSubscribers.set(cwd, remaining);
            }).pipe(Effect.andThen(trimCachedStatuses)),
        );
        if (input.includeRemote !== false) yield* acquireBranchChangesDemand(cwd);
        const subscription = yield* PubSub.subscribe(changesPubSub);
        // Watch before reading so a checkout in between still publishes.
        yield* Effect.acquireRelease(retainHeadWatcher(cwd), () => releaseHeadWatcher(cwd));
        const initialLocal = yield* getOrLoadLocalStatus(cwd);
        const cachedStatus = yield* getCachedStatus(cwd);
        const initialRemote = cachedStatus?.remote?.value ?? null;
        if (input.includeRemote !== false) {
          yield* retainRemotePoller(
            cwd,
            input.cwd,
            cachedStatus?.remote === null || cachedStatus?.remote === undefined,
          );
        }
        const release =
          input.includeRemote === false
            ? Effect.void
            : releaseRemotePoller(cwd, input.cwd).pipe(Effect.ignore, Effect.asVoid);

        return Stream.concat(
          Stream.make({
            _tag: "snapshot" as const,
            local: initialLocal,
            remote: initialRemote,
          }),
          Stream.fromSubscription(subscription).pipe(
            Stream.filter((event) => event.cwd === cwd),
            Stream.map((event) => event.event),
          ),
        ).pipe(Stream.ensuring(release));
      }),
    );

  const refreshBranch = Effect.fn("VcsStatusBroadcaster.refreshBranch")(function* (cwd: string) {
    if (!detailedSubscribers.has(cwd)) {
      const { refName, isRepo } = yield* refreshBranchStatusCore(cwd);
      return { refName, isRepo };
    }
    const { observation, refName, isRepo } = yield* readHeadBranch(cwd);
    yield* publishBranch(cwd, { refName, isRepo }, observation);
    yield* refreshBranchStatusCore(cwd).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("VCS branch refresh failed", {
          cwdLength: cwd.length,
          ...remoteRefreshFailureDiagnostics(cause),
        }),
      ),
      Effect.forkIn(broadcasterScope),
    );
    return { refName, isRepo };
  });

  const shareBranchRefresh = shareRefresh(
    Effect.fnUntraced(function* (cwd, passive) {
      if (passive && (yield* isFreshHeadRead(cwd, recentBranchReads.get(cwd)))) {
        const branch = branches.get(cwd);
        if (branch !== undefined) return { refName: branch.refName, isRepo: branch.isRepo };
      }
      yield* revalidateHeadWatcher(cwd);
      return yield* readBranchWithWatch(cwd, refreshBranch(cwd));
    }),
  );
  const refreshBranchStatus: VcsStatusBroadcaster["Service"]["refreshBranchStatus"] = Effect.fn(
    "VcsStatusBroadcaster.refreshBranchStatus",
  )((input) => shareBranchRefresh(input.cwd, input.passive === true));

  const branchWithWatch = Effect.fnUntraced(function* (cwd: string, branch: VcsBranchStatus) {
    const watching = (yield* readyOwnedHeadWatch(cwd)) !== undefined;
    return {
      refName: branch.refName,
      ...(branch.isRepo === undefined ? {} : { isRepo: branch.isRepo }),
      ...(watching ? { headWatchActive: true } : {}),
    };
  });

  const streamBranchStatus: VcsStatusBroadcaster["Service"]["streamBranchStatus"] = (input) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const cwd = yield* normalizeOpenCwd(input.cwd);
        const subscription = yield* PubSub.subscribe(branchChangesPubSub);
        yield* Effect.acquireRelease(retainHeadWatcher(cwd), () => releaseHeadWatcher(cwd));
        const branch = yield* readBranchWithWatch(cwd, refreshBranchStatusCore(cwd));
        return Stream.concat(
          Stream.make(yield* branchWithWatch(cwd, branch)),
          Stream.fromSubscription(subscription).pipe(
            Stream.filter(
              (event) =>
                event.cwd === cwd && (!("revision" in event) || event.revision > branch.revision),
            ),
            Stream.mapAccum(
              () => branch,
              (latest, event) => {
                const next = "refName" in event ? event : latest;
                return [next, [next]] as const;
              },
            ),
            Stream.mapEffect((latest) => branchWithWatch(cwd, latest)),
          ),
        ).pipe(
          Stream.changesWith(
            (left, right) =>
              left.refName === right.refName &&
              left.isRepo === right.isRepo &&
              left.headWatchActive === right.headWatchActive,
          ),
        );
      }),
    );

  return VcsStatusBroadcaster.of({
    streamBranchStatus,
    refreshBranchStatus,
    streamBranchChanges: Stream.fromPubSub(branchChangesPubSub).pipe(
      Stream.filter((event) => "refName" in event),
      Stream.map(({ cwd, refName }) => ({ cwd, refName })),
    ),
    getStatus,
    refreshLocalStatus,
    refreshAfterCheckout,
    refreshStatus: shareQueuedRefreshStatus,
    refreshPullRequestStatus,
    streamStatus,
  });
});

export const layer = Layer.effect(VcsStatusBroadcaster, make);
