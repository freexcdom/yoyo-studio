import {
  defaultInstanceIdForDriver,
  isProviderWorkspaceSnapshotCurrent,
  isProviderWorkspaceSnapshotPending,
  ProviderDriverKind,
  type ProviderInstanceId,
  type SecretReference,
  type ServerProvider,
  type ServerProviderUpdateState,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Semaphore from "effect/Semaphore";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as ModelManifest from "./ModelManifest.ts";
import { applyProviderCompatibility } from "./providerCompatibility.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import {
  applySkillDisablePolicyToProviderSnapshot,
  hasAnySkillPolicySettings,
  sameSkillDisableSettings,
  type SkillPolicySettings,
} from "../skills/skillDisableFilter.ts";
import { refreshPathFromLoginShell, refreshWindowsPath } from "../os-jank.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderInstanceRegistryMutator from "./ProviderInstanceRegistryMutator.ts";
import {
  hydrateCachedProvider,
  isCachedProviderCorrelated,
  orderProviderSnapshots,
  readProviderStatusCacheEntry,
  resolveProviderStatusCachePath,
  writeProviderStatusCache,
} from "./providerStatusCache.ts";
import {
  copySnapshotProvenance,
  readSnapshotInstanceOwner,
  readSnapshotRetentionKey,
  shouldDisallowSnapshotModelRetention,
  tagSnapshotRetentionKey,
  type ProviderInstance,
  type ProviderWorkspaceSnapshot,
} from "@t3tools/provider-core/server/driver";
import {
  makeManualOnlyProviderMaintenanceCapabilities,
  type ProviderMaintenanceCapabilities,
  latestProviderVersionCacheKeys,
} from "@t3tools/provider-core/server/maintenanceResolver";
import type { ProviderSnapshotSource } from "./builtInProviderCatalog.ts";

export type ProviderMaintenanceActionKind = "update";

export class ProviderRegistry extends Context.Service<
  ProviderRegistry,
  {
    readonly getProviders: Effect.Effect<ReadonlyArray<ServerProvider>>;

    readonly refresh: (
      provider?: ProviderDriverKind,
    ) => Effect.Effect<ReadonlyArray<ServerProvider>>;

    /** Unknown instance ids return the cached list without error. */
    readonly refreshInstance: (
      instanceId: ProviderInstanceId,
    ) => Effect.Effect<ReadonlyArray<ServerProvider>>;

    /** Re-reads secret-backed environments first, so a fixed secret applies without a restart. */
    readonly reloadSecretsAndRefresh: (
      instanceId?: ProviderInstanceId,
    ) => Effect.Effect<ReadonlyArray<ServerProvider>>;

    /** Rebuilds and refreshes only the instances that read a secret, with the value the caller just read. */
    readonly applySecretAndRefresh: (
      reference: SecretReference,
      value: string,
    ) => Effect.Effect<ReadonlyArray<ServerProvider>>;

    /** Only refreshed instances can verify an update; the published list still includes every row. */
    readonly refreshAfterUpdate: (
      provider: ProviderDriverKind,
      selectedInstanceId: ProviderInstanceId,
    ) => Effect.Effect<ReadonlyArray<ServerProvider>>;

    readonly refreshWorkspaceSnapshot: (input: {
      readonly instanceId: ProviderInstanceId;
      readonly cwd: string;
      /** Directory the driver scans; the snapshot stays keyed by `cwd`. Defaults to `cwd`. */
      readonly scanCwd?: string;
      readonly fresh?: boolean;
    }) => Effect.Effect<ReadonlyArray<ServerProvider>>;

    /**
     * Drop T3-owned model caches before an explicit model refresh. Pass the
     * target of the refresh that follows. Background and ordinary refreshes
     * keep their cache timers and must not call this.
     */
    readonly invalidateModelCaches: (input: {
      readonly instanceId?: ProviderInstanceId | undefined;
      readonly cwd?: string | undefined;
      readonly fresh?: boolean | undefined;
    }) => Effect.Effect<void>;

    /**
     * For an opened model picker: refetch a model manifest older than a few
     * minutes. When it changed, recheck latest CLI versions and probe providers.
     */
    readonly refreshModelCatalog: Effect.Effect<void>;

    /**
     * Refresh usage limits without login-shell PATH, maintenance, or full health probes.
     * `fresh` marks a user's refresh; see `ManagedServerProvider.refreshUsage`.
     */
    readonly refreshUsageLimits: (
      instanceId?: ProviderInstanceId,
      options?: { readonly fresh?: boolean },
    ) => Effect.Effect<void>;

    readonly getProviderMaintenanceCapabilitiesForInstance: (
      instanceId: ProviderInstanceId,
      provider: ProviderDriverKind,
      options?: { readonly fresh?: boolean },
    ) => Effect.Effect<ProviderMaintenanceCapabilities>;

    readonly setProviderMaintenanceActionState: (input: {
      readonly instanceIds: ReadonlyArray<ProviderInstanceId>;
      readonly action: ProviderMaintenanceActionKind;
      readonly state: ServerProviderUpdateState | null;
      readonly targetVersion?: string | undefined;
    }) => Effect.Effect<ReadonlyArray<ServerProvider>>;

    readonly sanitizeProvidersForLiveUsageAccess?: (
      providers: ReadonlyArray<ServerProvider>,
    ) => Effect.Effect<ReadonlyArray<ServerProvider>>;

    readonly streamChanges: Stream.Stream<ReadonlyArray<ServerProvider>>;
  }
>()("t3/provider/ProviderRegistry") {}

const loadProviders = (
  providerSources: ReadonlyArray<ProviderSnapshotSource>,
): Effect.Effect<ReadonlyArray<ServerProvider>> =>
  Effect.forEach(
    providerSources,
    (providerSource) =>
      providerSource.getSnapshot.pipe(
        Effect.flatMap((snapshot) => correlateSnapshotWithSource(providerSource, snapshot)),
      ),
    {
      concurrency: "unbounded",
    },
  );

const makeManualProviderMaintenanceCapabilities = (provider: ProviderDriverKind) =>
  makeManualOnlyProviderMaintenanceCapabilities({
    provider,
    packageName: null,
  });

const hasModelCapabilities = (model: ServerProvider["models"][number]): boolean =>
  (model.capabilities?.optionDescriptors?.length ?? 0) > 0;

const MAX_WORKSPACE_SNAPSHOTS_PER_PROVIDER = 16;

function dropProviderWorkspaceSnapshot(provider: ServerProvider, cwd: string): ServerProvider {
  return provider.workspaceSnapshots?.some((snapshot) => snapshot.cwd === cwd)
    ? copySnapshotProvenance(provider, {
        ...provider,
        workspaceSnapshots: provider.workspaceSnapshots.filter((snapshot) => snapshot.cwd !== cwd),
      })
    : provider;
}

export function upsertProviderWorkspaceSnapshot(
  provider: ServerProvider,
  cwd: string,
  scopedSnapshot: ProviderWorkspaceSnapshot,
): ServerProvider {
  const previousSnapshot = provider.workspaceSnapshots?.find((snapshot) => snapshot.cwd === cwd);
  const optionDescriptors = scopedSnapshot.optionDescriptors ?? previousSnapshot?.optionDescriptors;
  const models = scopedSnapshot.workspaceModelsPending
    ? previousSnapshot?.models
    : scopedSnapshot.workspaceModels;
  const workspaceSnapshot = {
    cwd,
    checkedAt: scopedSnapshot.checkedAt,
    slashCommands: scopedSnapshot.slashCommandsPending
      ? (previousSnapshot?.slashCommands ?? scopedSnapshot.slashCommands)
      : scopedSnapshot.slashCommands,
    ...(scopedSnapshot.slashCommandsPending ? { slashCommandsPending: true } : {}),
    skills: scopedSnapshot.skills,
    ...(optionDescriptors === undefined ? {} : { optionDescriptors }),
    ...(models === undefined ? {} : { models }),
    ...(scopedSnapshot.workspaceModelsPending ? { modelsPending: true } : {}),
  } satisfies NonNullable<ServerProvider["workspaceSnapshots"]>[number];
  return copySnapshotProvenance(provider, {
    ...provider,
    workspaceSnapshots: [
      ...(provider.workspaceSnapshots ?? []).filter((snapshot) => snapshot.cwd !== cwd),
      workspaceSnapshot,
    ].slice(-MAX_WORKSPACE_SNAPSHOTS_PER_PROVIDER),
  });
}

const shouldRetainMissingProviderModels = (provider: ServerProvider): boolean => {
  if (provider.driver === ProviderDriverKind.make("pi")) {
    // Pi auth becomes known only after inventory discovery: empty means unauthenticated; failed/interactive discovery preserves unknown auth and cached models.
    return !(
      provider.installed &&
      (provider.status === "ready" || provider.status === "warning") &&
      provider.auth.status !== "unknown"
    );
  }

  if (provider.driver === ProviderDriverKind.make("acpRegistry")) {
    // Only completed ACP discovery provides nativeSessions and inventory; placeholder probes cannot establish auth for agents without sign-in.
    return !(
      provider.installed &&
      provider.status === "ready" &&
      provider.nativeSessions !== undefined
    );
  }

  if (provider.driver === ProviderDriverKind.make("kiro")) {
    // Kiro is ready once `whoami` confirms the account, even when `--list-models` failed and
    // the snapshot fell back to the built-in list.
    return true;
  }

  if (provider.driver === ProviderDriverKind.make("claudeAgent")) {
    // Claude Code keeps one gateway model cache per Claude home, for one base URL at a time, so a
    // ready probe can omit this instance's gateway models after another instance or a terminal
    // `claude` on a different gateway rewrote that cache.
    return true;
  }

  const isAntigravity = provider.driver === ProviderDriverKind.make("antigravity");
  const isCodex = provider.driver === ProviderDriverKind.make("codex");
  const isOpenCode = provider.driver === ProviderDriverKind.make("opencode");
  if (!isAntigravity && !isCodex && !isOpenCode) {
    // Any other driver must report ready only after a completed model listing, or opt out above:
    // a ready list is authoritative, and warning/error probes keep the old models.
    return !(provider.installed && provider.status === "ready");
  }

  if (
    (isAntigravity || isCodex) &&
    (!provider.enabled || provider.auth.status === "unauthenticated")
  ) {
    return false;
  }

  // Antigravity's local health check does not authenticate or discover models.
  const isPendingAntigravityAuthentication =
    isAntigravity && provider.status === "warning" && provider.auth.status === "unknown";
  const isPendingInitialProbe =
    provider.enabled && !provider.installed && provider.status === "warning";
  // A cold OpenCode server can finish its probe as a warning before it lists any models.
  const isIncompleteInstalledProbe =
    provider.installed &&
    (provider.status === "error" || ((isCodex || isOpenCode) && provider.status === "warning"));
  return isPendingAntigravityAuthentication || isPendingInitialProbe || isIncompleteInstalledProbe;
};

const shouldRetainMissingOpenCodeMetadata = (provider: ServerProvider): boolean =>
  provider.driver === ProviderDriverKind.make("opencode") &&
  shouldRetainMissingProviderModels(provider);

const resolveInstanceModelRetentionKey = (
  instance: ProviderInstance,
): Effect.Effect<string | undefined> =>
  instance.resolveModelRetentionKey ?? Effect.succeed(instance.modelRetentionKey);

const normalizeOptionalText = (value: string | null | undefined): string | undefined => {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
};

const differsWhenBothDefined = (
  left: string | null | undefined,
  right: string | null | undefined,
): boolean => left !== undefined && right !== undefined && left !== right;

/** True when account or home/runtime path identity changed, so old models must never carry over. */
const hasProviderIdentityChanged = (
  previousProvider: ServerProvider,
  nextProvider: ServerProvider,
): boolean => {
  if (
    differsWhenBothDefined(
      previousProvider.continuation?.groupKey,
      nextProvider.continuation?.groupKey,
    ) ||
    differsWhenBothDefined(
      previousProvider.runtimePaths?.homePath,
      nextProvider.runtimePaths?.homePath,
    ) ||
    differsWhenBothDefined(
      previousProvider.runtimePaths?.shadowHomePath,
      nextProvider.runtimePaths?.shadowHomePath,
    )
  ) {
    return true;
  }
  if (
    previousProvider.auth.status === "authenticated" &&
    nextProvider.auth.status === "authenticated"
  ) {
    // Once both snapshots report authenticated, missing -> present or present -> missing counts as identity change.
    return (
      normalizeOptionalText(previousProvider.auth.email)?.toLowerCase() !==
        normalizeOptionalText(nextProvider.auth.email)?.toLowerCase() ||
      normalizeOptionalText(previousProvider.auth.workspaceId) !==
        normalizeOptionalText(nextProvider.auth.workspaceId) ||
      normalizeOptionalText(previousProvider.auth.type) !==
        normalizeOptionalText(nextProvider.auth.type) ||
      normalizeOptionalText(previousProvider.auth.profileId) !==
        normalizeOptionalText(nextProvider.auth.profileId) ||
      normalizeOptionalText(previousProvider.auth.endpoint) !==
        normalizeOptionalText(nextProvider.auth.endpoint)
    );
  }
  return (
    differsWhenBothDefined(
      normalizeOptionalText(previousProvider.auth.email)?.toLowerCase(),
      normalizeOptionalText(nextProvider.auth.email)?.toLowerCase(),
    ) ||
    differsWhenBothDefined(
      normalizeOptionalText(previousProvider.auth.workspaceId),
      normalizeOptionalText(nextProvider.auth.workspaceId),
    ) ||
    differsWhenBothDefined(
      normalizeOptionalText(previousProvider.auth.type),
      normalizeOptionalText(nextProvider.auth.type),
    ) ||
    differsWhenBothDefined(
      normalizeOptionalText(previousProvider.auth.profileId),
      normalizeOptionalText(nextProvider.auth.profileId),
    ) ||
    differsWhenBothDefined(
      normalizeOptionalText(previousProvider.auth.endpoint),
      normalizeOptionalText(nextProvider.auth.endpoint),
    )
  );
};

const mergeProviderModels = (
  provider: ServerProvider,
  previousModels: ReadonlyArray<ServerProvider["models"][number]>,
  nextModels: ReadonlyArray<ServerProvider["models"][number]>,
  allowRetainPreviousModels = true,
): ReadonlyArray<ServerProvider["models"][number]> => {
  const shouldRetainMissingModels =
    allowRetainPreviousModels && shouldRetainMissingProviderModels(provider);
  const updateRequiredSlugs = new Set(provider.updateRequiredModels?.map((model) => model.slug));
  const unavailableSubProviders = new Set(
    provider.subProviders?.flatMap((subProvider) =>
      subProvider.unavailableReason === undefined ? [] : [subProvider.name],
    ),
  );
  const retainablePreviousModels = allowRetainPreviousModels
    ? previousModels.filter(
        (model) =>
          !model.isCustom &&
          !updateRequiredSlugs.has(model.slug) &&
          !unavailableSubProviders.has(model.subProvider ?? ""),
      )
    : [];

  if (shouldRetainMissingModels && nextModels.length === 0 && retainablePreviousModels.length > 0) {
    return retainablePreviousModels;
  }

  const previousBySlug = allowRetainPreviousModels
    ? new Map(previousModels.map((model) => [model.slug, model] as const))
    : new Map<string, ServerProvider["models"][number]>();
  const mergedModels = nextModels.map((model) => {
    const previousModel = previousBySlug.get(model.slug);
    if (!previousModel || hasModelCapabilities(model) || !hasModelCapabilities(previousModel)) {
      return model;
    }
    return {
      ...model,
      capabilities: previousModel.capabilities,
    };
  });
  const nextSlugs = new Set(nextModels.map((model) => model.slug));
  return shouldRetainMissingModels
    ? [...mergedModels, ...retainablePreviousModels.filter((model) => !nextSlugs.has(model.slug))]
    : mergedModels;
};

/** Antigravity health checks only initialize; preserve previously verified Google auth across restarts. */
const carrySavedAntigravityAccount = (
  previousProvider: ServerProvider,
  nextProvider: ServerProvider,
): Pick<ServerProvider, "auth" | "status"> | undefined => {
  const antigravity = ProviderDriverKind.make("antigravity");
  if (
    nextProvider.driver !== antigravity ||
    previousProvider.driver !== antigravity ||
    !nextProvider.enabled ||
    nextProvider.auth.status !== "unknown" ||
    previousProvider.auth.status !== "authenticated" ||
    (nextProvider.auth.type !== undefined &&
      nextProvider.auth.type !== previousProvider.auth.type) ||
    (!nextProvider.installed && nextProvider.status !== "warning")
  ) {
    return undefined;
  }
  const status =
    nextProvider.installed && nextProvider.status === "warning" ? "ready" : nextProvider.status;
  return { auth: previousProvider.auth, status };
};

/** One failed check after a ready one is often transient, so its retained catalog stays offered. */
const retainsReadyCatalog = (
  previousProvider: ServerProvider,
  nextProvider: ServerProvider,
  status: ServerProvider["status"],
  models: ServerProvider["models"],
  identityChanged: boolean,
): boolean =>
  !identityChanged &&
  nextProvider.enabled &&
  nextProvider.installed &&
  (status === "error" || status === "warning") &&
  nextProvider.auth.status !== "unauthenticated" &&
  models.length > 0 &&
  (previousProvider.status === "ready" ||
    // Usage and metadata updates republish the same check.
    (previousProvider.modelsRetained === true &&
      previousProvider.checkedAt === nextProvider.checkedAt));

export const mergeProviderSnapshot = (
  previousProvider: ServerProvider | undefined,
  nextProvider: ServerProvider,
  options?: { readonly forceIdentityChanged?: boolean },
): ServerProvider => {
  if (!previousProvider) {
    return nextProvider;
  }
  const identityChanged =
    options?.forceIdentityChanged === true ||
    shouldDisallowSnapshotModelRetention(nextProvider) ||
    hasProviderIdentityChanged(previousProvider, nextProvider);
  const savedAccount = identityChanged
    ? undefined
    : carrySavedAntigravityAccount(previousProvider, nextProvider);
  const { message: _uncheckedMessage, ...nextWithoutMessage } = nextProvider;
  const models = mergeProviderModels(
    nextProvider,
    previousProvider.models,
    nextProvider.models,
    !identityChanged,
  );
  // Folder catalogs were compared with the old machine catalog, so every folder rescans.
  const previousWorkspaceSnapshots = identityChanged
    ? undefined
    : Equal.equals(models, previousProvider.models)
      ? previousProvider.workspaceSnapshots
      : previousProvider.workspaceSnapshots?.map((snapshot) => ({
          ...snapshot,
          modelsPending: true,
        }));
  const nextWorkspaceSnapshots = nextProvider.workspaceSnapshots;
  // A provider reports only folders its own sessions saw, so registry scans of other folders stay.
  const workspaceSnapshots =
    nextWorkspaceSnapshots === undefined ||
    !nextProvider.enabled ||
    nextProvider.auth.status === "unauthenticated" ||
    (!nextProvider.installed && nextProvider.status === "error")
      ? (nextWorkspaceSnapshots ?? previousWorkspaceSnapshots)
      : [
          ...(previousWorkspaceSnapshots ?? []).filter(
            ({ cwd }) => !nextWorkspaceSnapshots.some((snapshot) => snapshot.cwd === cwd),
          ),
          ...nextWorkspaceSnapshots,
        ].slice(-MAX_WORKSPACE_SNAPSHOTS_PER_PROVIDER);
  return copySnapshotProvenance(nextProvider, {
    ...(savedAccount?.status === "ready" ? nextWithoutMessage : nextProvider),
    ...savedAccount,
    models,
    ...(retainsReadyCatalog(
      previousProvider,
      nextProvider,
      savedAccount?.status ?? nextProvider.status,
      models,
      identityChanged,
    )
      ? { modelsRetained: true }
      : {}),
    ...(workspaceSnapshots === undefined ? {} : { workspaceSnapshots }),
    ...(nextProvider.workspaceRescannedAt === undefined &&
    previousProvider.workspaceRescannedAt !== undefined
      ? { workspaceRescannedAt: previousProvider.workspaceRescannedAt }
      : {}),
    ...(shouldRetainMissingOpenCodeMetadata(nextProvider)
      ? {
          slashCommands:
            nextProvider.slashCommands.length === 0
              ? previousProvider.slashCommands
              : nextProvider.slashCommands,
          skills: nextProvider.skills.length === 0 ? previousProvider.skills : nextProvider.skills,
        }
      : {}),
  });
};

const haveProvidersChanged = (
  previousProviders: ReadonlyArray<ServerProvider>,
  nextProviders: ReadonlyArray<ServerProvider>,
): boolean => !Equal.equals(previousProviders, nextProviders);

const correlateSnapshotWithSource = (
  source: ProviderSnapshotSource,
  snapshot: ServerProvider,
): Effect.Effect<ServerProvider> => {
  if (snapshot.instanceId !== source.instanceId) {
    return Effect.die(
      new Error(
        `Provider snapshot instance mismatch: source '${source.instanceId}' emitted '${snapshot.instanceId}'.`,
      ),
    );
  }
  if (snapshot.driver !== source.driverKind) {
    return Effect.die(
      new Error(
        `Provider snapshot driver mismatch for instance '${source.instanceId}': source '${source.driverKind}' emitted '${snapshot.driver}'.`,
      ),
    );
  }
  return Effect.succeed(snapshot);
};

const snapshotInstanceKey = (provider: ServerProvider): ProviderInstanceId => {
  return provider.instanceId;
};

// Rebuilt instances have new PubSubs; capture their fresh closures instead of a closed source.
const buildSnapshotSource = (instance: ProviderInstance): ProviderSnapshotSource => ({
  instanceId: instance.instanceId,
  driverKind: instance.driverKind,
  getSnapshot: instance.snapshot.getSnapshot,
  refresh: instance.snapshot.refresh,
  streamChanges: instance.snapshot.streamChanges,
});

export const layer = Layer.effect(
  ProviderRegistry,
  Effect.gen(function* () {
    const instanceRegistry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    const instanceRegistryMutator =
      yield* ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator;
    const manifestService = yield* ModelManifest.ModelManifest;
    const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
    const serviceScope = yield* Effect.scope;
    const config = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const serverSettingsOption = yield* Effect.serviceOption(
      ServerSettingsService.ServerSettingsService,
    );
    const projectStoreOption = yield* Effect.serviceOption(ProjectStore.ProjectStoreV2);

    const changesPubSub = yield* Effect.acquireRelease(
      PubSub.unbounded<ReadonlyArray<ServerProvider>>(),
      PubSub.shutdown,
    );

    const bootInstances = yield* instanceRegistry.listInstances;
    const bootSources = bootInstances.map(buildSnapshotSource);
    const fallbackProviders = yield* loadProviders(bootSources);
    const fallbackByInstance = new Map<ProviderInstanceId, ServerProvider>();
    for (let index = 0; index < fallbackProviders.length; index++) {
      const provider = fallbackProviders[index];
      const source = bootSources[index];
      if (provider === undefined || source === undefined) {
        continue;
      }
      fallbackByInstance.set(source.instanceId, provider);
    }
    // Read after the snapshots: a snapshot read as awaiting is the pre-check placeholder.
    const awaitingBootInstances = new Set<ProviderInstance>();
    for (const instance of bootInstances) {
      if (yield* instance.snapshot.isAwaitingFirstCheck ?? Effect.succeed(false)) {
        awaitingBootInstances.add(instance);
      }
    }

    const initialRetentionKeys = new Map<ProviderInstanceId, string | undefined>();
    const bootProviders = yield* Effect.forEach(
      bootSources,
      (source, index) =>
        Effect.gen(function* () {
          const filePath = yield* resolveProviderStatusCachePath({
            cacheDir: config.providerStatusCacheDir,
            instanceId: source.instanceId,
          }).pipe(Effect.provideService(Path.Path, path));
          const fallbackProvider = fallbackByInstance.get(source.instanceId);
          if (fallbackProvider === undefined) {
            return undefined;
          }
          const bootInstance = bootInstances[index]!;
          const fallbackModelRetentionKey = yield* resolveInstanceModelRetentionKey(bootInstance);
          initialRetentionKeys.set(source.instanceId, fallbackModelRetentionKey);
          // A completed check is seeded by the boot upsert instead, which persists it.
          const placeholder = awaitingBootInstances.has(bootInstance)
            ? fallbackProvider
            : undefined;
          return yield* readProviderStatusCacheEntry(filePath).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.flatMap((cachedEntry) => {
              if (cachedEntry === undefined) {
                return Effect.succeed(placeholder);
              }
              const correlation = {
                cachedProvider: cachedEntry.provider,
                fallbackProvider,
                cachedModelRetentionKey: cachedEntry.modelRetentionKey,
                fallbackModelRetentionKey,
              } as const;
              if (!isCachedProviderCorrelated(correlation)) {
                return Effect.logWarning("provider status cache identity mismatch, ignoring", {
                  path: filePath,
                  instanceId: source.instanceId,
                  cachedInstanceId: cachedEntry.provider.instanceId ?? null,
                  driver: source.driverKind,
                  cachedDriver: cachedEntry.provider.driver ?? null,
                }).pipe(Effect.as(placeholder));
              }
              return Effect.succeed(
                tagSnapshotRetentionKey(
                  hydrateCachedProvider(correlation),
                  fallbackModelRetentionKey,
                ),
              );
            }),
          );
        }),
      { concurrency: "unbounded" },
    ).pipe(
      Effect.map((providers) =>
        orderProviderSnapshots(
          providers.filter((provider): provider is ServerProvider => provider !== undefined),
        ),
      ),
    );
    const initialManifest = yield* manifestService.current;
    const classifyCompatibility = (
      provider: ServerProvider,
      manifest: ModelManifest.ModelManifestData,
    ) =>
      copySnapshotProvenance(
        provider,
        applyProviderCompatibility(
          provider,
          manifest.compatibility,
          ModelManifest.BUNDLED_MODEL_MANIFEST.compatibility,
        ),
      );
    const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>(
      bootProviders.map((provider) => classifyCompatibility(provider, initialManifest)),
    );
    const workspaceRefreshesRef = yield* Ref.make<
      ReadonlyMap<ProviderInstance, ReadonlyMap<string, Deferred.Deferred<void>>>
    >(new Map());
    const workspaceRescans = yield* Queue.unbounded<{
      readonly instance: ProviderInstance;
      readonly cwd: string;
    }>();
    const maintenanceActionStatesRef = yield* Ref.make<
      ReadonlyMap<
        ProviderInstanceId,
        { readonly update?: ServerProviderUpdateState; readonly targetVersion?: string | undefined }
      >
    >(new Map());

    const liveSubsRef = yield* Ref.make<ReadonlyMap<ProviderInstanceId, ProviderInstance>>(
      new Map(),
    );
    const retentionKeysRef =
      yield* Ref.make<ReadonlyMap<ProviderInstanceId, string | undefined>>(initialRetentionKeys);
    const refreshInFlightRef = yield* Ref.make<ReadonlyMap<ProviderInstanceId, number>>(new Map());
    const consecutiveStaleRetriesRef = yield* Ref.make<ReadonlyMap<ProviderInstanceId, number>>(
      new Map(),
    );
    const syncSemaphore = yield* Semaphore.make(1);

    const persistProvider = Effect.fn("ProviderRegistry.persistProvider")(function* (
      provider: ServerProvider,
      modelRetentionKey?: string | undefined,
    ) {
      const key = snapshotInstanceKey(provider);
      const filePath = yield* resolveProviderStatusCachePath({
        cacheDir: config.providerStatusCacheDir,
        instanceId: key,
      }).pipe(Effect.provideService(Path.Path, path));
      const {
        workspaceSnapshots: _workspaceSnapshots,
        workspaceRescannedAt: _workspaceRescannedAt,
        ...machineProvider
      } = provider;
      yield* writeProviderStatusCache({
        filePath,
        provider: machineProvider,
        modelRetentionKey,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.tapError(Effect.logError),
        Effect.ignore,
      );
    });

    const applyProviderUpdateState = Effect.fn("applyProviderUpdateState")(function* (
      provider: ServerProvider,
    ) {
      const maintenanceActionStates = yield* Ref.get(maintenanceActionStatesRef);
      const updateState = maintenanceActionStates.get(provider.instanceId)?.update;
      if (!updateState) {
        const { updateState: _updateState, ...providerWithoutUpdateState } = provider;
        return copySnapshotProvenance(provider, providerWithoutUpdateState);
      }
      return copySnapshotProvenance(provider, {
        ...provider,
        updateState,
      });
    });

    let scheduleStaleRefresh: (instance: ProviderInstance) => Effect.Effect<void> = () =>
      Effect.void;
    const upsertProviders = Effect.fn("upsertProviders")(function* (
      nextProviders: ReadonlyArray<ServerProvider>,
      options?: {
        readonly publish?: boolean;
        readonly persist?: boolean;
        readonly replace?: boolean;
        readonly retryOnStale?: boolean;
      },
    ) {
      const manifest = yield* manifestService.current;
      const nextProvidersWithUpdateState = yield* Effect.forEach(
        nextProviders,
        applyProviderUpdateState,
        {
          concurrency: "unbounded",
        },
      );
      const liveSubs = yield* Ref.get(liveSubsRef);
      const effectiveRetentionKeys = new Map<ProviderInstanceId, string | undefined>();
      const staleLiveRetentionKeys = new Map<ProviderInstanceId, string | undefined>();
      const staleInstances = new Map<ProviderInstanceId, ProviderInstance>();
      const freshProviders: Array<ServerProvider> = [];
      yield* Effect.forEach(
        nextProvidersWithUpdateState,
        (provider) =>
          Effect.gen(function* () {
            const key = snapshotInstanceKey(provider);
            const instance = liveSubs.get(key) ?? (yield* instanceRegistry.getInstance(key));
            const snapshotKey = readSnapshotRetentionKey(provider);
            const hasDynamicRetentionKey = instance?.resolveModelRetentionKey !== undefined;
            const currentLiveKey = instance
              ? yield* resolveInstanceModelRetentionKey(instance)
              : undefined;
            const hasBuiltInModels = provider.models.some((model) => !model.isCustom);
            const isStaleOrigin =
              options?.replace !== true &&
              snapshotKey !== undefined &&
              currentLiveKey !== undefined &&
              snapshotKey !== currentLiveKey;
            const isUnknownOriginWithBuiltInModels =
              options?.replace !== true &&
              hasDynamicRetentionKey &&
              snapshotKey === undefined &&
              hasBuiltInModels;
            if (isStaleOrigin || isUnknownOriginWithBuiltInModels) {
              // Reject stale or unverified-origin built-in catalogs so they never pollute live state or future retention baselines.
              yield* Effect.logWarning(
                "Rejecting provider snapshot with stale or unverified retention provenance.",
                {
                  instanceId: key,
                  driver: provider.driver,
                  reason: isStaleOrigin ? "stale_origin" : "unknown_origin",
                },
              );
              if (currentLiveKey !== undefined) {
                staleLiveRetentionKeys.set(key, currentLiveKey);
              }
              if (instance) {
                staleInstances.set(key, instance);
              }
              return;
            }
            if (snapshotKey !== undefined || instance) {
              effectiveRetentionKeys.set(key, snapshotKey ?? currentLiveKey);
            }
            freshProviders.push(provider);
          }),
        { concurrency: "unbounded", discard: true },
      );
      const recoveredKeys = freshProviders
        .filter(
          (provider) => !provider.enabled || (provider.installed && provider.status === "ready"),
        )
        .map(snapshotInstanceKey);
      if (recoveredKeys.length > 0) {
        yield* Ref.update(consecutiveStaleRetriesRef, (previous) => {
          const next = new Map(previous);
          for (const key of recoveredKeys) {
            next.delete(key);
          }
          return next;
        });
      }
      const [retentionChangedKeys, clearedStaleKeys] = yield* Ref.modify(
        retentionKeysRef,
        (previousKeys) => {
          const changed = new Set<ProviderInstanceId>();
          const cleared = new Set<ProviderInstanceId>();
          const nextKeys = new Map(previousKeys);
          for (const [key, nextKey] of effectiveRetentionKeys) {
            if (previousKeys.has(key) && previousKeys.get(key) !== nextKey) {
              changed.add(key);
            }
            nextKeys.set(key, nextKey);
          }
          for (const [key, liveKey] of staleLiveRetentionKeys) {
            if (!previousKeys.has(key) || previousKeys.get(key) !== liveKey) {
              cleared.add(key);
            }
            nextKeys.set(key, liveKey);
          }
          return [[changed, cleared] as const, nextKeys] as const;
        },
      );
      const [previousProviders, providers, providersToPersist] = yield* Ref.modify(
        providersRef,
        (previousProviders) => {
          const mergedProviders = new Map(
            previousProviders.map((provider) => [snapshotInstanceKey(provider), provider] as const),
          );
          const updatedKeys = new Set<ProviderInstanceId>();

          for (const staleKey of clearedStaleKeys) {
            const existing = mergedProviders.get(staleKey);
            if (!existing) continue;
            const { modelsRetained: _modelsRetained, ...withoutRetained } = existing;
            mergedProviders.set(staleKey, {
              ...withoutRetained,
              auth: { status: "unknown" as const },
              models: existing.models.filter((model) => model.isCustom),
            });
          }

          for (const provider of freshProviders) {
            const key = snapshotInstanceKey(provider);
            updatedKeys.add(key);
            mergedProviders.set(
              key,
              options?.replace === true
                ? provider
                : mergeProviderSnapshot(mergedProviders.get(key), provider, {
                    forceIdentityChanged: retentionChangedKeys.has(key),
                  }),
            );
          }

          const providers = orderProviderSnapshots(
            [...mergedProviders.values()].map((provider) =>
              classifyCompatibility(provider, manifest),
            ),
          );
          const providersToPersist = providers.filter((provider) =>
            updatedKeys.has(snapshotInstanceKey(provider)),
          );
          return [[previousProviders, providers, providersToPersist] as const, providers];
        },
      );

      if (haveProvidersChanged(previousProviders, providers)) {
        if (options?.persist !== false) {
          yield* Effect.forEach(
            providersToPersist,
            (provider) =>
              persistProvider(provider, effectiveRetentionKeys.get(snapshotInstanceKey(provider))),
            {
              concurrency: "unbounded",
              discard: true,
            },
          );
        }
        if (options?.publish !== false) {
          // A newer upsert may have committed and published during the cache write; never republish an older array.
          yield* PubSub.publish(changesPubSub, yield* Ref.get(providersRef));
        }
      }

      if (staleInstances.size > 0 && options?.retryOnStale !== false) {
        yield* Effect.forEach(
          staleInstances.values(),
          (instance) => scheduleStaleRefresh(instance),
          {
            concurrency: "unbounded",
            discard: true,
          },
        );
      }

      return providers;
    });

    const compatibilityRefreshRunning = yield* Ref.make(false);
    // Reclassify the current model after fetch; republishing the old probe could overwrite newer health results.
    const refreshCompatibility = Effect.gen(function* () {
      if (!(yield* Ref.getAndSet(compatibilityRefreshRunning, true))) {
        yield* manifestService.refresh.pipe(
          Effect.andThen(upsertProviders([], { persist: false })),
          Effect.ensuring(Ref.set(compatibilityRefreshRunning, false)),
          Effect.forkIn(serviceScope),
        );
      }
    });
    const syncProvider = Effect.fn("syncProvider")(function* (
      provider: ServerProvider,
      options?: {
        readonly publish?: boolean;
      },
    ) {
      // Latest-version status cannot resolve a failed recommended-version install.
      if (provider.versionAdvisory?.status === "current") {
        yield* Ref.update(maintenanceActionStatesRef, (previous) => {
          const action = previous.get(provider.instanceId);
          if (
            action?.targetVersion !== undefined ||
            (action?.update?.status !== "unchanged" && action?.update?.status !== "failed")
          ) {
            return previous;
          }
          const next = new Map(previous);
          next.delete(provider.instanceId);
          return next;
        });
      }
      const providers = yield* upsertProviders([provider], options);
      yield* refreshCompatibility;
      return providers;
    });

    const setProviderMaintenanceActionState = Effect.fn("setProviderMaintenanceActionState")(
      function* (input: {
        readonly instanceIds: ReadonlyArray<ProviderInstanceId>;
        readonly action: "update";
        readonly state: ServerProviderUpdateState | null;
        readonly targetVersion?: string | undefined;
      }) {
        const targetIds = new Set(input.instanceIds);
        if (targetIds.size === 0) {
          return yield* Ref.get(providersRef);
        }
        yield* Ref.update(maintenanceActionStatesRef, (previous) => {
          const next = new Map(previous);
          for (const instanceId of targetIds) {
            if (input.state === null || input.state.status === "idle") {
              next.delete(instanceId);
            } else {
              next.set(instanceId, { update: input.state, targetVersion: input.targetVersion });
            }
          }
          return next;
        });

        const existingProviders = yield* Ref.get(providersRef);
        const matchingProviders = existingProviders.filter((candidate) =>
          targetIds.has(candidate.instanceId),
        );
        if (matchingProviders.length === 0) {
          return existingProviders;
        }

        const nextProviders = yield* Effect.forEach(matchingProviders, applyProviderUpdateState, {
          concurrency: "unbounded",
        });
        return yield* upsertProviders(nextProviders, {
          persist: false,
          retryOnStale: false,
        });
      },
    );

    const isCurrentInstance = (instance: ProviderInstance) =>
      instanceRegistry
        .getInstance(instance.instanceId)
        .pipe(Effect.map((current) => current === instance));

    const MAX_STALE_REFRESH_RETRIES = 2;
    const MAX_CONSECUTIVE_STALE_SCHEDULED_RETRIES = 2;
    const incrementRefreshInFlight = (instanceId: ProviderInstanceId) =>
      Ref.update(refreshInFlightRef, (previous) => {
        const next = new Map(previous);
        next.set(instanceId, (previous.get(instanceId) ?? 0) + 1);
        return next;
      });
    const decrementRefreshInFlight = (instanceId: ProviderInstanceId) =>
      Ref.update(refreshInFlightRef, (previous) => {
        const current = previous.get(instanceId) ?? 0;
        const next = new Map(previous);
        if (current <= 1) {
          next.delete(instanceId);
        } else {
          next.set(instanceId, current - 1);
        }
        return next;
      });
    const refreshOneSource = Effect.fn("refreshOneSource")(function* (instance: ProviderInstance) {
      const providerSource = buildSnapshotSource(instance);
      return yield* Effect.acquireUseRelease(
        incrementRefreshInFlight(instance.instanceId),
        () =>
          Effect.gen(function* () {
            for (let attempt = 0; attempt <= MAX_STALE_REFRESH_RETRIES; attempt += 1) {
              // Enrichment can publish a newer snapshot before refresh returns its pre-enrichment probe.
              const probe = yield* providerSource.refresh.pipe(
                Effect.andThen(providerSource.getSnapshot),
                Effect.exit,
              );
              // Settings can replace or remove the instance mid-probe; its late result or failure is stale.
              if (!(yield* isCurrentInstance(instance))) {
                return yield* Ref.get(providersRef);
              }
              const nextProvider = yield* probe;
              const correlated = yield* correlateSnapshotWithSource(providerSource, nextProvider);
              const snapshotKey = readSnapshotRetentionKey(correlated);
              const currentLiveKey = yield* resolveInstanceModelRetentionKey(instance);
              const isStaleOrigin =
                snapshotKey !== undefined &&
                currentLiveKey !== undefined &&
                snapshotKey !== currentLiveKey;
              const isUnknownOriginWithBuiltInModels =
                instance.resolveModelRetentionKey !== undefined &&
                snapshotKey === undefined &&
                correlated.models.some((model) => !model.isCustom);
              if (isStaleOrigin || isUnknownOriginWithBuiltInModels) {
                yield* upsertProviders([correlated], { retryOnStale: false });
                if (attempt < MAX_STALE_REFRESH_RETRIES) {
                  continue;
                }
                return yield* Ref.get(providersRef);
              }
              return yield* syncProvider(correlated);
            }
            return yield* Ref.get(providersRef);
          }),
        () => decrementRefreshInFlight(instance.instanceId),
      );
    });
    scheduleStaleRefresh = Effect.fn("scheduleStaleRefresh")(function* (
      instance: ProviderInstance,
    ) {
      const inFlight = (yield* Ref.get(refreshInFlightRef)).get(instance.instanceId) ?? 0;
      if (inFlight > 0) {
        return;
      }
      const attempts = yield* Ref.modify(consecutiveStaleRetriesRef, (previous) => {
        const count = previous.get(instance.instanceId) ?? 0;
        if (count >= MAX_CONSECUTIVE_STALE_SCHEDULED_RETRIES) {
          return [count, previous] as const;
        }
        const next = new Map(previous);
        next.set(instance.instanceId, count + 1);
        return [count, next] as const;
      });
      if (attempts >= MAX_CONSECUTIVE_STALE_SCHEDULED_RETRIES) {
        yield* Effect.logWarning(
          "Skipping stale provider refresh retry; consecutive retry circuit breaker tripped.",
          {
            instanceId: instance.instanceId,
            driver: instance.driverKind,
            attempts,
          },
        );
        return;
      }
      // Claim in-flight slot synchronously before forking so concurrent streamChanges bursts never double-fork.
      yield* incrementRefreshInFlight(instance.instanceId);
      yield* refreshOneSource(instance).pipe(
        Effect.ensuring(decrementRefreshInFlight(instance.instanceId)),
        Effect.ignoreCause({ log: true }),
        Effect.forkIn(serviceScope),
        Effect.asVoid,
      );
    });

    type RefreshAllCompletion = Deferred.Deferred<ReadonlyArray<ServerProvider>>;
    // A refresh is how a user asks T3 to see a CLI installed since launch; a burst shares one probe.
    // Drivers copy the environment when built, so instances still missing their CLI are rebuilt
    // on the new PATH. They cannot have live sessions, and installed ones keep theirs.
    // Compared with the last PATH seen here, since other features re-read the login shell too.
    const hostEnvironment = yield* HostProcess.Environment;
    const readHostPath = () => hostEnvironment.PATH ?? hostEnvironment.Path ?? hostEnvironment.path;
    const lastHostPathRef = yield* Ref.make(readHostPath());
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const refreshHostPath = yield* refreshWindowsPath().pipe(
      Effect.andThen(refreshPathFromLoginShell()),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.andThen(
        Effect.suspend(() => {
          const path = readHostPath();
          return Ref.getAndSet(lastHostPathRef, path).pipe(Effect.map((last) => last !== path));
        }),
      ),
      Effect.flatMap((changed) =>
        changed
          ? Ref.get(providersRef).pipe(
              Effect.flatMap((providers) =>
                instanceRegistryMutator.rebuild(
                  providers
                    .filter((provider) => provider.enabled && !provider.installed)
                    .map((provider) => provider.instanceId),
                ),
              ),
            )
          : Effect.void,
      ),
      Effect.cachedWithTTL(Duration.seconds(10)),
    );
    const refreshAllInFlightRef = yield* Ref.make<Option.Option<RefreshAllCompletion>>(
      Option.none(),
    );

    // What the last full pass could see; a later manifest fetch does not reach providers by itself.
    const probedManifestUpdatedAt = yield* Ref.make(initialManifest.updatedAt);

    const refreshAll = Effect.fn("refreshAll")(function* () {
      yield* refreshHostPath;
      const claimed = yield* Ref.modify(
        refreshAllInFlightRef,
        (
          inFlight,
        ): readonly [
          { readonly owner: boolean; readonly completion: RefreshAllCompletion },
          Option.Option<RefreshAllCompletion>,
        ] => {
          if (Option.isSome(inFlight)) {
            return [{ owner: false, completion: inFlight.value }, inFlight];
          }
          const completion = Deferred.makeUnsafe<ReadonlyArray<ServerProvider>>();
          return [{ owner: true, completion }, Option.some(completion)];
        },
      );
      if (claimed.owner) {
        // Detach shared passes so the first caller's interruption cannot cancel other callers' work.
        // Syncing first keeps a refresh right after a rebuild from probing the replaced instance.
        yield* manifestService.current.pipe(
          Effect.flatMap(({ updatedAt }) =>
            syncLiveSourcesAndContinue.pipe(
              Effect.andThen(Ref.set(consecutiveStaleRetriesRef, new Map())),
              Effect.andThen(Ref.get(liveSubsRef)),
              Effect.flatMap((instances) =>
                Effect.forEach(instances.values(), (instance) => refreshOneSource(instance), {
                  concurrency: "unbounded",
                  discard: true,
                }),
              ),
              Effect.andThen(Ref.get(providersRef)),
              Effect.tap(() => Ref.set(probedManifestUpdatedAt, updatedAt)),
            ),
          ),
          Effect.onExit((exit) =>
            Ref.set(refreshAllInFlightRef, Option.none()).pipe(
              Effect.andThen(Deferred.done(claimed.completion, exit)),
            ),
          ),
          Effect.forkDetach,
        );
      }
      return yield* Deferred.await(claimed.completion);
    });

    const refresh = Effect.fn("refresh")(function* (provider?: ProviderDriverKind) {
      if (provider === undefined) {
        return yield* refreshAll();
      }
      return yield* refreshInstance(defaultInstanceIdForDriver(provider));
    });

    const refreshInstance = Effect.fn("refreshInstance")(function* (
      instanceId: ProviderInstanceId,
    ) {
      yield* refreshHostPath;
      yield* syncLiveSourcesAndContinue;
      yield* Ref.update(consecutiveStaleRetriesRef, (previous) => {
        if (!previous.has(instanceId)) return previous;
        const next = new Map(previous);
        next.delete(instanceId);
        return next;
      });
      const instance = (yield* Ref.get(liveSubsRef)).get(instanceId);
      if (!instance) {
        return yield* Ref.get(providersRef);
      }
      return yield* refreshOneSource(instance);
    });

    const reloadSecretsAndRefresh = Effect.fn("reloadSecretsAndRefresh")(function* (
      instanceId?: ProviderInstanceId,
    ) {
      yield* instanceRegistryMutator.reloadSecrets(instanceId);
      return yield* instanceId === undefined ? refresh() : refreshInstance(instanceId);
    });

    const applySecretAndRefresh = Effect.fn("applySecretAndRefresh")(function* (
      reference: SecretReference,
      value: string,
    ) {
      const instanceIds = yield* instanceRegistryMutator.applySecret(reference, value);
      yield* Effect.forEach(instanceIds, refreshInstance, { discard: true });
      return yield* Ref.get(providersRef);
    });

    const refreshAfterUpdate = Effect.fn("refreshAfterUpdate")(function* (
      provider: ProviderDriverKind,
      selectedInstanceId: ProviderInstanceId,
    ) {
      yield* manifestService.forceRefresh;
      const instances = (yield* instanceRegistry.listInstances).filter(
        (instance) =>
          instance.driverKind === provider &&
          (instance.enabled || instance.instanceId === selectedInstanceId),
      );
      const failedInstances = new Set<ProviderInstanceId>();
      const recoverInstanceFailure = Effect.fn("recoverPostUpdateRefreshFailure")(function* (
        instanceId: ProviderInstanceId,
        cause: Cause.Cause<unknown>,
      ) {
        if (Cause.hasInterruptsOnly(cause)) {
          return yield* Effect.interrupt;
        }
        yield* Effect.logError("provider post-update refresh failed", {
          instanceId,
          cause: Cause.pretty(cause),
        });
        failedInstances.add(instanceId);
        // A cached ready snapshot cannot verify a successful update.
        return yield* updateProviders((providers) =>
          providers.map((candidate) =>
            candidate.instanceId === instanceId
              ? copySnapshotProvenance(candidate, {
                  ...candidate,
                  status: "error",
                  message: "Provider refresh failed after update.",
                })
              : candidate,
          ),
        );
      });
      // Instances can share the replaced service, so none may invalidate before it restarts.
      const selectedInstance = instances.find(
        (instance) => instance.instanceId === selectedInstanceId,
      );
      if (selectedInstance?.afterUpdate !== undefined) {
        // The probe below reports what is running, so a failed hook needs no status of its own.
        yield* selectedInstance.afterUpdate.pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logError("provider post-update hook failed", {
                  instanceId: selectedInstance.instanceId,
                  cause: Cause.pretty(cause),
                }),
          ),
        );
      }
      // Accounts can share an installation, but discovery must use each
      // instance's own executable, environment, and credentials.
      yield* Effect.forEach(
        instances,
        (instance) =>
          Effect.gen(function* () {
            yield* instance.invalidateCaches ?? Effect.void;
            const maintenance = yield* instance.snapshot.resolveMaintenance({ fresh: true });
            yield* Effect.forEach(
              latestProviderVersionCacheKeys(maintenance),
              latestVersions.invalidate,
              { discard: true },
            );
          }).pipe(Effect.catchCause((cause) => recoverInstanceFailure(instance.instanceId, cause))),
        { concurrency: "unbounded", discard: true },
      );
      yield* Effect.forEach(
        instances.filter((instance) => !failedInstances.has(instance.instanceId)),
        (instance) =>
          refreshOneSource(instance).pipe(
            Effect.catchCause((cause) => recoverInstanceFailure(instance.instanceId, cause)),
          ),
        { concurrency: "unbounded", discard: true },
      );
      // A replaced instance's cached row did not come from this pass's probe.
      const refreshedInstances = yield* Effect.filter(
        instances.filter((instance) => !failedInstances.has(instance.instanceId)),
        isCurrentInstance,
      );
      const refreshedInstanceIds = new Set(
        refreshedInstances.map((instance) => instance.instanceId),
      );
      return (yield* Ref.get(providersRef)).filter((candidate) =>
        refreshedInstanceIds.has(candidate.instanceId),
      );
    });

    const getProviderMaintenanceCapabilitiesForInstance = Effect.fn(
      "getProviderMaintenanceCapabilitiesForInstance",
    )(function* (
      instanceId: ProviderInstanceId,
      provider: ProviderDriverKind,
      options?: { readonly fresh?: boolean },
    ) {
      // liveSubsRef trails reconciliation and could run a retired instance's command; read the registry.
      const instance = yield* instanceRegistry.getInstance(instanceId);
      if (!instance || instance.driverKind !== provider) {
        return makeManualProviderMaintenanceCapabilities(provider);
      }
      return yield* instance.snapshot.resolveMaintenance(options);
    });

    const syncLiveSources = syncSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const instances = yield* instanceRegistry.listInstances;
        const unavailableProviders = yield* instanceRegistry.listUnavailable;
        const nextByInstance = new Map<ProviderInstanceId, ProviderInstance>(
          instances.map((instance) => [instance.instanceId, instance] as const),
        );
        const knownInstanceIds = new Set<ProviderInstanceId>(nextByInstance.keys());
        for (const provider of unavailableProviders) {
          knownInstanceIds.add(snapshotInstanceKey(provider));
        }
        const previousSubs = yield* Ref.get(liveSubsRef);

        const carriedOver = new Map<ProviderInstanceId, ProviderInstance>();
        for (const [instanceId, previousInstance] of previousSubs) {
          const nextInstance = nextByInstance.get(instanceId);
          if (nextInstance !== undefined && nextInstance === previousInstance) {
            carriedOver.set(instanceId, previousInstance);
          }
        }

        const newlyAdded: Array<readonly [ProviderInstanceId, ProviderInstance]> = [];
        for (const [instanceId, instance] of nextByInstance) {
          if (carriedOver.has(instanceId)) {
            continue;
          }
          newlyAdded.push([instanceId, instance] as const);
        }

        const rebuiltInstanceIds = new Set(
          newlyAdded
            .map(([instanceId]) => instanceId)
            .filter((instanceId) => previousSubs.has(instanceId)),
        );
        const previousRetentionKeys = yield* Ref.get(retentionKeysRef);
        const nextRetentionKeysForAdded = new Map<ProviderInstanceId, string | undefined>();
        yield* Effect.forEach(
          newlyAdded,
          ([instanceId, instance]) =>
            resolveInstanceModelRetentionKey(instance).pipe(
              Effect.tap((key) =>
                Effect.sync(() => void nextRetentionKeysForAdded.set(instanceId, key)),
              ),
            ),
          { concurrency: "unbounded", discard: true },
        );
        const rebuiltConfigChangedIds = new Set(
          [...rebuiltInstanceIds].filter((instanceId) => {
            const previousInstance = previousSubs.get(instanceId);
            const nextInstance = nextByInstance.get(instanceId);
            if (!previousInstance || !nextInstance) return false;
            const previousRetentionKey = previousRetentionKeys.has(instanceId)
              ? previousRetentionKeys.get(instanceId)
              : previousInstance.modelRetentionKey;
            const nextRetentionKey = nextRetentionKeysForAdded.get(instanceId);
            return (
              previousInstance.continuationIdentity.continuationKey !==
                nextInstance.continuationIdentity.continuationKey ||
              previousRetentionKey !== nextRetentionKey
            );
          }),
        );
        yield* Ref.update(retentionKeysRef, (previous) => {
          const next = new Map(previous);
          for (const instanceId of previous.keys()) {
            if (!knownInstanceIds.has(instanceId)) {
              next.delete(instanceId);
            }
          }
          for (const [instanceId, key] of nextRetentionKeysForAdded) {
            next.set(instanceId, key);
          }
          return next;
        });
        yield* Ref.update(consecutiveStaleRetriesRef, (previous) => {
          const next = new Map(previous);
          for (const instanceId of previous.keys()) {
            if (!knownInstanceIds.has(instanceId) || rebuiltInstanceIds.has(instanceId)) {
              next.delete(instanceId);
            }
          }
          return next;
        });
        if (rebuiltInstanceIds.size > 0) {
          const [previousProviders, providers] = yield* Ref.modify(
            providersRef,
            (previousProviders) => {
              const providers = previousProviders.map((provider) => {
                if (!rebuiltInstanceIds.has(provider.instanceId)) return provider;
                const {
                  workspaceSnapshots: _workspaceSnapshots,
                  modelsRetained: _modelsRetained,
                  ...machineSnapshot
                } = provider;
                if (rebuiltConfigChangedIds.has(provider.instanceId)) {
                  return {
                    ...machineSnapshot,
                    auth: { status: "unknown" as const },
                    models: [],
                  };
                }
                return copySnapshotProvenance(provider, {
                  ...machineSnapshot,
                  ...(provider.modelsRetained === true ? { modelsRetained: true } : {}),
                });
              });
              return [[previousProviders, providers] as const, providers];
            },
          );
          if (haveProvidersChanged(previousProviders, providers)) {
            yield* PubSub.publish(changesPubSub, providers);
          }
        }

        // Subscribe before reading so a probe completing mid-sync is observed by at least one path.
        for (const [, instance] of newlyAdded) {
          const source = buildSnapshotSource(instance);
          yield* Stream.runForEach(source.streamChanges, (provider) =>
            correlateSnapshotWithSource(source, provider).pipe(Effect.flatMap(syncProvider)),
          ).pipe(Effect.forkScoped);
          if (instance.workspaceRescans) {
            yield* Stream.runForEach(instance.workspaceRescans, (cwd) =>
              Queue.offer(workspaceRescans, { instance, cwd }),
            ).pipe(Effect.forkScoped);
          }
        }
        yield* Effect.yieldNow;

        yield* Effect.forEach(
          newlyAdded,
          ([, instance]) =>
            Effect.gen(function* () {
              const source = buildSnapshotSource(instance);
              const provider = yield* source.getSnapshot;
              // Boot shows the cached status until this instance's first check publishes a result.
              if (
                awaitingBootInstances.has(instance) &&
                (yield* instance.snapshot.isAwaitingFirstCheck ?? Effect.succeed(false))
              ) {
                return yield* refreshCompatibility;
              }
              yield* correlateSnapshotWithSource(source, provider).pipe(
                Effect.flatMap(syncProvider),
              );
            }).pipe(Effect.ignoreCause({ log: true })),
          { concurrency: "unbounded", discard: true },
        );
        // A rename keeps the instance live, so its new label only arrives from a fresh read.
        const published = new Map(
          (yield* Ref.get(providersRef)).map((provider) => [provider.instanceId, provider]),
        );
        yield* Effect.forEach(
          carriedOver.values(),
          (instance) =>
            Effect.gen(function* () {
              // Its first check publishes the new label anyway; the placeholder must not replace the cache.
              if (yield* instance.snapshot.isAwaitingFirstCheck ?? Effect.succeed(false)) return;
              const provider = yield* instance.snapshot.getSnapshot;
              const previous = published.get(instance.instanceId);
              if (
                previous?.displayName !== provider.displayName ||
                previous?.accentColor !== provider.accentColor
              ) {
                yield* syncProvider(provider);
              }
            }).pipe(Effect.ignoreCause({ log: true })),
          { concurrency: "unbounded", discard: true },
        );
        yield* upsertProviders(unavailableProviders, {
          persist: false,
          replace: true,
        });

        const nextSubs = new Map(carriedOver);
        for (const [instanceId, instance] of newlyAdded) {
          nextSubs.set(instanceId, instance);
        }
        yield* Ref.set(liveSubsRef, nextSubs);

        const [previousProviders, providers] = yield* Ref.modify(
          providersRef,
          (previousProviders) => {
            const providers = orderProviderSnapshots(
              previousProviders.filter((provider) =>
                knownInstanceIds.has(snapshotInstanceKey(provider)),
              ),
            );
            return [[previousProviders, providers] as const, providers];
          },
        );
        if (haveProvidersChanged(previousProviders, providers)) {
          yield* PubSub.publish(changesPubSub, providers);
        }
        yield* Ref.update(maintenanceActionStatesRef, (previous) => {
          const next = new Map(previous);
          for (const instanceId of previous.keys()) {
            if (!knownInstanceIds.has(instanceId)) {
              next.delete(instanceId);
            }
          }
          return next;
        });
      }),
    );
    const syncLiveSourcesAndContinue = syncLiveSources.pipe(
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.interrupt;
        }
        return Effect.logError(
          "provider registry instance sync failed; keeping subscription alive",
          {
            cause: Cause.pretty(cause),
          },
        );
      }),
      Scope.provide(serviceScope),
    );

    yield* upsertProviders(
      fallbackProviders.filter((_, index) => !awaitingBootInstances.has(bootInstances[index]!)),
      { publish: false },
    );
    const instanceChanges = yield* instanceRegistry.subscribeChanges;
    yield* syncLiveSources;
    yield* Stream.runForEach(
      Stream.fromSubscription(instanceChanges),
      () => syncLiveSourcesAndContinue,
    ).pipe(Effect.forkScoped);

    const recoverRefreshFailure = Effect.fn("recoverRefreshFailure")(function* (
      cause: Cause.Cause<unknown>,
    ) {
      if (Cause.hasInterruptsOnly(cause)) {
        return yield* Effect.interrupt;
      }
      yield* Effect.logError("provider registry refresh failed; preserving cached providers", {
        cause: Cause.pretty(cause),
      });
      return yield* Ref.get(providersRef);
    });

    const updateProviders = (
      update: (providers: ReadonlyArray<ServerProvider>) => ReadonlyArray<ServerProvider>,
    ) =>
      Ref.modify(providersRef, (currentProviders) => {
        const nextProviders = update(currentProviders);
        return [[currentProviders, nextProviders] as const, nextProviders];
      }).pipe(
        Effect.tap(([previousProviders, nextProviders]) =>
          haveProvidersChanged(previousProviders, nextProviders)
            ? PubSub.publish(changesPubSub, nextProviders)
            : Effect.void,
        ),
        Effect.map(([, nextProviders]) => nextProviders),
      );

    const refreshWorkspaceSnapshot = Effect.fn("refreshWorkspaceSnapshot")(function* (input: {
      readonly instanceId: ProviderInstanceId;
      readonly cwd: string;
      readonly scanCwd?: string;
      readonly fresh?: boolean;
      // Set by an instance's own report that its workspace skills changed.
      readonly rescan?: ProviderInstance;
    }) {
      const workspaceSnapshotOf = (candidate: ServerProvider | undefined) =>
        candidate?.workspaceSnapshots?.find((s) => s.cwd === input.cwd);
      // What clients saw before the awaited scan, which may already have published the change.
      const heldBeforeWait = input.rescan
        ? workspaceSnapshotOf(
            (yield* Ref.get(providersRef)).find(
              (candidate) => candidate.instanceId === input.instanceId,
            ),
          )
        : undefined;
      // A rescan waits for a running scan, which may have read files before the hook linked them.
      // Claims are read before snapshots: a scan publishes before it releases its claim.
      const runningScan = input.rescan
        ? (yield* Ref.get(workspaceRefreshesRef)).get(input.rescan)?.get(input.cwd)
        : undefined;
      if (runningScan) yield* Deferred.await(runningScan);
      if (input.fresh) {
        yield* updateProviders((providers) =>
          providers.map((candidate) =>
            candidate.instanceId === input.instanceId
              ? candidate
              : dropProviderWorkspaceSnapshot(candidate, input.cwd),
          ),
        );
      }
      const providers = yield* Ref.get(providersRef);
      const provider = providers.find((candidate) => candidate.instanceId === input.instanceId);
      const scannedFrom = workspaceSnapshotOf(provider);
      const now = yield* DateTime.now;
      if (
        !provider ||
        !provider.enabled ||
        (!input.fresh &&
          !input.rescan &&
          scannedFrom &&
          !isProviderWorkspaceSnapshotPending(scannedFrom) &&
          isProviderWorkspaceSnapshotCurrent(scannedFrom, DateTime.toEpochMillis(now)))
      ) {
        return providers;
      }
      // Use scan start for TTL, not checkedAt inherited from the machine health check.
      const scannedAt = DateTime.formatIso(now);
      const instance = yield* instanceRegistry.getInstance(input.instanceId);
      const snapshotForCwd = instance?.snapshotForCwd;
      if (!instance || !snapshotForCwd) return providers;
      // A report never enrolls a cwd nobody requested, nor outlives the instance that made it.
      if (input.rescan && (input.rescan !== instance || (!runningScan && !scannedFrom))) {
        return providers;
      }
      const token = yield* Deferred.make<void>();
      // A machine refresh can change this cwd's snapshot, so the scan publishes against the result.
      const refreshMachineSnapshot = input.fresh
        ? (instance.invalidateCaches ?? Effect.void).pipe(
            Effect.andThen(refreshInstance(input.instanceId)),
            Effect.andThen(Ref.get(providersRef)),
            Effect.map((current) =>
              workspaceSnapshotOf(
                current.find((candidate) => candidate.instanceId === input.instanceId),
              ),
            ),
          )
        : Effect.succeed(scannedFrom);
      const runScan = refreshMachineSnapshot.pipe(
        Effect.flatMap((scanBase) =>
          Effect.map(snapshotForCwd(input.scanCwd ?? input.cwd), (scopedSnapshot) => ({
            scanBase,
            scopedSnapshot,
          })),
        ),
        // Scans fail on error; returned inventory remains valid even when provider health reports an error.
        Effect.flatMap(({ scanBase, scopedSnapshot }) =>
          instanceRegistry.getInstance(input.instanceId).pipe(
            Effect.flatMap((currentInstance) => {
              if (currentInstance !== instance) return Ref.get(providersRef);
              return updateProviders((currentProviders) => {
                // Read ownership inside the update so a newer claim cannot race publication.
                if (Ref.getUnsafe(workspaceRefreshesRef).get(instance)?.get(input.cwd) !== token) {
                  return currentProviders;
                }
                return currentProviders.map((candidate) => {
                  if (
                    candidate.instanceId !== input.instanceId ||
                    !Equal.equals(workspaceSnapshotOf(candidate), scanBase)
                  ) {
                    return candidate;
                  }
                  const scanned = upsertProviderWorkspaceSnapshot(candidate, input.cwd, {
                    ...scopedSnapshot,
                    checkedAt: scannedAt,
                    // Without driver command discovery, retain previous commands after failed health checks and retry.
                    slashCommandsPending:
                      scopedSnapshot.slashCommandsPending ?? scopedSnapshot.status === "error",
                  });
                  // Clients keep fetched snapshots, so a changed rescan must tell them to fetch again.
                  const rescanned = workspaceSnapshotOf(scanned);
                  const held = heldBeforeWait ?? scanBase;
                  return input.rescan &&
                    !(
                      Equal.equals(rescanned?.skills, held?.skills) &&
                      Equal.equals(rescanned?.slashCommands, held?.slashCommands)
                    )
                    ? { ...scanned, workspaceRescannedAt: scannedAt }
                    : scanned;
                });
              });
            }),
          ),
        ),
        Effect.ensuring(
          Ref.update(workspaceRefreshesRef, (refreshes) => {
            const current = refreshes.get(instance);
            if (current?.get(input.cwd) !== token) return refreshes;
            const next = new Map(refreshes);
            const nextCwds = new Map(current);
            nextCwds.delete(input.cwd);
            if (nextCwds.size) next.set(instance, nextCwds);
            else next.delete(instance);
            return next;
          }).pipe(Effect.andThen(Deferred.succeed(token, undefined))),
        ),
      );
      // The claim and the fork happen together, so the token is always completed. The scan is
      // detached so a disconnecting owner cannot cancel the result its waiters depend on.
      const claim = yield* Effect.uninterruptible(
        Effect.gen(function* () {
          const inFlight = yield* Ref.modify(workspaceRefreshesRef, (refreshes) => {
            const current = refreshes.get(instance);
            const running = current?.get(input.cwd);
            if (!input.fresh && running) return [running, refreshes] as const;
            const next = new Map(refreshes);
            next.set(instance, new Map(current).set(input.cwd, token));
            return [undefined, next] as const;
          });
          if (inFlight) return { inFlight } as const;
          return {
            // Starting now attaches the scan's `ensuring` before anything can close the scope.
            scan: yield* Effect.forkIn(runScan, serviceScope, { startImmediately: true }),
          } as const;
        }),
      );
      // Wait for the running scan: on-demand clients get its result only in this reply.
      if ("inFlight" in claim) {
        return yield* Deferred.await(claim.inFlight).pipe(Effect.andThen(Ref.get(providersRef)));
      }
      return yield* Fiber.join(claim.scan);
    });
    yield* Stream.runForEach(Stream.fromQueue(workspaceRescans), ({ instance, cwd }) =>
      refreshWorkspaceSnapshot({ instanceId: instance.instanceId, cwd, rescan: instance }).pipe(
        Effect.ignoreCause({ log: true }),
      ),
    ).pipe(Effect.forkScoped);

    const invalidateModelCaches = Effect.fn("ProviderRegistry.invalidateModelCaches")(function* (
      input: Parameters<ProviderRegistry["Service"]["invalidateModelCaches"]>[0],
    ) {
      yield* manifestService.forceRefresh;
      const instances = yield* instanceRegistry.listInstances;
      yield* Effect.forEach(
        instances.filter(
          (instance) => input.instanceId === undefined || input.instanceId === instance.instanceId,
        ),
        (instance) =>
          Effect.gen(function* () {
            yield* instance.invalidateCaches ?? Effect.void;
            // Instance and full refreshes resolve installer metadata fresh
            // themselves; a cached workspace refresh needs it resolved here.
            const maintenance = yield* instance.snapshot.resolveMaintenance({
              fresh:
                input.instanceId !== undefined && input.cwd !== undefined && input.fresh !== true,
            });
            yield* Effect.forEach(
              latestProviderVersionCacheKeys(maintenance),
              latestVersions.invalidate,
              { discard: true },
            );
          }),
        { concurrency: "unbounded", discard: true },
      );
    });

    const refreshModelCatalog = Effect.fn("ProviderRegistry.refreshModelCatalog")(function* () {
      const { updatedAt } = yield* manifestService.refreshOnDemand;
      // The first pass can be one that started before the fetch, so allow one more.
      for (let pass = 0; pass < 2; pass++) {
        if ((yield* Ref.get(probedManifestUpdatedAt)) === updatedAt) return;
        // A new model usually ships with the CLI release that supports it.
        yield* latestVersions.invalidateAll;
        yield* refreshAll();
      }
    });

    const refreshOneUsage = Effect.fn("refreshOneUsage")(function* (
      instance: ProviderInstance,
      fresh: boolean,
    ) {
      if (!instance.enabled || !instance.snapshot.refreshUsage) return;
      const providerSource = buildSnapshotSource(instance);
      const result = yield* instance.snapshot
        .refreshUsage({ fresh })
        .pipe(Effect.andThen(providerSource.getSnapshot), Effect.exit);
      if (!(yield* isCurrentInstance(instance))) return;
      if (Exit.isFailure(result)) {
        if (Cause.hasInterruptsOnly(result.cause)) return yield* Effect.interrupt;
        yield* Effect.logWarning("provider usage limits refresh failed", result.cause).pipe(
          Effect.annotateLogs({
            instanceId: instance.instanceId,
            failure: Cause.hasDies(result.cause) ? "defect" : "error",
          }),
        );
        return;
      }
      yield* correlateSnapshotWithSource(providerSource, result.value).pipe(
        Effect.flatMap(syncProvider),
      );
    });

    const refreshUsageLimitsInFlightRef = yield* Ref.make<Option.Option<Deferred.Deferred<void>>>(
      Option.none(),
    );

    const runAllUsageLimits = syncLiveSourcesAndContinue.pipe(
      Effect.andThen(Ref.get(liveSubsRef)),
      Effect.flatMap((instances) =>
        Effect.forEach(instances.values(), (instance) => refreshOneUsage(instance, false), {
          concurrency: "unbounded",
          discard: true,
        }),
      ),
    );

    // Claim and fork together: an interrupt between them would leave a completion nobody settles.
    const claimUsageLimitsRefresh = Effect.uninterruptibleMask((restore) =>
      Ref.modify(
        refreshUsageLimitsInFlightRef,
        (
          inFlight,
        ): readonly [
          { readonly owner: boolean; readonly completion: Deferred.Deferred<void> },
          Option.Option<Deferred.Deferred<void>>,
        ] => {
          if (Option.isSome(inFlight)) {
            return [{ owner: false, completion: inFlight.value }, inFlight];
          }
          const completion = Deferred.makeUnsafe<void>();
          return [{ owner: true, completion }, Option.some(completion)];
        },
      ).pipe(
        Effect.tap((claimed) =>
          claimed.owner
            ? restore(runAllUsageLimits).pipe(
                Effect.onExit((exit) =>
                  Ref.set(refreshUsageLimitsInFlightRef, Option.none()).pipe(
                    Effect.andThen(Deferred.done(claimed.completion, exit)),
                  ),
                ),
                Effect.forkDetach,
              )
            : Effect.void,
        ),
      ),
    );

    const refreshAllUsageLimits = Effect.fn("refreshAllUsageLimits")(function* () {
      const claimed = yield* claimUsageLimitsRefresh;
      yield* Deferred.await(claimed.completion);
    });

    const refreshUsageLimits = Effect.fn("ProviderRegistry.refreshUsageLimits")(function* (
      instanceId?: ProviderInstanceId,
      options?: { readonly fresh?: boolean },
    ) {
      const fresh = options?.fresh === true;
      // A user's refresh does not join an automatic one, which may skip a recent read.
      if (instanceId === undefined && !fresh) {
        yield* refreshAllUsageLimits();
        return;
      }
      yield* syncLiveSourcesAndContinue;
      const live = yield* Ref.get(liveSubsRef);
      if (instanceId === undefined) {
        yield* Effect.forEach(live.values(), (instance) => refreshOneUsage(instance, true), {
          concurrency: "unbounded",
          discard: true,
        });
        return;
      }
      const instance = live.get(instanceId);
      if (instance) yield* refreshOneUsage(instance, fresh);
    });

    const sanitizeProvidersForLiveUsageAccess = Effect.fn(
      "ProviderRegistry.sanitizeProvidersForLiveUsageAccess",
    )(function* (providers: ReadonlyArray<ServerProvider>) {
      const unavailable = yield* instanceRegistry.listUnavailable;
      const unavailableById = new Map(
        unavailable.map((entry) => [entry.instanceId, entry] as const),
      );
      const sanitized = yield* Effect.forEach(
        providers,
        (provider) =>
          Effect.gen(function* () {
            const instance = yield* instanceRegistry.getInstance(provider.instanceId);
            if (instance !== undefined) {
              const snapshotOwner = readSnapshotInstanceOwner(provider);
              const belongsToLiveInstance =
                instance.driverKind === provider.driver &&
                (snapshotOwner === undefined || snapshotOwner === instance);
              if (!belongsToLiveInstance) {
                return yield* instance.snapshot.getSnapshot;
              }
              return instance.snapshot.sanitizeSnapshot
                ? yield* instance.snapshot.sanitizeSnapshot(provider)
                : provider;
            }
            // Fail closed if an instance was removed after this list was captured;
            // only emit the clean placeholder when the instance is currently unavailable.
            return unavailableById.get(provider.instanceId) ?? null;
          }),
        { concurrency: "unbounded" },
      );
      const nonNullProviders = sanitized.filter(
        (provider): provider is ServerProvider => provider !== null,
      );
      if (Option.isNone(serverSettingsOption)) {
        return nonNullProviders;
      }
      const settings = yield* serverSettingsOption.value.getSettings.pipe(Effect.option);
      if (Option.isNone(settings)) {
        return nonNullProviders;
      }
      if (!hasAnySkillPolicySettings(settings.value)) {
        return nonNullProviders;
      }
      const projects = Option.isSome(projectStoreOption)
        ? yield* projectStoreOption.value.list().pipe(Effect.orElseSucceed(() => []))
        : [];
      return nonNullProviders.map((provider) =>
        copySnapshotProvenance(
          provider,
          applySkillDisablePolicyToProviderSnapshot({
            provider,
            settings: settings.value,
            projects,
          }),
        ),
      );
    });

    // Re-publish live provider snapshots immediately whenever skill disable settings change.
    if (Option.isSome(serverSettingsOption)) {
      const settingsService = serverSettingsOption.value;
      const changesStream = yield* settingsService.subscribeChanges;
      const initialSettings = yield* settingsService.getSettings.pipe(Effect.option);
      let lastSkillDisablePolicy: SkillPolicySettings = Option.isSome(initialSettings)
        ? {
            disabledGlobalSkillNames: initialSettings.value.disabledGlobalSkillNames,
            standbyGlobalSkillNames: initialSettings.value.standbyGlobalSkillNames,
            disabledSkillsByProject: initialSettings.value.disabledSkillsByProject,
            standbySkillsByProject: initialSettings.value.standbySkillsByProject,
            autoSkillsByProject: initialSettings.value.autoSkillsByProject,
          }
        : {
            disabledGlobalSkillNames: [] as ReadonlyArray<string>,
            standbyGlobalSkillNames: [] as ReadonlyArray<string>,
            disabledSkillsByProject: {} as Record<string, ReadonlyArray<string>>,
            standbySkillsByProject: {} as Record<string, ReadonlyArray<string>>,
            autoSkillsByProject: {} as Record<string, ReadonlyArray<string>>,
          };
      yield* Stream.runForEach(changesStream, (nextSettings) =>
        Effect.gen(function* () {
          if (sameSkillDisableSettings(nextSettings, lastSkillDisablePolicy)) {
            return;
          }
          lastSkillDisablePolicy = {
            disabledGlobalSkillNames: nextSettings.disabledGlobalSkillNames,
            standbyGlobalSkillNames: nextSettings.standbyGlobalSkillNames,
            disabledSkillsByProject: nextSettings.disabledSkillsByProject,
            standbySkillsByProject: nextSettings.standbySkillsByProject,
            autoSkillsByProject: nextSettings.autoSkillsByProject,
          };
          const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
          const updated = yield* Ref.updateAndGet(providersRef, (current) => {
            if (current.length === 0) return current;
            let maxExistingMs = 0;
            for (const provider of current) {
              if (provider.workspaceRescannedAt !== undefined) {
                const parsed = DateTime.make(provider.workspaceRescannedAt);
                if (Option.isSome(parsed)) {
                  maxExistingMs = Math.max(maxExistingMs, DateTime.toEpochMillis(parsed.value));
                }
              }
            }
            const nextStamp = DateTime.formatIso(
              DateTime.makeUnsafe(Math.max(nowMs, maxExistingMs + 1)),
            );
            return current.map((provider) =>
              copySnapshotProvenance(provider, { ...provider, workspaceRescannedAt: nextStamp }),
            );
          });
          if (updated.length > 0) {
            yield* PubSub.publish(changesPubSub, updated);
          }
        }),
      ).pipe(Effect.forkScoped);
    }

    return {
      getProviders: Ref.get(providersRef).pipe(Effect.flatMap(sanitizeProvidersForLiveUsageAccess)),
      refresh: (provider?: ProviderDriverKind) =>
        refresh(provider).pipe(
          Effect.catchCause(recoverRefreshFailure),
          Effect.flatMap(sanitizeProvidersForLiveUsageAccess),
        ),
      refreshInstance: (instanceId: ProviderInstanceId) =>
        refreshInstance(instanceId).pipe(
          Effect.catchCause(recoverRefreshFailure),
          Effect.flatMap(sanitizeProvidersForLiveUsageAccess),
        ),
      reloadSecretsAndRefresh: (instanceId?: ProviderInstanceId) =>
        reloadSecretsAndRefresh(instanceId).pipe(
          Effect.catchCause(recoverRefreshFailure),
          Effect.flatMap(sanitizeProvidersForLiveUsageAccess),
        ),
      applySecretAndRefresh: (reference: SecretReference, value: string) =>
        applySecretAndRefresh(reference, value).pipe(
          Effect.catchCause(recoverRefreshFailure),
          Effect.flatMap(sanitizeProvidersForLiveUsageAccess),
        ),
      refreshWorkspaceSnapshot: (input) =>
        refreshWorkspaceSnapshot(input).pipe(
          Effect.catchCause(recoverRefreshFailure),
          Effect.flatMap(sanitizeProvidersForLiveUsageAccess),
        ),
      refreshAfterUpdate: (provider, selectedInstanceId) =>
        refreshAfterUpdate(provider, selectedInstanceId).pipe(
          Effect.flatMap(sanitizeProvidersForLiveUsageAccess),
        ),
      invalidateModelCaches,
      refreshModelCatalog: refreshModelCatalog().pipe(
        Effect.catchCause(recoverRefreshFailure),
        Effect.asVoid,
      ),
      refreshUsageLimits: (instanceId, options) =>
        refreshUsageLimits(instanceId, options).pipe(
          Effect.catchCause(recoverRefreshFailure),
          Effect.asVoid,
        ),
      getProviderMaintenanceCapabilitiesForInstance,
      setProviderMaintenanceActionState: (input) =>
        setProviderMaintenanceActionState(input).pipe(
          Effect.flatMap(sanitizeProvidersForLiveUsageAccess),
        ),
      sanitizeProvidersForLiveUsageAccess,
      get streamChanges() {
        return Stream.fromPubSub(changesPubSub).pipe(
          Stream.mapEffect(sanitizeProvidersForLiveUsageAccess),
        );
      },
    } satisfies ProviderRegistry["Service"];
  }),
);
