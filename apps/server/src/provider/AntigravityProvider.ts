import { resolveProviderProbeTimeoutMs } from "@t3tools/provider-core/server/snapshotProbe";
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  ProviderDriverKind,
  type AntigravitySettings,
  type ProviderSetupError,
  type RuntimeMode,
  type ServerProvider,
  type ServerProviderModel,
  type ServerProviderSlashCommand,
  type ServerProviderUsageLimits,
} from "@t3tools/contracts";
import { createModelCapabilities } from "@t3tools/shared/model";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FiberHandle from "effect/FiberHandle";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";

import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { parseSessionModeState } from "@t3tools/provider-acp/server/runtimeModel";
import { acpProviderOptionDescriptors } from "@t3tools/provider-acp/server/sessionConfig";
import {
  copySnapshotProvenance,
  readSnapshotUsageAccessGeneration,
  tagSnapshotUsageAccessGeneration,
} from "@t3tools/provider-core/server/driver";
import {
  DeferringFailedCheck,
  makeManagedServerProvider,
} from "@t3tools/provider-core/server/managedProvider";
import type { ManagedServerProvider } from "@t3tools/provider-core/server/snapshot";
import {
  makeManualOnlyProviderMaintenanceCapabilities,
  type ProviderMaintenanceCapabilities,
} from "@t3tools/provider-core/server/maintenanceResolver";
import {
  buildServerProvider,
  isCommandMissingCause,
  type ServerProviderDraft,
} from "@t3tools/provider-core/server/snapshotProbe";
import {
  resolveUsageLimitsAfterProbe,
  withUsageAccess,
} from "@t3tools/provider-core/server/usageLimits";

import { antigravityThinkingConfig } from "./acp/AntigravityAcpSupport.ts";

const EMPTY_MODEL_CAPABILITIES = createModelCapabilities({ optionDescriptors: [] });
const MAX_WORKSPACE_SNAPSHOTS = 32;
const HEALTH_CHECK_TIMEOUT_MS = 90_000;
const SIGN_IN_MESSAGE = "Sign in with Google to use Antigravity.";
const AUTH_UNCHECKED_MESSAGE =
  "Antigravity is installed. Google account access is not checked yet.";
// Set while a finished quota read republishes, so that health check does not read again.
// Each read launches agy, which unpacks about 1 GB, so minute-long health checks read less often.
const USAGE_REFRESH_INTERVAL_MS = 5 * 60_000;
const PublishingUsage = Context.Reference<boolean>("t3/provider/AntigravityPublishingUsage", {
  defaultValue: () => false,
});

type SessionSetupResult = Pick<
  AcpSessionRuntime.AcpSessionRuntimeStartResult["sessionSetupResult"],
  "configOptions" | "models"
>;

type ThinkingConfig = NonNullable<ReturnType<typeof antigravityThinkingConfig>>;

/** Thinking options each model reported when selected; `null` means it has none. */
export type AntigravityThinkingLevels = ReadonlyMap<string, ThinkingConfig | null>;

function thinkingCapabilities(config: ThinkingConfig | null | undefined, observed: boolean) {
  const descriptor = config
    ? acpProviderOptionDescriptors({ configOptions: [config], modeState: undefined })[0]
    : undefined;
  if (descriptor?.type !== "select") return EMPTY_MODEL_CAPABILITIES;
  // Another model's selected level is not this model's default.
  const { currentValue: _currentValue, ...unobserved } = descriptor;
  return createModelCapabilities({ optionDescriptors: [observed ? descriptor : unobserved] });
}

export function buildAntigravityModelsFromSession(
  setup: SessionSetupResult,
  thinkingLevels: AntigravityThinkingLevels = new Map(),
): ReadonlyArray<ServerProviderModel> {
  const config = setup.configOptions?.find(
    (option) => option.id === "model" || option.category === "model",
  );
  const currentValue =
    config?.type === "select" ? config.currentValue : setup.models?.currentModelId;
  const entries =
    config?.type === "select"
      ? config.options.flatMap((entry) => ("value" in entry ? [entry] : entry.options))
      : config === undefined
        ? (setup.models?.availableModels.map((model) => ({
            value: model.modelId,
            name: model.name,
          })) ?? [])
        : [];
  const currentThinking = antigravityThinkingConfig(setup.configOptions);
  const seen = new Set<string>();
  // The agent can list two IDs under one name; label the later ones so the picker tells them apart.
  const names = new Set<string>();
  return entries.flatMap((entry): ServerProviderModel[] => {
    if (!entry.value.trim() || seen.has(entry.value)) return [];
    seen.add(entry.value);
    const baseName = entry.name.trim() ? entry.name : entry.value;
    const name = names.has(baseName) ? `${baseName} (${entry.value})` : baseName;
    names.add(baseName);
    const observed =
      entry.value === currentValue ? (currentThinking ?? null) : thinkingLevels.get(entry.value);
    return [
      {
        slug: entry.value,
        name,
        isCustom: false,
        ...(entry.value === currentValue
          ? { isDefault: true, aliases: [ANTIGRAVITY_DEFAULT_MODEL] }
          : {}),
        capabilities:
          observed === undefined
            ? thinkingCapabilities(currentThinking, false)
            : thinkingCapabilities(observed, true),
      },
    ];
  });
}

function nativeCommands(
  commands: ReadonlyArray<EffectAcpSchema.AvailableCommand>,
): ReadonlyArray<ServerProviderSlashCommand> {
  const seen = new Set<string>();
  return commands.flatMap((command): ServerProviderSlashCommand[] => {
    if (!command.name.trim() || seen.has(command.name)) return [];
    seen.add(command.name);
    const description = command.description.trim();
    const hint = command.input?.hint.trim();
    return [
      {
        name: command.name,
        ...(description ? { description } : {}),
        ...(hint ? { input: { hint } } : {}),
      },
    ];
  });
}

function isMissingInstallation(
  error: EffectAcpErrors.AcpError | ProviderSetupError | AntigravityProbeIncompatibility,
): boolean {
  if (error._tag === "AcpSpawnError") {
    return (
      isCommandMissingCause(error.cause) ||
      (Predicate.isObject(error.cause) && error.cause.code === "ENOENT")
    );
  }
  return (
    error._tag === "ProviderSetupError" &&
    error.operation === "resolve" &&
    /not installed|missing|incomplete|changed on disk|does not publish/i.test(error.detail)
  );
}

interface AntigravityProviderState {
  readonly draft: ServerProviderDraft;
  readonly authRevision: number;
  readonly usageLimitsAccessGeneration: number;
}

export class AntigravityProbeIncompatibility extends Schema.TaggedError<AntigravityProbeIncompatibility>()(
  "AntigravityProbeIncompatibility",
  { version: Schema.String, detail: Schema.String },
) {}

interface AntigravityProviderOptions {
  readonly environment?: NodeJS.ProcessEnv;
  readonly stampIdentity: (snapshot: ServerProviderDraft) => Effect.Effect<ServerProvider>;
  readonly probe: Effect.Effect<
    EffectAcpSchema.InitializeResponse & { readonly invalidatedVersion?: string },
    EffectAcpErrors.AcpError | ProviderSetupError | AntigravityProbeIncompatibility
  >;
  readonly supportsTextGeneration: Effect.Effect<boolean>;
  readonly probeUsage?: Effect.Effect<ServerProviderUsageLimits>;
  /** Whether the user lets `probeUsage` read the sign-in. Absent means not allowed. */
  readonly usageAccess?: Effect.Effect<boolean>;
  /** Monotonic generation bumped when `usageAccess` changes on this live instance. */
  readonly usageAccessGeneration?: Effect.Effect<number>;
  readonly clearUsage?: Effect.Effect<void>;
  readonly resolveMaintenance?: Effect.Effect<ProviderMaintenanceCapabilities>;
  /** Republishes the snapshot when something `stampIdentity` reads besides the draft changes. */
  readonly snapshotInputChanges?: Stream.Stream<unknown>;
  readonly canInstall?: boolean;
  readonly auth?: { readonly type: string; readonly label: string };
  /** Modes the last session advertised, saved because initialize alone does not report them. */
  readonly rememberedRuntimeModes?: ReadonlyArray<RuntimeMode>;
  readonly rememberRuntimeModes?: (modes: ReadonlyArray<RuntimeMode>) => Effect.Effect<void>;
  /** Last saved values, because passive health checks do not open an ACP session to observe slash commands or unversioned overrides. */
  readonly rememberedMetadata?: Pick<ServerProvider, "version" | "slashCommands">;
}

const RUNTIME_MODES_WITHOUT_AUTO = [
  "approval-required",
  "auto-accept-edits",
  "full-access",
] as const;

/** Auto is offered only where the session advertises agy's own Auto; elsewhere it runs Supervised. */
function antigravityRuntimeModes(
  sessionSetupResult: AcpSessionRuntime.AcpSessionRuntimeStartResult["sessionSetupResult"],
): ReadonlyArray<RuntimeMode> {
  return parseSessionModeState(sessionSetupResult)?.availableModes.some(
    (mode) => mode.id === "auto",
  )
    ? ["approval-required", "auto-accept-edits", "auto", "full-access"]
    : RUNTIME_MODES_WITHOUT_AUTO;
}

export const makeAntigravityProvider = Effect.fn("makeAntigravityProvider")(function* (
  settings: AntigravitySettings,
  options: AntigravityProviderOptions,
) {
  const usesCredentials =
    options.auth?.type === "gemini-api-key" || options.auth?.type === "agent-platform";
  const signInMessage = usesCredentials
    ? `Connect with ${options.auth.label} to use Antigravity and load models.`
    : SIGN_IN_MESSAGE;
  const authUncheckedMessage = usesCredentials
    ? `Antigravity is installed. Connect with ${options.auth.label} to load models.`
    : AUTH_UNCHECKED_MESSAGE;
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const initialDraft = {
    ...buildServerProvider({
      presentation: {
        displayName: "Antigravity",
        showInteractionModeToggle: false,
        supportedRuntimeModes: options.rememberedRuntimeModes ?? RUNTIME_MODES_WITHOUT_AUTO,
      },
      enabled: settings.enabled,
      checkedAt,
      models: [],
      slashCommands: options.rememberedMetadata?.slashCommands ?? [],
      probe: {
        installed: false,
        version: options.rememberedMetadata?.version ?? null,
        status: "warning",
        auth: { status: "unknown", ...(options.auth ? { type: options.auth.type } : {}) },
        message: settings.enabled
          ? "Checking Antigravity availability."
          : "Antigravity is disabled in T3 Code settings.",
      },
    }),
    setup: { canAuthenticate: true, canInstall: options.canInstall ?? true },
    supportsConversationRollback: true,
    supportsTextGeneration: false,
    workspaceSnapshots: [],
  } satisfies ServerProviderDraft;
  // API-key and Agent Platform sign-ins have no quota: the probe reports them unsupported
  // without reading a sign-in, so they never ask for access.
  const usageAccess = usesCredentials
    ? Effect.succeed(true)
    : (options.usageAccess ?? Effect.succeed(false));
  const usageAccessGeneration = usesCredentials
    ? Effect.succeed(0)
    : (options.usageAccessGeneration ?? Effect.succeed(0));
  const initialUsageAccessGeneration = yield* usageAccessGeneration;
  const metadata = yield* SubscriptionRef.make<AntigravityProviderState>({
    draft: initialDraft,
    authRevision: 0,
    usageLimitsAccessGeneration: initialUsageAccessGeneration,
  });
  // Preserve disk-discovered skills when callbacks replace workspace commands; the registry will not rescan them.
  const discoveredSkills = new Map<string, ServerProvider["skills"]>();
  const thinkingLevels = new Map<string, ThinkingConfig | null>();
  const observeThinkingLevels = (
    configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> | null | undefined,
  ) => {
    const model = configOptions?.find(
      (option) => option.id === "model" || option.category === "model",
    );
    if (model?.type === "select" && model.currentValue) {
      thinkingLevels.set(model.currentValue, antigravityThinkingConfig(configOptions) ?? null);
    }
  };
  const rememberRuntimeModes = Effect.fn("AntigravityProvider.rememberRuntimeModes")(function* (
    previous: ReadonlyArray<RuntimeMode> | undefined,
    next: ReadonlyArray<RuntimeMode>,
  ) {
    if (options.rememberRuntimeModes && previous?.join() !== next.join()) {
      yield* options.rememberRuntimeModes(next);
    }
  });
  const projectSnapshotForLiveUsageAccess = (
    snapshot: ServerProvider,
    limitsAccessGeneration: number,
  ): Effect.Effect<ServerProvider> => {
    if (usesCredentials) {
      return Effect.succeed(snapshot);
    }
    return Effect.gen(function* () {
      const allowedNow = yield* usageAccess;
      const currentGen = yield* usageAccessGeneration;
      if (allowedNow && currentGen === limitsAccessGeneration) {
        return snapshot;
      }
      if (
        snapshot.usageLimits === undefined ||
        snapshot.usageLimits.needsUsageAccess === true ||
        snapshot.usageLimits.unavailable?.reason === "unsupported"
      ) {
        return snapshot;
      }
      return copySnapshotProvenance(snapshot, {
        ...snapshot,
        usageLimits: {
          checkedAt: snapshot.usageLimits.checkedAt,
          windows: [],
          needsUsageAccess: true,
        },
      });
    });
  };
  const sanitizeSnapshot = Effect.fn("AntigravityProvider.sanitizeSnapshot")(function* (
    snapshot: ServerProvider,
  ) {
    const taggedGen = readSnapshotUsageAccessGeneration(snapshot);
    const limitsGen =
      taggedGen ?? (yield* SubscriptionRef.get(metadata)).usageLimitsAccessGeneration;
    return yield* projectSnapshotForLiveUsageAccess(snapshot, limitsGen);
  });
  const stampMetadataSnapshot = (state: AntigravityProviderState) =>
    options.stampIdentity(state.draft).pipe(
      Effect.map((stamped) =>
        tagSnapshotUsageAccessGeneration(stamped, state.usageLimitsAccessGeneration),
      ),
      Effect.flatMap((tagged) =>
        projectSnapshotForLiveUsageAccess(tagged, state.usageLimitsAccessGeneration),
      ),
    );
  const getSnapshot = SubscriptionRef.get(metadata).pipe(Effect.flatMap(stampMetadataSnapshot));

  // The quota read can take 30 seconds, so it never blocks readiness or a session start.
  // One read runs at a time; sign-in, sign-out and revoked access interrupt it so no stale read lands.
  const usageRead = yield* FiberHandle.make<void, never>();
  const republish = yield* Deferred.make<Effect.Effect<ServerProvider>>();
  const applyUsageLimits = yield* Deferred.make<ManagedServerProvider["applyUsageLimits"]>();
  const scope = yield* Effect.scope;
  let lastUsageReadAt: number | undefined;
  let usageGeneration = 0;
  let usageTransitionDepth = 0;
  let inFlightUsageRead: Deferred.Deferred<void> | undefined;
  const withUsageTransition = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        usageTransitionDepth += 1;
        return yield* restore(effect).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              usageGeneration += 1;
              usageTransitionDepth -= 1;
            }),
          ),
        );
      }),
    );
  const resetUsage = Effect.gen(function* () {
    usageGeneration += 1;
    lastUsageReadAt = undefined;
    const pending = inFlightUsageRead;
    inFlightUsageRead = undefined;
    yield* FiberHandle.clear(usageRead);
    if (pending !== undefined) yield* Deferred.succeed(pending, undefined);
    if (options.clearUsage) yield* options.clearUsage;
  });
  const startUsageRead = Effect.fn("AntigravityProvider.startUsageRead")(function* (
    throttled = false,
  ) {
    if (
      !settings.enabled ||
      !options.probeUsage ||
      usageTransitionDepth > 0 ||
      (yield* PublishingUsage)
    ) {
      return undefined;
    }
    if (!(yield* usageAccess)) {
      yield* denyUsage;
      return undefined;
    }
    if (inFlightUsageRead !== undefined) return inFlightUsageRead;
    const now = yield* Clock.currentTimeMillis;
    if (
      throttled &&
      lastUsageReadAt !== undefined &&
      now - lastUsageReadAt < USAGE_REFRESH_INTERVAL_MS
    ) {
      return undefined;
    }
    lastUsageReadAt = now;
    const generation = usageGeneration;
    const accessGeneration = yield* usageAccessGeneration;
    const done = Deferred.makeUnsafe<void>();
    inFlightUsageRead = done;
    yield* FiberHandle.run(
      usageRead,
      withUsageAccess(usageAccess, options.probeUsage).pipe(
        Effect.flatMap((probed) =>
          Deferred.await(applyUsageLimits).pipe(
            Effect.flatMap((publish) =>
              Effect.uninterruptible(
                Effect.gen(function* () {
                  if (
                    generation !== usageGeneration ||
                    usageTransitionDepth > 0 ||
                    (yield* usageAccessGeneration) !== accessGeneration
                  ) {
                    if (inFlightUsageRead === done) inFlightUsageRead = undefined;
                    return;
                  }
                  const allowedNow = yield* usageAccess;
                  const effectiveProbed = allowedNow
                    ? probed
                    : {
                        checkedAt: DateTime.formatIso(yield* DateTime.now),
                        windows: [],
                        needsUsageAccess: true as const,
                      };
                  if (!allowedNow) lastUsageReadAt = undefined;
                  const nextLimits = yield* SubscriptionRef.modify(metadata, (state) => {
                    // Never write quota windows onto an unauthenticated account whose profile token may remain on disk.
                    if (
                      state.draft.auth.status === "unauthenticated" &&
                      !effectiveProbed.unavailable
                    ) {
                      return [undefined, state] as const;
                    }
                    const published =
                      usesCredentials || state.usageLimitsAccessGeneration === accessGeneration
                        ? state.draft.usageLimits
                        : undefined;
                    const usageLimits = resolveUsageLimitsAfterProbe({
                      published,
                      probed: effectiveProbed,
                    });
                    return [
                      usageLimits,
                      usageLimits === state.draft.usageLimits &&
                      state.usageLimitsAccessGeneration === accessGeneration
                        ? state
                        : {
                            ...state,
                            usageLimitsAccessGeneration: accessGeneration,
                            draft: {
                              ...state.draft,
                              usageLimits,
                            },
                          },
                    ] as const;
                  });
                  // Clear before publishing so a subscriber reacting to the broadcast can start a fresh read.
                  if (inFlightUsageRead === done) inFlightUsageRead = undefined;
                  if (nextLimits !== undefined) {
                    yield* publish(
                      nextLimits.needsUsageAccess
                        ? {
                            checkedAt: nextLimits.checkedAt,
                            windows: [],
                            needsUsageAccess: true,
                          }
                        : {
                            checkedAt: nextLimits.checkedAt,
                            windows: nextLimits.windows,
                            probed: nextLimits,
                          },
                    );
                  }
                  yield* Deferred.succeed(done, undefined);
                }),
              ),
            ),
          ),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            if (inFlightUsageRead === done) inFlightUsageRead = undefined;
          }).pipe(Effect.andThen(Deferred.succeed(done, undefined))),
        ),
      ),
      // Store the fiber before it runs, so a sign-out during the read can interrupt it.
      { startImmediately: false },
    );
    return done;
  });
  // Publishes directly: the health check that publishes a read can hang for 90 seconds or fail.
  // Also resets the throttle, so a new grant reads at once.
  const clearUsageLimitsToDenied = Effect.gen(function* () {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const currentGen = yield* usageAccessGeneration;
    const denied = { checkedAt, windows: [], needsUsageAccess: true } as const;
    const changed = yield* SubscriptionRef.modify(metadata, (state) =>
      state.draft.auth.status === "unauthenticated" || state.draft.usageLimits?.needsUsageAccess
        ? ([false, { ...state, usageLimitsAccessGeneration: currentGen }] as const)
        : ([
            true,
            {
              ...state,
              usageLimitsAccessGeneration: currentGen,
              draft: { ...state.draft, usageLimits: denied },
            },
          ] as const),
    );
    return changed ? denied : undefined;
  });
  const revokeUsage: Effect.Effect<void> = Effect.gen(function* () {
    const denied = yield* withUsageTransition(
      resetUsage.pipe(Effect.andThen(clearUsageLimitsToDenied)),
    );
    // Publish after exiting the transition so a subscriber reacting to the broadcast can start a fresh read.
    if (denied !== undefined) {
      yield* (yield* Deferred.await(applyUsageLimits))(denied);
    }
  });
  const denyUsage: Effect.Effect<void> = Effect.gen(function* () {
    const outcome = yield* withUsageTransition(
      Effect.gen(function* () {
        yield* resetUsage;
        const denied = yield* clearUsageLimitsToDenied;
        return {
          regranted: yield* usageAccess,
          denied,
        };
      }),
    );
    // Publish after exiting the transition so a subscriber reacting to the broadcast can start a fresh read.
    if (outcome.denied !== undefined) {
      yield* (yield* Deferred.await(applyUsageLimits))(outcome.denied);
    }
    if (outcome.regranted) {
      if ((yield* SubscriptionRef.get(metadata)).draft.auth.status !== "unauthenticated") {
        yield* startUsageRead(false);
      }
    }
  });
  const refreshUsage = Effect.fn("AntigravityProvider.refreshUsage")(function* (refreshOptions?: {
    readonly fresh?: boolean;
  }) {
    if (!settings.enabled || !options.probeUsage) return;
    if ((yield* SubscriptionRef.get(metadata)).draft.auth.status === "unauthenticated") return;
    if (!(yield* usageAccess)) return yield* denyUsage;
    if (usageTransitionDepth > 0) return;
    const pending = yield* startUsageRead(refreshOptions?.fresh !== true);
    if (pending !== undefined) yield* Deferred.await(pending);
  });

  const checkProvider = Effect.fn("checkAntigravityProvider")(function* () {
    if (!settings.enabled) return yield* getSnapshot;
    const before = yield* SubscriptionRef.get(metadata);
    const timeoutMs = resolveProviderProbeTimeoutMs(
      "antigravity",
      HEALTH_CHECK_TIMEOUT_MS,
      options.environment,
    );
    const result = yield* options.probe.pipe(Effect.timeoutOption(timeoutMs), Effect.result);
    const initialized =
      Result.isSuccess(result) && Option.isSome(result.success) ? result.success.value : undefined;
    const failure = Result.isFailure(result) ? result.failure : undefined;
    const incompatible = failure?._tag === "AntigravityProbeIncompatibility" ? failure : undefined;
    const version = incompatible?.version ?? initialized?.agentInfo?.version;
    const missingInstallation = failure !== undefined && isMissingInstallation(failure);
    const detail = failure?._tag === "ProviderSetupError" ? failure.detail : incompatible?.detail;
    const errorMessage =
      initialized !== undefined
        ? undefined
        : detail !== undefined
          ? detail.trim() || "Antigravity could not complete its local health check."
          : missingInstallation
            ? "Antigravity ACP runtime is not installed or its executable could not be found."
            : failure
              ? "Antigravity could not complete its local health check."
              : `Antigravity did not respond to its local health check within ${timeoutMs / 1_000} seconds.`;
    const supportsTextGeneration =
      initialized !== undefined ? yield* options.supportsTextGeneration : false;
    const updatedAt = DateTime.formatIso(yield* DateTime.now);
    const applyCheck = (state: AntigravityProviderState) => {
      if (state.authRevision !== before.authRevision) return state;
      const { message: _previousMessage, ...draft } = state.draft;
      const previousVersion =
        initialized?.invalidatedVersion === draft.version ? null : draft.version;
      const authenticated = draft.auth.status === "authenticated";
      const message =
        errorMessage ??
        (authenticated
          ? undefined
          : draft.auth.status === "unauthenticated"
            ? signInMessage
            : authUncheckedMessage);
      return {
        ...state,
        draft: {
          ...draft,
          installed: !missingInstallation,
          // Lightweight custom-launcher probes lack versions; preserve the real handshake's version.
          version: version === "unknown" ? previousVersion : version || previousVersion,
          status: errorMessage ? "error" : authenticated ? "ready" : "warning",
          checkedAt: updatedAt,
          usageLimits: missingInstallation ? undefined : draft.usageLimits,
          ...(missingInstallation
            ? {
                models: [],
                slashCommands: [],
                skills: [],
                workspaceSnapshots: [],
                supportsTextGeneration: false,
              }
            : {}),
          ...(initialized !== undefined
            ? {
                supportsTextGeneration:
                  supportsTextGeneration && draft.auth.status !== "unauthenticated",
              }
            : {}),
          ...(message ? { message } : {}),
        },
      } satisfies AntigravityProviderState;
    };
    // This state is published as it changes, so a failure the managed provider discards stays out.
    const deferFailure = errorMessage !== undefined && (yield* DeferringFailedCheck);
    const next = yield* SubscriptionRef.modifySome(metadata, (state) => {
      const checked = applyCheck(state);
      const stored = deferFailure && state.draft.status === "ready" ? state : checked;
      return [checked, stored === state ? Option.none() : Option.some(stored)];
    });
    if (initialized !== undefined) yield* startUsageRead(true);
    return yield* stampMetadataSnapshot(next);
  });

  const resolveMaintenance =
    options.resolveMaintenance ??
    Effect.succeed(
      makeManualOnlyProviderMaintenanceCapabilities({
        provider: ProviderDriverKind.make("antigravity"),
        packageName: null,
      }),
    );
  const managed = yield* makeManagedServerProvider({
    resolveMaintenance: () => resolveMaintenance,
    getSettings: Effect.succeed(settings),
    streamSettings: Stream.empty,
    haveSettingsChanged: () => false,
    initialSnapshot: () => getSnapshot,
    checkProvider: checkProvider(),
    usageAccessGeneration,
    enrichSnapshot: ({ publishSnapshot }) =>
      Stream.merge(
        SubscriptionRef.changes(metadata),
        Stream.mapEffect(options.snapshotInputChanges ?? Stream.empty, () =>
          SubscriptionRef.get(metadata),
        ),
      ).pipe(
        Stream.runForEach((state) =>
          stampMetadataSnapshot(state).pipe(Effect.flatMap(publishSnapshot)),
        ),
      ),
  });
  yield* Deferred.succeed(republish, managed.refresh);
  yield* Deferred.succeed(applyUsageLimits, managed.applyUsageLimits);

  const onSessionStarted = Effect.fn("AntigravityProvider.onSessionStarted")(function* (
    started: AcpSessionRuntime.AcpSessionRuntimeStartResult,
    cwd?: string,
  ) {
    if (!settings.enabled) return;
    observeThinkingLevels(started.sessionSetupResult.configOptions);
    const before = yield* SubscriptionRef.get(metadata);
    const supportsTextGeneration = yield* options.supportsTextGeneration;
    const updatedAt = DateTime.formatIso(yield* DateTime.now);
    const supportedRuntimeModes = antigravityRuntimeModes(started.sessionSetupResult);
    const previousModes = yield* SubscriptionRef.modify(metadata, (state) => {
      if (
        state.authRevision !== before.authRevision &&
        state.draft.auth.status === "unauthenticated"
      ) {
        return [supportedRuntimeModes, state] as const;
      }
      const { message: _previousMessage, ...draft } = state.draft;
      const workspaces = draft.workspaceSnapshots ?? [];
      const workspace = cwd ? workspaces.find((entry) => entry.cwd === cwd) : undefined;
      const next = {
        authRevision: state.authRevision + 1,
        usageLimitsAccessGeneration: state.usageLimitsAccessGeneration,
        draft: {
          ...draft,
          installed: true,
          status: "ready",
          version: started.initializeResult.agentInfo?.version || draft.version,
          auth: {
            status: "authenticated",
            type: options.auth?.type ?? "oauth-personal",
            label: options.auth?.label ?? "Google account",
          },
          checkedAt: updatedAt,
          models: buildAntigravityModelsFromSession(started.sessionSetupResult, thinkingLevels),
          supportedRuntimeModes,
          supportsTextGeneration,
          ...(cwd
            ? {
                workspaceSnapshots: [
                  ...workspaces.filter((entry) => entry.cwd !== cwd),
                  {
                    cwd,
                    checkedAt: updatedAt,
                    slashCommands: workspace?.slashCommands ?? draft.slashCommands,
                    skills: workspace?.skills ?? discoveredSkills.get(cwd) ?? [],
                  },
                ].slice(-MAX_WORKSPACE_SNAPSHOTS),
              }
            : {}),
        },
      } satisfies AntigravityProviderState;
      return [draft.supportedRuntimeModes, next] as const;
    });
    yield* rememberRuntimeModes(previousModes, supportedRuntimeModes);
    if (!before.draft.usageLimits || before.draft.usageLimits.unavailable) {
      yield* startUsageRead();
    }
  });

  const onConfigOptionsUpdated = Effect.fn("AntigravityProvider.onConfigOptionsUpdated")(function* (
    configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>,
  ) {
    observeThinkingLevels(configOptions);
    const models = buildAntigravityModelsFromSession({ configOptions }, thinkingLevels);
    yield* SubscriptionRef.update(metadata, (state) => {
      if (state.draft.auth.status !== "authenticated") return state;
      return { ...state, draft: { ...state.draft, models } };
    });
  });

  const onAvailableCommands = Effect.fn("AntigravityProvider.onAvailableCommands")(function* (
    commands: ReadonlyArray<EffectAcpSchema.AvailableCommand>,
    cwd?: string,
  ) {
    if (!settings.enabled) return;
    const slashCommands = nativeCommands(commands);
    const updatedAt = DateTime.formatIso(yield* DateTime.now);
    yield* SubscriptionRef.update(metadata, (state) => {
      if (state.draft.auth.status === "unauthenticated") return state;
      return {
        ...state,
        draft: {
          ...state.draft,
          slashCommands,
          ...(cwd
            ? {
                workspaceSnapshots: [
                  ...(state.draft.workspaceSnapshots ?? []).filter((entry) => entry.cwd !== cwd),
                  {
                    cwd,
                    checkedAt: updatedAt,
                    slashCommands,
                    skills:
                      state.draft.workspaceSnapshots?.find((entry) => entry.cwd === cwd)?.skills ??
                      discoveredSkills.get(cwd) ??
                      [],
                  },
                ].slice(-MAX_WORKSPACE_SNAPSHOTS),
              }
            : {}),
        },
      };
    });
  });

  const clearAccountMetadata = Effect.fn("AntigravityProvider.clearAccountMetadata")(function* () {
    yield* withUsageTransition(
      Effect.gen(function* () {
        yield* resetUsage;
        if (!settings.enabled) return;
        const updatedAt = DateTime.formatIso(yield* DateTime.now);
        const previousModes = yield* SubscriptionRef.modify(metadata, (state) => [
          state.draft.supportedRuntimeModes,
          {
            authRevision: state.authRevision + 1,
            usageLimitsAccessGeneration: state.usageLimitsAccessGeneration,
            draft: {
              ...state.draft,
              auth: {
                status: "unauthenticated",
                ...(usesCredentials ? options.auth : {}),
              },
              status: "warning",
              message: signInMessage,
              checkedAt: updatedAt,
              models: [],
              slashCommands: [],
              skills: [],
              workspaceSnapshots: [],
              supportedRuntimeModes: RUNTIME_MODES_WITHOUT_AUTO,
              supportsTextGeneration: false,
              usageLimits: undefined,
            },
          } satisfies AntigravityProviderState,
        ]);
        yield* rememberRuntimeModes(previousModes, RUNTIME_MODES_WITHOUT_AUTO);
        // Enrichment keeps published limits, so only a health check removes the old account's.
        yield* Deferred.await(republish).pipe(
          Effect.flatten,
          Effect.provideService(PublishingUsage, true),
          Effect.ignoreCause({ log: true }),
          Effect.forkIn(scope),
        );
        discoveredSkills.clear();
        thinkingLevels.clear();
      }),
    );
  });

  const snapshotForCwd = Effect.fn("AntigravityProvider.snapshotForCwd")(function* (
    cwd: string,
    skills?: ServerProvider["skills"],
  ) {
    if (skills) {
      discoveredSkills.set(cwd, skills);
      yield* SubscriptionRef.update(metadata, (state) =>
        state.draft.workspaceSnapshots?.some((entry) => entry.cwd === cwd)
          ? {
              ...state,
              draft: {
                ...state.draft,
                workspaceSnapshots: state.draft.workspaceSnapshots.map((entry) =>
                  entry.cwd === cwd ? { ...entry, skills } : entry,
                ),
              },
            }
          : state,
      );
    }
    const snapshot = yield* getSnapshot;
    const workspace = snapshot.workspaceSnapshots?.find((entry) => entry.cwd === cwd);
    const resolvedSkills = skills ?? workspace?.skills ?? discoveredSkills.get(cwd) ?? [];
    return workspace
      ? { ...snapshot, slashCommands: workspace.slashCommands, skills: resolvedSkills }
      : { ...snapshot, skills: resolvedSkills };
  });

  return {
    snapshot: {
      ...managed,
      getSnapshot,
      sanitizeSnapshot,
      streamChanges: managed.streamChanges.pipe(Stream.mapEffect(sanitizeSnapshot)),
      // Read quota directly without triggering a health check; only fresh refreshes skip the interval.
      refreshUsage,
      onUsageAccessChanged: (allowed) => (allowed ? refreshUsage({ fresh: true }) : revokeUsage),
    } satisfies ManagedServerProvider,
    onSessionStarted,
    onConfigOptionsUpdated,
    onAvailableCommands,
    // The new sign-in may be another account. Clear and republish its limits so a failed read
    // cannot fall back to them; the session start then reads the new account's limits.
    onSignedIn: withUsageTransition(
      resetUsage.pipe(
        Effect.andThen(
          SubscriptionRef.update(metadata, (state) => {
            const { usageLimits: _previousAccount, ...draft } = state.draft;
            return { ...state, draft };
          }),
        ),
        Effect.andThen(
          Deferred.await(republish).pipe(
            Effect.flatten,
            Effect.provideService(PublishingUsage, true),
          ),
        ),
        Effect.asVoid,
      ),
    ),
    onSignedOut: clearAccountMetadata(),
    onAuthRequired: clearAccountMetadata(),
    snapshotForCwd,
  };
});
