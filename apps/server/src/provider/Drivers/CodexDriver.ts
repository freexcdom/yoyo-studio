import { resolveProviderProbeTimeoutMs } from "@t3tools/provider-core/server/snapshotProbe";
import { CodexSettings, ProviderDriverKind, type ServerProvider } from "@t3tools/contracts";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import type * as Signature from "effect/crypto/Signature";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientResponse } from "effect/http";
import { ChildProcessSpawner } from "effect/process";

import type * as CodexUsageHistory from "../../usage/CodexUsageHistory.ts";
import { makeCodexTextGeneration } from "../../textGeneration/CodexTextGeneration.ts";
import {
  watchDirectoryEntry,
  watchDirectoryReplacements,
} from "../../watchDirectoryReplacements.ts";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as ServerConfig from "../../config.ts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import {
  createCodexAdapterV2,
  type CodexAdapterV2DriverEnv,
} from "../../orchestration-v2/Adapters/CodexAdapterV2.ts";
import { ProviderDriverError } from "../Errors.ts";
import * as ResetCreditCoordinator from "../resetCreditCoordinator.ts";
import {
  checkCodexProviderStatus,
  codexRoutesSpendNativeQuota,
  makePendingCodexProvider,
  makeCodexSkillsProbe,
  readEnvCaseInsensitive,
  shouldRefreshCodexProviderOnInterval,
  withCodexAppServerClient,
} from "../CodexProvider.ts";
import { resolveCodexLaunchArgs } from "../codexLaunchArgs.ts";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import * as ModelCatalog from "@t3tools/provider-core/server/ModelCatalog";
import { applyCodexModelCatalog } from "../codexModelCatalog.ts";
import {
  copySnapshotProvenance,
  shouldDisallowSnapshotModelRetention,
  tagSnapshotRetentionKey,
  tagSnapshotUsageAccountKey,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import {
  enrichProviderSnapshotWithVersionAdvisory,
  makeCachedProviderMaintenanceResolution,
  makePackageManagedProviderMaintenanceResolver,
  resolveProviderMaintenanceCapabilitiesEffect,
  type ProviderMaintenanceCapabilities,
} from "@t3tools/provider-core/server/maintenanceResolver";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";
import {
  codexContinuationIdentity,
  codexHomeLaunchArgs,
  materializeCodexShadowHome,
  resolveCodexHomeLayout,
} from "./CodexHomeLayout.ts";
import { makeManagedCodexProvider } from "./CodexManagedProvider.ts";
import {
  makeCodexSystemConfigPathResolver,
  resolveCodexModelCatalogSnapshot,
} from "./CodexModelCatalogCache.ts";
import { codexUsageReader } from "./codexUsage.ts";
import * as CodexInstallation from "../CodexInstallation.ts";
import * as CodexManagedTokenBroker from "../CodexManagedTokenBroker.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
const decodeCodexSettings = Schema.decodeSync(CodexSettings);

const DRIVER_KIND = ProviderDriverKind.make("codex");
const CODEX_STANDALONE_HOME_PATTERN = /^(.*)\/packages\/standalone\//is;

function codexUsageAccountKey(
  email: string | null | undefined,
  workspaceId: string | null | undefined,
): string | undefined {
  const user = email?.trim().toLowerCase();
  const workspace = workspaceId?.trim();
  return user && workspace ? JSON.stringify([user, workspace]) : undefined;
}

function codexStandaloneHome(commandPath: string): string | null {
  // Slash replacement preserves indices; Unicode lowercasing can change the path length.
  const match = CODEX_STANDALONE_HOME_PATTERN.exec(commandPath.replaceAll("\\", "/"));
  if (!match) {
    return null;
  }
  const home = match[1]!;
  // Keep root separators: `C:` is drive-relative, and an empty home is not `/`.
  const isRoot = home === "" || /^[a-z]:$/i.test(home);
  return commandPath.slice(0, home.length + (isRoot ? 1 : 0));
}

// Standalone updates locate their install through CODEX_HOME. Account and auth-overlay
// homes can share an executable, so only the updater uses the executable's owning home.
function makeCodexMaintenanceResolver(sharedHomePath: string) {
  return makePackageManagedProviderMaintenanceResolver({
    provider: DRIVER_KIND,
    npmPackageName: "@openai/codex",
    mise: { tool: "codex" },
    nativeUpdate: {
      args: ["update"],
      isCommandPath: (commandPath) => codexStandaloneHome(commandPath) !== null,
      requiresCommandPath: true,
      env: (context) => ({
        CODEX_HOME:
          codexStandaloneHome(context.realCommandPath) ??
          codexStandaloneHome(context.resolvedCommandPath) ??
          sharedHomePath,
      }),
    },
  });
}

// `codex update` installs this channel's release, which can lag npm's latest tag.
const CODEX_NATIVE_CHANNEL = "https://releases.openai.com/codex/channels/latest";
const CodexNativeRelease = Schema.Struct({ tag_name: Schema.String });

function withCodexNativeLatestVersion(
  capabilities: ProviderMaintenanceCapabilities,
  http: HttpClient.HttpClient,
): ProviderMaintenanceCapabilities {
  if (capabilities.update?.lockKey !== `${DRIVER_KIND}-native`) return capabilities;
  return {
    ...capabilities,
    latestVersion: null,
    latestVersionCacheKey: CODEX_NATIVE_CHANNEL,
    lookupLatestVersion: http.get(CODEX_NATIVE_CHANNEL).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.json),
      Effect.flatMap(Schema.decodeUnknownEffect(CodexNativeRelease)),
      Effect.map((release) => /^rust-v(\d+\.\d+\.\d+)$/.exec(release.tag_name)?.[1] ?? null),
      Effect.timeoutOption("4 seconds"),
      Effect.map(Option.getOrNull),
      Effect.orElseSucceed(() => null),
    ),
  };
}

export type CodexDriverEnv =
  | CodexAdapterV2DriverEnv
  | ProviderHost.ProviderHost
  | ChildProcessSpawner.ChildProcessSpawner
  | ResetCreditCoordinator.ResetCreditCoordinator
  | Digest.Digest
  | SecureRandom.SecureRandom
  | Signature.Signature
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | ProviderLatestVersions.ProviderLatestVersions
  | ModelCatalog.ModelCatalog
  | Path.Path
  | ProviderEventLoggers.ProviderEventLoggers
  | ServerConfig.ServerConfig
  | ServerSecretStore.ServerSecretStore
  | ServerEnvironment.ServerEnvironmentIdentity
  | CodexInstallation.CodexInstallation
  | CodexManagedTokenBroker.CodexManagedTokenBroker;

export const CodexDriver: ProviderDriver<
  CodexSettings,
  CodexDriverEnv,
  Path.Path | CodexUsageHistory.CodexUsageHistory
> = {
  driverKind: DRIVER_KIND,
  metadata: {
    displayName: "Codex",
    supportsMultipleInstances: true,
  },
  configSchema: CodexSettings,
  defaultConfig: (): CodexSettings => decodeCodexSettings({}),
  usage: codexUsageReader,
  create: Effect.fn("CodexDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
  }) {
    if (config.setupMode === "managed")
      return yield* makeManagedCodexProvider({
        instanceId,
        displayName,
        accentColor,
        environment,
        enabled,
        config,
      });
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const resetCreditCoordinator = yield* ResetCreditCoordinator.ResetCreditCoordinator;
    const fileSystem = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    const serverConfig = yield* ServerConfig.ServerConfig;
    const httpClient = yield* HttpClient.HttpClient;
    const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
    const installation = yield* CodexInstallation.CodexInstallation;
    const modelCatalog = yield* ModelCatalog.ModelCatalog;
    const currentCatalog = modelCatalog.current(DRIVER_KIND);
    const processEnv = yield* mergeProviderInstanceEnvironment(
      environment,
      yield* HostProcess.Environment,
    );
    const environmentHome = readEnvCaseInsensitive(processEnv, "CODEX_HOME");
    const homeConfig =
      !config.homePath.trim() && environmentHome?.trim()
        ? { ...config, homePath: environmentHome }
        : config;
    const homeLayout = yield* resolveCodexHomeLayout(homeConfig);
    const continuationIdentity = codexContinuationIdentity(homeLayout);
    const stampIdentity = withInstanceIdentity({
      instanceId,
      driverKind: DRIVER_KIND,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    yield* materializeCodexShadowHome(homeLayout).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: cause.message,
            cause,
          }),
      ),
    );
    const effectiveConfig = {
      ...config,
      enabled,
      binaryPath: expandHomePath(config.binaryPath, yield* HostProcess.HomeDirectory),
      homePath: homeLayout.effectiveHomePath ?? "",
      launchArgs: codexHomeLaunchArgs(pathService, homeLayout, config.launchArgs),
    } satisfies CodexSettings;
    const accountKey = homeLayout.effectiveHomePath ?? homeLayout.sharedHomePath;
    const authFilePath = pathService.join(accountKey, "auth.json");
    const configFilePath = pathService.join(accountKey, "config.toml");
    const sharedConfigFilePath =
      homeLayout.sharedHomePath !== accountKey
        ? pathService.join(homeLayout.sharedHomePath, "config.toml")
        : undefined;
    const sha256Hex = (bytes: Uint8Array) =>
      Effect.promise(async () => {
        const digest = await globalThis.crypto.subtle.digest("SHA-256", new Uint8Array(bytes));
        return Array.from(new Uint8Array(digest), (byte) =>
          byte.toString(16).padStart(2, "0"),
        ).join("");
      });
    const readFileFingerprint = (targetPath: string): Effect.Effect<string> =>
      fileSystem.readFile(targetPath).pipe(
        Effect.flatMap((bytes) => sha256Hex(bytes).pipe(Effect.map((hex) => `sha256:${hex}`))),
        Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("missing")),
        Effect.orElseSucceed(() => "unreadable"),
      );
    const readRuntimeFingerprint = Effect.all([
      readFileFingerprint(authFilePath),
      readFileFingerprint(configFilePath),
      sharedConfigFilePath ? readFileFingerprint(sharedConfigFilePath) : Effect.succeed("same"),
    ]).pipe(Effect.map((parts) => parts.join("|")));
    const apiKeyEnv = readEnvCaseInsensitive(processEnv, "OPENAI_API_KEY")?.trim();
    const apiKeyFingerprint = apiKeyEnv
      ? yield* sha256Hex(new TextEncoder().encode(apiKeyEnv)).pipe(
          Effect.map((hex) => `env:${hex}`),
        )
      : "env:none";
    const routeEnvKey = [
      readEnvCaseInsensitive(processEnv, "OPENAI_BASE_URL")?.trim() ?? "",
      readEnvCaseInsensitive(processEnv, "CODEX_BASE_URL")?.trim() ?? "",
      readEnvCaseInsensitive(processEnv, "OPENAI_API_BASE")?.trim() ?? "",
    ].join("|");
    const modelRetentionKey = [
      effectiveConfig.setupMode,
      effectiveConfig.binaryPath,
      accountKey,
      homeLayout.mode === "authOverlay" ? (homeLayout.effectiveHomePath ?? "") : "",
      effectiveConfig.launchArgs,
      routeEnvKey,
      apiKeyFingerprint,
    ].join("\0");
    const resolveModelRetentionKey: Effect.Effect<string> = readRuntimeFingerprint.pipe(
      Effect.map((fingerprint) => `${modelRetentionKey}\0${fingerprint}`),
    );
    const resolveInstallation = yield* makeCachedProviderMaintenanceResolution(
      resolveProviderMaintenanceCapabilitiesEffect(
        makeCodexMaintenanceResolver(homeLayout.sharedHomePath),
        {
          binaryPath: effectiveConfig.binaryPath,
          env: processEnv,
        },
      ).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, pathService),
      ),
    );
    const resolveMaintenance: typeof resolveInstallation = (options) =>
      resolveInstallation(options).pipe(
        Effect.map((capabilities) => withCodexNativeLatestVersion(capabilities, httpClient)),
      );

    const lastKnownSnapshotRef = yield* Ref.make<
      { readonly snapshot: ServerProvider; readonly stateFingerprint: string } | undefined
    >(undefined);
    const getSystemConfigPath = yield* makeCodexSystemConfigPathResolver();
    const resolveIsolatedModelCatalog = (cwd: string | null) =>
      Effect.all([Ref.get(lastKnownSnapshotRef), getSystemConfigPath]).pipe(
        Effect.flatMap(([lastKnown, systemConfigPath]) =>
          systemConfigPath === undefined
            ? Effect.undefined
            : resolveCodexModelCatalogSnapshot({
                stateDir: serverConfig.stateDir,
                codexHome: accountKey,
                cwd,
                binaryPath: effectiveConfig.binaryPath,
                setupMode: effectiveConfig.setupMode,
                launchArgs: resolveCodexLaunchArgs(effectiveConfig.launchArgs, processEnv),
                environment: processEnv,
                runningBuildVersion: lastKnown?.snapshot.version ?? undefined,
                systemConfigPath,
              }),
        ),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, pathService),
      );

    const orchestrationAdapter = yield* createCodexAdapterV2(
      {
        instanceId,
        displayName,
        accentColor,
        environment,
        enabled,
        config: homeConfig,
      },
      {
        resolveUsageLimitsReporter: Effect.fn("CodexDriver.resolveUsageLimitsReporter")(
          function* (client) {
            const account = yield* client.request("account/read", {});
            if (account.account?.type !== "chatgpt" || !account.account.email?.trim()) return;
            const { config } = yield* client.request("config/read", { includeLayers: false });
            if (!codexRoutesSpendNativeQuota(account, config)) return;
            // The protocol's account/read identifies the user; the usage read identifies the workspace.
            const { accountId } = yield* client.request("account/rateLimits/read", null);
            const accountKey = codexUsageAccountKey(account.account.email, accountId);
            if (accountKey === undefined) return;
            return { accountKey, report: snapshot.usageLimitsReporterForAccount(accountKey) };
          },
          Effect.timeout("3 seconds"),
          Effect.orElseSucceed(() => undefined),
        ),
        models: Effect.suspend(() => snapshot.getSnapshot).pipe(
          Effect.map((value) => value.models),
        ),
        resolveIsolatedModelCatalog,
        compatibility: installation.compatibility,
      },
    ).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: "Failed to build Codex orchestration adapter.",
            cause,
          }),
      ),
    );

    const MAX_STALE_STATE_RETRIES = 2;
    // Kick the TTL-gated manifest refresh in the background and classify with the in-memory
    // manifest, so a slow or hung fetch never delays the provider check.
    const checkProvider = modelCatalog.refreshInBackground.pipe(
      Effect.andThen(
        Effect.gen(function* () {
          for (let attempt = 0; attempt <= MAX_STALE_STATE_RETRIES; attempt += 1) {
            const stateFingerprintBefore = yield* readRuntimeFingerprint;
            const lastKnown = yield* Ref.get(lastKnownSnapshotRef);
            const previousSnapshot =
              lastKnown && lastKnown.stateFingerprint === stateFingerprintBefore
                ? lastKnown.snapshot
                : undefined;
            if (lastKnown && previousSnapshot === undefined) {
              yield* Ref.set(lastKnownSnapshotRef, undefined);
            }
            const next = yield* Effect.zipWith(
              checkCodexProviderStatus(
                effectiveConfig,
                undefined,
                processEnv,
                undefined,
                previousSnapshot,
              ),
              currentCatalog,
              (draft, catalog) =>
                copySnapshotProvenance(
                  draft,
                  stampIdentity(applyCodexModelCatalog(draft, catalog)),
                ),
              { concurrent: true },
            );
            const stateFingerprintAfter = yield* readRuntimeFingerprint;
            if (stateFingerprintAfter !== stateFingerprintBefore) {
              // auth.json or config.toml changed mid-probe: discard stale snapshot and retry against the new state.
              yield* Ref.set(lastKnownSnapshotRef, undefined);
              if (attempt < MAX_STALE_STATE_RETRIES) {
                continue;
              }
              return tagSnapshotRetentionKey(
                {
                  ...next,
                  status: "error" as const,
                  auth: { status: "unknown" as const },
                  models: next.models.filter((model) => model.isCustom),
                  message:
                    "Codex credentials or routing configuration changed while checking status. Retry.",
                },
                `${modelRetentionKey}\0${stateFingerprintBefore}`,
              );
            }
            const originRetentionKey = `${modelRetentionKey}\0${stateFingerprintBefore}`;
            if (
              !next.enabled ||
              !next.installed ||
              next.auth.status === "unauthenticated" ||
              (shouldDisallowSnapshotModelRetention(next) &&
                !next.models.some((model) => !model.isCustom))
            ) {
              yield* Ref.set(lastKnownSnapshotRef, undefined);
            } else if (next.status === "ready") {
              yield* Ref.set(lastKnownSnapshotRef, {
                snapshot: next,
                stateFingerprint: stateFingerprintBefore,
              });
            } else if (
              next.auth.status === "authenticated" &&
              !next.models.some((model) => !model.isCustom)
            ) {
              yield* Ref.set(lastKnownSnapshotRef, undefined);
            }
            const tagged = tagSnapshotRetentionKey(next, originRetentionKey);
            const key =
              next.auth.status === "authenticated" && next.auth.type === "chatgpt"
                ? codexUsageAccountKey(next.auth.email, next.auth.workspaceId)
                : undefined;
            return key === undefined ? tagged : tagSnapshotUsageAccountKey(tagged, key);
          }
          return yield* Effect.die("Unreachable Codex probe retry exhaustion");
        }),
      ),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, pathService),
    );
    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<CodexSettings>>({
      resolveMaintenance,
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      refreshOnInterval: shouldRefreshCodexProviderOnInterval,
      initialSnapshot: (settings) =>
        Effect.zipWith(
          makePendingCodexProvider(settings.provider),
          currentCatalog,
          (draft, catalog) => stampIdentity(applyCodexModelCatalog(draft, catalog)),
        ),
      checkProvider,
      enrichSnapshot: ({ settings, snapshot, publishSnapshot }) =>
        resolveMaintenance().pipe(
          Effect.flatMap((maintenanceCapabilities) =>
            enrichProviderSnapshotWithVersionAdvisory(snapshot, maintenanceCapabilities, {
              enableProviderUpdateChecks: settings.enableProviderUpdateChecks,
            }),
          ),
          Effect.map((enrichedSnapshot) => copySnapshotProvenance(snapshot, enrichedSnapshot)),
          Effect.provideService(HttpClient.HttpClient, httpClient),
          Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, latestVersions),
          Effect.flatMap((enrichedSnapshot) => publishSnapshot(enrichedSnapshot)),
        ),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: `Failed to build Codex snapshot: ${cause.message ?? String(cause)}`,
            cause,
          }),
      ),
    );
    const textGeneration = yield* makeCodexTextGeneration(
      effectiveConfig,
      processEnv,
      snapshot.getSnapshot.pipe(Effect.map((value) => value.models)),
    );
    const probeSkills = yield* makeCodexSkillsProbe().pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    const snapshotForCwd = (cwd: string) =>
      !effectiveConfig.enabled
        ? snapshot.getSnapshot
        : Effect.all([
            snapshot.getSnapshot,
            probeSkills({
              binaryPath: effectiveConfig.binaryPath,
              homePath: effectiveConfig.homePath,
              launchArgs: resolveCodexLaunchArgs(effectiveConfig.launchArgs, processEnv),
              cwd,
              environment: processEnv,
            }).pipe(Effect.timeout(resolveProviderProbeTimeoutMs("codex", 20_000, processEnv))),
          ]).pipe(
            Effect.map(([machineSnapshot, skills]) =>
              copySnapshotProvenance(machineSnapshot, { ...machineSnapshot, skills }),
            ),
            Effect.mapError(
              (cause) =>
                new ProviderDriverError({
                  driver: DRIVER_KIND,
                  instanceId,
                  detail: `Failed to probe Codex skills for '${cwd}'`,
                  cause,
                }),
            ),
          );

    // Redemption spends account credit; serialize by the auth.json directory, keep one idempotency key
    // until the outcome, and bound the wait so a hung app-server cannot hold the account lock.
    // Auth overlays use effectiveHomePath; the continuation key would conflate them with shared homes.
    const consumeResetCredit: NonNullable<ProviderInstance["consumeResetCredit"]> = () =>
      resetCreditCoordinator
        .redeem(accountKey, (idempotencyKey) =>
          Effect.gen(function* () {
            const { client } = yield* withCodexAppServerClient({
              binaryPath: effectiveConfig.binaryPath,
              homePath: effectiveConfig.homePath,
              launchArgs: resolveCodexLaunchArgs(effectiveConfig.launchArgs, processEnv),
              cwd: process.cwd(),
              environment: processEnv,
            });
            const response = yield* client.request("account/rateLimitResetCredit/consume", {
              idempotencyKey,
            });
            return response.outcome;
          }).pipe(Effect.scoped, Effect.timeout("20 seconds")),
        )
        .pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.mapError(
            (cause) =>
              new ProviderDriverError({
                driver: DRIVER_KIND,
                instanceId,
                detail: "Codex could not redeem the reset credit.",
                cause,
              }),
          ),
          Effect.tap((outcome) =>
            ResetCreditCoordinator.refreshAfterRedemption({
              outcome,
              getSnapshot: snapshot.getSnapshot,
              refresh: snapshot.refresh,
            }).pipe(
              Effect.filterOrFail(
                (confirmed) => confirmed,
                () =>
                  new ProviderDriverError({
                    driver: DRIVER_KIND,
                    instanceId,
                    detail:
                      "The reset was applied, but Codex could not confirm the new limits. Refresh to check.",
                  }),
              ),
            ),
          ),
        );

    // A login can write auth.json before the new home is watched, so recheck once the watch is ready.
    const watchHome = (
      recheckWhenReady: boolean,
    ): Stream.Stream<void, PlatformError.PlatformError> =>
      Stream.unwrap(
        Effect.gen(function* () {
          const ready = yield* Deferred.make<void>();
          const changes = fileSystem
            .watch(accountKey, { onReady: () => Deferred.doneUnsafe(ready, Exit.void) })
            .pipe(
              Stream.filter((event) => {
                const base = pathService.basename(event.path);
                return base === "auth.json" || base === "config.toml";
              }),
              Stream.as(undefined),
            );
          return recheckWhenReady
            ? Stream.merge(changes, Stream.fromEffect(Deferred.await(ready)))
            : changes;
        }),
      ).pipe(
        Stream.catchReason("PlatformError", "NotFound", () =>
          Stream.fromEffect(
            fileSystem
              .exists(accountKey)
              .pipe(Effect.repeat({ until: Boolean, schedule: Schedule.spaced("1 second") })),
          ).pipe(Stream.drain, Stream.concat(Stream.suspend(() => watchHome(true)))),
        ),
      );
    if (effectiveConfig.enabled) {
      // A watch follows the directory it opened, so reopen it when the parent entry changes.
      let homeWatched = false;
      yield* watchDirectoryReplacements(
        (ready) => watchDirectoryEntry(pathService.resolve(accountKey), ready),
        Stream.suspend(() => {
          const replaced = homeWatched;
          homeWatched = true;
          return watchHome(replaced).pipe(Stream.ignoreCause({ log: true }));
        }),
      ).pipe(
        Stream.debounce(Duration.millis(250)),
        Stream.runForEach(() =>
          Ref.set(lastKnownSnapshotRef, undefined).pipe(
            Effect.andThen(snapshot.refresh),
            Effect.ignoreCause({ log: true }),
          ),
        ),
        Effect.ignoreCause({ log: true }),
        Effect.forkScoped,
      );
    }
    return {
      instanceId,
      driverKind: DRIVER_KIND,
      continuationIdentity,
      modelRetentionKey,
      resolveModelRetentionKey,
      displayName,
      accentColor,
      enabled,
      snapshot,
      snapshotForCwd,
      consumeResetCredit,
      orchestrationAdapter,
      textGeneration,
    } satisfies ProviderInstance;
  }),
};
