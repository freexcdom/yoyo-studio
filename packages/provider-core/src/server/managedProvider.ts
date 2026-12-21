import {
  DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL,
  type ServerProvider,
  ServerSettingsError,
} from "@t3tools/contracts";
import { resolveServerBackgroundActivitySettings } from "@t3tools/shared/backgroundActivitySettings";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Fiber from "effect/Fiber";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Semaphore from "effect/Semaphore";

import {
  copySnapshotProvenance,
  readSnapshotRetentionKey,
  readSnapshotUsageAccountKey,
  readSnapshotUsageAccessGeneration,
  tagSnapshotUsageAccessGeneration,
} from "./driver.ts";
import * as ProviderHost from "./ProviderHost.ts";
import {
  applyUsageLimitsUpdate,
  makeUsageLimits,
  resolveUsageLimitsAfterProbe,
  withoutUsageCredits,
} from "./usageLimits.ts";
import type {
  ManagedServerProvider,
  ProviderUsageLimitsReport,
  ProviderUsageLimitsReporter,
} from "./snapshot.ts";

type ManagedProviderWithUsageReporter = ManagedServerProvider & {
  readonly usageLimitsReporterForAccount: (accountKey: string) => ProviderUsageLimitsReporter;
};

interface ProviderSnapshotState {
  readonly snapshot: ServerProvider;
  readonly enrichmentGeneration: number;
  // null preserves an explicitly cleared plan across probes and enrichment.
  readonly usageAuthLabel: string | null | undefined;
  readonly checked: boolean;
  readonly usageAccessGeneration: number;
}

function withUsageLimits(
  snapshot: ServerProvider,
  usageLimits: ServerProvider["usageLimits"],
): ServerProvider {
  const visibleLimits =
    usageLimits &&
    (snapshot.auth.status !== "authenticated" ||
      snapshot.availability === "unavailable" ||
      usageLimits.unavailable ||
      usageLimits.needsUsageAccess)
      ? withoutUsageCredits(usageLimits)
      : usageLimits;
  if (snapshot.usageLimits === visibleLimits) {
    return snapshot;
  }
  const { usageLimits: _previous, ...rest } = snapshot;
  return copySnapshotProvenance(
    snapshot,
    visibleLimits ? { ...rest, usageLimits: visibleLimits } : rest,
  );
}

function stripAuthEmail(snapshot: ServerProvider): ServerProvider {
  if (snapshot.auth.email === undefined) return snapshot;
  const { email: _email, ...restAuth } = snapshot.auth;
  return copySnapshotProvenance(snapshot, { ...snapshot, auth: restAuth });
}

function stripRestrictedUsageFields(snapshot: ServerProvider): ServerProvider {
  const hasWorkspaceId = snapshot.auth.workspaceId !== undefined;
  const hasRestrictedCredits =
    snapshot.usageLimits?.resetCredits !== undefined || snapshot.usageLimits?.credits !== undefined;
  if (!hasWorkspaceId && !hasRestrictedCredits) return snapshot;
  const nextAuth = hasWorkspaceId
    ? (() => {
        const { workspaceId: _workspaceId, ...restAuth } = snapshot.auth;
        return restAuth;
      })()
    : snapshot.auth;
  const nextUsageLimits =
    hasRestrictedCredits && snapshot.usageLimits !== undefined
      ? (() => {
          const { resetCredits: _resetCredits, ...restLimits } = snapshot.usageLimits;
          return withoutUsageCredits(restLimits);
        })()
      : snapshot.usageLimits;
  return copySnapshotProvenance(
    snapshot,
    withUsageLimits({ ...snapshot, auth: nextAuth }, nextUsageLimits),
  );
}

const FAILED_CHECK_RECHECK_DELAY = "30 seconds";

/**
 * True inside a `checkProvider` whose failure over a ready provider is discarded for a recheck.
 * A provider that also records check results in its own state must leave that failure out of it.
 */
export const DeferringFailedCheck = Context.Reference<boolean>("t3/provider/DeferringFailedCheck", {
  defaultValue: () => false,
});

export const makeManagedServerProvider = Effect.fn("makeManagedServerProvider")(function* <
  Settings,
>(input: {
  readonly resolveMaintenance: ManagedServerProvider["resolveMaintenance"];
  readonly getSettings: Effect.Effect<Settings, ServerSettingsError>;
  readonly streamSettings: Stream.Stream<Settings>;
  readonly haveSettingsChanged: (previous: Settings, next: Settings) => boolean;
  readonly initialSnapshot: (settings: Settings) => Effect.Effect<ServerProvider>;
  readonly checkProvider: Effect.Effect<ServerProvider, ServerSettingsError>;
  readonly checkUsageLimits?: Effect.Effect<ServerProvider["usageLimits"]>;
  readonly invalidateUsageCache?: Effect.Effect<void>;
  readonly usageAccess?: Effect.Effect<boolean>;
  readonly usageAccessGeneration?: Effect.Effect<number>;
  readonly usageAccessPolicy?: "needsUsageAccess" | "stripRestrictedFields";
  readonly isUsageAccessGated?: () => boolean;
  /** True when `auth.email` is derived solely from usageAccess-gated sign-in files (e.g. Grok). */
  readonly clearAuthEmailOnUsageRevoke?: boolean;
  readonly enrichSnapshot?: (input: {
    readonly settings: Settings;
    readonly snapshot: ServerProvider;
    readonly getSnapshot: Effect.Effect<ServerProvider>;
    readonly publishSnapshot: (snapshot: ServerProvider) => Effect.Effect<void>;
  }) => Effect.Effect<void>;
  readonly refreshInterval?: Duration.Input;
  readonly refreshOnInterval?: boolean | ((snapshot: ServerProvider) => boolean);
  readonly checkProviderOnSettingsChange?: (previous: Settings, next: Settings) => boolean;
}): Effect.fn.Return<
  ManagedProviderWithUsageReporter,
  ServerSettingsError,
  Scope.Scope | ProviderHost.ProviderHost
> {
  const host = yield* ProviderHost.ProviderHost;
  const refreshSemaphore = yield* Semaphore.make(1);
  const usageRefreshQueued = yield* Ref.make<symbol | null>(null);
  const changesPubSub = yield* Effect.acquireRelease(
    PubSub.unbounded<ServerProvider>(),
    PubSub.shutdown,
  );
  const readUsageAccessState = Effect.gen(function* () {
    const allowed = input.usageAccess ? yield* input.usageAccess : true;
    const generation = input.usageAccessGeneration ? yield* input.usageAccessGeneration : 0;
    return { allowed, generation };
  });
  const isUsageAccessGated = () =>
    input.usageAccessPolicy !== undefined && (input.isUsageAccessGated?.() ?? true);
  const hasUsageAccessGenerationTracking = () =>
    isUsageAccessGated() || input.usageAccessGeneration !== undefined;

  const tagIfGated = (snapshot: ServerProvider, generation: number): ServerProvider =>
    hasUsageAccessGenerationTracking()
      ? tagSnapshotUsageAccessGeneration(snapshot, generation)
      : snapshot;

  const initialAccess = yield* readUsageAccessState;
  const initialSettings = yield* input.getSettings;
  const initial = yield* input.initialSnapshot(initialSettings);
  const initialSnapshot = tagIfGated(
    withUsageLimits(initial, initial.usageLimits),
    initialAccess.generation,
  );
  const snapshotStateRef = yield* Ref.make<ProviderSnapshotState>({
    snapshot: initialSnapshot,
    enrichmentGeneration: 0,
    usageAuthLabel: undefined,
    checked: false,
    usageAccessGeneration: initialAccess.generation,
  });
  const settingsRef = yield* Ref.make(initialSettings);
  const recheckPendingRef = yield* Ref.make(false);
  const enrichmentFiberRef = yield* Ref.make<Fiber.Fiber<void, unknown> | null>(null);
  const scope = yield* Effect.scope;

  const projectSnapshotForLiveUsageAccess = (
    snapshot: ServerProvider,
    snapshotUsageAccessGeneration: number,
  ): Effect.Effect<ServerProvider> => {
    if (!isUsageAccessGated()) {
      return Effect.succeed(snapshot);
    }
    return Effect.gen(function* () {
      const currentAccess = yield* readUsageAccessState;
      const revoked =
        !currentAccess.allowed || currentAccess.generation !== snapshotUsageAccessGeneration;
      if (!revoked) {
        return snapshot;
      }
      let next = snapshot;
      if (input.usageAccessPolicy === "stripRestrictedFields") {
        next = stripRestrictedUsageFields(next);
      } else if (input.usageAccessPolicy === "needsUsageAccess") {
        const limits = next.usageLimits;
        if (
          limits !== undefined &&
          limits.needsUsageAccess !== true &&
          limits.unavailable?.reason !== "unsupported"
        ) {
          next = withUsageLimits(next, {
            checkedAt: limits.checkedAt,
            windows: [],
            needsUsageAccess: true,
          });
        }
      }
      if (input.clearAuthEmailOnUsageRevoke === true) {
        next = stripAuthEmail(next);
      }
      return next;
    });
  };

  const sanitizeSnapshot = (snapshot: ServerProvider): Effect.Effect<ServerProvider> => {
    const sanitized = withUsageLimits(snapshot, snapshot.usageLimits);
    if (!isUsageAccessGated()) {
      return Effect.succeed(sanitized);
    }
    return Ref.get(snapshotStateRef).pipe(
      Effect.flatMap((state) =>
        projectSnapshotForLiveUsageAccess(
          sanitized,
          readSnapshotUsageAccessGeneration(snapshot) ?? state.usageAccessGeneration,
        ),
      ),
    );
  };

  const stopSnapshotEnrichment = Effect.fn("stopSnapshotEnrichment")(function* () {
    const previousFiber = yield* Ref.getAndSet(enrichmentFiberRef, null);
    if (previousFiber) {
      yield* Fiber.interrupt(previousFiber).pipe(Effect.ignore);
    }
  });

  const cancelSnapshotEnrichment = Effect.fn("cancelSnapshotEnrichment")(function* () {
    const previousFiber = yield* Ref.getAndSet(enrichmentFiberRef, null);
    if (previousFiber) {
      yield* Fiber.interrupt(previousFiber).pipe(Effect.ignore, Effect.forkIn(scope));
    }
  });

  const publishEnrichedSnapshot = Effect.fn("publishEnrichedSnapshot")(function* (
    generation: number,
    startedAccess: { readonly allowed: boolean; readonly generation: number },
    nextSnapshot: ServerProvider,
  ) {
    const currentAccess = yield* readUsageAccessState;
    if (
      isUsageAccessGated() &&
      (currentAccess.generation !== startedAccess.generation ||
        (startedAccess.allowed && !currentAccess.allowed))
    ) {
      return;
    }
    const allowedNow = currentAccess.allowed;
    let sanitizedNext =
      input.usageAccessPolicy === "stripRestrictedFields" && !allowedNow
        ? stripRestrictedUsageFields(nextSnapshot)
        : nextSnapshot;
    if (input.clearAuthEmailOnUsageRevoke === true && !allowedNow) {
      sanitizedNext = stripAuthEmail(sanitizedNext);
    }
    const snapshotToPublish = yield* Ref.modify(snapshotStateRef, (state) => {
      if (state.enrichmentGeneration !== generation) {
        return [null, state] as const;
      }
      // Enrichment must not revert usage updates newer than its input snapshot.
      const provenanceSource =
        readSnapshotRetentionKey(sanitizedNext) !== undefined ||
        sanitizedNext.checkedAt !== state.snapshot.checkedAt
          ? sanitizedNext
          : state.snapshot;
      const merged = tagIfGated(
        copySnapshotProvenance(
          provenanceSource,
          withUsageLimits(
            state.usageAuthLabel === undefined
              ? sanitizedNext
              : copySnapshotProvenance(sanitizedNext, {
                  ...sanitizedNext,
                  auth: { ...sanitizedNext.auth, label: state.usageAuthLabel ?? undefined },
                }),
            state.snapshot.usageLimits,
          ),
        ),
        state.usageAccessGeneration,
      );
      if (Equal.equals(state.snapshot, merged)) {
        return [null, state] as const;
      }
      return [merged, { ...state, snapshot: merged }] as const;
    });
    if (snapshotToPublish === null) {
      return;
    }
    yield* PubSub.publish(changesPubSub, snapshotToPublish);
  });

  const restartSnapshotEnrichment = Effect.fn("restartSnapshotEnrichment")(function* (
    settings: Settings,
    snapshot: ServerProvider,
    generation: number,
  ) {
    yield* stopSnapshotEnrichment();

    if (!input.enrichSnapshot || !snapshot.enabled) {
      return;
    }

    const startedAccess = yield* readUsageAccessState;
    const fiber = yield* input
      .enrichSnapshot({
        settings,
        snapshot,
        getSnapshot: Ref.get(snapshotStateRef).pipe(Effect.map((state) => state.snapshot)),
        publishSnapshot: (nextSnapshot) =>
          publishEnrichedSnapshot(generation, startedAccess, nextSnapshot),
      })
      .pipe(Effect.ignoreCause({ log: true }), Effect.forkIn(scope));

    yield* Ref.set(enrichmentFiberRef, fiber);
  });

  const applySnapshotBase = Effect.fn("applySnapshot")(function* (
    nextSettings: Settings,
    options?: { readonly forceRefresh?: boolean; readonly deferFailure?: boolean },
  ) {
    const previousSettings = yield* Ref.get(settingsRef);
    const settingsChanged =
      options?.forceRefresh === true || input.haveSettingsChanged(previousSettings, nextSettings);
    // Nothing watches credential files, so any settings apply rechecks a failed sign-in.
    const { snapshot: currentSnapshot } = yield* Ref.get(snapshotStateRef);
    const forceRefresh =
      options?.forceRefresh === true ||
      (currentSnapshot.enabled && currentSnapshot.auth.status === "unauthenticated");
    if (!forceRefresh && !settingsChanged) {
      yield* Ref.set(settingsRef, nextSettings);
      return yield* Ref.get(snapshotStateRef).pipe(Effect.map((state) => state.snapshot));
    }

    if (
      !forceRefresh &&
      input.checkProviderOnSettingsChange?.(previousSettings, nextSettings) === false
    ) {
      const state = yield* Ref.get(snapshotStateRef);
      const nextGeneration = state.enrichmentGeneration + 1;
      yield* Ref.set(snapshotStateRef, {
        ...state,
        enrichmentGeneration: nextGeneration,
      });
      yield* Ref.set(settingsRef, nextSettings);
      yield* restartSnapshotEnrichment(nextSettings, state.snapshot, nextGeneration);
      return state.snapshot;
    }

    // A probe without usage must not erase a report published while its I/O was in flight.
    const accessAtStart = yield* readUsageAccessState;
    const usageBeforeProbe = (yield* Ref.get(snapshotStateRef)).snapshot.usageLimits;
    const probedSnapshot = yield* input.checkProvider.pipe(
      Effect.provideService(DeferringFailedCheck, options?.deferFailure === true),
    );
    const accessAtEnd = yield* readUsageAccessState;
    const usageStale =
      isUsageAccessGated() &&
      (!accessAtEnd.allowed || accessAtEnd.generation !== accessAtStart.generation);
    // One failed periodic check over a ready provider is often transient; recheck before showing it.
    if (
      options?.deferFailure === true &&
      probedSnapshot.status === "error" &&
      probedSnapshot.auth.status !== "unauthenticated"
    ) {
      const { snapshot } = yield* Ref.get(snapshotStateRef);
      if (snapshot.enabled && snapshot.status === "ready") {
        yield* Ref.set(recheckPendingRef, true);
        return snapshot;
      }
    }
    let effectiveProbedSnapshot =
      usageStale && input.usageAccessPolicy === "stripRestrictedFields"
        ? stripRestrictedUsageFields(probedSnapshot)
        : probedSnapshot;
    if (usageStale && input.clearAuthEmailOnUsageRevoke === true) {
      effectiveProbedSnapshot = stripAuthEmail(effectiveProbedSnapshot);
    }
    const { snapshot: nextSnapshot, generation: nextGeneration } = yield* Ref.modify(
      snapshotStateRef,
      (state) => {
        const generation = input.enrichSnapshot
          ? state.enrichmentGeneration + 1
          : state.enrichmentGeneration;
        // Failed reads retain limits only for the same account and original workspace.
        const previous = state.snapshot.auth;
        const differs = (a: string | undefined, b: string | undefined) =>
          a !== undefined && b !== undefined && a !== b;
        const previousAccountKey = readSnapshotUsageAccountKey(state.snapshot);
        const nextAccountKey = readSnapshotUsageAccountKey(effectiveProbedSnapshot);
        const previousRetentionKey = readSnapshotRetentionKey(state.snapshot);
        const codexAccountChanged =
          previousAccountKey !== undefined && nextAccountKey !== undefined
            ? previousAccountKey !== nextAccountKey
            : previousRetentionKey !== undefined &&
              previousRetentionKey !== readSnapshotRetentionKey(effectiveProbedSnapshot);
        const switchedAccount =
          (state.snapshot.driver === "codex" && codexAccountChanged) ||
          (previous.profileId !== undefined &&
            previous.profileId !== effectiveProbedSnapshot.auth.profileId) ||
          differs(
            effectiveProbedSnapshot.auth.email?.toLowerCase(),
            previous.email?.toLowerCase(),
          ) ||
          (effectiveProbedSnapshot.auth.workspaceId !== undefined &&
            effectiveProbedSnapshot.auth.workspaceId !== previous.workspaceId);
        let usageLimits: ServerProvider["usageLimits"];
        let usageAuthLabel: string | null | undefined;
        let retainWorkspaceId = true;
        if (usageStale && input.usageAccessPolicy === "needsUsageAccess") {
          retainWorkspaceId = false;
          if (!accessAtEnd.allowed) {
            usageLimits = state.snapshot.usageLimits?.needsUsageAccess
              ? state.snapshot.usageLimits
              : {
                  checkedAt: effectiveProbedSnapshot.checkedAt,
                  windows: [],
                  needsUsageAccess: true as const,
                };
            usageAuthLabel = undefined;
          } else {
            // Revoked and re-granted while in flight: never commit pre-revocation limits.
            usageLimits =
              state.usageAccessGeneration !== accessAtEnd.generation
                ? state.snapshot.usageLimits?.needsUsageAccess
                  ? state.snapshot.usageLimits
                  : {
                      checkedAt: effectiveProbedSnapshot.checkedAt,
                      windows: [],
                      needsUsageAccess: true as const,
                    }
                : state.snapshot.usageLimits;
            usageAuthLabel =
              state.usageAccessGeneration !== accessAtEnd.generation
                ? undefined
                : state.usageAuthLabel;
          }
        } else {
          const targetGeneration = usageStale ? accessAtEnd.generation : accessAtStart.generation;
          const priorMatchesAccessGeneration =
            !hasUsageAccessGenerationTracking() || state.usageAccessGeneration === targetGeneration;
          if (
            !priorMatchesAccessGeneration ||
            (usageStale && input.usageAccessPolicy === "stripRestrictedFields")
          ) {
            retainWorkspaceId = false;
          }
          const publishedForMerge = !priorMatchesAccessGeneration
            ? undefined
            : usageStale && input.usageAccessPolicy === "stripRestrictedFields"
              ? stripRestrictedUsageFields(state.snapshot).usageLimits
              : state.snapshot.usageLimits;
          usageLimits = switchedAccount
            ? effectiveProbedSnapshot.usageLimits
            : effectiveProbedSnapshot.usageLimits === undefined &&
                state.snapshot.usageLimits !== usageBeforeProbe
              ? publishedForMerge
              : resolveUsageLimitsAfterProbe({
                  published: publishedForMerge,
                  probed: effectiveProbedSnapshot.usageLimits,
                });
          usageAuthLabel =
            priorMatchesAccessGeneration &&
            !switchedAccount &&
            usageLimits?.checkedAt === state.snapshot.usageLimits?.checkedAt
              ? state.usageAuthLabel
              : undefined;
        }
        const workspaceId =
          !retainWorkspaceId || usageLimits === effectiveProbedSnapshot.usageLimits
            ? undefined
            : state.snapshot.auth.workspaceId;
        const labeledProbe =
          usageAuthLabel === undefined
            ? effectiveProbedSnapshot
            : copySnapshotProvenance(effectiveProbedSnapshot, {
                ...effectiveProbedSnapshot,
                auth: { ...effectiveProbedSnapshot.auth, label: usageAuthLabel ?? undefined },
              });
        const nextUsageAccessGeneration = usageStale
          ? accessAtEnd.generation
          : accessAtStart.generation;
        const snapshot = tagIfGated(
          withUsageLimits(
            workspaceId && !effectiveProbedSnapshot.auth.workspaceId
              ? copySnapshotProvenance(labeledProbe, {
                  ...labeledProbe,
                  auth: { ...labeledProbe.auth, workspaceId },
                })
              : labeledProbe,
            usageLimits,
          ),
          nextUsageAccessGeneration,
        );
        return [
          { snapshot, generation },
          {
            snapshot,
            enrichmentGeneration: generation,
            usageAuthLabel,
            checked: true,
            usageAccessGeneration: nextUsageAccessGeneration,
          },
        ] as const;
      },
    );
    yield* Ref.set(settingsRef, nextSettings);
    yield* PubSub.publish(changesPubSub, nextSnapshot);
    yield* restartSnapshotEnrichment(nextSettings, nextSnapshot, nextGeneration);
    return yield* projectSnapshotForLiveUsageAccess(
      nextSnapshot,
      readSnapshotUsageAccessGeneration(nextSnapshot) ?? accessAtEnd.generation,
    );
  });
  const applySnapshot = (nextSettings: Settings, options?: { readonly forceRefresh?: boolean }) =>
    refreshSemaphore.withPermits(1)(applySnapshotBase(nextSettings, options));

  // Providers call this on every token-usage tick, usually without changing the snapshot.
  const applyUsageLimits = Effect.fnUntraced(function* (
    update: ProviderUsageLimitsReport,
    accountKey?: string,
  ) {
    const currentAccess = yield* readUsageAccessState;
    if (
      !update.needsUsageAccess &&
      input.usageAccessPolicy === "needsUsageAccess" &&
      isUsageAccessGated() &&
      !currentAccess.allowed
    ) {
      return false;
    }
    const revokeEnrichment = update.needsUsageAccess === true && isUsageAccessGated();
    const [snapshotToPublish, accepted] = yield* Ref.modify<
      ProviderSnapshotState,
      readonly [ServerProvider | null, boolean]
    >(snapshotStateRef, (state) => {
      if (
        accountKey !== undefined &&
        (state.snapshot.auth.status !== "authenticated" ||
          accountKey !== readSnapshotUsageAccountKey(state.snapshot))
      ) {
        return [[null, false], state] as const;
      }
      const complete = update.complete && update.windows.length > 0;
      const priorMatchesAccessGeneration =
        !hasUsageAccessGenerationTracking() ||
        state.usageAccessGeneration === currentAccess.generation;
      const previous = priorMatchesAccessGeneration ? state.snapshot.usageLimits : undefined;
      const creditsAllowed =
        state.snapshot.auth.status === "authenticated" &&
        (!isUsageAccessGated() || currentAccess.allowed);
      const resolvedLimits = update.needsUsageAccess
        ? previous?.needsUsageAccess
          ? previous
          : { checkedAt: update.checkedAt, windows: [], needsUsageAccess: true as const }
        : update.probed !== undefined
          ? resolveUsageLimitsAfterProbe({
              published: previous,
              probed: update.probed,
            })
          : complete
            ? makeUsageLimits(update)
            : applyUsageLimitsUpdate({
                previous,
                update: creditsAllowed ? update : { windows: update.windows },
                checkedAt: update.checkedAt,
              });
      const usageLimits =
        resolvedLimits && !creditsAllowed ? withoutUsageCredits(resolvedLimits) : resolvedLimits;
      const accepted =
        update.credits != null
          ? usageLimits?.credits?.checkedAt === (update.credits.checkedAt ?? update.checkedAt) &&
            usageLimits.credits !== previous?.credits
          : !previous?.needsUsageAccess && previous?.unavailable?.reason !== "unsupported";
      let nextSnapshotBase = state.snapshot;
      if (!priorMatchesAccessGeneration) {
        if (input.usageAccessPolicy === "stripRestrictedFields") {
          nextSnapshotBase = stripRestrictedUsageFields(nextSnapshotBase);
        }
        if (input.clearAuthEmailOnUsageRevoke === true) {
          nextSnapshotBase = stripAuthEmail(nextSnapshotBase);
        }
      }
      const clearEmail =
        update.needsUsageAccess === true &&
        input.clearAuthEmailOnUsageRevoke === true &&
        nextSnapshotBase.auth.email !== undefined;
      if (clearEmail) {
        nextSnapshotBase = stripAuthEmail(nextSnapshotBase);
      }
      const strippedBase = nextSnapshotBase !== state.snapshot;
      const { auth } = nextSnapshotBase;
      const label = update.windows.length > 0 ? update.authLabel : undefined;
      const relabel =
        (label !== undefined ||
          ((complete || !priorMatchesAccessGeneration) && state.usageAuthLabel !== undefined)) &&
        label !== auth.label;
      const nextEnrichmentGeneration = revokeEnrichment
        ? state.enrichmentGeneration + 1
        : state.enrichmentGeneration;
      const nextUsageAccessGeneration =
        revokeEnrichment ||
        update.needsUsageAccess ||
        update.windows.length > 0 ||
        update.credits !== undefined ||
        update.probed
          ? currentAccess.generation
          : state.usageAccessGeneration;
      if (usageLimits === state.snapshot.usageLimits && !relabel && !strippedBase) {
        return [
          [null, accepted],
          revokeEnrichment || nextUsageAccessGeneration !== state.usageAccessGeneration
            ? {
                ...state,
                enrichmentGeneration: nextEnrichmentGeneration,
                usageAccessGeneration: nextUsageAccessGeneration,
              }
            : state,
        ] as const;
      }
      const snapshot = tagIfGated(
        withUsageLimits(
          relabel
            ? copySnapshotProvenance(nextSnapshotBase, {
                ...nextSnapshotBase,
                auth: { ...nextSnapshotBase.auth, label },
              })
            : nextSnapshotBase,
          usageLimits,
        ),
        nextUsageAccessGeneration,
      );
      return [
        [snapshot, accepted],
        {
          ...state,
          snapshot,
          enrichmentGeneration: nextEnrichmentGeneration,
          usageAuthLabel:
            label ?? (complete || !priorMatchesAccessGeneration ? null : state.usageAuthLabel),
          usageAccessGeneration: nextUsageAccessGeneration,
        },
      ] as const;
    });
    if (snapshotToPublish !== null) {
      yield* PubSub.publish(changesPubSub, snapshotToPublish);
    }
    if (revokeEnrichment && (accountKey === undefined || accepted)) {
      yield* cancelSnapshotEnrichment();
    }
    return accepted;
  });

  const usageLimitsReporterForAccount =
    (accountKey: string): ProviderUsageLimitsReporter =>
    (update) =>
      applyUsageLimits(update, accountKey);

  const refreshSnapshot = Effect.fn("refreshSnapshot")(function* () {
    const nextSettings = yield* input.getSettings;
    return yield* applySnapshot(nextSettings, { forceRefresh: true });
  });

  const queueUsageRefresh = Effect.fn("ManagedServerProvider.queueUsageRefresh")(function* () {
    // An in-flight refresh may have read cached usage, so one refresh waits behind it.
    const claim = Symbol();
    const release = Ref.update(usageRefreshQueued, (queued) => (queued === claim ? null : queued));
    yield* Effect.uninterruptibleMask((restore) =>
      Ref.modify(usageRefreshQueued, (queued) => [queued !== null, queued ?? claim]).pipe(
        Effect.flatMap((held) =>
          held
            ? Effect.void
            : restore(
                refreshSemaphore.withPermits(1)(
                  release.pipe(
                    Effect.andThen(input.invalidateUsageCache ?? Effect.void),
                    Effect.andThen(input.getSettings),
                    Effect.flatMap((settings) =>
                      applySnapshotBase(settings, { forceRefresh: true }),
                    ),
                  ),
                ),
              ).pipe(Effect.onInterrupt(() => release)),
        ),
      ),
    );
  });

  const refreshUsage = Effect.fn("ManagedServerProvider.refreshUsage")(function* () {
    const { snapshot } = yield* Ref.get(snapshotStateRef);
    if (
      !snapshot.enabled ||
      !snapshot.usageLimits ||
      snapshot.usageLimits.unavailable?.reason === "unsupported"
    )
      return;
    yield* queueUsageRefresh();
  });

  const onUsageAccessChanged: NonNullable<ManagedServerProvider["onUsageAccessChanged"]> =
    Effect.fn("ManagedServerProvider.onUsageAccessChanged")(function* (allowed) {
      yield* input.invalidateUsageCache ?? Effect.void;
      const { snapshot } = yield* Ref.get(snapshotStateRef);
      if (!snapshot.enabled) return;
      if (!allowed) {
        if (input.usageAccessPolicy === "needsUsageAccess" && isUsageAccessGated()) {
          const checkedAt = DateTime.formatIso(yield* DateTime.now);
          yield* applyUsageLimits({ checkedAt, windows: [], needsUsageAccess: true });
          return;
        }
        if (input.usageAccessPolicy === "stripRestrictedFields") {
          const currentAccess = yield* readUsageAccessState;
          const sanitizedToPublish = yield* Ref.modify(snapshotStateRef, (state) => {
            let sanitized = stripRestrictedUsageFields(state.snapshot);
            if (input.clearAuthEmailOnUsageRevoke === true) {
              sanitized = stripAuthEmail(sanitized);
            }
            const nextEnrichmentGeneration = state.enrichmentGeneration + 1;
            const taggedSanitized = tagIfGated(sanitized, currentAccess.generation);
            if (sanitized === state.snapshot) {
              return [
                null,
                {
                  ...state,
                  enrichmentGeneration: nextEnrichmentGeneration,
                  usageAccessGeneration: currentAccess.generation,
                },
              ] as const;
            }
            return [
              taggedSanitized,
              {
                ...state,
                snapshot: taggedSanitized,
                enrichmentGeneration: nextEnrichmentGeneration,
                usageAccessGeneration: currentAccess.generation,
              },
            ] as const;
          });
          if (sanitizedToPublish !== null) {
            yield* PubSub.publish(changesPubSub, sanitizedToPublish);
          }
          yield* cancelSnapshotEnrichment();
          return;
        }
        yield* refreshUsage();
        return;
      }
      if (snapshot.usageLimits?.unavailable?.reason === "unsupported") return;
      yield* queueUsageRefresh();
    });

  const needsUsageRecovery = (snapshot: ServerProvider) =>
    input.checkUsageLimits !== undefined &&
    snapshot.installed &&
    snapshot.status === "ready" &&
    snapshot.auth.status === "authenticated" &&
    snapshot.usageLimits?.unavailable?.reason === "probeFailed";

  const needsProviderRefresh = (snapshot: ServerProvider) =>
    input.refreshOnInterval !== false &&
    (typeof input.refreshOnInterval !== "function" || input.refreshOnInterval(snapshot));

  const refreshOnInterval = Effect.fn("ManagedServerProvider.refreshOnInterval")(function* (
    deferFailure: boolean,
  ) {
    const { snapshot } = yield* Ref.get(snapshotStateRef);
    if (!snapshot.enabled) return;
    if (!needsUsageRecovery(snapshot) || !input.checkUsageLimits) {
      if (needsProviderRefresh(snapshot)) {
        yield* applySnapshotBase(yield* input.getSettings, { forceRefresh: true, deferFailure });
      }
      return;
    }
    const accessAtStart = yield* readUsageAccessState;
    const probed = yield* input.checkUsageLimits;
    const accessAtEnd = yield* readUsageAccessState;
    if (
      isUsageAccessGated() &&
      (!accessAtEnd.allowed || accessAtEnd.generation !== accessAtStart.generation)
    ) {
      if (!accessAtEnd.allowed && input.usageAccessPolicy === "needsUsageAccess") {
        const checkedAt = DateTime.formatIso(yield* DateTime.now);
        yield* applyUsageLimits({ checkedAt, windows: [], needsUsageAccess: true });
      }
      return;
    }
    const next = yield* Ref.modify(snapshotStateRef, (state) => {
      const priorMatchesAccessGeneration =
        !hasUsageAccessGenerationTracking() ||
        state.usageAccessGeneration === accessAtStart.generation;
      const published = priorMatchesAccessGeneration ? state.snapshot.usageLimits : undefined;
      const usageLimits = resolveUsageLimitsAfterProbe({
        published,
        probed,
      });
      let baseSnapshot = state.snapshot;
      if (!priorMatchesAccessGeneration) {
        if (input.usageAccessPolicy === "stripRestrictedFields") {
          baseSnapshot = stripRestrictedUsageFields(baseSnapshot);
        }
        if (input.clearAuthEmailOnUsageRevoke === true) {
          baseSnapshot = stripAuthEmail(baseSnapshot);
        }
      }
      const snapshot = tagIfGated(
        withUsageLimits(baseSnapshot, usageLimits),
        accessAtEnd.generation,
      );
      return [
        snapshot,
        {
          ...state,
          snapshot,
          ...(priorMatchesAccessGeneration ? {} : { usageAuthLabel: undefined }),
          usageAccessGeneration: accessAtEnd.generation,
        },
      ] as const;
    });
    yield* PubSub.publish(changesPubSub, next);
  });

  const shouldRefreshOnInterval = Effect.gen(function* () {
    const state = yield* Ref.get(snapshotStateRef);
    // A disabled instance has nothing to probe; a periodic check would only
    // republish a snapshot that differs in checkedAt.
    if (
      !state.snapshot.enabled ||
      (!needsUsageRecovery(state.snapshot) && !needsProviderRefresh(state.snapshot))
    ) {
      return false;
    }
    const instanceId = state.snapshot.instanceId;
    const [genericDemand, instanceDemand] = yield* Effect.all([
      host.shouldRunBackgroundWork({ type: "provider-status" }),
      host.shouldRunBackgroundWork({ type: "provider-status", instanceId }),
    ]);
    return genericDemand || instanceDemand;
  });

  const getRefreshInterval =
    input.refreshInterval !== undefined
      ? Effect.succeed(input.refreshInterval)
      : host.settings.get.pipe(
          Effect.map(
            (settings) =>
              resolveServerBackgroundActivitySettings(settings).providerHealthRefreshInterval,
          ),
          Effect.orElseSucceed(() => DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL),
        );

  const refreshIntervalChanges = yield* Queue.sliding<void>(1);
  if (input.refreshInterval === undefined) {
    const serverSettingsChanges = yield* host.settings.subscribe;
    yield* serverSettingsChanges.pipe(
      Stream.map((settings) =>
        Duration.toMillis(
          resolveServerBackgroundActivitySettings(settings).providerHealthRefreshInterval,
        ),
      ),
      Stream.changes,
      Stream.runForEach(() => Queue.offer(refreshIntervalChanges, undefined).pipe(Effect.asVoid)),
      Effect.forkScoped,
    );
  }

  // A failed check must not end this subscription: the next settings change
  // retries, like the periodic and initial checks below.
  yield* Stream.runForEach(input.streamSettings, (nextSettings) =>
    Effect.asVoid(applySnapshot(nextSettings)).pipe(Effect.ignoreCause({ log: true })),
  ).pipe(Effect.forkScoped);

  yield* Effect.forever(
    Effect.all([getRefreshInterval, Ref.getAndSet(recheckPendingRef, false)]).pipe(
      Effect.flatMap(([configuredInterval, recheckPending]) => {
        const refreshInterval = recheckPending ? FAILED_CHECK_RECHECK_DELAY : configuredInterval;
        // @effect-diagnostics-next-line raceFirstWithSleepToTimeout:off - races the interval against a settings-change signal, not a timeout
        return Effect.raceFirst(
          Effect.sleep(
            Duration.toMillis(Duration.fromInputUnsafe(refreshInterval)) <= 0
              ? "60 seconds"
              : refreshInterval,
          ).pipe(Effect.as(true)),
          Queue.take(refreshIntervalChanges).pipe(Effect.as(false)),
        ).pipe(
          Effect.flatMap((intervalElapsed) =>
            intervalElapsed && Duration.toMillis(Duration.fromInputUnsafe(refreshInterval)) > 0
              ? shouldRefreshOnInterval.pipe(
                  Effect.flatMap((shouldRefresh) =>
                    shouldRefresh
                      ? refreshSemaphore.withPermits(1)(refreshOnInterval(!recheckPending))
                      : Effect.void,
                  ),
                )
              : Effect.void,
          ),
        );
      }),
      Effect.ignoreCause({ log: true }),
    ),
  ).pipe(Effect.forkScoped);

  // Probes spawn provider CLIs; starting them during server startup slows the first client load.
  // Read under the instance lock, so a settings check cannot be overwritten with older settings.
  const startupCheck = refreshSemaphore.withPermits(1)(
    Ref.get(settingsRef).pipe(
      Effect.flatMap((settings) => applySnapshotBase(settings, { forceRefresh: true })),
    ),
  );
  const staggeredStartupCheck =
    host.startupProbeSlots === undefined
      ? startupCheck
      : host.settings.get.pipe(
          Effect.map((settings) => {
            const id = initialSnapshot.instanceId;
            if (settings.defaultModelSelection?.instanceId === id) return 0;
            if (
              initialSnapshot.enabled &&
              (settings.fallbackModelSelection?.instanceId === id ||
                initialSnapshot.driver === "codex" ||
                initialSnapshot.driver === "claude")
            )
              return 350;
            return 1500;
          }),
          Effect.orElseSucceed(() => 1500),
          Effect.flatMap((delay) =>
            delay === 0 ? Effect.void : Effect.sleep(Duration.millis(delay)),
          ),
          Effect.andThen(host.startupProbeSlots.withPermits(1)(startupCheck)),
        );
  yield* (host.awaitServerReady ?? Effect.void).pipe(
    Effect.andThen(staggeredStartupCheck),
    Effect.ignoreCause({ log: true }),
    Effect.forkScoped,
  );

  return {
    resolveMaintenance: input.resolveMaintenance,
    getSnapshot: Ref.get(snapshotStateRef).pipe(
      Effect.flatMap((state) =>
        projectSnapshotForLiveUsageAccess(state.snapshot, state.usageAccessGeneration),
      ),
    ),
    sanitizeSnapshot,
    isAwaitingFirstCheck: Ref.get(snapshotStateRef).pipe(Effect.map((state) => !state.checked)),
    refresh: input
      .resolveMaintenance({ fresh: true })
      .pipe(Effect.andThen(refreshSnapshot), Effect.tapError(Effect.logError), Effect.orDie),
    applyUsageLimits: (update) => applyUsageLimits(update).pipe(Effect.asVoid),
    usageLimitsReporterForAccount,
    refreshUsage: () => refreshUsage(),
    onUsageAccessChanged,
    get streamChanges() {
      return Stream.fromPubSub(changesPubSub).pipe(Stream.mapEffect(sanitizeSnapshot));
    },
  } satisfies ManagedProviderWithUsageReporter;
});
