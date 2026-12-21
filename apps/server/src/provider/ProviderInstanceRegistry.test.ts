import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as CodexInstallation from "./CodexInstallation.ts";
import * as CodexManagedTokenBroker from "./CodexManagedTokenBroker.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AntigravitySettings,
  EnvironmentId,
  type ClaudeSettings,
  type CodexSettings,
  ProviderDriverKind,
  type ProviderInstanceConfig,
  type ProviderInstanceConfigMap,
  type ResolvedProviderInstanceEnvironment,
  ProviderInstanceId,
  SecretProviderId,
  SettingsSecretValue,
  type SecretReference,
} from "@t3tools/contracts";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import { OpenCodeSettings } from "@t3tools/provider-opencode/settings";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";
import { ChildProcessSpawner } from "effect/process";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { ClaudeDriver, type ClaudeDriverEnv } from "./Drivers/ClaudeDriver.ts";
import { CodexDriver, type CodexDriverEnv } from "./Drivers/CodexDriver.ts";
import * as ModelManifest from "./ModelManifest.ts";
import * as ResetCreditCoordinator from "./resetCreditCoordinator.ts";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import { makeProviderInstanceRegistry } from "./ProviderInstanceRegistry.ts";
import * as ProviderInstanceRegistryHydration from "./ProviderInstanceRegistryHydration.ts";
import * as ProviderInstanceRegistryMutator from "./ProviderInstanceRegistryMutator.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import {
  readProviderStatusCacheEntry,
  resolveProviderStatusCachePath,
} from "./providerStatusCache.ts";
import { ProviderDriverError } from "./Errors.ts";
import * as ProviderInstallationGate from "./ProviderInstallationGate.ts";
import * as ProviderOrchestrationAdapterInfrastructure from "./ProviderOrchestrationAdapterInfrastructure.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import * as ProviderHostLive from "./ProviderHostLive.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import {
  copySnapshotProvenance,
  readSnapshotRetentionKey,
  tagSnapshotRetentionKey,
  type AnyProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import * as Stream from "effect/Stream";
import { DEFAULT_SERVER_SETTINGS, type ServerProvider } from "@t3tools/contracts";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";

vi.mock("@anthropic-ai/claude-agent-sdk", { spy: true });

const layerTestHttpClient = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ version: "0.0.0" }))),
  ),
);

// The mock CLIs from makeTildeProviderFixtures are scripts Windows cannot execute.
const windowsHost = HostProcess.Platform.defaultValue() === "win32";

const TEST_EPOCH = DateTime.makeUnsafe("1970-01-01T00:00:00.000Z");

const layerBackgroundPolicyAlwaysRun = Layer.mock(BackgroundPolicy.BackgroundPolicy)({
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
    shouldRunOpportunisticWork: true,
    updatedAt: TEST_EPOCH,
  }),
  shouldRunScopeWork: () => Effect.succeed(true),
  shouldRunOpportunisticWork: Effect.succeed(true),
});

const makeCodexConfig = (overrides: Partial<CodexSettings>): CodexSettings => ({
  enabled: false,
  binaryPath: "codex",
  homePath: "",
  shadowHomePath: "",
  launchArgs: "",
  customModels: [],
  ...overrides,
});

const makeClaudeConfig = (overrides: Partial<ClaudeSettings>): ClaudeSettings => ({
  enabled: false,
  binaryPath: "claude",
  homePath: "",
  customModels: [],
  launchArgs: "",
  autoCompactWindow: "",
  idleCompaction: "default",
  ...overrides,
});

const makeTildeProviderFixtures = Effect.fn(
  "ProviderInstanceRegistry.test.makeTildeProviderFixtures",
)(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const homePath = yield* HostProcess.HomeDirectory;
  const fixtureDir = yield* fileSystem.makeTempDirectoryScoped({
    directory: homePath,
    prefix: ".t3-provider-path-test-",
  });
  yield* fileSystem.writeFileString(
    path.join(fixtureDir, "package.json"),
    JSON.stringify({ type: "commonjs" }),
  );
  const codexPath = path.join(fixtureDir, "codex");
  const claudePath = path.join(fixtureDir, "claude.mjs");
  const claudeHomePath = path.join(fixtureDir, "claude-home");
  const codexScriptPath = path.join(fixtureDir, "codex-script.json");
  const codexFixtureDir = path.join(import.meta.dirname, "testFixtures");

  yield* fileSystem.copyFile(path.join(codexFixtureDir, "codexCollabMockPeer.sh"), codexPath);
  yield* fileSystem.copyFile(
    path.join(codexFixtureDir, "codexCollabMockPeer.mjs"),
    path.join(fixtureDir, "codexCollabMockPeer.mjs"),
  );
  yield* fileSystem.copyFile(
    path.join(codexFixtureDir, "codexMultiAgentWire.json"),
    path.join(fixtureDir, "codexMultiAgentWire.json"),
  );
  yield* fileSystem.writeFileString(
    codexScriptPath,
    JSON.stringify({ rootThreadId: "probe-thread", notifications: [] }),
  );
  yield* fileSystem.chmod(codexPath, 0o755);

  yield* fileSystem.copyFile(
    yield* path.fromFileUrl(
      new URL("./testing/ProviderInstanceRegistryLive.fixture.mjs", import.meta.url),
    ),
    claudePath,
  );
  yield* fileSystem.chmod(claudePath, 0o755);
  yield* fileSystem.makeDirectory(claudeHomePath);

  const asTildePath = (filePath: string) => `~/${path.relative(homePath, filePath)}`;
  return {
    codexBinaryPath: asTildePath(codexPath),
    claudeBinaryPath: asTildePath(claudePath),
    claudeHomePath,
    codexScriptPath,
  };
});

const layerBaseDeps = ServerConfig.layerTest(process.cwd(), {
  prefix: "provider-instance-registry-test",
}).pipe(
  Layer.provideMerge(
    Layer.mock(CodexManagedTokenBroker.CodexManagedTokenBroker)({
      endpoint: Effect.succeed("unused-private-pipe"),
    }),
  ),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  Layer.provideMerge(
    Layer.mock(CodexInstallation.CodexInstallation)({
      managedDirectory: "unused-managed-installation",
    }),
  ),
  Layer.provideMerge(Layer.mock(ServerSecretStore.ServerSecretStore)({})),
  Layer.provideMerge(Layer.mock(SecretResolver.SecretResolver)({})),
  Layer.provideMerge(
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(EnvironmentId.make("00000000-0000-4000-8000-000000000001")),
    }),
  ),
  Layer.provideMerge(layerBackgroundPolicyAlwaysRun),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(layerTestHttpClient),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
  ),
  Layer.provideMerge(ProviderLatestVersions.layer),
  Layer.provideMerge(McpProviderSessions.layer),
  Layer.provideMerge(ProviderInstallationGate.layer),
  Layer.provideMerge(ModelManifest.layerTest),
  Layer.provideMerge(ResetCreditCoordinator.layerTest),
);
const layerBase = ProviderHostLive.layer.pipe(Layer.provideMerge(layerBaseDeps));
const layerTest = ProviderOrchestrationAdapterInfrastructure.layer.pipe(
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provideMerge(PortScanner.layerTest),
  Layer.provideMerge(layerBase),
);

describe("ProviderInstanceRegistry — multi-instance codex slice", () => {
  it.effect.each(["replacement", "removal", "creation failure"] as const)(
    "detaches retired provider scopes after repeated %s",
    (scenario) =>
      Effect.gen(function* () {
        const parent = yield* Scope.make();
        const fileSystem = yield* FileSystem.FileSystem;
        const homePath = yield* fileSystem.makeTempDirectoryScoped();
        let creates = 0;
        let closes = 0;
        const driver: typeof CodexDriver = {
          ...CodexDriver,
          create: Effect.fn("ProviderInstanceRegistry.test.create")(function* (
            input: Parameters<typeof CodexDriver.create>[0],
          ) {
            creates++;
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                closes++;
              }),
            );
            if (input.config.binaryPath === "creation-failure") {
              return yield* new ProviderDriverError({
                driver: CodexDriver.driverKind,
                instanceId: input.instanceId,
                detail: "fixture creation failed",
              });
            }
            return yield* CodexDriver.create(input);
          }),
        };
        const siblingId = ProviderInstanceId.make("sibling");
        const retiredId = ProviderInstanceId.make("retired");
        const entry = {
          driver: CodexDriver.driverKind,
          enabled: false,
          config: makeCodexConfig({ homePath }),
        };
        yield* Effect.gen(function* () {
          const { registry, mutator } = yield* makeProviderInstanceRegistry({
            drivers: [driver],
            configMap: { [siblingId]: entry },
          });
          const sibling = yield* registry.getInstance(siblingId);
          const finalizerCount = () => {
            const state = parent.state;
            return state._tag === "Open" ? (state.finalizers?.size ?? 1) : 0;
          };
          const baseline = finalizerCount();
          for (let index = 0; index < 20; index++) {
            yield* mutator.reconcile({
              [siblingId]: entry,
              [retiredId]: {
                ...entry,
                config: makeCodexConfig({
                  homePath,
                  binaryPath: scenario === "creation failure" ? "creation-failure" : "unused-codex",
                  customModels: [`revision-${index}`],
                }),
              },
            });
            if (scenario === "removal") yield* mutator.reconcile({ [siblingId]: entry });
          }
          yield* mutator.reconcile({ [siblingId]: entry });
          expect(yield* registry.getInstance(siblingId)).toBe(sibling);
          expect(closes).toBe(creates - 1);
          expect(parent.state._tag).toBe("Open");
          expect(finalizerCount()).toBe(baseline);
        }).pipe(
          Effect.provideService(Scope.Scope, parent),
          Effect.ensuring(Scope.close(parent, Exit.void)),
        );
        expect(closes).toBe(creates);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each(["replacement", "removal"] as const)(
    "hides retired instances during reconcile (%s)",
    (scenario) =>
      Effect.gen(function* () {
        let closed = 0;
        const replacementStarted = yield* Deferred.make<void>();
        const releaseReplacement = yield* Deferred.make<void>();
        const driver: typeof CodexDriver = {
          ...CodexDriver,
          create: (input) =>
            Effect.gen(function* () {
              if (input.displayName === "Second") {
                yield* Deferred.succeed(replacementStarted, undefined);
                yield* Deferred.await(releaseReplacement);
              }
              const instance = yield* CodexDriver.create(input);
              yield* Effect.addFinalizer(() => Effect.sync(() => closed++));
              return instance;
            }),
        };
        const retiredId = ProviderInstanceId.make("retired");
        const siblingId = ProviderInstanceId.make("sibling");
        const nextId = scenario === "replacement" ? retiredId : ProviderInstanceId.make("new");
        const entry = {
          driver: CodexDriver.driverKind,
          enabled: false,
          config: makeCodexConfig({}),
        };
        const { registry, mutator } = yield* makeProviderInstanceRegistry({
          drivers: [driver],
          configMap: { [retiredId]: entry, [siblingId]: entry },
        });
        const sibling = yield* registry.getInstance(siblingId);
        const reconcile = yield* mutator
          .reconcile({
            [siblingId]: entry,
            [nextId]: {
              ...entry,
              displayName: "Second",
              config: makeCodexConfig({ customModels: ["replacement-model"] }),
            },
          })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(replacementStarted);
        expect(closed).toBe(1);
        expect(yield* registry.getInstance(retiredId)).toBeUndefined();
        expect(yield* registry.listInstances).toEqual([sibling]);
        yield* Deferred.succeed(releaseReplacement, undefined);
        yield* Fiber.join(reconcile);
        expect((yield* registry.getInstance(nextId))?.displayName).toBe("Second");
        expect(yield* registry.getInstance(siblingId)).toBe(sibling);
        expect(closed).toBe(1);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([{ displayName: "Renamed" }, { accentColor: "#ff0000" }])(
    "keeps the live instance when only %o changes",
    (presentation) =>
      Effect.gen(function* () {
        let closed = 0;
        const driver: typeof CodexDriver = {
          ...CodexDriver,
          create: (input) =>
            Effect.gen(function* () {
              const instance = yield* CodexDriver.create(input);
              yield* Effect.addFinalizer(() => Effect.sync(() => closed++));
              return instance;
            }),
        };
        const instanceId = ProviderInstanceId.make("account-a");
        const entry = {
          driver: CodexDriver.driverKind,
          enabled: false,
          displayName: "Account A",
          config: makeCodexConfig({}),
        };
        const { registry, mutator } = yield* makeProviderInstanceRegistry({
          drivers: [driver],
          configMap: { [instanceId]: entry },
        });
        const instance = yield* registry.getInstance(instanceId);
        const changes = yield* registry.subscribeChanges;
        yield* mutator.reconcile({ [instanceId]: { ...entry, ...presentation } });
        expect(closed).toBe(0);
        expect(yield* registry.getInstance(instanceId)).toBe(instance);
        yield* PubSub.take(changes);
        expect(yield* instance!.snapshot.getSnapshot).toMatchObject(presentation);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("treats an explicit in-config enabled:false as disabling despite the envelope", () =>
    Effect.gen(function* () {
      const staleId = ProviderInstanceId.make("codex_stale");
      const configMap: ProviderInstanceConfigMap = {
        [staleId]: {
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          config: makeCodexConfig({ enabled: false }),
        },
      };

      const { registry } = yield* makeProviderInstanceRegistry({
        drivers: [CodexDriver],
        configMap,
      });

      const instance = yield* registry.getInstance(staleId);
      expect(instance).toBeDefined();
      expect(instance!.enabled).toBe(false);
      const snapshot = yield* instance!.snapshot.getSnapshot;
      expect(snapshot.enabled).toBe(false);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("lists a blocked driver's instances as unavailable without running them", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("codex");
      const reason = "Example Corp's policy does not allow the Codex provider.";
      const { registry } = yield* makeProviderInstanceRegistry({
        drivers: [CodexDriver],
        configMap: { [instanceId]: { driver: ProviderDriverKind.make("codex") } },
        blockedReason: (driver) => (driver === "codex" ? reason : undefined),
      });

      expect(yield* registry.getInstance(instanceId)).toBeUndefined();
      const [unavailable] = yield* registry.listUnavailable;
      expect(unavailable?.instanceId).toBe(instanceId);
      expect(unavailable?.availability).toBe("unavailable");
      expect(unavailable?.unavailableReason).toBe(reason);
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("runs Codex and Claude readiness probes from configured tilde paths", () =>
    Effect.gen(function* () {
      if (yield* HostProcess.isWindows) return;

      const fixtures = yield* makeTildeProviderFixtures();

      const codexId = ProviderInstanceId.make("codex_tilde");
      const claudeId = ProviderInstanceId.make("claude_tilde");
      const configMap: ProviderInstanceConfigMap = {
        [codexId]: {
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          environment: [
            {
              name: "T3_CODEX_COLLAB_SCRIPT",
              value: fixtures.codexScriptPath,
              sensitive: false,
            },
          ],
          config: makeCodexConfig({ enabled: true, binaryPath: fixtures.codexBinaryPath }),
        },
        [claudeId]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
          config: makeClaudeConfig({
            enabled: true,
            binaryPath: fixtures.claudeBinaryPath,
            homePath: fixtures.claudeHomePath,
          }),
        },
      };

      const { registry } = yield* makeProviderInstanceRegistry<CodexDriverEnv | ClaudeDriverEnv>({
        drivers: [CodexDriver, ClaudeDriver],
        configMap,
      });
      const codex = yield* registry.getInstance(codexId);
      const claude = yield* registry.getInstance(claudeId);
      expect(codex).toBeDefined();
      expect(claude).toBeDefined();

      const [codexSnapshot, claudeSnapshot] = yield* Effect.all(
        [codex!.snapshot.refresh, claude!.snapshot.refresh],
        { concurrency: "unbounded" },
      );
      expect(codexSnapshot).toMatchObject({ status: "ready", installed: true, version: "0.0.0" });
      expect(claudeSnapshot).toMatchObject({
        status: "ready",
        installed: true,
        version: "2.1.219",
      });
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("runs Claude instance probes in the server state dir, not the server cwd", () =>
    Effect.gen(function* () {
      if (yield* HostProcess.isWindows) return;

      const fixtures = yield* makeTildeProviderFixtures();
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const claudeId = ProviderInstanceId.make("claude_state_dir");
      const { registry } = yield* makeProviderInstanceRegistry<ClaudeDriverEnv>({
        drivers: [ClaudeDriver],
        configMap: {
          [claudeId]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: true,
            // Packaged desktop starts in $HOME, where some claude wrappers refuse to run.
            environment: [{ name: "T3_CLAUDE_REQUIRED_CWD", value: stateDir, sensitive: false }],
            config: makeClaudeConfig({
              enabled: true,
              binaryPath: fixtures.claudeBinaryPath,
              homePath: fixtures.claudeHomePath,
            }),
          },
        },
      });
      const claude = yield* registry.getInstance(claudeId);

      expect(yield* claude!.snapshot.refresh).toMatchObject({
        status: "ready",
        version: "2.1.219",
        auth: { status: "authenticated" },
      });
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("applies the lowest maxEffortLevel across Claude's settings sources", () =>
    Effect.gen(function* () {
      if (yield* HostProcess.isWindows) return;

      const fixtures = yield* makeTildeProviderFixtures();
      const claudeId = ProviderInstanceId.make("claude_source_effort_cap");
      const { registry } = yield* makeProviderInstanceRegistry<ClaudeDriverEnv>({
        drivers: [ClaudeDriver],
        configMap: {
          [claudeId]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: true,
            environment: [
              {
                name: "T3_CLAUDE_SETTINGS_SOURCES",
                // The merged `effective` settings read as exempting Opus 5; the flag tier's
                // top-level cap still applies to it.
                value: JSON.stringify([
                  {
                    source: "userSettings",
                    settings: { modelSettings: { "claude-opus-5": { maxEffortLevel: "max" } } },
                  },
                  { source: "flagSettings", settings: { maxEffortLevel: "high" } },
                ]),
                sensitive: false,
              },
            ],
            config: makeClaudeConfig({
              enabled: true,
              binaryPath: fixtures.claudeBinaryPath,
              homePath: fixtures.claudeHomePath,
            }),
          },
        },
      });
      const claude = yield* registry.getInstance(claudeId);

      const snapshot = yield* claude!.snapshot.refresh;
      const maxLabel = snapshot.models
        .find((model) => model.slug === "claude-opus-5")
        ?.capabilities?.optionDescriptors?.flatMap((descriptor) =>
          descriptor.id === "effort" && descriptor.type === "select"
            ? descriptor.options.filter((option) => option.id === "max")
            : [],
        )[0]?.label;
      expect(maxLabel).toBe("Max (capped to High)");
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("keeps usage and uncapped efforts when the CLI rejects get_settings", () =>
    Effect.gen(function* () {
      if (yield* HostProcess.isWindows) return;

      const fixtures = yield* makeTildeProviderFixtures();
      const claudeId = ProviderInstanceId.make("claude_settings_unsupported");
      const { registry } = yield* makeProviderInstanceRegistry<ClaudeDriverEnv>({
        drivers: [ClaudeDriver],
        configMap: {
          [claudeId]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: true,
            environment: [{ name: "T3_CLAUDE_SETTINGS_UNSUPPORTED", value: "1", sensitive: false }],
            config: makeClaudeConfig({
              enabled: true,
              binaryPath: fixtures.claudeBinaryPath,
              homePath: fixtures.claudeHomePath,
            }),
          },
        },
      });
      const claude = yield* registry.getInstance(claudeId);

      const snapshot = yield* claude!.snapshot.refresh;
      const effortLabels = snapshot.models.flatMap((model) =>
        (model.capabilities?.optionDescriptors ?? []).flatMap((descriptor) =>
          descriptor.id === "effort" && descriptor.type === "select"
            ? descriptor.options.map((option) => option.label)
            : [],
        ),
      );
      expect(effortLabels).toContain("Max");
      expect(effortLabels.some((label) => label.includes("capped"))).toBe(false);
      expect(snapshot.auth).toMatchObject({ status: "authenticated", email: "test@example.com" });
      expect(snapshot.usageLimits?.windows[0]?.usedPercent).toBe(100);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("scopes Claude's one-probe fallback to the logged-in organization", () =>
    Effect.gen(function* () {
      if (yield* HostProcess.isWindows) return;

      const fixtures = yield* makeTildeProviderFixtures();
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const accountConfigPath = path.join(fixtures.claudeHomePath, ".claude.json");
      yield* fs.writeFileString(
        accountConfigPath,
        JSON.stringify({ oauthAccount: { organizationUuid: "org-a" } }),
      );
      const claudeId = ProviderInstanceId.make("claude_probe_recovery");
      let probeCount = 0;
      let successfulProbeCount = 0;
      let failProbe = false;
      const query = vi.spyOn(ClaudeSdk, "query").mockImplementation(
        () =>
          ({
            initializationResult: () => {
              probeCount++;
              if (failProbe) return Promise.reject(new Error("initialization failed"));
              successfulProbeCount++;
              return Promise.resolve({
                commands: [
                  {
                    name: successfulProbeCount === 1 ? "last-good" : "recovered",
                    description: "",
                    argumentHint: "",
                  },
                ],
                account: {
                  email:
                    successfulProbeCount === 1 ? "account-a@example.com" : "account-b@example.com",
                  subscriptionType: "pro",
                  tokenSource: "oauth",
                },
              });
            },
            usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => ({
              rate_limits_available: true,
              rate_limits: {
                five_hour: { utilization: 12, resets_at: "2026-07-18T14:39:00Z" },
              },
            }),
          }) as ReturnType<typeof ClaudeSdk.query>,
      );
      yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()));

      const { registry } = yield* makeProviderInstanceRegistry<ClaudeDriverEnv>({
        drivers: [ClaudeDriver],
        configMap: {
          [claudeId]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: true,
            usageAccess: "allowed",
            config: makeClaudeConfig({
              enabled: true,
              binaryPath: fixtures.claudeBinaryPath,
              homePath: fixtures.claudeHomePath,
            }),
          },
        },
      });
      const claude = yield* registry.getInstance(claudeId);
      expect(claude).toBeDefined();

      const first = yield* claude!.snapshot.refresh;
      expect(first).toMatchObject({
        status: "ready",
        auth: { status: "authenticated", email: "account-a@example.com", workspaceId: "org-a" },
        slashCommands: expect.arrayContaining([expect.objectContaining({ name: "last-good" })]),
      });
      expect(first.usageLimits?.unavailable).toBeUndefined();
      expect(probeCount).toBe(1);

      yield* TestClock.adjust("1 second");
      yield* fs.writeFileString(
        accountConfigPath,
        JSON.stringify({ oauthAccount: { organizationUuid: "org-b" } }),
      );
      yield* claude!.invalidateCaches ?? Effect.void;
      failProbe = true;
      const accountChangedFailure = yield* claude!.snapshot.refresh;

      expect(accountChangedFailure).toMatchObject({
        status: "warning",
        auth: { status: "unknown" },
        message: "Claude Agent CLI failed while checking account status.",
      });
      expect(accountChangedFailure.checkedAt).not.toBe(first.checkedAt);
      expect(accountChangedFailure.usageLimits).toBeUndefined();
      expect(accountChangedFailure.slashCommands).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ name: "last-good" })]),
      );
      const failedProbeCount = probeCount;
      expect(failedProbeCount).toBeGreaterThan(1);

      failProbe = false;
      const recovered = yield* claude!.snapshot.refresh;
      expect(recovered).toMatchObject({
        status: "ready",
        auth: { status: "authenticated", email: "account-b@example.com", workspaceId: "org-b" },
        slashCommands: expect.arrayContaining([expect.objectContaining({ name: "recovered" })]),
      });
      expect(recovered.usageLimits?.unavailable).toBeUndefined();
      const recoveredProbeCount = probeCount;
      expect(recoveredProbeCount).toBeGreaterThan(failedProbeCount);

      yield* TestClock.adjust("1 second");
      yield* claude!.invalidateCaches ?? Effect.void;
      failProbe = true;
      const sameAccountFailure = yield* claude!.snapshot.refresh;
      expect(sameAccountFailure).toMatchObject({
        status: "ready",
        auth: { status: "authenticated", email: "account-b@example.com", workspaceId: "org-b" },
        slashCommands: expect.arrayContaining([expect.objectContaining({ name: "recovered" })]),
      });
      expect(sameAccountFailure.usageLimits?.checkedAt).toBe(recovered.usageLimits?.checkedAt);
      expect(sameAccountFailure.usageLimits?.windows).toEqual(recovered.usageLimits?.windows);
      const sameAccountFailureProbeCount = probeCount;
      expect(sameAccountFailureProbeCount).toBeGreaterThan(recoveredProbeCount);

      const repeatedFailure = yield* claude!.snapshot.refresh;
      expect(repeatedFailure).toMatchObject({
        status: "warning",
        auth: { status: "unknown" },
        message: "Claude Agent CLI failed while checking account status.",
      });
      expect(repeatedFailure.slashCommands).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ name: "recovered" })]),
      );
      expect(probeCount).toBeGreaterThan(sameAccountFailureProbeCount);
    }).pipe(Effect.provide(layerTest)),
  );

  const makeClaudeResetRegistry = (
    claim: { result: string; usageFailsAfterClaim: boolean },
    usageAccess: "allowed" | undefined,
  ) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const fixtures = yield* makeTildeProviderFixtures();
      const marker = path.join(fixtures.claudeHomePath, "redeemed");
      let usageReads = 0;
      yield* fs.writeFileString(
        path.join(fixtures.claudeHomePath, ".credentials.json"),
        '{"claudeAiOauth":{"accessToken":"fake-token"}}',
      );
      yield* fs.writeFileString(
        path.join(fixtures.claudeHomePath, ".claude.json"),
        '{"oauthAccount":{"organizationUuid":"fake-org"}}',
      );
      const client = HttpClient.make((request) =>
        Effect.gen(function* () {
          if (request.url.endsWith("/api/oauth/usage")) {
            usageReads += 1;
            return HttpClientResponse.fromWeb(
              request,
              Response.json({
                cedar_ember: {
                  eligible: true,
                  next_grant_id: "grant_a",
                  grants: [{ id: "grant_a", resets_left: 1, usable_now: true }],
                },
              }),
            );
          }
          if (request.url.endsWith("/reset_rate_limits")) {
            yield* fs.writeFileString(marker, "redeemed").pipe(Effect.orDie);
            return HttpClientResponse.fromWeb(request, Response.json({ result: claim.result }));
          }
          return HttpClientResponse.fromWeb(request, Response.json({ version: "0.0.0" }));
        }),
      );
      const instanceId = ProviderInstanceId.make("claude_reset");
      const entry: ProviderInstanceConfig = {
        driver: ProviderDriverKind.make("claudeAgent"),
        enabled: true,
        ...(usageAccess === undefined ? {} : { usageAccess }),
        environment: [
          { name: "T3_CLAUDE_RESET_MARKER", value: marker, sensitive: false },
          ...(claim.usageFailsAfterClaim
            ? [{ name: "T3_CLAUDE_USAGE_FAILS_AFTER_CLAIM", value: "1", sensitive: false }]
            : []),
        ],
        config: makeClaudeConfig({
          enabled: true,
          binaryPath: fixtures.claudeBinaryPath,
          homePath: fixtures.claudeHomePath,
        }),
      };
      const { registry, mutator } = yield* makeProviderInstanceRegistry({
        drivers: [ClaudeDriver],
        configMap: { [instanceId]: entry },
      }).pipe(Effect.provideService(HttpClient.HttpClient, client));
      return { registry, mutator, instanceId, entry, usageReads: () => usageReads };
    });

  const redeemClaudeReset = (claim: { result: string; usageFailsAfterClaim: boolean }) =>
    Effect.gen(function* () {
      const { registry, instanceId } = yield* makeClaudeResetRegistry(claim, "allowed");
      const instance = yield* registry.getInstance(instanceId);
      expect(instance).toBeDefined();
      const before = yield* instance!.snapshot.refresh;
      expect(before.usageLimits?.windows[0]?.usedPercent).toBe(100);
      expect(before.usageLimits?.resetCredits?.nextCreditId).toBe("grant_a");
      const outcome = yield* instance!.consumeResetCredit!(undefined).pipe(Effect.result);
      return { outcome, after: yield* instance!.snapshot.getSnapshot };
    }).pipe(
      // macOS logins live in the Keychain, where resets are never read.
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provide(layerTest),
    );

  it.live.skipIf(windowsHost)(
    "reads Claude's sign-in for its organization and reset credits only once usage access is allowed",
    () =>
      Effect.gen(function* () {
        const { registry, mutator, instanceId, entry, usageReads } = yield* makeClaudeResetRegistry(
          { result: "reset", usageFailsAfterClaim: false },
          undefined,
        );
        const instance = yield* registry.getInstance(instanceId);
        const before = yield* instance!.snapshot.refresh;
        expect(before.usageLimits?.windows[0]?.usedPercent).toBe(100);
        expect(before.usageLimits?.resetCredits).toBeUndefined();
        expect(before.auth.workspaceId).toBeUndefined();
        expect(usageReads()).toBe(0);

        // The limits-only refresh waits for usage access too.
        yield* instance!.snapshot.refreshUsage!();
        const limitsOnly = yield* instance!.snapshot.getSnapshot;
        expect(limitsOnly.usageLimits?.resetCredits).toBeUndefined();
        expect(limitsOnly.auth.workspaceId).toBeUndefined();
        expect(usageReads()).toBe(0);

        yield* mutator.reconcile({ [instanceId]: { ...entry, usageAccess: "allowed" } });
        // Granting access keeps the running instance, so its sessions survive.
        expect(yield* registry.getInstance(instanceId)).toBe(instance);
        const after = yield* instance!.snapshot.refresh;
        expect(after.usageLimits?.resetCredits?.nextCreditId).toBe("grant_a");
        expect(after.auth.workspaceId).toBe("fake-org");
      }).pipe(Effect.provideService(HostProcess.Platform, "linux"), Effect.provide(layerTest)),
  );

  it.live.skipIf(windowsHost)("refreshes Claude usage after redeeming a reset", () =>
    Effect.gen(function* () {
      const { outcome, after } = yield* redeemClaudeReset({
        result: "reset",
        usageFailsAfterClaim: false,
      });
      expect(outcome).toMatchObject({ _tag: "Success", success: "reset" });
      expect(after.usageLimits?.windows[0]?.usedPercent).toBe(0);
    }),
  );

  it.live.skipIf(windowsHost)(
    "reports Claude's answer when a claim changed nothing and the re-probe fails",
    () =>
      Effect.gen(function* () {
        const { outcome } = yield* redeemClaudeReset({
          result: "already_used",
          usageFailsAfterClaim: true,
        });
        expect(outcome).toMatchObject({ _tag: "Success", success: "alreadyRedeemed" });
      }),
  );

  const makeClaudeCacheFixture = Effect.fnUntraced(function* (
    state: "ready" | "signed-out" | "usage-failed",
  ) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const fixtures = yield* makeTildeProviderFixtures();
    const recovered = path.join(fixtures.claudeHomePath, "recovered");
    const probeLog = path.join(fixtures.claudeHomePath, "probes.log");
    const instanceId = ProviderInstanceId.make("claude_cache");
    const { registry } = yield* makeProviderInstanceRegistry({
      drivers: [ClaudeDriver],
      configMap: {
        [instanceId]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
          environment: [
            { name: "T3_CLAUDE_PROBE_LOG", value: probeLog, sensitive: false },
            ...(state === "ready"
              ? []
              : [
                  {
                    name:
                      state === "signed-out"
                        ? "T3_CLAUDE_LOGIN_MARKER"
                        : "T3_CLAUDE_USAGE_FAILS_UNTIL",
                    value: recovered,
                    sensitive: false,
                  },
                ]),
          ],
          config: makeClaudeConfig({
            enabled: true,
            binaryPath: fixtures.claudeBinaryPath,
            homePath: fixtures.claudeHomePath,
          }),
        },
      },
    });
    const instance = yield* registry.getInstance(instanceId);
    expect(instance).toBeDefined();
    return {
      refresh: instance!.snapshot.refresh,
      recover: fs.writeFileString(recovered, ""),
      probeLog: fs.readFileString(probeLog),
    };
  });

  for (const state of ["signed-out", "usage-failed"] as const) {
    it.effect.skipIf(windowsHost)(
      state === "signed-out"
        ? "shows Claude usage on the first refresh after signing back in"
        : "retries Claude usage on the first refresh after a failed usage read",
      () =>
        Effect.gen(function* () {
          const fixture = yield* makeClaudeCacheFixture(state);
          const before = yield* fixture.refresh;
          if (state === "signed-out") {
            expect(before.auth.status).toBe("unauthenticated");
            expect(before.usageLimits).toBeUndefined();
          } else {
            expect(before.auth.status).toBe("authenticated");
            expect(before.usageLimits?.unavailable?.reason).toBe("probeFailed");
          }

          yield* fixture.recover;
          const after = yield* fixture.refresh;
          expect(after.auth.status).toBe("authenticated");
          expect(after.usageLimits?.unavailable).toBeUndefined();
          expect(after.usageLimits?.windows.map((window) => window.id)).toEqual(["five_hour"]);
        }).pipe(Effect.provide(layerTest)),
    );
  }

  it.effect(
    "shadows instances whose driver is not registered in this build without failing boot",
    () =>
      Effect.gen(function* () {
        const codexId = ProviderInstanceId.make("codex_main");
        const ghostId = ProviderInstanceId.make("ghost_main");

        const configMap: ProviderInstanceConfigMap = {
          [codexId]: {
            driver: ProviderDriverKind.make("codex"),
            enabled: false,
            config: makeCodexConfig({}),
          },
          [ghostId]: {
            driver: ProviderDriverKind.make("ghostDriver"),
            displayName: "A fork-only driver we don't ship",
            enabled: false,
            config: { arbitrary: "payload", preserved: true },
          },
        };

        const { registry } = yield* makeProviderInstanceRegistry<CodexDriverEnv>({
          drivers: [CodexDriver],
          configMap,
        });

        const instances = yield* registry.listInstances;
        expect(instances).toHaveLength(1);
        expect(instances[0]!.instanceId).toBe(codexId);

        const unavailable = yield* registry.listUnavailable;
        expect(unavailable).toHaveLength(1);
        const ghost = unavailable[0]!;
        expect(ghost.instanceId).toBe(ghostId);
        expect(ghost.driver).toBe("ghostDriver");
        expect(ghost.availability).toBe("unavailable");
        expect(ghost.unavailableReason).toMatch(/ghostDriver/);
      }).pipe(Effect.provide(layerTest)),
  );
});

const DisabledByDefaultConfig = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
});

describe("ProviderInstanceRegistry secret environment", () => {
  const driverKind = ProviderDriverKind.make("fake");
  const instanceId = ProviderInstanceId.make("fake_main");
  const secret: SecretReference = {
    provider: SecretProviderId.make("personal"),
    reference: "op://Private/OpenAI/credential",
  };

  function setup(
    initial: Record<string, string>,
    configSchema: AnyProviderDriver["configSchema"] = Schema.Unknown,
    config: unknown = {},
  ) {
    const vault = new Map(Object.entries(initial));
    const reads: Array<ReadonlyArray<string>> = [];
    const invalidated: Array<ReadonlyArray<string>> = [];
    const created: Array<ResolvedProviderInstanceEnvironment> = [];
    const configs: Array<unknown> = [];
    const driver: AnyProviderDriver = {
      driverKind,
      metadata: { displayName: "Fake" },
      configSchema,
      defaultConfig: () => ({}),
      create: (input) =>
        Effect.sync(() => {
          created.push(input.environment);
          configs.push(input.config);
          return { instanceId: input.instanceId, enabled: input.enabled } as ProviderInstance;
        }),
    };
    const gate = Deferred.makeUnsafe<void>();
    const resolver = Layer.succeed(SecretResolver.SecretResolver, {
      label: (provider) => Effect.succeed(provider),
      read: (references) =>
        Deferred.await(gate).pipe(
          Effect.andThen(
            Effect.sync(() => {
              reads.push(references.map((reference) => reference.reference));
              return references.map((reference) => vault.get(reference.reference));
            }),
          ),
        ),
      invalidate: (references = []) =>
        Effect.sync(() => {
          invalidated.push(references.map((reference) => reference.reference));
        }),
    });
    const configMap: ProviderInstanceConfigMap = {
      [instanceId]: {
        driver: driverKind,
        config,
        environment: [
          { name: "OPENAI_API_KEY", value: secret, sensitive: true },
          { name: "BASE_URL", value: "https://example.test", sensitive: false },
        ],
      },
    };
    const makeGated = makeProviderInstanceRegistry({ drivers: [driver], configMap }).pipe(
      Effect.provide(resolver),
    );
    // Secrets are read after startup, so wait for the change that applies them.
    const make = Effect.gen(function* () {
      const built = yield* makeGated;
      const changes = yield* built.registry.subscribeChanges;
      yield* Deferred.succeed(gate, undefined);
      yield* PubSub.take(changes);
      return built;
    });
    return { vault, reads, invalidated, created, configs, configMap, make, makeGated, gate };
  }

  it.effect("starts an instance with the secret its environment points at", () => {
    const fixture = setup({ [secret.reference]: "sk-live" });
    return Effect.gen(function* () {
      const { registry } = yield* fixture.make;

      expect(yield* registry.getInstance(instanceId)).toBeDefined();
      expect(fixture.created).toEqual([
        [
          { name: "OPENAI_API_KEY", value: "sk-live", sensitive: true },
          { name: "BASE_URL", value: "https://example.test", sensitive: false },
        ],
      ]);
    });
  });

  // An empty secret must not let a driver fall back to a credential the server inherited.
  it.effect.each([
    ["missing", {}],
    ["empty", { [secret.reference]: " " }],
  ] as const)("marks an instance unavailable when its secret is %s", ([, initial]) => {
    const fixture = setup(initial);
    return Effect.gen(function* () {
      const { registry, mutator } = yield* fixture.make;
      const readsAtStartup = fixture.reads.length;

      expect(yield* registry.getInstance(instanceId)).toBeUndefined();
      expect(fixture.created).toEqual([]);
      const [unavailable] = yield* registry.listUnavailable;
      expect(unavailable?.instanceId).toBe(instanceId);
      expect(unavailable?.unavailableReason).toContain("OPENAI_API_KEY");

      // A settings save that leaves it alone does not read the vault again.
      yield* mutator.reconcile({ ...fixture.configMap });
      expect(fixture.reads).toHaveLength(readsAtStartup);
      expect(yield* registry.listUnavailable).toHaveLength(1);
    });
  });

  it.effect("does not read the secrets of an instance its config decodes as disabled", () => {
    const fixture = setup({ [secret.reference]: "sk-live" }, DisabledByDefaultConfig);
    return Effect.gen(function* () {
      const { mutator } = yield* fixture.makeGated;
      yield* mutator.reloadSecrets();

      expect(fixture.reads).toEqual([]);
      expect(fixture.invalidated).toEqual([]);
      expect(fixture.created).toHaveLength(1);
    });
  });

  it.effect("re-reads secrets on reload and rebuilds only when they changed", () => {
    const fixture = setup({});
    return Effect.gen(function* () {
      const { registry, mutator } = yield* fixture.make;

      fixture.vault.set(secret.reference, "sk-live");
      yield* mutator.reloadSecrets();
      expect(fixture.invalidated).toEqual([[secret.reference]]);
      expect(yield* registry.getInstance(instanceId)).toBeDefined();
      expect(yield* registry.listUnavailable).toEqual([]);

      yield* mutator.reloadSecrets(instanceId);
      expect(fixture.created).toHaveLength(1);

      fixture.vault.set(secret.reference, "sk-rotated");
      yield* mutator.reloadSecrets(instanceId);
      expect(fixture.created.map((environment) => environment[0]?.value)).toEqual([
        "sk-live",
        "sk-rotated",
      ]);
    });
  });

  it.effect("reads a config field typed SettingsSecretValue and rebuilds when it rotates", () => {
    const apiKey: SecretReference = { ...secret, reference: "op://Private/Gateway/key" };
    const fixture = setup(
      { [secret.reference]: "sk-live", [apiKey.reference]: "gw-live" },
      Schema.Struct({ apiKey: SettingsSecretValue, model: Schema.String }),
      { apiKey, model: "m" },
    );
    return Effect.gen(function* () {
      const { mutator } = yield* fixture.make;
      expect(fixture.reads.at(-1)).toEqual([secret.reference, apiKey.reference]);

      fixture.vault.set(apiKey.reference, "gw-rotated");
      yield* mutator.reloadSecrets();
      expect(fixture.configs).toEqual([
        { apiKey: "gw-live", model: "m" },
        { apiKey: "gw-rotated", model: "m" },
      ]);
    });
  });

  it.effect.each([
    { name: "Antigravity apiKey", schema: AntigravitySettings, field: "apiKey" },
    { name: "OpenCode serverPassword", schema: OpenCodeSettings, field: "serverPassword" },
  ])("hands the driver the secret its $name names", ({ schema, field }) => {
    const reference: SecretReference = { ...secret, reference: "op://Private/Provider/key" };
    const fixture = setup(
      { [secret.reference]: "sk-live", [reference.reference]: "provider-live" },
      schema,
      { enabled: true, [field]: reference },
    );
    return Effect.gen(function* () {
      yield* fixture.make;
      expect(fixture.configs).toEqual([expect.objectContaining({ [field]: "provider-live" })]);
    });
  });

  it.effect("keeps a working instance live when a reload cannot read its secret", () => {
    const fixture = setup({ [secret.reference]: "sk-live" });
    return Effect.gen(function* () {
      const { registry, mutator } = yield* fixture.make;

      fixture.vault.delete(secret.reference);
      yield* mutator.reloadSecrets();

      expect(yield* registry.getInstance(instanceId)).toBeDefined();
      expect(yield* registry.listUnavailable).toEqual([]);
      expect(fixture.created).toHaveLength(1);
    });
  });

  it.effect("starts without waiting for secrets to be read", () => {
    const fixture = setup({ [secret.reference]: "sk-live" });
    return Effect.gen(function* () {
      const { registry } = yield* fixture.makeGated;
      const changes = yield* registry.subscribeChanges;

      expect(yield* registry.getInstance(instanceId)).toBeUndefined();
      const [pending] = yield* registry.listUnavailable;
      expect(pending?.unavailableReason).toBe("Reading secrets…");

      yield* Deferred.succeed(fixture.gate, undefined);
      yield* PubSub.take(changes);
      expect(yield* registry.getInstance(instanceId)).toBeDefined();
      expect(yield* registry.listUnavailable).toEqual([]);
    });
  });
});

describe("ProviderInstanceRegistry + ProviderRegistry retention provenance integration", () => {
  it.effect(
    "preserves snapshot retention provenance through withLivePresentation restamp across boot, refresh, rename, and snapshotForCwd without triggering stale retry loops",
    () =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const driverKind = ProviderDriverKind.make("codex");
        const instanceId = ProviderInstanceId.make("codex");
        const retentionKey = "local\0/bin/codex\0/home/.codex\0sha256:live";
        let checkProviderCalls = 0;

        const basePending: ServerProvider = {
          instanceId,
          driver: driverKind,
          displayName: "Codex",
          enabled: true,
          installed: false,
          version: null,
          status: "warning",
          auth: { status: "unknown" },
          checkedAt: "2026-11-30T00:00:00.000Z",
          message: "Codex provider status has not been checked in this session yet.",
          models: [],
          slashCommands: [],
          skills: [],
        };

        const driver: AnyProviderDriver = {
          driverKind,
          metadata: { displayName: "Codex" },
          configSchema: Schema.Struct({ enabled: Schema.Boolean }),
          defaultConfig: () => ({ enabled: true }),
          create: (input) =>
            Effect.gen(function* () {
              const managed = yield* makeManagedServerProvider({
                resolveMaintenance: () =>
                  Effect.succeed(
                    makeManualOnlyProviderMaintenanceCapabilities({
                      provider: driverKind,
                      packageName: null,
                    }),
                  ),
                getSettings: Effect.succeed({ enabled: input.enabled }),
                streamSettings: Stream.empty,
                haveSettingsChanged: () => false,
                initialSnapshot: () => Effect.succeed(basePending),
                checkProvider: Effect.sync(() => {
                  checkProviderCalls += 1;
                  return tagSnapshotRetentionKey(
                    {
                      ...basePending,
                      installed: true,
                      version: "0.171.0",
                      status: "ready",
                      auth: {
                        status: "authenticated",
                        type: "chatgpt",
                        email: "boss@example.com",
                        workspaceId: "ws-1",
                      },
                      checkedAt: `2026-11-30T00:00:0${checkProviderCalls}.000Z`,
                      models: [
                        {
                          slug: "gpt-6.2-sol",
                          name: "GPT-6.2-Sol",
                          isCustom: false,
                          isDefault: true,
                          capabilities: null,
                        },
                      ],
                    } satisfies ServerProvider,
                    retentionKey,
                  );
                }),
              }).pipe(
                Effect.provide(
                  Layer.succeed(
                    ProviderHost.ProviderHost,
                    ProviderHost.ProviderHost.of({
                      compatibility: () => Effect.undefined,
                      paths: {
                        cwd: process.cwd(),
                        baseDir: config.baseDir,
                        stateDir: config.stateDir,
                        providerStatusCacheDir: config.providerStatusCacheDir,
                        attachmentsDir: config.attachmentsDir,
                      },
                      settings: {
                        get: Effect.succeed(DEFAULT_SERVER_SETTINGS),
                        withSnapshot: (use) => use(DEFAULT_SERVER_SETTINGS),
                        changes: Stream.empty,
                        subscribe: Effect.succeed(Stream.empty),
                      },
                      shouldRunBackgroundWork: () => Effect.succeed(false),
                      resolveAttachmentPath: () => null,
                      credentials: () => Effect.die("unused"),
                    }),
                  ),
                ),
                Effect.mapError(
                  (cause) =>
                    new ProviderDriverError({
                      driver: driverKind,
                      instanceId: input.instanceId,
                      detail: cause.message,
                      cause,
                    }),
                ),
              );

              return {
                instanceId: input.instanceId,
                driverKind,
                continuationIdentity: {
                  driverKind,
                  continuationKey: "codex:home:/home/.codex",
                },
                modelRetentionKey: "local\0/bin/codex\0/home/.codex",
                resolveModelRetentionKey: Effect.succeed(retentionKey),
                displayName: input.displayName,
                accentColor: input.accentColor,
                enabled: input.enabled,
                snapshot: managed,
                snapshotForCwd: () =>
                  managed.getSnapshot.pipe(
                    Effect.map((machineSnapshot) =>
                      copySnapshotProvenance(machineSnapshot, { ...machineSnapshot, skills: [] }),
                    ),
                  ),
                orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
                textGeneration: {} as ProviderInstance["textGeneration"],
              } satisfies ProviderInstance;
            }),
        };

        const configMap: ProviderInstanceConfigMap = {
          [instanceId]: {
            driver: driverKind,
            displayName: "Codex",
            config: { enabled: true },
          },
        };
        const resolver = Layer.succeed(SecretResolver.SecretResolver, {
          label: (provider) => Effect.succeed(provider),
          read: () => Effect.succeed([]),
          invalidate: () => Effect.void,
        });

        // Build real ProviderInstanceRegistry (wraps instances with withLivePresentation / restamp) + real ProviderRegistry.
        const built = yield* makeProviderInstanceRegistry({
          drivers: [driver],
          configMap,
        }).pipe(Effect.provide(resolver));

        const registryLayer = ProviderRegistry.layer.pipe(
          Layer.provide(
            Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, built.registry),
          ),
          Layer.provide(
            Layer.succeed(
              ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator,
              built.mutator,
            ),
          ),
          Layer.provide(ModelManifest.layerTest),
          Layer.provide(ProviderLatestVersions.layer),
        );

        yield* Effect.gen(function* () {
          const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
          const afterRefresh = yield* providerRegistry.refreshInstance(instanceId);
          expect(afterRefresh[0]?.status).toBe("ready");
          expect(afterRefresh[0]?.auth.status).toBe("authenticated");
          expect(afterRefresh[0]?.models.map((model) => model.slug)).toEqual(["gpt-6.2-sol"]);
          const callsAfterInitial = checkProviderCalls;
          expect(callsAfterInitial).toBeLessThanOrEqual(2);

          // Verify disk cache persisted with exact retention key.
          const filePath = yield* resolveProviderStatusCachePath({
            cacheDir: config.providerStatusCacheDir,
            instanceId,
          });
          const cached = yield* readProviderStatusCacheEntry(filePath);
          expect(cached?.modelRetentionKey).toBe(retentionKey);
          expect(cached?.provider.models.map((model) => model.slug)).toEqual(["gpt-6.2-sol"]);

          // Live presentation rename (displayName + accentColor) actively mutates restamp output; provenance must survive!
          yield* built.mutator.reconcile({
            [instanceId]: {
              driver: driverKind,
              displayName: "Yoyo Codex",
              accentColor: "#ff6600",
              config: { enabled: true },
            },
          });
          const afterRename = yield* providerRegistry.refreshInstance(instanceId);
          expect(afterRename[0]?.status).toBe("ready");
          expect(afterRename[0]?.displayName).toBe("Yoyo Codex");
          expect(afterRename[0]?.accentColor).toBe("#ff6600");
          expect(afterRename[0]?.models.map((model) => model.slug)).toEqual(["gpt-6.2-sol"]);
          expect(checkProviderCalls).toBe(callsAfterInitial + 1);

          // snapshotForCwd wrapped by withLivePresentation.restamp must also preserve provenance.
          const wrapped = yield* built.registry.getInstance(instanceId);
          const cwdSnap = yield* wrapped!.snapshotForCwd!("/workspace");
          expect(readSnapshotRetentionKey(cwdSnap)).toBe(retentionKey);
          expect(cwdSnap.displayName).toBe("Yoyo Codex");
        }).pipe(Effect.provide(registryLayer), Effect.scoped);
      }).pipe(
        Effect.provide(
          ServerConfig.layerTest(process.cwd(), {
            prefix: "t3-codex-instance-registry-e2e-",
          }).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
        ),
      ),
  );

  it.effect(
    "increments usageAccessGeneration and notifies onUsageAccessChanged immediately on toggle",
    () =>
      Effect.gen(function* () {
        const instanceId = ProviderInstanceId.make("usage-toggle-instance");
        const driverKind = ProviderDriverKind.make("codex");
        const events: Array<{ readonly allowed: boolean; readonly generation: number }> = [];
        const deniedNotified = yield* Deferred.make<void>();
        const allowedNotified = yield* Deferred.make<void>();

        const driver: AnyProviderDriver<never> = {
          driverKind,
          metadata: { displayName: "UsageToggle" },
          configSchema: Schema.Record(Schema.String, Schema.Unknown),
          defaultConfig: () => ({}),
          create: ({
            usageAccess = Effect.succeed(false),
            usageAccessGeneration = Effect.succeed(0),
          }) =>
            Effect.succeed({
              instanceId,
              driverKind,
              continuationIdentity: {
                driverKind,
                continuationKey: `${driverKind}:instance:${instanceId}`,
              },
              displayName: "UsageToggle",
              enabled: true,
              snapshot: {
                resolveMaintenance: () =>
                  Effect.succeed({
                    provider: driverKind,
                    installed: true,
                    version: "1.0.0",
                    install: { available: false },
                    update: { available: false },
                  } as never),
                getSnapshot: Effect.succeed({
                  instanceId,
                  driver: driverKind,
                  displayName: "UsageToggle",
                  enabled: true,
                  installed: true,
                  version: "1.0.0",
                  status: "ready",
                  auth: { status: "authenticated" },
                  checkedAt: "2026-04-10T00:00:00.000Z",
                  models: [],
                  slashCommands: [],
                  skills: [],
                }),
                refresh: Effect.die("unexpected full refresh"),
                streamChanges: Stream.empty,
                applyUsageLimits: () => Effect.void,
                onUsageAccessChanged: (allowed) =>
                  Effect.gen(function* () {
                    const currentAllowed = yield* usageAccess;
                    const generation = yield* usageAccessGeneration;
                    expect(currentAllowed).toBe(allowed);
                    events.push({ allowed, generation });
                    if (!allowed) yield* Deferred.succeed(deniedNotified, undefined);
                    else yield* Deferred.succeed(allowedNotified, undefined);
                  }),
              },
              orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
              textGeneration: {} as ProviderInstance["textGeneration"],
            } satisfies ProviderInstance),
        };

        const resolver = Layer.succeed(SecretResolver.SecretResolver, {
          label: (provider) => Effect.succeed(provider),
          read: () => Effect.succeed([]),
          invalidate: () => Effect.void,
        });
        const built = yield* makeProviderInstanceRegistry({
          drivers: [driver],
          configMap: {
            [instanceId]: {
              driver: driverKind,
              usageAccess: "allowed",
              config: {},
            },
          },
        }).pipe(Effect.provide(resolver));

        yield* built.mutator.reconcile({
          [instanceId]: {
            driver: driverKind,
            usageAccess: "denied",
            config: {},
          },
        });
        yield* Deferred.await(deniedNotified);

        yield* built.mutator.reconcile({
          [instanceId]: {
            driver: driverKind,
            usageAccess: "allowed",
            config: {},
          },
        });
        yield* Deferred.await(allowedNotified);

        expect(events).toEqual([
          { allowed: false, generation: 1 },
          { allowed: true, generation: 2 },
        ]);
      }),
  );

  it.effect(
    "detects back-to-back allowed -> denied -> allowed in ProviderInstanceRegistryHydration watcher via authoritative revocation generation and blocks stale probe writeback",
    () =>
      Effect.gen(function* () {
        const instanceId = ProviderInstanceId.make("codex");
        const driverKind = ProviderDriverKind.make("codex");
        const probe0Release = yield* Deferred.make<void>();
        const probe1Started = yield* Deferred.make<void>();
        const probe1Release = yield* Deferred.make<void>();
        let probeCalls = 0;

        const makeSnap = (
          checkedAt: string,
          usedPercent: number,
          email: string,
        ): ServerProvider => ({
          instanceId,
          driver: driverKind,
          displayName: "Codex",
          enabled: true,
          installed: true,
          version: "1.0.0",
          status: "ready",
          auth: { status: "authenticated", type: "cached_token", email },
          checkedAt,
          models: [],
          slashCommands: [],
          skills: [],
          usageLimits: {
            checkedAt,
            windows: [{ id: "five_hour", kind: "session", label: "Session", usedPercent }],
          },
        });

        const settingsLayer = ServerSettings.ServerSettingsService.layerTest({
          providerInstances: {
            [instanceId]: {
              driver: driverKind,
              displayName: "Codex",
              enabled: true,
              usageAccess: "allowed",
              config: {},
            },
          },
        }).pipe(Layer.provide(NodeServices.layer));

        const hostLayer = Layer.succeed(
          ProviderHost.ProviderHost,
          ProviderHost.ProviderHost.of({
            compatibility: () => Effect.undefined,
            paths: {
              cwd: process.cwd(),
              baseDir: process.cwd(),
              stateDir: process.cwd(),
              providerStatusCacheDir: process.cwd(),
              attachmentsDir: process.cwd(),
            },
            settings: {
              get: Effect.succeed(DEFAULT_SERVER_SETTINGS),
              withSnapshot: (use) => use(DEFAULT_SERVER_SETTINGS),
              changes: Stream.empty,
              subscribe: Effect.succeed(Stream.empty),
            },
            shouldRunBackgroundWork: () => Effect.succeed(false),
            resolveAttachmentPath: () => null,
            credentials: () => Effect.die("unused"),
          }),
        );

        const resolverLayer = Layer.succeed(SecretResolver.SecretResolver, {
          label: (provider) => Effect.succeed(provider),
          read: () => Effect.succeed([]),
          invalidate: () => Effect.void,
        });

        yield* Effect.gen(function* () {
          const serverSettings = yield* ServerSettings.ServerSettingsService;
          const settingsChanges = yield* serverSettings.subscribeChanges;
          const initialSettings = yield* serverSettings.getSettings;
          const initialConfigMap =
            ProviderInstanceRegistryHydration.deriveProviderInstanceConfigMap(initialSettings);

          const driver: AnyProviderDriver<never> = {
            driverKind,
            metadata: { displayName: "Codex" },
            configSchema: Schema.Record(Schema.String, Schema.Unknown),
            defaultConfig: () => ({}),
            create: ({
              usageAccess = Effect.succeed(false),
              usageAccessGeneration = Effect.succeed(0),
            }) =>
              Effect.gen(function* () {
                const managed = yield* makeManagedServerProvider<{ readonly enabled: boolean }>({
                  resolveMaintenance: () =>
                    Effect.succeed({
                      provider: driverKind,
                      installed: true,
                      version: "1.0.0",
                      install: { available: false },
                      update: { available: false },
                    } as never),
                  getSettings: Effect.succeed({ enabled: true }),
                  streamSettings: Stream.empty,
                  haveSettingsChanged: () => false,
                  initialSnapshot: () =>
                    Effect.succeed({
                      instanceId,
                      driver: driverKind,
                      displayName: "Codex",
                      enabled: true,
                      installed: false,
                      version: null,
                      status: "warning",
                      auth: { status: "unknown" },
                      checkedAt: "2026-04-10T00:00:00.000Z",
                      models: [],
                      slashCommands: [],
                      skills: [],
                    }),
                  usageAccess,
                  usageAccessGeneration,
                  usageAccessPolicy: "needsUsageAccess",
                  clearAuthEmailOnUsageRevoke: true,
                  checkProvider: Effect.gen(function* () {
                    probeCalls += 1;
                    if (probeCalls === 1) {
                      yield* Deferred.await(probe0Release);
                      return makeSnap("2026-04-10T00:00:01.000Z", 20, "initial@x.ai");
                    }
                    if (probeCalls === 2) {
                      yield* Deferred.succeed(probe1Started, undefined);
                      yield* Deferred.await(probe1Release);
                      return makeSnap("2026-04-10T00:00:02.000Z", 88, "stale@x.ai");
                    }
                    return makeSnap("2026-04-10T00:00:03.000Z", 12, "fresh@x.ai");
                  }),
                  refreshInterval: "1 hour",
                }).pipe(
                  Effect.provide(hostLayer),
                  Effect.mapError(
                    (cause) =>
                      new ProviderDriverError({
                        driver: driverKind,
                        instanceId,
                        detail: cause.message,
                        cause,
                      }),
                  ),
                );
                return {
                  instanceId,
                  driverKind,
                  continuationIdentity: {
                    driverKind,
                    continuationKey: `${driverKind}:instance:${instanceId}`,
                  },
                  displayName: "Codex",
                  enabled: true,
                  snapshot: managed,
                  orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
                  textGeneration: {} as ProviderInstance["textGeneration"],
                } satisfies ProviderInstance;
              }),
          };

          const built = yield* makeProviderInstanceRegistry({
            drivers: [driver],
            configMap: { [instanceId]: initialConfigMap[instanceId]! },
            getUsageAccessRevocationGeneration: serverSettings.getUsageAccessRevocationGeneration,
            getUsageAccessState: serverSettings.getUsageAccessState,
          }).pipe(Effect.provide(resolverLayer));

          const watcherLayer = ProviderInstanceRegistryHydration.layerSettingsWatcher(
            settingsChanges,
            initialSettings,
          ).pipe(
            Layer.provide(
              Layer.succeed(
                ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator,
                built.mutator,
              ),
            ),
            Layer.provide(Layer.succeed(ServerSettings.ServerSettingsService, serverSettings)),
          );
          yield* Layer.build(watcherLayer);

          const live = (yield* built.registry.getInstance(instanceId))!;
          const initialPublish = yield* Stream.take(live.snapshot.streamChanges, 1).pipe(
            Stream.runHead,
            Effect.forkChild,
          );
          yield* Effect.yieldNow;
          yield* Deferred.succeed(probe0Release, undefined);
          yield* Fiber.join(initialPublish);
          expect((yield* live.snapshot.getSnapshot).auth.email).toBe("initial@x.ai");

          // Start probe #2 (would return stale 88% / stale@x.ai).
          const observedSnapshots: Array<ServerProvider> = [];
          const freshPublished = yield* Deferred.make<void>();
          const collector = yield* live.snapshot.streamChanges.pipe(
            Stream.runForEach((snap) =>
              Effect.gen(function* () {
                observedSnapshots.push(snap);
                if (snap.usageLimits?.windows[0]?.usedPercent === 12) {
                  yield* Deferred.succeed(freshPublished, undefined);
                }
              }),
            ),
            Effect.forkChild,
          );
          const staleRefresh = yield* live.snapshot.refresh.pipe(Effect.forkChild);
          yield* Deferred.await(probe1Started);

          // Back-to-back allowed -> denied -> allowed before watcher drains or probe #2 resolves.
          yield* serverSettings.updateSettings({
            providerInstances: {
              [instanceId]: {
                driver: driverKind,
                displayName: "Codex",
                enabled: true,
                usageAccess: "denied",
                config: {},
              },
            },
          });
          yield* serverSettings.updateSettings({
            providerInstances: {
              [instanceId]: {
                driver: driverKind,
                displayName: "Codex",
                enabled: true,
                usageAccess: "allowed",
                config: {},
              },
            },
          });

          // Release pre-revocation probe #2 and wait for post-re-grant probe #3 triggered by the hydration watcher.
          yield* Deferred.succeed(probe1Release, undefined);
          yield* Fiber.join(staleRefresh);
          yield* Deferred.await(freshPublished);
          yield* Fiber.interrupt(collector);

          const finalSnap = yield* live.snapshot.getSnapshot;
          expect(finalSnap.usageLimits?.windows[0]?.usedPercent).toBe(12);
          expect(finalSnap.auth.email).toBe("fresh@x.ai");
          expect(
            observedSnapshots.some(
              (snap) =>
                snap.usageLimits?.windows[0]?.usedPercent === 88 ||
                snap.auth.email === "stale@x.ai",
            ),
          ).toBe(false);
        }).pipe(Effect.provide(settingsLayer), Effect.scoped);
      }),
  );

  it.effect(
    "immediately sees usageAccess revocation committed to ServerSettingsService while reconcile is blocked on another instance's secret resolution",
    () =>
      Effect.gen(function* () {
        const targetId = ProviderInstanceId.make("codex-live");
        const siblingId = ProviderInstanceId.make("sibling-secret");
        const driverKind = ProviderDriverKind.make("codex");
        const secretRef: SecretReference = {
          provider: SecretProviderId.make("personal"),
          reference: "op://Private/Sibling/key",
        };
        const settingsLayer = ServerSettings.ServerSettingsService.layerTest({
          providerInstances: {
            [targetId]: {
              driver: driverKind,
              displayName: "Codex Live",
              enabled: true,
              usageAccess: "allowed",
              config: {},
            },
          },
        }).pipe(Layer.provide(NodeServices.layer));

        yield* Effect.gen(function* () {
          const serverSettings = yield* ServerSettings.ServerSettingsService;
          const settingsChanges = yield* serverSettings.subscribeChanges;
          const initialSettings = yield* serverSettings.getSettings;
          const initialConfigMap =
            ProviderInstanceRegistryHydration.deriveProviderInstanceConfigMap(initialSettings);

          const secretReadStarted = yield* Deferred.make<void>();
          const secretReadRelease = yield* Deferred.make<void>();
          const resolverLayer = Layer.succeed(SecretResolver.SecretResolver, {
            label: (provider) => Effect.succeed(provider),
            read: (references) =>
              Deferred.succeed(secretReadStarted, undefined).pipe(
                Effect.andThen(Deferred.await(secretReadRelease)),
                Effect.as(references.map(() => "resolved-secret")),
              ),
            invalidate: () => Effect.void,
          });

          const hostLayer = Layer.succeed(
            ProviderHost.ProviderHost,
            ProviderHost.ProviderHost.of({
              compatibility: () => Effect.undefined,
              paths: {
                cwd: process.cwd(),
                baseDir: process.cwd(),
                stateDir: process.cwd(),
                providerStatusCacheDir: process.cwd(),
                attachmentsDir: process.cwd(),
              },
              settings: {
                get: Effect.succeed(DEFAULT_SERVER_SETTINGS),
                withSnapshot: (use) => use(DEFAULT_SERVER_SETTINGS),
                changes: Stream.empty,
                subscribe: Effect.succeed(Stream.empty),
              },
              shouldRunBackgroundWork: () => Effect.succeed(false),
              resolveAttachmentPath: () => null,
              credentials: () => Effect.die("unused"),
            }),
          );
          const probe0Release = yield* Deferred.make<void>();
          let targetProbeCalls = 0;
          let targetUsageReads = 0;

          const makeSnap = (
            instanceId: ProviderInstanceId,
            checkedAt: string,
            usageLimits: ServerProvider["usageLimits"],
          ): ServerProvider => ({
            instanceId,
            driver: driverKind,
            displayName: instanceId === targetId ? "Codex Live" : "Sibling Secret",
            enabled: true,
            installed: true,
            version: "1.0.0",
            status: "ready",
            auth: { status: "authenticated", type: "chatgpt", label: "ChatGPT" },
            checkedAt,
            models: [],
            slashCommands: [],
            skills: [],
            usageLimits,
          });

          const driver: AnyProviderDriver = {
            driverKind,
            metadata: { displayName: "Codex" },
            configSchema: Schema.Unknown,
            defaultConfig: () => ({}),
            create: ({
              instanceId,
              usageAccess = Effect.succeed(false),
              usageAccessGeneration = Effect.succeed(0),
            }) =>
              Effect.gen(function* () {
                const managed = yield* makeManagedServerProvider<{ readonly enabled: boolean }>({
                  resolveMaintenance: () =>
                    Effect.succeed({
                      provider: driverKind,
                      installed: true,
                      version: "1.0.0",
                      install: { available: false },
                      update: { available: false },
                    } as never),
                  getSettings: Effect.succeed({ enabled: true }),
                  streamSettings: Stream.empty,
                  haveSettingsChanged: () => false,
                  initialSnapshot: () =>
                    Effect.succeed(makeSnap(instanceId, "2026-04-10T00:00:00.000Z", undefined)),
                  usageAccess,
                  usageAccessGeneration,
                  usageAccessPolicy: "needsUsageAccess",
                  checkProvider: Effect.gen(function* () {
                    if (instanceId !== targetId) {
                      return makeSnap(instanceId, "2026-04-10T00:00:01.000Z", undefined);
                    }
                    targetProbeCalls += 1;
                    if (targetProbeCalls === 1) {
                      yield* Deferred.await(probe0Release);
                    }
                    const allowedNow = usageAccess ? yield* usageAccess : false;
                    if (!allowedNow) {
                      return makeSnap(instanceId, "2026-04-10T00:00:02.000Z", {
                        checkedAt: "2026-04-10T00:00:02.000Z",
                        windows: [],
                        needsUsageAccess: true,
                      });
                    }
                    targetUsageReads += 1;
                    return makeSnap(instanceId, "2026-04-10T00:00:02.000Z", {
                      checkedAt: "2026-04-10T00:00:02.000Z",
                      windows: [
                        { id: "five_hour", kind: "session", label: "Session", usedPercent: 35 },
                      ],
                    });
                  }),
                  refreshInterval: "1 hour",
                }).pipe(
                  Effect.provide(hostLayer),
                  Effect.mapError(
                    (cause) =>
                      new ProviderDriverError({
                        driver: driverKind,
                        instanceId,
                        detail: cause.message,
                        cause,
                      }),
                  ),
                );
                return {
                  instanceId,
                  driverKind,
                  continuationIdentity: {
                    driverKind,
                    continuationKey: `${driverKind}:instance:${instanceId}`,
                  },
                  displayName: instanceId === targetId ? "Codex Live" : "Sibling Secret",
                  enabled: true,
                  snapshot: managed,
                  orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
                  textGeneration: {} as ProviderInstance["textGeneration"],
                } satisfies ProviderInstance;
              }),
          };

          const built = yield* makeProviderInstanceRegistry({
            drivers: [driver],
            configMap: { [targetId]: initialConfigMap[targetId]! },
            getUsageAccessRevocationGeneration: serverSettings.getUsageAccessRevocationGeneration,
            getUsageAccessState: serverSettings.getUsageAccessState,
          }).pipe(Effect.provide(resolverLayer));

          const watcherLayer = ProviderInstanceRegistryHydration.layerSettingsWatcher(
            settingsChanges,
            initialSettings,
          ).pipe(
            Layer.provide(
              Layer.succeed(
                ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator,
                built.mutator,
              ),
            ),
            Layer.provide(Layer.succeed(ServerSettings.ServerSettingsService, serverSettings)),
          );
          yield* Layer.build(watcherLayer);

          const target = (yield* built.registry.getInstance(targetId))!;
          const initialPublish = yield* Stream.take(target.snapshot.streamChanges, 1).pipe(
            Stream.runHead,
            Effect.forkChild,
          );
          yield* Effect.yieldNow;
          yield* Deferred.succeed(probe0Release, undefined);
          yield* Fiber.join(initialPublish);
          expect(targetUsageReads).toBe(1);
          expect((yield* target.snapshot.getSnapshot).usageLimits?.windows[0]?.usedPercent).toBe(
            35,
          );

          // Commit revocation on targetId AND add siblingId with a secret so reconcile blocks
          // in SecretResolver.read before it can update targetId's entry or call onUsageAccessChanged.
          yield* serverSettings.updateSettings({
            providerInstances: {
              [targetId]: {
                driver: driverKind,
                displayName: "Codex Live",
                enabled: true,
                usageAccess: "denied",
                config: {},
              },
              [siblingId]: {
                driver: driverKind,
                displayName: "Sibling Secret",
                enabled: true,
                config: {},
                environment: [{ name: "OPENAI_API_KEY", value: secretRef, sensitive: true }],
              },
            },
          });
          yield* Deferred.await(secretReadStarted);

          // While reconcile is still blocked on siblingId's secret, trigger a brand-new probe on targetId.
          // Because usageAccess reads live from ServerSettingsService.getUsageAccessState, it sees
          // allowed === false immediately -> 0 additional reads, 0 quota windows published.
          const observedPostRevoke: Array<ServerProvider> = [];
          const collector = yield* target.snapshot.streamChanges.pipe(
            Stream.runForEach((snap) =>
              Effect.sync(() => {
                observedPostRevoke.push(snap);
              }),
            ),
            Effect.forkChild,
          );
          yield* Effect.yieldNow;

          const probedWhileReconcileBlocked = yield* target.snapshot.refresh;
          expect(targetUsageReads).toBe(1);
          expect(probedWhileReconcileBlocked.usageLimits?.needsUsageAccess).toBe(true);
          expect(probedWhileReconcileBlocked.usageLimits?.windows).toEqual([]);
          expect(
            observedPostRevoke.some((snap) => (snap.usageLimits?.windows.length ?? 0) > 0),
          ).toBe(false);

          yield* Fiber.interrupt(collector);
          yield* Deferred.succeed(secretReadRelease, undefined);
        }).pipe(Effect.provide(settingsLayer), Effect.scoped);
      }),
  );

  it.effect(
    "live-sanitizes ProviderRegistry.getProviders across Antigravity, Grok, and Claude without calling refresh when reconcile is blocked on another instance",
    () =>
      Effect.gen(function* () {
        const agyId = ProviderInstanceId.make("antigravity-live");
        const grokId = ProviderInstanceId.make("grok-live");
        const claudeId = ProviderInstanceId.make("claude-live");
        const siblingId = ProviderInstanceId.make("sibling-blocked");
        const agyKind = ProviderDriverKind.make("antigravity");
        const grokKind = ProviderDriverKind.make("grok");
        const claudeKind = ProviderDriverKind.make("claudeAgent");
        const secretRef: SecretReference = {
          provider: SecretProviderId.make("personal"),
          reference: "op://Private/SiblingBlocked/key",
        };
        const settingsLayer = ServerSettings.ServerSettingsService.layerTest({
          providerInstances: {
            [agyId]: {
              driver: agyKind,
              displayName: "Antigravity Live",
              enabled: true,
              usageAccess: "allowed",
              config: {},
            },
            [grokId]: {
              driver: grokKind,
              displayName: "Grok Live",
              enabled: true,
              usageAccess: "allowed",
              config: {},
            },
            [claudeId]: {
              driver: claudeKind,
              displayName: "Claude Live",
              enabled: true,
              usageAccess: "allowed",
              config: {},
            },
          },
        }).pipe(Layer.provide(NodeServices.layer));

        yield* Effect.gen(function* () {
          const serverSettings = yield* ServerSettings.ServerSettingsService;
          const settingsChanges = yield* serverSettings.subscribeChanges;
          const initialSettings = yield* serverSettings.getSettings;
          const initialConfigMap =
            ProviderInstanceRegistryHydration.deriveProviderInstanceConfigMap(initialSettings);

          const secretReadStarted = yield* Deferred.make<void>();
          const secretReadRelease = yield* Deferred.make<void>();
          const resolverLayer = Layer.succeed(SecretResolver.SecretResolver, {
            label: (provider) => Effect.succeed(provider),
            read: (references) =>
              Deferred.succeed(secretReadStarted, undefined).pipe(
                Effect.andThen(Deferred.await(secretReadRelease)),
                Effect.as(references.map(() => "resolved-secret")),
              ),
            invalidate: () => Effect.void,
          });

          const hostLayer = Layer.succeed(
            ProviderHost.ProviderHost,
            ProviderHost.ProviderHost.of({
              compatibility: () => Effect.undefined,
              paths: {
                cwd: process.cwd(),
                baseDir: process.cwd(),
                stateDir: process.cwd(),
                providerStatusCacheDir: process.cwd(),
                attachmentsDir: process.cwd(),
              },
              settings: {
                get: Effect.succeed(DEFAULT_SERVER_SETTINGS),
                withSnapshot: (use) => use(DEFAULT_SERVER_SETTINGS),
                changes: Stream.empty,
                subscribe: Effect.succeed(Stream.empty),
              },
              shouldRunBackgroundWork: () => Effect.succeed(false),
              resolveAttachmentPath: () => null,
              credentials: () => Effect.die("unused"),
            }),
          );

          const makeManagedDriver = (opts: {
            readonly driverKind: ProviderDriverKind;
            readonly policy: "needsUsageAccess" | "stripRestrictedFields";
            readonly clearAuthEmailOnUsageRevoke?: boolean;
            readonly snapshotFor: (instanceId: ProviderInstanceId) => ServerProvider;
          }): AnyProviderDriver => ({
            driverKind: opts.driverKind,
            metadata: { displayName: opts.driverKind },
            configSchema: Schema.Unknown,
            defaultConfig: () => ({}),
            create: ({
              instanceId,
              usageAccess = Effect.succeed(false),
              usageAccessGeneration = Effect.succeed(0),
            }) =>
              Effect.gen(function* () {
                const snap = opts.snapshotFor(instanceId);
                const managed = yield* makeManagedServerProvider<{ readonly enabled: boolean }>({
                  resolveMaintenance: () =>
                    Effect.succeed({
                      provider: opts.driverKind,
                      installed: true,
                      version: "1.0.0",
                      install: { available: false },
                      update: { available: false },
                    } as never),
                  getSettings: Effect.succeed({ enabled: true }),
                  streamSettings: Stream.empty,
                  haveSettingsChanged: () => false,
                  initialSnapshot: () => Effect.succeed(snap),
                  usageAccess,
                  usageAccessGeneration,
                  usageAccessPolicy: opts.policy,
                  ...(opts.clearAuthEmailOnUsageRevoke === true
                    ? { clearAuthEmailOnUsageRevoke: true }
                    : {}),
                  checkProvider: Effect.succeed(snap),
                  refreshInterval: "1 hour",
                }).pipe(
                  Effect.provide(hostLayer),
                  Effect.mapError(
                    (cause) =>
                      new ProviderDriverError({
                        driver: opts.driverKind,
                        instanceId,
                        detail: cause.message,
                        cause,
                      }),
                  ),
                );
                return {
                  instanceId,
                  driverKind: opts.driverKind,
                  continuationIdentity: {
                    driverKind: opts.driverKind,
                    continuationKey: `${opts.driverKind}:instance:${instanceId}`,
                  },
                  displayName: snap.displayName,
                  enabled: true,
                  snapshot: managed,
                  orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
                  textGeneration: {} as ProviderInstance["textGeneration"],
                } satisfies ProviderInstance;
              }),
          });

          const agyDriver = makeManagedDriver({
            driverKind: agyKind,
            policy: "needsUsageAccess",
            snapshotFor: (instanceId) => ({
              instanceId,
              driver: agyKind,
              displayName: "Antigravity Live",
              enabled: true,
              installed: true,
              version: "1.0.0",
              status: "ready",
              auth: { status: "authenticated", type: "oauth-personal", label: "Google" },
              checkedAt: "2026-04-10T00:00:01.000Z",
              models: [],
              slashCommands: [],
              skills: [],
              usageLimits: {
                checkedAt: "2026-04-10T00:00:01.000Z",
                windows: [{ id: "gemini-5h", kind: "session", label: "Gemini", usedPercent: 50 }],
              },
            }),
          });
          const grokDriver = makeManagedDriver({
            driverKind: grokKind,
            policy: "needsUsageAccess",
            clearAuthEmailOnUsageRevoke: true,
            snapshotFor: (instanceId) => ({
              instanceId,
              driver: grokKind,
              displayName: "Grok Live",
              enabled: true,
              installed: true,
              version: "1.0.0",
              status: "ready",
              auth: {
                status: "authenticated",
                type: "cached_token",
                label: "Grok",
                email: "grok@x.ai",
              },
              checkedAt: "2026-04-10T00:00:01.000Z",
              models: [],
              slashCommands: [],
              skills: [],
              usageLimits: {
                checkedAt: "2026-04-10T00:00:01.000Z",
                windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 40 }],
              },
            }),
          });
          const claudeDriver = makeManagedDriver({
            driverKind: claudeKind,
            policy: "stripRestrictedFields",
            snapshotFor: (instanceId) => ({
              instanceId,
              driver: claudeKind,
              displayName: "Claude Live",
              enabled: true,
              installed: true,
              version: "2.1.76",
              status: "ready",
              auth: {
                status: "authenticated",
                type: "oauth",
                label: "Claude Max",
                workspaceId: "org-secret-1",
              },
              checkedAt: "2026-04-10T00:00:01.000Z",
              models: [],
              slashCommands: [],
              skills: [],
              usageLimits: {
                checkedAt: "2026-04-10T00:00:01.000Z",
                windows: [{ id: "five_hour", kind: "session", label: "Session", usedPercent: 25 }],
                resetCredits: { availableCount: 1, nextCreditId: "grant_a" },
              },
            }),
          });

          const built = yield* makeProviderInstanceRegistry({
            drivers: [agyDriver, grokDriver, claudeDriver],
            configMap: {
              [agyId]: initialConfigMap[agyId]!,
              [grokId]: initialConfigMap[grokId]!,
              [claudeId]: initialConfigMap[claudeId]!,
            },
            getUsageAccessRevocationGeneration: serverSettings.getUsageAccessRevocationGeneration,
            getUsageAccessState: serverSettings.getUsageAccessState,
          }).pipe(Effect.provide(resolverLayer));

          const watcherLayer = ProviderInstanceRegistryHydration.layerSettingsWatcher(
            settingsChanges,
            initialSettings,
          ).pipe(
            Layer.provide(
              Layer.succeed(
                ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator,
                built.mutator,
              ),
            ),
            Layer.provide(Layer.succeed(ServerSettings.ServerSettingsService, serverSettings)),
          );
          yield* Layer.build(watcherLayer);

          const registryServiceLayer = ProviderRegistry.layer.pipe(
            Layer.provide(
              Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, built.registry),
            ),
            Layer.provide(
              Layer.succeed(
                ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator,
                built.mutator,
              ),
            ),
            Layer.provide(ModelManifest.layerTest),
            Layer.provide(ProviderLatestVersions.layer),
            Layer.provide(
              ServerConfig.layerTest(process.cwd(), { prefix: "t3-live-sanitize-registry-" }),
            ),
            Layer.provide(NodeServices.layer),
          );
          const providerRegistry = yield* ProviderRegistry.ProviderRegistry.pipe(
            Effect.provide(registryServiceLayer),
          );

          // Populate all 3 snapshots initially while usageAccess === "allowed".
          yield* providerRegistry.refresh();
          const before = yield* providerRegistry.getProviders;
          expect(
            before.find((p) => p.instanceId === agyId)?.usageLimits?.windows[0]?.usedPercent,
          ).toBe(50);
          expect(before.find((p) => p.instanceId === grokId)?.auth.email).toBe("grok@x.ai");
          expect(
            before.find((p) => p.instanceId === grokId)?.usageLimits?.windows[0]?.usedPercent,
          ).toBe(40);
          expect(before.find((p) => p.instanceId === claudeId)?.auth.workspaceId).toBe(
            "org-secret-1",
          );
          expect(
            before.find((p) => p.instanceId === claudeId)?.usageLimits?.resetCredits?.nextCreditId,
          ).toBe("grant_a");

          // Revoke all 3 instances in ServerSettingsService AND add siblingId with a secret so
          // reconcile blocks inside SecretResolver.read without updating any live instance.
          yield* serverSettings.updateSettings({
            providerInstances: {
              [agyId]: {
                driver: agyKind,
                displayName: "Antigravity Live",
                enabled: true,
                usageAccess: "denied",
                config: {},
              },
              [grokId]: {
                driver: grokKind,
                displayName: "Grok Live",
                enabled: true,
                usageAccess: "denied",
                config: {},
              },
              [claudeId]: {
                driver: claudeKind,
                displayName: "Claude Live",
                enabled: true,
                usageAccess: "denied",
                config: {},
              },
              [siblingId]: {
                driver: claudeKind,
                displayName: "Sibling Blocked",
                enabled: true,
                config: {},
                environment: [{ name: "ANTHROPIC_API_KEY", value: secretRef, sensitive: true }],
              },
            },
          });
          yield* Deferred.await(secretReadStarted);

          // WITHOUT calling any refresh(): read ProviderRegistry.getProviders & direct getSnapshot.
          const afterRevoke = yield* providerRegistry.getProviders;
          const agyAfter = afterRevoke.find((p) => p.instanceId === agyId)!;
          const grokAfter = afterRevoke.find((p) => p.instanceId === grokId)!;
          const claudeAfter = afterRevoke.find((p) => p.instanceId === claudeId)!;
          expect(agyAfter.usageLimits).toMatchObject({ windows: [], needsUsageAccess: true });
          expect(grokAfter.usageLimits).toMatchObject({ windows: [], needsUsageAccess: true });
          expect(grokAfter.auth.email).toBeUndefined();
          expect(claudeAfter.auth.workspaceId).toBeUndefined();
          expect(claudeAfter.usageLimits?.resetCredits).toBeUndefined();
          expect(claudeAfter.usageLimits?.windows[0]?.usedPercent).toBe(25);

          expect(
            (yield* (yield* built.registry.getInstance(grokId))!.snapshot.getSnapshot).auth.email,
          ).toBeUndefined();
          expect(
            (yield* (yield* built.registry.getInstance(claudeId))!.snapshot.getSnapshot).usageLimits
              ?.resetCredits,
          ).toBeUndefined();

          // Rapid re-grant while reconcile is STILL blocked and NO refresh() has run:
          // pre-revocation data must STILL remain masked because revocationGeneration advanced!
          yield* serverSettings.updateSettings({
            providerInstances: {
              [agyId]: {
                driver: agyKind,
                displayName: "Antigravity Live",
                enabled: true,
                usageAccess: "allowed",
                config: {},
              },
              [grokId]: {
                driver: grokKind,
                displayName: "Grok Live",
                enabled: true,
                usageAccess: "allowed",
                config: {},
              },
              [claudeId]: {
                driver: claudeKind,
                displayName: "Claude Live",
                enabled: true,
                usageAccess: "allowed",
                config: {},
              },
              [siblingId]: {
                driver: claudeKind,
                displayName: "Sibling Blocked",
                enabled: true,
                config: {},
                environment: [{ name: "ANTHROPIC_API_KEY", value: secretRef, sensitive: true }],
              },
            },
          });
          const afterFastRegrant = yield* providerRegistry.getProviders;
          expect(afterFastRegrant.find((p) => p.instanceId === agyId)?.usageLimits).toMatchObject({
            windows: [],
            needsUsageAccess: true,
          });
          expect(afterFastRegrant.find((p) => p.instanceId === grokId)?.auth.email).toBeUndefined();
          expect(
            afterFastRegrant.find((p) => p.instanceId === claudeId)?.auth.workspaceId,
          ).toBeUndefined();
          expect(
            afterFastRegrant.find((p) => p.instanceId === claudeId)?.usageLimits?.resetCredits,
          ).toBeUndefined();

          yield* Deferred.succeed(secretReadRelease, undefined);

          // Removing an allowed custom instance and reconciling must cause sanitizeProvidersForLiveUsageAccess
          // to fail closed and drop the stale pre-removal snapshot instead of returning it verbatim.
          yield* serverSettings.updateProviderInstance({ operation: "remove", instanceId: grokId });
          yield* built.mutator.reconcile(
            ProviderInstanceRegistryHydration.deriveProviderInstanceConfigMap(
              yield* serverSettings.getSettings,
            ),
          );
          const sanitizedAfterRemoval =
            yield* providerRegistry.sanitizeProvidersForLiveUsageAccess!(before);
          expect(sanitizedAfterRemoval.find((p) => p.instanceId === grokId)).toBeUndefined();
          expect(sanitizedAfterRemoval.find((p) => p.instanceId === agyId)).toBeDefined();
          expect(sanitizedAfterRemoval.find((p) => p.instanceId === claudeId)).toBeDefined();
        }).pipe(Effect.provide(settingsLayer), Effect.scoped);
      }),
  );

  it.effect(
    "rejects Claude reset-credit redemption immediately with 0 credential reads when revocation is committed while reconcile is blocked",
    () =>
      Effect.gen(function* () {
        const baseFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const claudeHome = yield* baseFs.makeTempDirectoryScoped({
          prefix: "t3-claude-redeem-revoke-",
        });
        const credentialsPath = path.join(claudeHome, ".credentials.json");
        yield* baseFs.writeFileString(
          credentialsPath,
          JSON.stringify({ claudeAiOauth: { accessToken: "secret-oauth-token" } }),
        );
        yield* baseFs.writeFileString(
          path.join(claudeHome, ".claude.json"),
          JSON.stringify({ oauthAccount: { organizationUuid: "org-redeem-1" } }),
        );

        let credentialFileReads = 0;
        const spyFs = FileSystem.FileSystem.of({
          ...baseFs,
          readFileString: (filePath, encoding) =>
            Effect.suspend(() => {
              if (path.resolve(filePath) === path.resolve(credentialsPath)) {
                credentialFileReads += 1;
              }
              return baseFs.readFileString(filePath, encoding);
            }),
          readFile: (filePath) =>
            Effect.suspend(() => {
              if (path.resolve(filePath) === path.resolve(credentialsPath)) {
                credentialFileReads += 1;
              }
              return baseFs.readFile(filePath);
            }),
        });

        let httpRequests = 0;
        const client = HttpClient.make((request) =>
          Effect.sync(() => {
            httpRequests += 1;
            if (request.url.endsWith("/api/oauth/usage")) {
              return HttpClientResponse.fromWeb(
                request,
                Response.json({
                  cedar_ember: {
                    eligible: true,
                    next_grant_id: "grant_a",
                    grants: [{ id: "grant_a", resets_left: 1, usable_now: true }],
                  },
                }),
              );
            }
            return HttpClientResponse.fromWeb(request, Response.json({ result: "reset" }));
          }),
        );

        const query = vi.spyOn(ClaudeSdk, "query").mockImplementation(
          () =>
            ({
              initializationResult: () =>
                Promise.resolve({
                  commands: [],
                  account: {
                    email: "claude-redeem@example.com",
                    subscriptionType: "max",
                    tokenSource: "oauth",
                  },
                }),
              usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => ({
                rate_limits_available: true,
                rate_limits: {
                  five_hour: { utilization: 100, resets_at: "2026-07-18T14:39:00Z" },
                },
              }),
            }) as unknown as ReturnType<typeof ClaudeSdk.query>,
        );
        yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()));

        const spawner = ChildProcessSpawner.make((command) => {
          const { args } = command as unknown as { readonly args: ReadonlyArray<string> };
          const joined = args.join(" ");
          if (joined.includes("--version")) {
            return Effect.succeed(
              ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(1),
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
                isRunning: Effect.succeed(false),
                kill: () => Effect.void,
                unref: Effect.succeed(Effect.void),
                stdin: Sink.drain,
                stdout: Stream.encodeText(Stream.make("2.1.76 (Claude Code)\n")),
                stderr: Stream.empty,
                all: Stream.empty,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
              }),
            );
          }
          if (joined.includes("auth status")) {
            return Effect.succeed(
              ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(2),
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
                isRunning: Effect.succeed(false),
                kill: () => Effect.void,
                unref: Effect.succeed(Effect.void),
                stdin: Sink.drain,
                stdout: Stream.encodeText(
                  Stream.make(
                    JSON.stringify({
                      loggedIn: true,
                      authMethod: "claude.ai",
                      subscriptionType: "max",
                    }),
                  ),
                ),
                stderr: Stream.empty,
                all: Stream.empty,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
              }),
            );
          }
          return Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(3),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.encodeText(
                Stream.make(
                  `${JSON.stringify({
                    type: "rate_limit_event",
                    rate_limit_info: {
                      rateLimitType: "five_hour",
                      utilization: 1,
                      resetsAt: 1_790_000_000,
                    },
                  })}\n${JSON.stringify({
                    type: "result",
                    subtype: "success",
                    result: "ok",
                  })}\n`,
                ),
              ),
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            }),
          );
        });

        const claudeId = ProviderInstanceId.make("claude-redeem-live");
        const siblingId = ProviderInstanceId.make("sibling-redeem-blocked");
        const claudeKind = ProviderDriverKind.make("claudeAgent");
        const secretRef: SecretReference = {
          provider: SecretProviderId.make("personal"),
          reference: "op://Private/SiblingRedeem/key",
        };
        const claudeConfig = makeClaudeConfig({
          enabled: true,
          binaryPath: "claude",
          homePath: claudeHome,
        });

        const settingsLayer = ServerSettings.ServerSettingsService.layerTest({
          providerInstances: {
            [claudeId]: {
              driver: claudeKind,
              displayName: "Claude Redeem",
              enabled: true,
              usageAccess: "allowed",
              config: claudeConfig,
            },
          },
        }).pipe(Layer.provide(NodeServices.layer));

        yield* Effect.gen(function* () {
          const serverSettings = yield* ServerSettings.ServerSettingsService;
          const settingsChanges = yield* serverSettings.subscribeChanges;
          const initialSettings = yield* serverSettings.getSettings;
          const initialConfigMap =
            ProviderInstanceRegistryHydration.deriveProviderInstanceConfigMap(initialSettings);

          const secretReadStarted = yield* Deferred.make<void>();
          const secretReadRelease = yield* Deferred.make<void>();
          const resolverLayer = Layer.succeed(SecretResolver.SecretResolver, {
            label: (provider) => Effect.succeed(provider),
            read: (references) =>
              Deferred.succeed(secretReadStarted, undefined).pipe(
                Effect.andThen(Deferred.await(secretReadRelease)),
                Effect.as(references.map(() => "resolved-secret")),
              ),
            invalidate: () => Effect.void,
          });

          const built = yield* makeProviderInstanceRegistry<ClaudeDriverEnv>({
            drivers: [ClaudeDriver],
            configMap: { [claudeId]: initialConfigMap[claudeId]! },
            getUsageAccessRevocationGeneration: serverSettings.getUsageAccessRevocationGeneration,
            getUsageAccessState: serverSettings.getUsageAccessState,
          }).pipe(
            Effect.provide(resolverLayer),
            Effect.provideService(FileSystem.FileSystem, spyFs),
            Effect.provideService(HttpClient.HttpClient, client),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provideService(HostProcess.Platform, "linux"),
          );

          const watcherLayer = ProviderInstanceRegistryHydration.layerSettingsWatcher(
            settingsChanges,
            initialSettings,
          ).pipe(
            Layer.provide(
              Layer.succeed(
                ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator,
                built.mutator,
              ),
            ),
            Layer.provide(Layer.succeed(ServerSettings.ServerSettingsService, serverSettings)),
          );
          yield* Layer.build(watcherLayer);

          const claudeInstance = (yield* built.registry.getInstance(claudeId))!;
          const initialSnap = yield* claudeInstance.snapshot.refresh;
          expect(initialSnap.auth.workspaceId).toBe("org-redeem-1");
          expect(initialSnap.usageLimits?.resetCredits?.nextCreditId).toBe("grant_a");
          const credentialReadsBeforeRevoke = credentialFileReads;
          const httpRequestsBeforeRevoke = httpRequests;

          // Revoke usageAccess on Claude AND add siblingId with a secret so reconcile blocks.
          yield* serverSettings.updateSettings({
            providerInstances: {
              [claudeId]: {
                driver: claudeKind,
                displayName: "Claude Redeem",
                enabled: true,
                usageAccess: "denied",
                config: claudeConfig,
              },
              [siblingId]: {
                driver: claudeKind,
                displayName: "Sibling Blocked",
                enabled: true,
                config: claudeConfig,
                environment: [{ name: "ANTHROPIC_API_KEY", value: secretRef, sensitive: true }],
              },
            },
          });
          yield* Deferred.await(secretReadStarted);

          // Without calling refresh(): direct redemption must fail immediately with 0 credential reads and 0 HTTP calls!
          const deniedOutcome = yield* claudeInstance.consumeResetCredit!(undefined).pipe(
            Effect.result,
          );
          expect(deniedOutcome._tag).toBe("Failure");
          expect(credentialFileReads).toBe(credentialReadsBeforeRevoke);
          expect(httpRequests).toBe(httpRequestsBeforeRevoke);

          // Even after rapid re-grant while reconcile is still blocked and no new probe ran:
          // cached pre-revocation resetCredits are stripped live -> returns "noCredit" with 0 credential reads!
          yield* serverSettings.updateSettings({
            providerInstances: {
              [claudeId]: {
                driver: claudeKind,
                displayName: "Claude Redeem",
                enabled: true,
                usageAccess: "allowed",
                config: claudeConfig,
              },
              [siblingId]: {
                driver: claudeKind,
                displayName: "Sibling Blocked",
                enabled: true,
                config: claudeConfig,
                environment: [{ name: "ANTHROPIC_API_KEY", value: secretRef, sensitive: true }],
              },
            },
          });
          const staleRegrantOutcome = yield* claudeInstance.consumeResetCredit!(undefined).pipe(
            Effect.result,
          );
          expect(staleRegrantOutcome).toEqual(
            expect.objectContaining({ _tag: "Success", success: "noCredit" }),
          );
          expect(credentialFileReads).toBe(credentialReadsBeforeRevoke);
          expect(httpRequests).toBe(httpRequestsBeforeRevoke);

          yield* Deferred.succeed(secretReadRelease, undefined);
        }).pipe(Effect.provide(settingsLayer), Effect.scoped);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "aborts Claude reset-credit redemption with 0 HTTP requests when usageAccess is revoked while reading .credentials.json",
    () =>
      Effect.gen(function* () {
        const baseFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const claudeHome = yield* baseFs.makeTempDirectoryScoped({
          prefix: "t3-claude-redeem-inflight-cred-",
        });
        const credentialsPath = path.join(claudeHome, ".credentials.json");
        yield* baseFs.writeFileString(
          credentialsPath,
          JSON.stringify({ claudeAiOauth: { accessToken: "secret-oauth-token" } }),
        );
        yield* baseFs.writeFileString(
          path.join(claudeHome, ".claude.json"),
          JSON.stringify({ oauthAccount: { organizationUuid: "org-redeem-2" } }),
        );

        const credReadStarted = yield* Deferred.make<void>();
        const credReadRelease = yield* Deferred.make<void>();
        let gateCredentialsRead = false;
        const spyFs = FileSystem.FileSystem.of({
          ...baseFs,
          readFileString: (filePath, encoding) =>
            Effect.suspend(() => {
              if (gateCredentialsRead && path.resolve(filePath) === path.resolve(credentialsPath)) {
                gateCredentialsRead = false;
                return Deferred.succeed(credReadStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(credReadRelease)),
                  Effect.andThen(baseFs.readFileString(filePath, encoding)),
                );
              }
              return baseFs.readFileString(filePath, encoding);
            }),
        });

        let redeemHttpRequests = 0;
        const client = HttpClient.make((request) =>
          Effect.sync(() => {
            if (request.url.endsWith("/api/oauth/usage")) {
              return HttpClientResponse.fromWeb(
                request,
                Response.json({
                  cedar_ember: {
                    eligible: true,
                    next_grant_id: "grant_b",
                    grants: [{ id: "grant_b", resets_left: 1, usable_now: true }],
                  },
                }),
              );
            }
            if (request.url.includes("/reset_rate_limits")) {
              redeemHttpRequests += 1;
            }
            return HttpClientResponse.fromWeb(request, Response.json({ result: "reset" }));
          }),
        );

        const query = vi.spyOn(ClaudeSdk, "query").mockImplementation(
          () =>
            ({
              initializationResult: () =>
                Promise.resolve({
                  commands: [],
                  account: {
                    email: "claude-redeem2@example.com",
                    subscriptionType: "max",
                    tokenSource: "oauth",
                  },
                }),
              usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => ({
                rate_limits_available: true,
                rate_limits: {
                  five_hour: { utilization: 100, resets_at: "2026-07-18T14:39:00Z" },
                },
              }),
            }) as unknown as ReturnType<typeof ClaudeSdk.query>,
        );
        yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()));

        const spawner = ChildProcessSpawner.make((command) => {
          const { args } = command as unknown as { readonly args: ReadonlyArray<string> };
          const joined = args.join(" ");
          if (joined.includes("--version")) {
            return Effect.succeed(
              ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(1),
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
                isRunning: Effect.succeed(false),
                kill: () => Effect.void,
                unref: Effect.succeed(Effect.void),
                stdin: Sink.drain,
                stdout: Stream.encodeText(Stream.make("2.1.76 (Claude Code)\n")),
                stderr: Stream.empty,
                all: Stream.empty,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
              }),
            );
          }
          if (joined.includes("auth status")) {
            return Effect.succeed(
              ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(2),
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
                isRunning: Effect.succeed(false),
                kill: () => Effect.void,
                unref: Effect.succeed(Effect.void),
                stdin: Sink.drain,
                stdout: Stream.encodeText(
                  Stream.make(
                    JSON.stringify({
                      loggedIn: true,
                      authMethod: "claude.ai",
                      subscriptionType: "max",
                    }),
                  ),
                ),
                stderr: Stream.empty,
                all: Stream.empty,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
              }),
            );
          }
          return Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(3),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.encodeText(
                Stream.make(
                  `${JSON.stringify({
                    type: "rate_limit_event",
                    rate_limit_info: {
                      rateLimitType: "five_hour",
                      utilization: 1,
                      resetsAt: 1_790_000_000,
                    },
                  })}\n${JSON.stringify({
                    type: "result",
                    subtype: "success",
                    result: "ok",
                  })}\n`,
                ),
              ),
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            }),
          );
        });

        const claudeId = ProviderInstanceId.make("claude-redeem-inflight");
        const claudeKind = ProviderDriverKind.make("claudeAgent");
        const claudeConfig = makeClaudeConfig({
          enabled: true,
          binaryPath: "claude",
          homePath: claudeHome,
        });

        const settingsLayer = ServerSettings.ServerSettingsService.layerTest({
          providerInstances: {
            [claudeId]: {
              driver: claudeKind,
              displayName: "Claude Redeem Inflight",
              enabled: true,
              usageAccess: "allowed",
              config: claudeConfig,
            },
          },
        }).pipe(Layer.provide(NodeServices.layer));

        yield* Effect.gen(function* () {
          const serverSettings = yield* ServerSettings.ServerSettingsService;
          const initialSettings = yield* serverSettings.getSettings;
          const initialConfigMap =
            ProviderInstanceRegistryHydration.deriveProviderInstanceConfigMap(initialSettings);

          const built = yield* makeProviderInstanceRegistry<ClaudeDriverEnv>({
            drivers: [ClaudeDriver],
            configMap: { [claudeId]: initialConfigMap[claudeId]! },
            getUsageAccessRevocationGeneration: serverSettings.getUsageAccessRevocationGeneration,
            getUsageAccessState: serverSettings.getUsageAccessState,
          }).pipe(
            Effect.provideService(FileSystem.FileSystem, spyFs),
            Effect.provideService(HttpClient.HttpClient, client),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provideService(HostProcess.Platform, "linux"),
          );

          const claudeInstance = (yield* built.registry.getInstance(claudeId))!;
          const initialSnap = yield* claudeInstance.snapshot.refresh;
          expect(initialSnap.usageLimits?.resetCredits?.nextCreditId).toBe("grant_b");

          // Arm the Deferred gate on .credentials.json, start redemption, and revoke mid-read.
          gateCredentialsRead = true;
          const redeemFiber = yield* claudeInstance.consumeResetCredit!(undefined).pipe(
            Effect.result,
            Effect.forkChild,
          );
          yield* Deferred.await(credReadStarted);

          yield* serverSettings.updateSettings({
            providerInstances: {
              [claudeId]: {
                driver: claudeKind,
                displayName: "Claude Redeem Inflight",
                enabled: true,
                usageAccess: "denied",
                config: claudeConfig,
              },
            },
          });

          yield* Deferred.succeed(credReadRelease, undefined);
          const outcome = yield* Fiber.join(redeemFiber);
          expect(outcome._tag).toBe("Failure");
          expect(redeemHttpRequests).toBe(0);
        }).pipe(Effect.provide(settingsLayer), Effect.scoped);
      }).pipe(Effect.provide(layerTest)),
  );
});
