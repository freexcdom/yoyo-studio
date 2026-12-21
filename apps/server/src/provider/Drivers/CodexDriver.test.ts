import * as CodexInstallation from "../CodexInstallation.ts";
import * as CodexManagedTokenBroker from "../CodexManagedTokenBroker.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodePath from "node:path";
import { expect, it } from "@effect/vitest";
import {
  DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL,
  EnvironmentId,
  ProviderInstanceId,
  ProviderSessionId,
  ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  collectCodexCreditAccounts,
  collectLimitAccounts,
  collectProviderUsageLimits,
} from "@t3tools/shared/usageLimits";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { vi } from "vite-plus/test";

import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as ResetCreditCoordinator from "../resetCreditCoordinator.ts";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ModelManifest from "../ModelManifest.ts";
import {
  createProviderVersionAdvisory,
  resolveLatestProviderVersion,
} from "@t3tools/provider-core/server/maintenanceResolver";
import { codexAppServerArgs } from "../codexLaunchArgs.ts";
import { readSnapshotRetentionKey } from "@t3tools/provider-core/server/driver";
import { CodexDriver } from "./CodexDriver.ts";
import * as CodexAdapterV2 from "../../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as PortScanner from "../../preview/PortScanner.ts";
import * as ProviderCredentialStore from "../ProviderCredentialStore.ts";
import * as ProviderHostLive from "../ProviderHostLive.ts";

const layerDeps = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-codex-driver-maintenance-",
}).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  Layer.provideMerge(IdAllocator.layer),
  Layer.provideMerge(McpProviderSessions.layer),
  Layer.provideMerge(PortScanner.layerTest),
  Layer.provideMerge(
    Layer.mock(CodexAdapterV2.CodexAppServerClientFactory)({
      open: () => Effect.die("Maintenance resolution must not open a Codex session"),
    }),
  ),
  Layer.provideMerge(
    Layer.mock(CodexInstallation.CodexInstallation)({
      managedDirectory: "unused-managed-installation",
      compatibility: () => Effect.undefined,
    }),
  ),
  Layer.provideMerge(Layer.mock(ServerSecretStore.ServerSecretStore)({})),
  Layer.provideMerge(
    Layer.mock(CodexManagedTokenBroker.CodexManagedTokenBroker)({
      endpoint: Effect.succeed("unused-private-pipe"),
      awaitIdle: Effect.void,
    }),
  ),
  Layer.provideMerge(
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(EnvironmentId.make("00000000-0000-4000-8000-000000000001")),
    }),
  ),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(ModelManifest.layerTest),
  Layer.provideMerge(ResetCreditCoordinator.layerTest),
  Layer.provideMerge(
    Layer.mock(BackgroundPolicy.BackgroundPolicy)({
      shouldRunScopeWork: () => Effect.succeed(false),
    }),
  ),
  Layer.provideMerge(
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
  ),
  Layer.provideMerge(ProviderLatestVersions.layer),
  Layer.provideMerge(
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("Disabled Codex must not make an HTTP request")),
    ),
  ),
);
const layerTest = ProviderHostLive.layer.pipe(Layer.provideMerge(layerDeps));

// The `#!/bin/sh` stub below cannot be resolved as an executable on Windows.
const windowsHost = HostProcess.Platform.defaultValue() === "win32";

const noSpawn = ChildProcessSpawner.make(() =>
  Effect.die("Disabled Codex must not spawn a process"),
);
const encodeCredentials = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const encodeJsonRpcFrame = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeJsonRpcFrame = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.optionalKey(Schema.Number),
      method: Schema.String,
    }),
  ),
);

// Deliver watch signals from a clock timer so they reach the debounce during the adjust.
const fromTimer = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.delay("1 millis"), Effect.forkChild);

const parentWatches = vi.hoisted(
  () => new Map<string, ((event: string, filename: string | null) => void) | undefined>(),
);

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const watch = (...args: Parameters<typeof actual.watch>) => {
    const [path, listener] = args;
    if (typeof path !== "string" || !parentWatches.has(path)) return actual.watch(...args);
    parentWatches.set(path, listener as (event: string, filename: string | null) => void);
    return { on: () => undefined, close: () => undefined };
  };
  return { ...actual, watch };
});

const codexWatchSpawner = (fs: FileSystem.FileSystem, codexHome: string, authPath: string) =>
  ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (!ChildProcess.isStandardCommand(command) || !command.args.includes("app-server")) {
        return yield* PlatformError.badArgument({
          module: "ChildProcessSpawner",
          method: "spawn",
          description: "The watch fixture only serves app-server requests",
        });
      }
      const output = yield* Queue.unbounded<Uint8Array, Cause.Done>();
      const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(902_000_002),
        exitCode: Deferred.await(exited),
        isRunning: Deferred.isDone(exited).pipe(Effect.map((done) => !done)),
        kill: () =>
          Deferred.succeed(exited, ChildProcessSpawner.ExitCode(0)).pipe(
            Effect.andThen(Queue.end(output)),
            Effect.asVoid,
          ),
        unref: Effect.succeed(Effect.void),
        stdin: Sink.forEach((chunk: string | Uint8Array) =>
          Effect.forEach(
            (typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk))
              .split("\n")
              .filter(Boolean),
            (line) =>
              Effect.gen(function* () {
                const { id, method } = decodeJsonRpcFrame(line);
                if (id === undefined) return;
                let result: unknown;
                switch (method) {
                  case "initialize":
                    result = {
                      codexHome,
                      platformFamily: "windows",
                      platformOs: "windows",
                      userAgent: "codex/0.171.0",
                    };
                    break;
                  case "account/read":
                    result = {
                      account: (yield* fs.exists(authPath)) ? { type: "apiKey" } : null,
                      requiresOpenaiAuth: true,
                    };
                    break;
                  case "skills/list":
                    result = { data: [] };
                    break;
                  case "config/read":
                    result = { config: {}, origins: {} };
                    break;
                  case "model/list":
                    result = { data: [], nextCursor: null };
                    break;
                  default:
                    return yield* Effect.die(`Unexpected Codex watch fixture request: ${method}`);
                }
                yield* Queue.offer(
                  output,
                  new TextEncoder().encode(`${encodeJsonRpcFrame({ id, result })}\n`),
                );
              }),
            { discard: true },
          ),
        ),
        stdout: Stream.fromQueue(output),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );

const makeCodexWatchFixture = Effect.fn("CodexDriver.test.makeCodexWatchFixture")(function* (
  initiallySignedIn: boolean,
) {
  const fs = yield* FileSystem.FileSystem;
  const host = yield* ProviderHost.ProviderHost;
  const parent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-codex-home-watch-" });
  const codexHome = NodePath.join(parent, "home");
  const authPath = NodePath.join(codexHome, "auth.json");
  const signIn = fs.writeFileString(authPath, '{"OPENAI_API_KEY":"fixture-key"}');
  if (initiallySignedIn) {
    yield* fs.makeDirectory(codexHome);
    yield* signIn;
  }
  yield* Effect.acquireRelease(
    Effect.sync(() => parentWatches.set(parent, undefined)),
    () => Effect.sync(() => parentWatches.delete(parent)),
  );

  const homeChecks = yield* Queue.unbounded<boolean>();
  const watchAttempts = yield* Queue.unbounded<{
    readonly events: Queue.Queue<FileSystem.WatchEvent>;
    readonly ready: Deferred.Deferred<void>;
  } | null>();
  const serverReady = yield* Deferred.make<void>();
  const instance = yield* CodexDriver.create({
    instanceId: ProviderInstanceId.make("codex-home-watch"),
    displayName: "Codex home watch",
    enabled: true,
    environment: [],
    config: { ...CodexDriver.defaultConfig(), homePath: codexHome },
  }).pipe(
    Effect.provideService(FileSystem.FileSystem, {
      ...fs,
      exists: (path) =>
        path === codexHome
          ? fs.exists(path).pipe(Effect.tap((exists) => Queue.offer(homeChecks, exists)))
          : fs.exists(path),
      watch: (path, options) =>
        Stream.unwrap(
          Effect.gen(function* () {
            expect(path).toBe(codexHome);
            if (!(yield* fs.exists(path))) {
              yield* Queue.offer(watchAttempts, null);
              return Stream.fail(
                PlatformError.systemError({
                  _tag: "NotFound",
                  module: "FileSystem",
                  method: "watch",
                  pathOrDescriptor: path,
                }),
              );
            }
            const events = yield* Queue.unbounded<FileSystem.WatchEvent>();
            const ready = yield* Deferred.make<void>();
            yield* Queue.offer(watchAttempts, { events, ready });
            return Stream.fromEffect(
              Deferred.await(ready).pipe(Effect.andThen(Effect.sync(() => options?.onReady?.()))),
            ).pipe(Stream.drain, Stream.concat(Stream.fromQueue(events)));
          }),
        ),
    }),
    Effect.provideService(
      ChildProcessSpawner.ChildProcessSpawner,
      codexWatchSpawner(fs, codexHome, authPath),
    ),
    Effect.provideService(ProviderHost.ProviderHost, {
      ...host,
      awaitServerReady: Deferred.await(serverReady),
    }),
  );
  const authChanges = yield* instance.snapshot.streamChanges.pipe(
    Stream.map((snapshot) => snapshot.auth.status),
    Stream.filter((status) => status !== "unknown"),
    Stream.changes,
    Stream.toQueue({ capacity: "unbounded" }),
  );
  yield* Deferred.succeed(serverReady, undefined);
  return { fs, parent, codexHome, signIn, homeChecks, watchAttempts, authChanges, instance };
});

it.layer(layerTest)("CodexDriver", (it) => {
  const checkManagedAccount = (replacementTiming: "unchanged" | "during-probe") =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("restored-managed-account");
      const credentials = new Map<string, Uint8Array>();
      const catalogTokens: Array<string | undefined> = [];
      const probeEntered = yield* Deferred.make<void>();
      const resumeProbe = yield* Deferred.make<void>();
      const secrets = ServerSecretStore.ServerSecretStore.of({
        get: (key) => Effect.sync(() => Option.fromUndefinedOr(credentials.get(key))),
        set: (key, value) =>
          Effect.sync(() => {
            credentials.set(key, value);
          }),
        remove: (key) =>
          Effect.sync(() => {
            credentials.delete(key);
          }),
        create: () => Effect.die("unused"),
        getOrCreateRandom: () => Effect.die("unused"),
      });
      yield* Effect.gen(function* () {
        const store = yield* ProviderCredentialStore.make("codex-chatgpt", instanceId);
        const json = yield* encodeCredentials({
          clientId: "oaiapp_test",
          accessToken: "dummy-owned-access",
          refreshToken: "dummy-refresh",
          expiresAt: Number.MAX_SAFE_INTEGER,
          earliestRefreshAt: null,
          scopes: ["chatgpt.tokens.use.direct"],
          subject: "test-user",
          email: "account@example.test",
        });
        yield* store.set(new TextEncoder().encode(json));
        const replacement = yield* encodeCredentials({
          clientId: "oaiapp_replacement",
          subject: "replacement-user",
          email: "replacement@example.test",
          accessToken: "replacement-access",
          refreshToken: "replacement-refresh",
          expiresAt: Number.MAX_SAFE_INTEGER,
          earliestRefreshAt: null,
          scopes: ["chatgpt.tokens.use.direct"],
        });
        const replaceAccount = store.set(new TextEncoder().encode(replacement)).pipe(Effect.orDie);
        const executable = {
          executablePath: "/user/bin/codex",
          managedVersionDirectory: null,
          source: "local" as const,
          version: "0.156.1",
        };
        const installation = yield* CodexInstallation.CodexInstallation;
        const serverConfig = yield* ServerConfig.ServerConfig;
        const sharedHome = NodePath.join(serverConfig.stateDir, "shared-codex-home");
        const launches: Array<
          Parameters<CodexAdapterV2.CodexAppServerClientFactoryShape["open"]>[0]
        > = [];

        let interruptedChecks = 0;
        let failAcquire = false;
        const startupChecksInterrupted = yield* Deferred.make<void>();
        const acquire = () =>
          Effect.suspend(() => {
            if (failAcquire)
              return Effect.fail(
                new CodexInstallation.CodexInstallationError({
                  operation: "acquire",
                  detail: "The fixture runtime is unavailable",
                }),
              );
            if (interruptedChecks === 2) return Effect.succeed(executable);
            interruptedChecks += 1;
            return (
              interruptedChecks === 2
                ? Deferred.succeed(startupChecksInterrupted, undefined)
                : Effect.void
            ).pipe(Effect.andThen(Effect.interrupt));
          });
        const instance = yield* CodexDriver.create({
          instanceId,
          displayName: "Restored account",
          enabled: true,
          environment: [{ name: "OPENAI_API_KEY", value: "ambient-key", sensitive: true }],
          config: { ...CodexDriver.defaultConfig(), setupMode: "managed", homePath: sharedHome },
        }).pipe(
          Effect.provideService(
            CodexAdapterV2.CodexAppServerClientFactory,
            CodexAdapterV2.CodexAppServerClientFactory.of({
              open: (launch) =>
                Effect.sync(() => launches.push(launch)).pipe(
                  Effect.andThen(Effect.die("The fixture stops after recording the launch")),
                ),
            }),
          ),
          Effect.provideService(
            CodexInstallation.CodexInstallation,
            CodexInstallation.CodexInstallation.of({
              ...installation,
              managedDirectory: "unused-managed-installation",
              resolve: () => Effect.succeed(executable),
              acquire,
            }),
          ),
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() =>
              Effect.gen(function* () {
                if (replacementTiming === "during-probe") {
                  yield* Deferred.succeed(probeEntered, undefined);
                  yield* Deferred.await(resumeProbe);
                }
                return yield* PlatformError.badArgument({
                  module: "ChildProcessSpawner",
                  method: "spawn",
                  description: "The fixture app-server is unavailable",
                });
              }),
            ),
          ),
        );
        const observedAccount = yield* Deferred.make<void>();
        const disconnected = yield* instance.snapshot.streamChanges.pipe(
          Stream.tap((provider) =>
            provider.auth.status === "authenticated"
              ? Deferred.succeed(observedAccount, undefined).pipe(Effect.asVoid)
              : Effect.void,
          ),
          Stream.filter((provider) => provider.auth.status === "unauthenticated"),
          Stream.runHead,
          Effect.forkScoped,
        );
        yield* Deferred.await(startupChecksInterrupted);
        const refresh = yield* instance.snapshot.refresh.pipe(Effect.forkChild);
        if (replacementTiming === "during-probe") {
          yield* Deferred.await(probeEntered);
          yield* replaceAccount;
          yield* Deferred.succeed(resumeProbe, undefined);
        }
        const restored = yield* Fiber.join(refresh);
        if (replacementTiming === "during-probe") {
          expect(catalogTokens).toEqual([]);
          expect(restored.models).toEqual([]);
          expect(restored.auth.email).toBe("replacement@example.test");
          expect(restored.auth.profileId).toBe("oaiapp_replacement");
          return;
        }
        expect(catalogTokens).toEqual(["Bearer dummy-owned-access"]);
        expect(restored.auth.email).toBe("account@example.test");
        expect(restored.runtimePaths?.homePath).toBe(sharedHome);
        expect(restored.runtimePaths?.shadowHomePath).toContain(
          NodePath.join("providers", "codex", instanceId, "shadow"),
        );
        const scan = yield* instance.snapshotForCwd!(serverConfig.stateDir).pipe(Effect.exit);
        expect(Exit.isFailure(scan)).toBe(true);
        failAcquire = true;
        const runtimeScan = yield* instance.snapshotForCwd!(serverConfig.stateDir).pipe(
          Effect.exit,
        );
        failAcquire = false;
        expect(Exit.isFailure(runtimeScan)).toBe(true);
        yield* Deferred.await(observedAccount);

        const threadId = ThreadId.make("managed-account-thread");
        yield* instance.orchestrationAdapter
          .openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("managed-account-session"),
            modelSelection: { instanceId, model: "gpt-5.4" },
            runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: serverConfig.stateDir,
            }),
          })
          .pipe(Effect.scoped, Effect.exit);
        expect(launches).toHaveLength(1);
        const launch = launches[0]!;
        expect(launch.settings.binaryPath).toBe(executable.executablePath);
        expect(launch.settings.launchArgs).toContain("openai_token_sharing");
        expect(launch.environment.ACCESS_TOKEN).toBeUndefined();
        expect(launch.settings.launchArgs).toContain("__managed-chatgpt-token");
        expect(launch.settings.launchArgs).not.toContain("dummy-owned-access");
        expect(launch.environment.OPENAI_API_KEY).toBeUndefined();
        expect(launch.environment.CODEX_HOME).toBe(launch.settings.homePath);
        const before = yield* instance.auth!.subscribe("test-owner").pipe(Stream.runHead);
        expect(Option.getOrThrow(before).phase).toBe("idle");
        yield* instance.auth!.logout(Effect.void);
        const after = Option.getOrThrow(yield* Fiber.join(disconnected));
        expect(after.auth.status).toBe("unauthenticated");
        expect(after.auth.email).toBeUndefined();
        expect(after.installed).toBe(true);
        expect(after.models).toEqual([]);
        expect(Option.isNone(yield* store.get)).toBe(true);
        const signedOutScan = yield* instance.snapshotForCwd!(serverConfig.stateDir);
        expect(signedOutScan.skills).toEqual([]);
      }).pipe(
        Effect.provideService(ServerSecretStore.ServerSecretStore, secrets),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.sync(() => {
              expect([
                "https://auth.openai.com/.well-known/openid-configuration",
                "https://auth.openai.com/revoke",
                "https://api.openai.com/v1/models",
              ]).toContain(request.url);
              if (request.url.endsWith("/models")) {
                catalogTokens.push(request.headers.authorization);
                return HttpClientResponse.fromWeb(request, Response.json({ models: [] }));
              }
              return HttpClientResponse.fromWeb(
                request,
                request.url.endsWith("/revoke")
                  ? new Response(null, { status: 200 })
                  : Response.json({
                      issuer: "https://auth.openai.com",
                      authorization_endpoint: "https://auth.openai.com/api/accounts/authorize",
                      token_endpoint: "https://auth.openai.com/api/accounts/oauth/token",
                      jwks_uri: "https://auth.openai.com/jwks",
                      revocation_endpoint: "https://auth.openai.com/revoke",
                    }),
              );
            }),
          ),
        ),
      );
    }).pipe(Effect.scoped);
  // regression: a sign-in that replaces the account mid-probe must not label the old
  // account's catalog with the new identity.
  it.effect.each(["unchanged", "during-probe"] as const)(
    "managed catalog keeps its account label and token together: %s",
    checkManagedAccount,
  );

  it.effect.skipIf(windowsHost)(
    "runs the standalone updater against the shared home, not the shadow home",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs
          .makeTempDirectoryScoped({ prefix: "t3-codex-driver-" })
          .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
        const sharedHome = NodePath.join(tempDir, "codex-home");
        const shadowHome = NodePath.join(tempDir, "codex-shadow");
        const binaryPath = NodePath.join(sharedHome, "packages", "standalone", "bin", "codex");
        yield* fs.makeDirectory(NodePath.dirname(binaryPath), { recursive: true });
        yield* fs.writeFileString(binaryPath, "#!/bin/sh\n");
        yield* fs.chmod(binaryPath, 0o755);

        const instance = yield* CodexDriver.create({
          instanceId: ProviderInstanceId.make("codex-shadow"),
          displayName: "Codex test",
          enabled: false,
          environment: [],
          config: {
            ...CodexDriver.defaultConfig(),
            binaryPath,
            homePath: sharedHome,
            shadowHomePath: shadowHome,
          },
        });

        const capabilities = yield* instance.snapshot.resolveMaintenance();
        expect(capabilities.update).toMatchObject({
          executable: binaryPath,
          args: ["update"],
          lockKey: "codex-native",
          env: { CODEX_HOME: sharedHome },
        });
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn)),
  );

  it.effect("points a shadow home's bundled marketplace at the shadow CODEX_HOME", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-codex-driver-" });
      const sharedHome = NodePath.join(tempDir, "codex home");
      const shadowHome = NodePath.join(tempDir, "codex shadow");
      const launches: Array<
        Parameters<CodexAdapterV2.CodexAppServerClientFactoryShape["open"]>[0]
      > = [];
      const instance = yield* CodexDriver.create({
        instanceId: ProviderInstanceId.make("codex-shadow"),
        displayName: "Codex test",
        enabled: false,
        environment: [],
        config: {
          ...CodexDriver.defaultConfig(),
          homePath: sharedHome,
          shadowHomePath: shadowHome,
          launchArgs: "-c model_auto_compact_token_limit=250000",
        },
      }).pipe(
        Effect.provideService(
          CodexAdapterV2.CodexAppServerClientFactory,
          CodexAdapterV2.CodexAppServerClientFactory.of({
            open: (launch) =>
              Effect.sync(() => launches.push(launch)).pipe(
                Effect.andThen(Effect.die("The fixture stops after recording the launch")),
              ),
          }),
        ),
      );

      yield* instance.orchestrationAdapter
        .openSession({
          threadId: ThreadId.make("shadow-home-thread"),
          providerSessionId: ProviderSessionId.make("shadow-home-session"),
          modelSelection: { instanceId: instance.instanceId, model: "gpt-5.4" },
          runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: tempDir,
          }),
        })
        .pipe(Effect.scoped, Effect.exit);

      expect(launches).toHaveLength(1);
      const settings = launches[0]!.settings;
      expect(settings.homePath).toBe(shadowHome);
      const bundledSource = NodePath.join(
        shadowHome,
        ".tmp",
        "bundled-marketplaces",
        "openai-bundled",
      );
      expect(codexAppServerArgs(settings.launchArgs)).toEqual([
        "app-server",
        "-c",
        "thread_unload_delay_secs=0",
        "-c",
        `marketplaces.openai-bundled.source=${JSON.stringify(bundledSource)}`,
        "-c",
        "model_auto_compact_token_limit=250000",
      ]);
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn), Effect.scoped),
  );

  it.effect.skipIf(windowsHost)(
    "runs the standalone updater against the home that holds a shared install",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs
          .makeTempDirectoryScoped({ prefix: "t3-codex-driver-" })
          .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
        // One standalone install, linked onto PATH and used by two account homes.
        // `İ` gets longer when lowercased, so the home must not be sliced from a
        // lowercased copy of the path.
        const installHome = NodePath.join(tempDir, "codex-İnstall");
        const realBinaryPath = NodePath.join(
          installHome,
          "packages",
          "standalone",
          "releases",
          "0.162.1-x86_64-unknown-linux-musl",
          "bin",
          "codex",
        );
        const binaryPath = NodePath.join(tempDir, "bin", "codex");
        yield* fs.makeDirectory(NodePath.dirname(realBinaryPath), { recursive: true });
        yield* fs.makeDirectory(NodePath.dirname(binaryPath), { recursive: true });
        yield* fs.writeFileString(realBinaryPath, "#!/bin/sh\n");
        yield* fs.chmod(realBinaryPath, 0o755);
        yield* fs.symlink(realBinaryPath, binaryPath);

        const updates = yield* Effect.forEach(["codex-p", "codex-vm"], (account) =>
          Effect.gen(function* () {
            const homePath = NodePath.join(tempDir, `home-${account}`);
            yield* fs.makeDirectory(homePath, { recursive: true });
            const instance = yield* CodexDriver.create({
              instanceId: ProviderInstanceId.make(account),
              displayName: account,
              enabled: false,
              environment: [],
              config: { ...CodexDriver.defaultConfig(), binaryPath, homePath },
            });
            return (yield* instance.snapshot.resolveMaintenance()).update;
          }),
        );

        for (const update of updates) {
          expect(update).toMatchObject({
            command: `${binaryPath} update`,
            args: ["update"],
            lockKey: "codex-native",
            env: { CODEX_HOME: installHome },
          });
        }
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn)),
  );

  it.effect.skipIf(windowsHost)("derives the standalone update home from either command path", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tempDir = yield* fs
        .makeTempDirectoryScoped({ prefix: "t3-codex-update-home-" })
        .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
      const linkedInstallHome = NodePath.join(tempDir, "install");
      const fixtures = [
        { binary: "codex", realPath: "/packages/standalone/bin/codex", home: "/" },
        { binary: "codex", realPath: "C:\\Packages\\Standalone\\bin\\codex.exe", home: "C:\\" },
        // The standalone tree itself is a symlink, so only the resolved path names its home.
        {
          binary: NodePath.join("install", "packages", "standalone", "bin", "codex"),
          realPath: "/disk/codex/releases/0.163.0/bin/codex",
          home: linkedInstallHome,
        },
      ];

      for (const fixture of fixtures) {
        const binaryPath = NodePath.join(tempDir, fixture.binary);
        yield* fs.makeDirectory(NodePath.dirname(binaryPath), { recursive: true });
        yield* fs.writeFileString(binaryPath, "#!/bin/sh\n");
        yield* fs.chmod(binaryPath, 0o755);
        const instance = yield* CodexDriver.create({
          instanceId: ProviderInstanceId.make("codex-update-home"),
          displayName: "Codex update home",
          enabled: false,
          environment: [],
          config: { ...CodexDriver.defaultConfig(), binaryPath, homePath: tempDir },
        }).pipe(
          // Virtualize only the executable target: these trees do not belong to this test.
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            realPath: (path) =>
              path === binaryPath ? Effect.succeed(fixture.realPath) : fs.realPath(path),
          }),
        );
        expect((yield* instance.snapshot.resolveMaintenance()).update?.env).toEqual({
          CODEX_HOME: fixture.home,
        });
      }
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn)),
  );

  // regression: #23937 `codex update` installs the native channel's release, which can lag npm.
  it.effect.skipIf(windowsHost)(
    "does not advertise npm's latest Codex to a standalone install",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs
          .makeTempDirectoryScoped({ prefix: "t3-codex-driver-" })
          .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
        const home = NodePath.join(tempDir, "codex-home");
        const binaryPath = NodePath.join(home, "packages", "standalone", "current", "bin", "codex");
        yield* fs.makeDirectory(NodePath.dirname(binaryPath), { recursive: true });
        yield* fs.writeFileString(binaryPath, "#!/bin/sh\n");
        yield* fs.chmod(binaryPath, 0o755);
        // npm's latest tag is ahead of the native channel, as during a staggered release.
        const npmView = ChildProcessSpawner.make((command) => {
          if (!ChildProcess.isStandardCommand(command) || command.args[0] !== "view") {
            return Effect.die("Version lookup must not run a provider or updater");
          }
          return Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(1),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.encodeText(Stream.make('"0.164.0"')),
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            }),
          );
        });
        const instance = yield* CodexDriver.create({
          instanceId: ProviderInstanceId.make("codex-standalone-latest"),
          displayName: "Codex standalone",
          enabled: false,
          environment: [],
          config: { ...CodexDriver.defaultConfig(), binaryPath, homePath: home },
        }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, npmView),
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make((request) =>
              Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  request.url === "https://releases.openai.com/codex/channels/latest"
                    ? Response.json({ tag_name: "rust-v0.163.0", assets: [] })
                    : new Response(null, { status: 404 }),
                ),
              ),
            ),
          ),
        );
        const capabilities = yield* instance.snapshot.resolveMaintenance();
        expect(capabilities.update?.lockKey).toBe("codex-native");

        const latestVersion = yield* resolveLatestProviderVersion(capabilities).pipe(
          Effect.provideServiceEffect(
            ProviderLatestVersions.ProviderLatestVersions,
            ProviderLatestVersions.make(),
          ),
        );
        expect(latestVersion).toBe("0.163.0");
        expect(
          createProviderVersionAdvisory({
            driver: CodexDriver.driverKind,
            currentVersion: "0.163.0",
            latestVersion,
            maintenanceCapabilities: capabilities,
          }).status,
        ).not.toBe("behind_latest");
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn)),
  );

  it.effect("uses each instance's environment CODEX_HOME for continuation", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-codex-driver-" });
      for (const [index, account] of ["work", "personal", "work "].entries()) {
        const codexHome = NodePath.join(tempDir, account);
        const instance = yield* CodexDriver.create({
          instanceId: ProviderInstanceId.make(`account-${index}`),
          displayName: account,
          enabled: false,
          environment: [{ name: "CODEX_HOME", value: codexHome, sensitive: false }],
          config: CodexDriver.defaultConfig(),
        });
        expect(instance.continuationIdentity.continuationKey).toBe(`codex:home:${codexHome}`);
      }
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn)),
  );

  it.effect.skipIf(windowsHost)(
    "shares state from the environment CODEX_HOME in a shadow home",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs
          .makeTempDirectoryScoped({ prefix: "t3-codex-driver-" })
          .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
        const codexHome = NodePath.join(tempDir, "custom-codex");
        const shadowHome = NodePath.join(tempDir, "shadow");
        yield* fs.makeDirectory(codexHome, { recursive: true });
        yield* fs.writeFileString(NodePath.join(codexHome, "config.toml"), 'model = "custom"\n');
        const instance = yield* CodexDriver.create({
          instanceId: ProviderInstanceId.make("env-shadow"),
          displayName: "env-shadow",
          enabled: false,
          environment: [{ name: "CODEX_HOME", value: codexHome, sensitive: false }],
          config: { ...CodexDriver.defaultConfig(), shadowHomePath: shadowHome },
        }).pipe(Effect.provideService(HostProcess.HomeDirectory, NodePath.join(tempDir, "user")));
        expect(instance.continuationIdentity.continuationKey).toBe(`codex:home:${codexHome}`);
        expect(yield* fs.readLink(NodePath.join(shadowHome, "config.toml"))).toBe(
          NodePath.join(codexHome, "config.toml"),
        );
        expect(yield* fs.readLink(NodePath.join(shadowHome, "sessions"))).toBe(
          NodePath.join(codexHome, "sessions"),
        );
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn)),
  );

  for (const fixture of [
    {
      name: "leaves mise npm-backend installations manual-only",
      installSegments: ["mise", "installs", "npm-openai-codex", "0.110.0"],
      npmOwned: false,
    },
    {
      name: "leaves mise tool aliases backed by npm manual-only",
      installSegments: ["mise", "installs", "codex", "0.110.0"],
      npmOwned: false,
    },
    {
      name: "keeps npm updates for globals in a mise Node installation",
      installSegments: ["mise", "installs", "node", "24.0.0"],
      npmOwned: true,
    },
    {
      name: "keeps npm updates for ordinary global installations",
      installSegments: ["npm-global"],
      npmOwned: true,
    },
  ] as const) {
    it.effect.skipIf(windowsHost)(fixture.name, () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs
          .makeTempDirectoryScoped({ prefix: "t3-codex-installer-" })
          .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
        const installPath = NodePath.join(tempDir, ...fixture.installSegments);
        const realBinaryPath = NodePath.join(
          installPath,
          "lib",
          "node_modules",
          "@openai",
          "codex",
          "bin",
          "codex.js",
        );
        const binaryPath = NodePath.join(tempDir, "bin", "codex");
        yield* fs.makeDirectory(NodePath.dirname(realBinaryPath), { recursive: true });
        yield* fs.makeDirectory(NodePath.dirname(binaryPath), { recursive: true });
        yield* fs.writeFileString(realBinaryPath, "#!/bin/sh\n");
        yield* fs.chmod(realBinaryPath, 0o755);
        yield* fs.symlink(realBinaryPath, binaryPath);

        const instance = yield* CodexDriver.create({
          instanceId: ProviderInstanceId.make("codex-installer"),
          displayName: "Codex installer test",
          enabled: false,
          environment: [],
          config: {
            ...CodexDriver.defaultConfig(),
            binaryPath,
            homePath: NodePath.join(tempDir, "codex-home"),
          },
        });

        const update = (yield* instance.snapshot.resolveMaintenance()).update;
        if (fixture.npmOwned) {
          expect(update).toMatchObject({
            executable: "npm",
            args: [
              "install",
              "-g",
              "--prefix",
              installPath,
              "--allow-scripts=@openai/codex",
              "@openai/codex@latest",
            ],
          });
        } else {
          expect(update).toBeNull();
        }
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn)),
    );
  }

  it.effect.each([
    {
      name: "conventional shim",
      dataRoot: "mise",
      commandName: "codex",
      version: "0.153.4",
      nodeFirst: false,
    },
    {
      name: "custom data directory",
      dataRoot: "custom-tool-data",
      commandName: "codex",
      version: "0.153.4",
      nodeFirst: false,
    },
    {
      name: "renamed configured command",
      dataRoot: "mise",
      commandName: "custom-codex",
      version: "0.153.4",
      nodeFirst: false,
    },
    {
      name: "outdated provider",
      dataRoot: "mise",
      commandName: "codex",
      version: "0.153.3",
      nodeFirst: false,
    },
    {
      name: "npm before shim",
      dataRoot: "mise",
      commandName: "codex",
      version: "0.153.4",
      nodeFirst: true,
    },
  ])(
    "does not mistake Homebrew mise for Codex's installer: $name",
    (fixture) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs
          .makeTempDirectoryScoped({ prefix: "t3-codex-mise-shim-" })
          .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
        const brewPrefix = NodePath.join(tempDir, "homebrew");
        const brewPath = NodePath.join(brewPrefix, "bin", "brew");
        const misePath = NodePath.join(brewPrefix, "Cellar", "mise", "2026.9.1", "bin", "mise");
        const shimDir = NodePath.join(tempDir, fixture.dataRoot, "shims");
        const npmPrefix = NodePath.join(tempDir, "mise", "installs", "node", "24.13.0");
        const npmBin = NodePath.join(npmPrefix, "bin");
        const npmPath = NodePath.join(npmBin, "npm");
        const npmEntry = NodePath.join(
          npmPrefix,
          "lib",
          "node_modules",
          "@openai",
          "codex",
          "bin",
          "codex.js",
        );
        for (const file of [brewPath, misePath, npmPath, npmEntry]) {
          yield* fs.makeDirectory(NodePath.dirname(file), { recursive: true });
          yield* fs.writeFileString(file, "#!/bin/sh\n");
          yield* fs.chmod(file, 0o755);
        }
        yield* fs.makeDirectory(shimDir, { recursive: true });
        yield* fs.makeDirectory(npmBin, { recursive: true });
        yield* fs.symlink(misePath, NodePath.join(shimDir, fixture.commandName));
        yield* fs.symlink(npmEntry, NodePath.join(npmBin, fixture.commandName));
        const lookupPath = [
          ...(fixture.nodeFirst ? [npmBin, shimDir] : [shimDir, npmBin]),
          NodePath.dirname(brewPath),
        ].join(NodePath.delimiter);
        const probes: Array<ReadonlyArray<string>> = [];
        const metadataSpawner = ChildProcessSpawner.make((command) => {
          const isNpmOutdated =
            ChildProcess.isStandardCommand(command) &&
            command.command === npmPath &&
            command.args[0] === "outdated";
          if (
            !ChildProcess.isStandardCommand(command) ||
            (command.command !== brewPath && !isNpmOutdated)
          ) {
            return Effect.die("Provider resolution must not execute a provider or updater");
          }
          if (!isNpmOutdated) probes.push(command.args.map(String));
          const stdout = isNpmOutdated
            ? JSON.stringify({ "@openai/codex": { latest: "0.153.4" } })
            : command.args[0] === "--prefix"
              ? brewPrefix
              : JSON.stringify({ formulae: [{ versions: { stable: "2026.9.1" } }] });
          return Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(1),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.encodeText(Stream.make(stdout)),
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            }),
          );
        });
        const instance = yield* CodexDriver.create({
          instanceId: ProviderInstanceId.make("codex-mise-shim"),
          displayName: "Codex shim test",
          enabled: false,
          environment: [{ name: "PATH", value: lookupPath, sensitive: false }],
          config: {
            ...CodexDriver.defaultConfig(),
            binaryPath: fixture.commandName,
            homePath: NodePath.join(tempDir, "codex-home"),
          },
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, metadataSpawner));
        const capabilities = yield* instance.snapshot
          .resolveMaintenance()
          .pipe(Effect.provideService(HostProcess.Environment, { PATH: "" }));
        const latestVersion = yield* resolveLatestProviderVersion(capabilities).pipe(
          Effect.provideServiceEffect(
            ProviderLatestVersions.ProviderLatestVersions,
            ProviderLatestVersions.make([["@openai/codex", "0.153.4"]]),
          ),
        );
        expect(probes).toEqual([]);
        expect(latestVersion).toBe("0.153.4");
        expect(
          createProviderVersionAdvisory({
            driver: CodexDriver.driverKind,
            currentVersion: fixture.version,
            latestVersion,
            maintenanceCapabilities: capabilities,
          }),
        ).toMatchObject({
          status: fixture.version === "0.153.4" ? "current" : "behind_latest",
          currentVersion: fixture.version,
          latestVersion: "0.153.4",
          canUpdate: fixture.nodeFirst,
        });
        if (fixture.nodeFirst) {
          expect(capabilities.update).toMatchObject({
            executable: "npm",
            args: expect.arrayContaining([
              "--prefix",
              yield* fs.realPath(npmPrefix),
              "@openai/codex@latest",
            ]),
          });
        } else {
          expect(capabilities.update).toBeNull();
        }
      }),
    { skip: windowsHost },
  );

  it.effect("reprobes for auth.json and config.toml changes within the same Codex home", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const parent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-codex-auth-watch-" });
      const codexHome = NodePath.join(parent, "home");
      yield* fs.makeDirectory(codexHome, { mode: 0o700 });
      yield* Effect.acquireRelease(
        Effect.sync(() => parentWatches.set(parent, undefined)),
        () => Effect.sync(() => parentWatches.delete(parent)),
      );
      const watchedPath = yield* Deferred.make<string>();
      const homeEvents = yield* Queue.unbounded<FileSystem.WatchEvent>();
      const probes = yield* Queue.unbounded<void>();
      let homeWatches = 0;
      yield* CodexDriver.create({
        instanceId: ProviderInstanceId.make("codex-auth-watch"),
        displayName: "Codex auth watch",
        enabled: true,
        environment: [],
        config: { ...CodexDriver.defaultConfig(), homePath: codexHome },
      }).pipe(
        // OS watchers can miss events written right after they start, so the test supplies them.
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          watch: (path, options) =>
            Stream.unwrap(
              Effect.sync(() => {
                homeWatches += 1;
                options?.onReady?.();
              }).pipe(
                Effect.andThen(Deferred.succeed(watchedPath, path)),
                Effect.as(Stream.fromQueue(homeEvents)),
              ),
            ),
        }),
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make((command) =>
            (ChildProcess.isStandardCommand(command) && command.args.includes("app-server")
              ? Queue.offer(probes, undefined)
              : Effect.void
            ).pipe(
              Effect.andThen(
                PlatformError.badArgument({
                  module: "ChildProcessSpawner",
                  method: "spawn",
                  description: "The fixture has no Codex executable",
                }),
              ),
            ),
          ),
        ),
      );
      expect(yield* Deferred.await(watchedPath)).toBe(codexHome);
      yield* Queue.take(probes);
      const notifyParent = parentWatches.get(parent);
      if (!notifyParent) return yield* Effect.die("Expected the Codex home's parent to be watched");

      yield* fs.writeFileString(NodePath.join(codexHome, "models_cache.json"), "{}");
      yield* fromTimer(Effect.sync(() => notifyParent("change", "home")));
      yield* TestClock.adjust("2 seconds");
      expect([homeWatches, yield* Queue.size(probes)]).toEqual([1, 0]);

      yield* fs.chmod(codexHome, 0o700);
      yield* fromTimer(Effect.sync(() => notifyParent("rename", "home")));
      yield* TestClock.adjust("2 seconds");
      expect([homeWatches, yield* Queue.size(probes)]).toEqual([1, 0]);

      yield* fromTimer(Queue.offer(homeEvents, { _tag: "Update", path: "auth.json" }));
      yield* TestClock.adjust("251 millis");
      yield* Queue.take(probes);

      yield* fromTimer(Queue.offer(homeEvents, { _tag: "Update", path: "config.toml" }));
      yield* TestClock.adjust("251 millis");
      yield* Queue.take(probes);
    }),
  );

  it.effect.each(["parent event", "interval fallback"] as const)(
    "publishes CLI sign-in after a missing Codex home is created and watched via %s",
    (trigger) =>
      Effect.gen(function* () {
        const { fs, parent, codexHome, signIn, homeChecks, watchAttempts, authChanges, instance } =
          yield* makeCodexWatchFixture(false);
        expect(yield* Queue.take(watchAttempts)).toBeNull();
        expect(yield* Queue.take(authChanges)).toBe("unauthenticated");
        expect(yield* Queue.take(homeChecks)).toBe(false);

        yield* fs.makeDirectory(codexHome);
        yield* signIn;
        if (trigger === "parent event") {
          const notifyParent = parentWatches.get(parent);
          if (!notifyParent)
            return yield* Effect.die("Expected the Codex home's parent to be watched");
          notifyParent("rename", "home");
        } else {
          yield* TestClock.adjust("1 second");
        }
        const watch = yield* Queue.take(watchAttempts);
        expect(watch).not.toBeNull();
        if (watch === null)
          return yield* Effect.die("Expected the newly created home to be watched");

        // The CLI wrote auth.json before the watcher could report any child events.
        yield* TestClock.adjust("250 millis");
        expect((yield* instance.snapshot.getSnapshot).auth.status).toBe("unauthenticated");
        yield* fromTimer(Deferred.succeed(watch.ready, undefined));
        yield* TestClock.adjust("251 millis");
        expect(yield* Queue.take(authChanges)).toBe("authenticated");
      }),
  );

  it.effect("publishes sign-out after home replacement and sign-in from the new watch", () =>
    Effect.gen(function* () {
      const { fs, parent, codexHome, signIn, watchAttempts, authChanges, instance } =
        yield* makeCodexWatchFixture(true);
      const original = yield* Queue.take(watchAttempts);
      if (original === null) return yield* Effect.die("Expected the original home to be watched");
      yield* Deferred.succeed(original.ready, undefined);
      expect(yield* Queue.take(authChanges)).toBe("authenticated");

      yield* fs.rename(codexHome, NodePath.join(parent, "previous"));
      yield* fs.makeDirectory(codexHome);
      const notifyParent = parentWatches.get(parent);
      if (!notifyParent) return yield* Effect.die("Expected the Codex home's parent to be watched");
      notifyParent("rename", "home");
      const replacement = yield* Queue.take(watchAttempts);
      if (replacement === null)
        return yield* Effect.die("Expected the replacement home to be watched");

      // The old watch follows the moved directory and sees no change to auth.json.
      expect((yield* instance.snapshot.getSnapshot).auth.status).toBe("authenticated");
      yield* fromTimer(Deferred.succeed(replacement.ready, undefined));
      yield* TestClock.adjust("251 millis");
      expect(yield* Queue.take(authChanges)).toBe("unauthenticated");

      yield* signIn;
      yield* fromTimer(Queue.offer(replacement.events, { _tag: "Create", path: "auth.json" }));
      yield* TestClock.adjust("251 millis");
      expect(yield* Queue.take(authChanges)).toBe("authenticated");
    }),
  );

  it.effect(
    "orders live credits across sessions, invalidates failed probes, and binds delivery to the launch account",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const codexHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-codex-auth-retain-" });
        const authPath = NodePath.join(codexHome, "auth.json");
        const cachePath = NodePath.join(codexHome, "models_cache.json");
        yield* TestClock.setTime(Date.parse("2026-11-29T14:00:00.000Z"));
        yield* fs.writeFileString(authPath, '{"tokens":{"account_id":"acct-1"}}');
        yield* fs.writeFileString(cachePath, '{"fetched_at":"2026-11-29T13:00:00.000Z"}');

        let shouldFailProbe = false;
        let shouldFailRateLimits = false;
        const initialProbeEntered = yield* Deferred.make<void>();
        const resumeInitialProbe = yield* Deferred.make<void>();
        let pauseInitialProbe = true;
        const switchingSessionEntered = yield* Deferred.make<void>();
        const resumeSwitchingSession = yield* Deferred.make<void>();
        const recheckingAccount = yield* Deferred.make<Fiber.Fiber<unknown, unknown>>();
        let observeAccountRecheck = false;
        let appServerSpawns = 0;
        let cacheStampSeq = 0;
        const outputs: Queue.Queue<Uint8Array, Cause.Done>[] = [];
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            if (!ChildProcess.isStandardCommand(command) || !command.args.includes("app-server")) {
              return yield* PlatformError.badArgument({
                module: "ChildProcessSpawner",
                method: "spawn",
                description: "version probe unavailable",
              });
            }
            appServerSpawns += 1;
            const output = yield* Queue.unbounded<Uint8Array, Cause.Done>();
            outputs.push(output);
            const isAccountB = (yield* fs.readFileString(authPath)).includes("acct-2");
            const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
            const exitWith = (code: number) =>
              Deferred.succeed(exited, ChildProcessSpawner.ExitCode(code)).pipe(
                Effect.andThen(Queue.end(output)),
                Effect.asVoid,
              );
            if (shouldFailProbe) {
              yield* exitWith(1);
            }
            const respond = (id: unknown, result: unknown) =>
              Queue.offer(
                output,
                new TextEncoder().encode(`${encodeJsonRpcFrame({ id, result })}\n`),
              );
            return ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(902_000_000),
              exitCode: Deferred.await(exited),
              isRunning: Effect.map(Deferred.isDone(exited), (done) => !done),
              kill: () => exitWith(0),
              unref: Effect.succeed(Effect.void),
              stdin: Sink.forEach((chunk: string | Uint8Array) =>
                Effect.forEach(
                  (typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk))
                    .split("\n")
                    .filter(Boolean),
                  (line) => {
                    const frame = decodeJsonRpcFrame(line);
                    if (frame.id === undefined) return Effect.void;
                    switch (frame.method) {
                      case "initialize": {
                        cacheStampSeq += 1;
                        return DateTime.now.pipe(
                          Effect.flatMap((now) =>
                            fs.writeFileString(
                              cachePath,
                              JSON.stringify({
                                fetched_at: DateTime.formatIso(
                                  DateTime.add(now, { milliseconds: cacheStampSeq }),
                                ),
                              }),
                            ),
                          ),
                          Effect.ignore,
                          Effect.andThen(
                            respond(frame.id, {
                              codexHome,
                              platformFamily: "windows",
                              platformOs: "windows",
                              userAgent: "codex/0.171.0",
                            }),
                          ),
                        );
                      }
                      case "account/read": {
                        const response = respond(frame.id, {
                          account: { type: "chatgpt", email: "alice@example.com", planType: "pro" },
                          requiresOpenaiAuth: true,
                        });
                        if (!pauseInitialProbe) return response;
                        pauseInitialProbe = false;
                        return Deferred.succeed(initialProbeEntered, undefined).pipe(
                          Effect.andThen(Deferred.await(resumeInitialProbe)),
                          Effect.andThen(response),
                        );
                      }
                      case "skills/list":
                        return respond(frame.id, { data: [] });
                      case "config/read":
                        return respond(frame.id, { config: {}, origins: {} });
                      case "account/rateLimits/read":
                        if (shouldFailRateLimits) {
                          return Queue.offer(
                            output,
                            new TextEncoder().encode(
                              `${encodeJsonRpcFrame({
                                id: frame.id,
                                error: { code: -32603, message: "usage service unavailable" },
                              })}\n`,
                            ),
                          );
                        }
                        return respond(frame.id, {
                          accountId: isAccountB ? "ws-2" : "ws-1",
                          rateLimits: {
                            limitId: "codex",
                            planType: "pro",
                            primary: null,
                            secondary: { usedPercent: 100 },
                            credits: {
                              hasCredits: true,
                              unlimited: false,
                              balance: isAccountB ? "75" : "44281",
                            },
                          },
                          rateLimitsByLimitId: null,
                          rateLimitResetCredits: null,
                        });
                      case "model/list":
                        return respond(frame.id, {
                          data: [
                            {
                              id: "gpt-6.2-sol",
                              model: "gpt-6.2-sol",
                              displayName: "GPT-6.2-Sol",
                              description: "Sol",
                              hidden: false,
                              isDefault: true,
                              defaultReasoningEffort: "medium",
                              supportedReasoningEfforts: [],
                              additionalSpeedTiers: [],
                              serviceTiers: [],
                            },
                          ],
                          nextCursor: null,
                        });
                      default:
                        return respond(frame.id, {});
                    }
                  },
                  { discard: true },
                ),
              ),
              stdout: Stream.fromQueue(output),
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            });
          }),
        );

        const homeEvents = yield* Queue.unbounded<FileSystem.WatchEvent>();
        const handled = yield* Queue.unbounded<void>();
        const factoryContext = yield* Layer.build(CodexAdapterV2.layerAppServerClientFactory).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        const factory = yield* Effect.service(CodexAdapterV2.CodexAppServerClientFactory).pipe(
          Effect.provide(factoryContext),
        );
        const host = yield* ProviderHost.ProviderHost;
        let backgroundChecks = 0;
        const instance = yield* CodexDriver.create({
          instanceId: ProviderInstanceId.make("codex-auth-retain"),
          displayName: "Codex auth retain",
          enabled: true,
          environment: [],
          config: { ...CodexDriver.defaultConfig(), homePath: codexHome },
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            watch: () => Stream.fromQueue(homeEvents),
          }),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(CodexAdapterV2.CodexAppServerClientFactory, {
            open: (input) =>
              (input.threadId === "codex-account-b"
                ? Deferred.succeed(switchingSessionEntered, undefined).pipe(
                    Effect.andThen(Deferred.await(resumeSwitchingSession)),
                  )
                : Effect.void
              ).pipe(
                Effect.andThen(factory.open(input)),
                Effect.map((client) => ({
                  ...client,
                  request: (method, payload) =>
                    (observeAccountRecheck && method === "account/read"
                      ? Effect.fiber.pipe(
                          Effect.tap((fiber) => Deferred.succeed(recheckingAccount, fiber)),
                        )
                      : Effect.void
                    ).pipe(Effect.andThen(client.request(method, payload))),
                  handleServerNotification: (method, handler) =>
                    client.handleServerNotification(method, (payload) =>
                      method === "account/rateLimits/updated"
                        ? handler(payload).pipe(Effect.tap(() => Queue.offer(handled, undefined)))
                        : handler(payload),
                    ),
                })),
              ),
          }),
          Effect.provideService(ProviderHost.ProviderHost, {
            ...host,
            awaitServerReady: Effect.never,
            shouldRunBackgroundWork: () =>
              Effect.sync(() => {
                backgroundChecks += 1;
                return true;
              }),
          }),
        );

        const openSession = (name: string) =>
          instance.orchestrationAdapter
            .openSession({
              threadId: ThreadId.make(name),
              providerSessionId: ProviderSessionId.make(name),
              modelSelection: { instanceId: instance.instanceId, model: "gpt-6.2-sol" },
              runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
                runtimeMode: "full-access",
                interactionMode: "default",
                cwd: codexHome,
              }),
            })
            .pipe(Effect.map(() => outputs.at(-1)!));
        const initialRefresh = yield* instance.snapshot.refresh.pipe(Effect.forkScoped);
        yield* Deferred.await(initialProbeEntered);
        const oldSession = yield* openSession("codex-account-a-earlier");
        yield* Deferred.succeed(resumeInitialProbe, undefined);
        const initial = yield* Fiber.join(initialRefresh);
        expect(initial.status).toBe("ready");
        expect(initial.models.map((model) => model.slug)).toContain("gpt-6.2-sol");
        expect(initial.usageLimits?.unavailable?.reason).not.toBe("probeFailed");
        expect(initial.usageLimits?.credits?.balance).toBe("44281");
        expect(initial.auth.workspaceId).toBe("ws-1");
        const secondOldSession = yield* openSession("codex-account-a-later");
        const sendBalance = (output: Queue.Queue<Uint8Array, Cause.Done>, balance: string | null) =>
          Queue.offer(
            output,
            new TextEncoder().encode(
              `${encodeJsonRpcFrame({
                method: "account/rateLimits/updated",
                params: {
                  rateLimits: {
                    credits: { hasCredits: balance !== null, unlimited: false, balance },
                  },
                },
              })}\n`,
            ),
          );
        const notifyBalance = (
          output: Queue.Queue<Uint8Array, Cause.Done>,
          balance: string | null,
        ) => sendBalance(output, balance).pipe(Effect.andThen(Queue.take(handled)));
        yield* TestClock.setTime(Date.parse("2026-11-29T14:00:10.000Z"));
        yield* notifyBalance(oldSession, "44280");
        const afterSpend = yield* instance.snapshot.getSnapshot;
        expect(afterSpend.usageLimits?.credits?.balance).toBe("44280");
        expect(afterSpend.usageLimits?.windows).toEqual(initial.usageLimits?.windows);

        yield* fs.writeFileString(NodePath.join(codexHome, "config.toml"), "# same account\n");
        yield* TestClock.setTime(Date.parse("2026-11-29T14:00:11.000Z"));
        expect((yield* instance.snapshot.refresh).auth.workspaceId).toBe("ws-1");
        yield* TestClock.setTime(Date.parse("2026-11-29T14:00:12.000Z"));
        yield* notifyBalance(oldSession, "44279");
        expect((yield* instance.snapshot.getSnapshot).usageLimits?.credits?.balance).toBe("44279");

        yield* fs.writeFileString(authPath, '{\n  "tokens": { "account_id": "acct-1" }\n}\n');
        yield* TestClock.setTime(Date.parse("2026-11-29T14:00:13.000Z"));
        expect((yield* instance.snapshot.refresh).auth.workspaceId).toBe("ws-1");
        yield* TestClock.setTime(Date.parse("2026-11-29T14:00:14.000Z"));
        yield* notifyBalance(oldSession, "44278");
        expect((yield* instance.snapshot.getSnapshot).usageLimits?.credits?.balance).toBe("44278");
        yield* fs.writeFileString(
          authPath,
          JSON.stringify({
            tokens: { account_id: "acct-1", access_token: "rotated-test-token" },
            last_refresh: "2026-11-29T14:00:15.000Z",
          }),
        );
        yield* TestClock.setTime(Date.parse("2026-11-29T14:00:15.000Z"));
        expect((yield* instance.snapshot.refresh).auth.workspaceId).toBe("ws-1");
        observeAccountRecheck = true;
        yield* Queue.offer(
          oldSession,
          new TextEncoder().encode(
            `${encodeJsonRpcFrame({
              method: "account/updated",
              params: { authMode: "chatgpt", planType: "pro" },
            })}\n`,
          ),
        );
        yield* Fiber.await(yield* Deferred.await(recheckingAccount));
        observeAccountRecheck = false;
        yield* TestClock.setTime(Date.parse("2026-11-29T14:00:16.000Z"));
        yield* notifyBalance(oldSession, "44277");
        expect((yield* instance.snapshot.getSnapshot).usageLimits?.credits?.balance).toBe("44277");

        shouldFailRateLimits = true;
        const unverifiedSession = yield* openSession("codex-account-unverified");
        shouldFailRateLimits = false;
        yield* notifyBalance(unverifiedSession, "44276");
        expect((yield* instance.snapshot.getSnapshot).usageLimits?.credits?.balance).toBe("44277");

        const clearedAt = "2026-11-29T14:00:30.000Z";
        yield* TestClock.setTime(Date.parse(clearedAt));
        yield* notifyBalance(secondOldSession, null);
        const cleared = (yield* instance.snapshot.getSnapshot).usageLimits;
        expect(cleared?.credits).toEqual({
          hasCredits: false,
          unlimited: false,
          checkedAt: clearedAt,
        });
        yield* TestClock.setTime(Date.parse("2026-11-29T14:00:20.000Z"));
        yield* notifyBalance(oldSession, "44279");
        expect((yield* instance.snapshot.getSnapshot).usageLimits).toBe(cleared);

        yield* TestClock.setTime(Date.parse("2026-11-29T14:00:35.000Z"));
        yield* notifyBalance(oldSession, "44280");
        expect((yield* instance.snapshot.getSnapshot).usageLimits?.credits?.balance).toBe("44280");
        const failedAt = "2026-11-29T14:00:40.000Z";
        yield* TestClock.setTime(Date.parse(failedAt));
        shouldFailRateLimits = true;
        const failedUsage = yield* instance.snapshot.refresh;
        shouldFailRateLimits = false;
        expect(failedUsage.auth).toMatchObject({ status: "authenticated", workspaceId: "ws-1" });
        expect(failedUsage.usageLimits?.windows).toEqual(initial.usageLimits?.windows);
        expect(failedUsage.usageLimits?.creditsUnavailableAt).toBe(failedAt);
        expect(failedUsage.usageLimits?.credits).toBeUndefined();
        const olderAlias = { ...initial, instanceId: ProviderInstanceId.make("codex-older-alias") };
        for (const providers of [
          [olderAlias, failedUsage],
          [failedUsage, olderAlias],
        ]) {
          const account = collectProviderUsageLimits(
            failedUsage.instanceId,
            providers,
            [],
            Date.parse(failedAt),
          );
          expect(account?.accounts).toHaveLength(1);
          expect(account?.accounts[0]?.limits.credits).toBeUndefined();
          const pooled = collectLimitAccounts(
            new Map([
              [
                EnvironmentId.make("codex-test"),
                {
                  entry: { target: { label: "Test" } },
                  serverConfig: { providers },
                },
              ],
            ]),
          );
          expect(pooled).toHaveLength(1);
          expect(pooled[0]?.limits.credits).toBeUndefined();
          expect(collectCodexCreditAccounts(providers, failedUsage.instanceId)).toEqual([]);
        }

        const openingB = yield* openSession("codex-account-b").pipe(Effect.forkScoped);
        yield* Deferred.await(switchingSessionEntered);
        yield* fs.writeFileString(authPath, '{"tokens":{"account_id":"acct-2"}}');
        yield* Deferred.succeed(resumeSwitchingSession, undefined);
        const newSession = yield* Fiber.join(openingB);
        expect((yield* instance.snapshot.getSnapshot).auth.workspaceId).toBe("ws-1");
        yield* notifyBalance(newSession, "74");
        expect((yield* instance.snapshot.getSnapshot).usageLimits?.credits).toBeUndefined();
        yield* TestClock.setTime(Date.parse("2026-11-29T14:03:00.000Z"));
        const switched = yield* instance.snapshot.refresh;
        expect(switched.auth.workspaceId).toBe("ws-2");
        expect(switched.usageLimits?.credits).toMatchObject({
          balance: "75",
          checkedAt: "2026-11-29T14:03:00.000Z",
        });
        yield* TestClock.setTime(Date.parse("2026-11-29T14:04:00.000Z"));
        yield* notifyBalance(oldSession, "44279");
        expect((yield* instance.snapshot.getSnapshot).usageLimits?.credits?.balance).toBe("75");
        yield* TestClock.setTime(Date.parse("2026-11-29T14:02:00.000Z"));
        yield* notifyBalance(secondOldSession, "44279");
        expect((yield* instance.snapshot.getSnapshot).usageLimits?.credits?.balance).toBe("75");
        yield* TestClock.setTime(Date.parse("2026-11-29T14:05:00.000Z"));
        yield* notifyBalance(newSession, "74");
        expect((yield* instance.snapshot.getSnapshot).usageLimits?.credits?.balance).toBe("74");

        yield* fs.writeFileString(authPath, '{"tokens":{"account_id":"acct-1"}}');
        yield* TestClock.setTime(Date.parse("2026-11-29T14:06:00.000Z"));
        const restored = yield* instance.snapshot.refresh;
        expect(restored.auth.workspaceId).toBe("ws-1");
        expect(restored.usageLimits?.credits?.balance).toBe("44281");
        yield* TestClock.setTime(Date.parse("2026-11-29T14:07:00.000Z"));
        yield* notifyBalance(newSession, "73");
        expect((yield* instance.snapshot.getSnapshot).usageLimits?.credits?.balance).toBe("44281");
        const initialSpawns = appServerSpawns;
        expect(initialSpawns).toBeGreaterThan(0);
        yield* TestClock.adjust(DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL);
        yield* TestClock.adjust(DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL);
        expect(backgroundChecks).toBe(0);
        expect(appServerSpawns).toBe(initialSpawns);
        const keyBefore = yield* instance.resolveModelRetentionKey!;

        // Transient failure with auth.json unchanged -> keeps gpt-6.2-sol while reporting error.
        shouldFailProbe = true;
        const transientFailure = yield* instance.snapshot.refresh;
        expect(transientFailure.status).toBe("error");
        expect(transientFailure.models.map((model) => model.slug)).toContain("gpt-6.2-sol");
        expect(transientFailure.usageLimits?.credits).toBeUndefined();
        expect(yield* instance.resolveModelRetentionKey!).toBe(keyBefore);

        // Rewrite auth.json (new credentials) and trigger failed probe -> must drop old models and change retention key.
        yield* fs.writeFileString(authPath, '{"tokens":{"account_id":"acct-3"}}');
        const keyAfter = yield* instance.resolveModelRetentionKey!;
        expect(keyAfter).not.toBe(keyBefore);
        const afterAuthChangeFailure = yield* instance.snapshot.refresh;
        expect(afterAuthChangeFailure.status).toBe("error");
        expect(afterAuthChangeFailure.models).toEqual([]);
        expect(afterAuthChangeFailure.usageLimits?.credits).toBeUndefined();
      }),
  );

  it.effect(
    "discards and retries a mid-probe credential switch (A -> B) and invalidates retention when config.toml endpoint changes",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const codexHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-codex-midprobe-" });
        const authPath = NodePath.join(codexHome, "auth.json");
        const configPath = NodePath.join(codexHome, "config.toml");
        const cachePath = NodePath.join(codexHome, "models_cache.json");
        yield* TestClock.setTime(Date.parse("2026-11-29T14:00:00.000Z"));
        yield* fs.writeFileString(authPath, '{"tokens":{"account_id":"acct-A"}}');
        yield* fs.writeFileString(
          configPath,
          'openai_base_url = "https://gateway-a.example.com/v1"\n',
        );
        yield* fs.writeFileString(cachePath, '{"fetched_at":"2026-11-29T13:00:00.000Z"}');

        let phase: "switch-mid-probe" | "fail-after-config-change" = "switch-mid-probe";
        let probeAttempt = 0;
        let cacheStampSeq = 0;
        let switchedToB = false;

        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            if (!ChildProcess.isStandardCommand(command) || !command.args.includes("app-server")) {
              return yield* PlatformError.badArgument({
                module: "ChildProcessSpawner",
                method: "spawn",
                description: "version probe unavailable",
              });
            }
            probeAttempt += 1;
            const currentAttempt = probeAttempt;
            const output = yield* Queue.unbounded<Uint8Array, Cause.Done>();
            const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
            const exitWith = (code: number) =>
              Deferred.succeed(exited, ChildProcessSpawner.ExitCode(code)).pipe(
                Effect.andThen(Queue.end(output)),
                Effect.asVoid,
              );
            if (phase === "fail-after-config-change") {
              yield* exitWith(1);
            }
            // Capture which credential was active when this probe started.
            const startedAsB = switchedToB;
            const respond = (id: unknown, result: unknown) =>
              Queue.offer(
                output,
                new TextEncoder().encode(`${encodeJsonRpcFrame({ id, result })}\n`),
              );
            return ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(903_000_000 + currentAttempt),
              exitCode: Deferred.await(exited),
              isRunning: Effect.map(Deferred.isDone(exited), (done) => !done),
              kill: () => exitWith(0),
              unref: Effect.succeed(Effect.void),
              stdin: Sink.forEach((chunk: string | Uint8Array) =>
                Effect.forEach(
                  (typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk))
                    .split("\n")
                    .filter(Boolean),
                  (line) => {
                    const frame = decodeJsonRpcFrame(line);
                    if (frame.id === undefined) return Effect.void;
                    switch (frame.method) {
                      case "initialize": {
                        cacheStampSeq += 1;
                        const maybeFlipAuth =
                          !startedAsB && !switchedToB
                            ? fs
                                .writeFileString(authPath, '{"tokens":{"account_id":"acct-B"}}')
                                .pipe(
                                  Effect.tap(() => Effect.sync(() => (switchedToB = true))),
                                  Effect.ignore,
                                )
                            : Effect.void;
                        return maybeFlipAuth.pipe(
                          Effect.andThen(
                            fs
                              .writeFileString(
                                cachePath,
                                `{"fetched_at":"2026-11-29T14:00:0${cacheStampSeq}.500Z"}`,
                              )
                              .pipe(Effect.ignore),
                          ),
                          Effect.andThen(
                            respond(frame.id, {
                              codexHome,
                              platformFamily: "windows",
                              platformOs: "windows",
                              userAgent: "codex/0.171.0",
                            }),
                          ),
                        );
                      }
                      case "account/read":
                        return respond(frame.id, {
                          account: {
                            type: "chatgpt",
                            email: startedAsB ? "b@example.com" : "a@example.com",
                            planType: "pro",
                          },
                          requiresOpenaiAuth: true,
                        });
                      case "skills/list":
                        return respond(frame.id, { data: [] });
                      case "config/read":
                        return respond(frame.id, {
                          config: { openai_base_url: "https://gateway-a.example.com/v1" },
                          origins: {},
                        });
                      case "model/list":
                        return respond(frame.id, {
                          data: [
                            {
                              id: startedAsB ? "model-from-b" : "model-from-a",
                              model: startedAsB ? "model-from-b" : "model-from-a",
                              displayName: startedAsB ? "Model B" : "Model A",
                              description: "Test",
                              hidden: false,
                              isDefault: true,
                              defaultReasoningEffort: "medium",
                              supportedReasoningEfforts: [],
                              additionalSpeedTiers: [],
                              serviceTiers: [],
                            },
                          ],
                          nextCursor: null,
                        });
                      default:
                        return respond(frame.id, {});
                    }
                  },
                  { discard: true },
                ),
              ),
              stdout: Stream.fromQueue(output),
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            });
          }),
        );

        const homeEvents = yield* Queue.unbounded<FileSystem.WatchEvent>();
        const instance = yield* CodexDriver.create({
          instanceId: ProviderInstanceId.make("codex-midprobe"),
          displayName: "Codex midprobe",
          enabled: true,
          environment: [],
          config: { ...CodexDriver.defaultConfig(), homePath: codexHome },
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            watch: () => Stream.fromQueue(homeEvents),
          }),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );

        // Probe #1 starts on A, auth.json switches to B mid-probe -> Driver discards A and retries on B!
        const result = yield* instance.snapshot.refresh;
        expect(result.status).toBe("ready");
        expect(result.auth.email).toBe("b@example.com");
        expect(result.models.map((model) => model.slug)).toEqual(["model-from-b"]);
        const keyForBGatewayA = yield* instance.resolveModelRetentionKey!;
        expect(readSnapshotRetentionKey(result)).toBe(keyForBGatewayA);

        // Now switch ONLY config.toml custom endpoint (auth.json unchanged!) and fail the next probe.
        yield* fs.writeFileString(
          configPath,
          'openai_base_url = "https://gateway-b.example.com/v1"\n',
        );
        const keyForBGatewayB = yield* instance.resolveModelRetentionKey!;
        expect(keyForBGatewayB).not.toBe(keyForBGatewayA);
        phase = "fail-after-config-change";
        const afterGatewaySwitch = yield* instance.snapshot.refresh;
        expect(afterGatewaySwitch.status).toBe("error");
        expect(afterGatewaySwitch.models).toEqual([]);
      }),
  );
});
