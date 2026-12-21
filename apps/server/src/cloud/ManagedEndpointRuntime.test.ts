import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { HttpClient, HttpClientResponse } from "effect/http";
import type { RelayManagedEndpointRuntimeConfig } from "@t3tools/contracts/relay";
import * as RelayClient from "@t3tools/shared/relayClient";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ManagedEndpointRuntime from "./ManagedEndpointRuntime.ts";
import * as RelayClientLedger from "./RelayClientLedger.ts";

const layerRelayClientAvailable = Layer.succeed(
  RelayClient.RelayClient,
  RelayClient.RelayClient.of({
    resolve: Effect.succeed({
      status: "available",
      executablePath: "cloudflared",
      source: "path",
      version: RelayClient.CLOUDFLARED_VERSION,
    }),
    install: Effect.die("unused"),
    installWithProgress: () => Effect.die("unused"),
    pruneManagedVersions: Effect.void,
  }),
);

const unusedHttpClient = HttpClient.make(() => Effect.die("unused"));

const decodeLogEntry = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      level: Schema.String,
      message: Schema.Tuple([Schema.String, Schema.Unknown]),
    }),
  ),
);

const emptySecretStoreLayer = Layer.mock(ServerSecretStore.ServerSecretStore)({
  get: () => Effect.succeedNone,
  set: () => Effect.void,
  remove: () => Effect.void,
});

const runtimeDependencies = (
  spawner: ReturnType<typeof ChildProcessSpawner.make>,
  relayClientLayer = layerRelayClientAvailable,
  httpClient = unusedHttpClient,
  secretStoreLayer = emptySecretStoreLayer,
  serverSettingsLayer: Layer.Layer<ServerSettings.ServerSettingsService> = ServerSettings.layerTest().pipe(
    Layer.orDie,
  ),
) =>
  Layer.mergeAll(
    ManagedPolicy.layerTest(),
    serverSettingsLayer,
    Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Layer.succeed(HttpClient.HttpClient, httpClient),
    relayClientLayer,
    secretStoreLayer,
    RelayClientLedger.layerTest,
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-managed-endpoint-" }),
  ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const buildCloudManagedEndpointRuntime = (
  spawner: ReturnType<typeof ChildProcessSpawner.make>,
  relayClientLayer = layerRelayClientAvailable,
  httpClient = unusedHttpClient,
  secretStoreLayer = emptySecretStoreLayer,
  env: Record<string, string> = {},
  serverSettingsLayer?: Layer.Layer<ServerSettings.ServerSettingsService>,
) =>
  Effect.gen(function* () {
    const context = yield* Layer.build(
      ManagedEndpointRuntime.layer.pipe(
        Layer.provide(
          runtimeDependencies(
            spawner,
            relayClientLayer,
            httpClient,
            secretStoreLayer,
            serverSettingsLayer,
          ),
        ),
      ),
    );
    return yield* Effect.service(ManagedEndpointRuntime.CloudManagedEndpointRuntime).pipe(
      Effect.provide(context),
    );
  }).pipe(
    Effect.provideService(HostProcess.Environment, env),
    Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
  );

function makeHandle(input: {
  readonly pid: number;
  readonly onKill: () => void;
  readonly isRunning?: () => boolean;
  readonly exitCode?: Effect.Effect<ChildProcessSpawner.ExitCode>;
  readonly output?: Stream.Stream<Uint8Array>;
}) {
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(input.pid),
    exitCode: input.exitCode ?? Effect.never,
    isRunning: Effect.sync(() => input.isRunning?.() ?? true),
    kill: () =>
      Effect.sync(() => {
        input.onKill();
      }),
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.empty,
    stderr: Stream.empty,
    all: input.output ?? Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

describe("CloudManagedEndpointRuntime", () => {
  it.effect("serializes updates to persisted cloud link state", () =>
    Effect.gen(function* () {
      const firstEntered = yield* Deferred.make<void>();
      const releaseFirst = yield* Deferred.make<void>();
      const secondEntered = yield* Deferred.make<void>();
      const runtime = yield* buildCloudManagedEndpointRuntime(
        ChildProcessSpawner.make(() => Effect.die("unused")),
      );

      const first = yield* runtime
        .withLinkStateLock(
          Deferred.succeed(firstEntered, undefined).pipe(
            Effect.andThen(Deferred.await(releaseFirst)),
          ),
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(firstEntered);

      const second = yield* runtime
        .withLinkStateLock(Deferred.succeed(secondEntered, undefined))
        .pipe(Effect.forkChild);
      expect(yield* Deferred.isDone(secondEntered)).toBe(false);

      yield* Deferred.succeed(releaseFirst, undefined);
      yield* Fiber.join(first);
      yield* Fiber.join(second);
      expect(yield* Deferred.isDone(secondEntered)).toBe(true);
    }),
  );

  it("classifies Cloudflare connection and warning output", () => {
    expect(
      ManagedEndpointRuntime.classifyRelayClientOutput(
        "2026-06-17T02:00:00Z INF Registered tunnel connection connIndex=0",
      ),
    ).toBe("connected");
    expect(
      ManagedEndpointRuntime.classifyRelayClientOutput(
        "2026-06-17T02:00:00Z ERR Failed to serve tunnel connection",
      ),
    ).toBe("warning");
    expect(
      ManagedEndpointRuntime.classifyRelayClientOutput(
        "2026-06-17T02:00:00Z INF Starting metrics server",
      ),
    ).toBe("debug");
    expect(
      ManagedEndpointRuntime.classifyRelayClientOutput(
        "2026-06-17T02:00:00Z FTL Cannot determine default origin certificate path",
      ),
    ).toBe("warning");
    expect(
      ManagedEndpointRuntime.classifyRelayClientOutput("2026-06-17T02:00:00Z PNC runtime panic"),
    ).toBe("warning");
    for (const prefix of ["", "Request failed "]) {
      expect(
        ManagedEndpointRuntime.classifyRelayClientOutput(
          `2026-06-17T02:00:00Z ERR ${prefix}error="Incoming request ended abruptly: context canceled" connIndex=0`,
        ),
      ).toBe("debug");
    }
    for (const line of [
      '2026-06-17T02:00:00Z ERR error="Incoming request ended abruptly: context deadline exceeded" connIndex=0',
      '2026-06-17T02:00:00Z ERR Failed to serve tunnel connection error="context canceled"',
      '2026-06-17T02:00:00Z FTL error="Incoming request ended abruptly: context canceled"',
      '2026-06-17T02:00:00Z PNC error="Incoming request ended abruptly: context canceled"',
    ]) {
      expect(ManagedEndpointRuntime.classifyRelayClientOutput(line)).toBe("warning");
    }
  });

  it("classifies connection unregistration apart from registration and routine output", () => {
    expect(
      ManagedEndpointRuntime.classifyRelayClientOutput(
        "2026-10-06T00:00:00Z INF Unregistered tunnel connection connIndex=0 event=0 ip=198.41.200.23",
      ),
    ).toBe("unregistered");
    for (const level of ["ERR", "WRN", "FTL", "PNC"]) {
      expect(
        ManagedEndpointRuntime.classifyRelayClientOutput(
          `2026-10-06T00:00:00Z ${level} Unregistered tunnel connection connIndex=0`,
        ),
      ).toBe("warning");
    }
    for (const line of [
      "2026-10-06T00:00:00Z INF Initiating graceful shutdown due to signal terminated ...",
      "2026-10-06T00:00:00Z INF Starting metrics server on 127.0.0.1:20241/metrics",
      "2026-10-06T00:00:00Z DBG Unregistered tunnel connection connIndex=0",
    ]) {
      expect(ManagedEndpointRuntime.classifyRelayClientOutput(line)).toBe("debug");
    }
  });

  it("recognizes tunnel authorization failures without matching ordinary transport errors", () => {
    expect(
      ManagedEndpointRuntime.isRejectedRelayClientTunnelOutput(
        '2026-09-15T06:30:43Z ERR Register tunnel error from server side error="Failed to get tunnel" connIndex=0 event=0 ip=198.41.200.23',
      ),
    ).toBe(true);
    expect(
      ManagedEndpointRuntime.isRejectedRelayClientTunnelOutput(
        '2026-06-17T02:00:00Z ERR Register tunnel error from server side error="Unauthorized: Record for tunnel not found" connIndex=0',
      ),
    ).toBe(true);
    expect(
      ManagedEndpointRuntime.isRejectedRelayClientTunnelOutput(
        '2026-06-17T02:00:00Z ERR Register tunnel error from server side error="Unauthorized: Invalid tunnel secret" connIndex=0',
      ),
    ).toBe(true);
    expect(
      ManagedEndpointRuntime.isRejectedRelayClientTunnelOutput(
        '2026-10-06T12:00:00Z ERR Register tunnel error from server side error="Unauthorized: Tunnel not found" connIndex=0 event=0 ip=198.41.200.23',
      ),
    ).toBe(true);
    expect(
      ManagedEndpointRuntime.isRejectedRelayClientTunnelOutput(
        '2026-10-06T12:00:00Z ERR Register tunnel error from server side error="Tunnel not found" connIndex=0',
      ),
    ).toBe(true);
    expect(
      ManagedEndpointRuntime.isRejectedRelayClientTunnelOutput(
        '2026-06-17T02:00:00Z ERR Register tunnel error from server side error="connection timed out" connIndex=0',
      ),
    ).toBe(false);
    expect(
      ManagedEndpointRuntime.isRejectedRelayClientTunnelOutput(
        '2026-06-17T02:00:00Z ERR Failed to serve tunnel connection error="Unauthorized: Tunnel not found" connIndex=0',
      ),
    ).toBe(false);
  });

  it.effect("keeps recovery requests sent before the server starts consuming them", () =>
    Effect.gen(function* () {
      const runtime = yield* buildCloudManagedEndpointRuntime(
        ChildProcessSpawner.make(() => Effect.die("unused")),
      );
      const config = {
        providerKind: "cloudflare_tunnel" as const,
        connectorToken: "token",
        tunnelId: "tunnel-1",
      };

      yield* runtime.requestRecovery(config);

      expect(Option.getOrNull(yield* Stream.runHead(runtime.recoveryRequests))).toEqual(config);
    }),
  );

  it.effect("reads the public hostname and its origin from cloudflared's remote config", () =>
    Effect.gen(function* () {
      let ingress: unknown = [
        { hostname: "env.example.t3.codes", service: "http://127.0.0.1:3773" },
        { service: "http_status:404" },
      ];
      const httpClient = HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json(
              request.url.endsWith("/config")
                ? { config: ingress === undefined ? {} : { ingress } }
                : { readyConnections: 4 },
            ),
          ),
        ),
      );
      const output = yield* Queue.unbounded<Uint8Array>();
      const spawner = ChildProcessSpawner.make(() =>
        Effect.gen(function* () {
          const handle = makeHandle({
            pid: 702,
            onKill: () => {},
            output: Stream.fromQueue(output),
          });
          yield* Effect.addFinalizer(() => handle.kill().pipe(Effect.ignore));
          return handle;
        }),
      );
      const runtime = yield* buildCloudManagedEndpointRuntime(
        spawner,
        layerRelayClientAvailable,
        httpClient,
      );
      yield* runtime.applyConfig({
        providerKind: "cloudflare_tunnel",
        connectorToken: "connector-token",
        tunnelId: "tunnel-1",
      });
      yield* Queue.offer(
        output,
        new TextEncoder().encode(
          "2026-10-06T00:00:01Z INF Starting metrics server on 127.0.0.1:20241/metrics\n" +
            "2026-10-06T00:00:01Z INF Registered tunnel connection connIndex=0\n",
        ),
      );
      yield* Stream.runHead(runtime.tunnelConnected);

      expect(yield* runtime.inspectConnector).toMatchObject({
        readyConnections: 4,
        hostname: "env.example.t3.codes",
        origin: "http://127.0.0.1:3773",
      });
      // Before the edge pushes a config, the origin is unknown rather than wrong.
      for (const missing of [null, undefined]) {
        ingress = missing;
        expect(yield* runtime.inspectConnector).toMatchObject({ hostname: null, origin: null });
      }
    }),
  );

  it.effect("logs a connection unregistration at info with the connector token redacted", () => {
    const logs: Array<{ readonly level: string; readonly message: unknown }> = [];
    const unregistrationLogged = Deferred.makeUnsafe<void>();
    const logger = Logger.make(({ logLevel, message }) => {
      logs.push({ level: logLevel, message });
      if (Array.isArray(message) && message[0] === "Relay client tunnel connection unregistered") {
        Deferred.doneUnsafe(unregistrationLogged, Effect.void);
      }
    });

    return Effect.gen(function* () {
      const config = {
        providerKind: "cloudflare_tunnel" as const,
        connectorToken: "secret-connector-token",
        tunnelId: "tunnel-1",
      };
      const encoder = new TextEncoder();
      const output = yield* Queue.unbounded<Uint8Array>();
      const spawner = ChildProcessSpawner.make(() =>
        Effect.gen(function* () {
          const handle = makeHandle({
            pid: 701,
            onKill: () => {},
            output: Stream.fromQueue(output),
          });
          yield* Effect.addFinalizer(() => handle.kill().pipe(Effect.ignore));
          return handle;
        }),
      );
      const runtime = yield* buildCloudManagedEndpointRuntime(spawner);
      yield* runtime.applyConfig(config);
      yield* Queue.offer(
        output,
        encoder.encode(
          "2026-10-06T00:00:00Z INF Unregistered tunnel connection connIndex=0 token=secret-connector-token\n",
        ),
      );
      yield* Deferred.await(unregistrationLogged);

      // An unregistration is not a registration, so the registration timeout still recovers.
      yield* TestClock.adjust(Duration.minutes(3));
      expect(Option.getOrNull(yield* Stream.runHead(runtime.recoveryRequests))).toEqual(config);

      yield* Queue.offer(
        output,
        encoder.encode(
          "2026-10-06T00:00:01Z INF Starting metrics server on 127.0.0.1:20241/metrics\n" +
            "2026-10-06T00:00:01Z INF Registered tunnel connection connIndex=0\n",
        ),
      );
      yield* Stream.runHead(runtime.tunnelConnected);

      const relayLogs = logs.filter(
        ({ message }) =>
          Array.isArray(message) && String(message[0]).startsWith("Relay client tunnel"),
      );
      expect(relayLogs.map(({ level, message }) => [level, (message as unknown[])[0]])).toEqual([
        ["Info", "Relay client tunnel connection unregistered"],
        ["Info", "Relay client tunnel connection registered"],
      ]);
      expect((relayLogs[0]!.message as unknown[])[1]).toMatchObject({
        output:
          "2026-10-06T00:00:00Z INF Unregistered tunnel connection connIndex=0 token=<redacted>",
      });
      const logged = JSON.stringify(logs.map(({ message }) => message));
      expect(logged).not.toContain("secret-connector-token");
      expect(logged).not.toContain("Starting metrics server");
    }).pipe(
      Effect.provide(
        Layer.merge(
          Logger.layer([logger], { mergeWithExisting: false }),
          Layer.succeed(References.MinimumLogLevel, "Info"),
        ),
      ),
    );
  });

  const tunnelConfig = {
    providerKind: "cloudflare_tunnel" as const,
    connectorToken: "token",
    tunnelId: "tunnel-1",
  };
  const quicDialWarning =
    '2026-10-16T20:29:43Z ERR Failed to dial a quic connection error="failed to dial to edge with quic: timeout: no recent network activity" connIndex=1\n';
  const quicDatagramWarning =
    '2026-10-16T20:29:41Z ERR Connection terminated error="datagram manager error: timeout: no recent network activity" connIndex=1\n';

  const makeTransportSpawner = Effect.fnUntraced(function* (
    options: {
      transport?: string;
      failSpawn?: number;
      isRunning?: Effect.Effect<boolean>;
    } = {},
  ) {
    const spawned: Array<ChildProcess.StandardCommand> = [];
    const killed: Array<number> = [];
    const outputs: Array<Queue.Queue<Uint8Array>> = [];
    const exits: Array<Deferred.Deferred<ChildProcessSpawner.ExitCode>> = [];
    const started = yield* Queue.unbounded<number>();
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        if (!ChildProcess.isStandardCommand(command)) {
          return yield* Effect.die("Expected standard command.");
        }
        const index = spawned.length;
        spawned.push(command);
        if (index === options.failSpawn) {
          return yield* PlatformError.systemError({
            _tag: "NotFound",
            module: "ChildProcess",
            method: "spawn",
            description: "cloudflared temporarily unavailable",
          });
        }
        const output = yield* Queue.unbounded<Uint8Array>();
        const exit = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
        outputs[index] = output;
        exits[index] = exit;
        const handle = ChildProcessSpawner.makeHandle({
          ...makeHandle({
            pid: 800 + index,
            exitCode: Deferred.await(exit),
            output: Stream.fromQueue(output),
            onKill: () => {
              killed.push(800 + index);
              Deferred.doneUnsafe(exit, Exit.succeed(ChildProcessSpawner.ExitCode(143)));
            },
          }),
          isRunning: options.isRunning ?? Effect.succeed(true),
        });
        yield* Effect.addFinalizer(() => handle.kill().pipe(Effect.ignore));
        yield* Queue.offer(started, index);
        return handle;
      }),
    );
    const emit = (index: number, lines: string) =>
      Queue.offer(outputs[index]!, new TextEncoder().encode(lines));
    const observe = (
      runtime: ManagedEndpointRuntime.CloudManagedEndpointRuntime["Service"],
      index: number,
      lines = "",
    ) =>
      emit(
        index,
        lines + "2026-10-16T20:30:00Z INF Registered tunnel connection connIndex=0\n",
      ).pipe(Effect.andThen(Stream.runHead(runtime.tunnelConnected)));
    const env: Record<string, string> =
      options.transport === undefined ? {} : { TUNNEL_TRANSPORT_PROTOCOL: options.transport };
    return { spawner, env, spawned, killed, exits, started, emit, observe };
  });

  it.effect("restarts only the inspected connector and supervises its replacement", () =>
    Effect.gen(function* () {
      const fixture = yield* makeTransportSpawner();
      const runtime = yield* buildCloudManagedEndpointRuntime(fixture.spawner);
      expect(yield* runtime.restartConnector(800, Effect.succeed(true))).toBe(false);
      yield* runtime.applyConfig(tunnelConfig);
      yield* fixture.observe(runtime, 0);
      expect(yield* runtime.inspectConnector).toMatchObject({ pid: 800 });
      expect(yield* runtime.restartConnector(799, Effect.succeed(true))).toBe(false);
      // A newer check saw the tunnel recover while this one waited for the lock.
      expect(yield* runtime.restartConnector(800, Effect.succeed(false))).toBe(false);
      expect(fixture.killed).toEqual([]);
      expect(yield* runtime.restartConnector(800, Effect.succeed(true))).toBe(true);
      expect(yield* Queue.take(fixture.started)).toBe(0);
      expect(yield* Queue.take(fixture.started)).toBe(1);
      yield* fixture.observe(runtime, 1);
      expect(fixture.killed).toContain(800);
      expect(yield* runtime.restartConnector(800, Effect.succeed(true))).toBe(false);
      expect(yield* runtime.inspectConnector).toMatchObject({ pid: 801 });
    }),
  );

  it.effect("still owns a relay client when activation is interrupted while recording it", () =>
    Effect.gen(function* () {
      const fixture = yield* makeTransportSpawner();
      const recording = yield* Deferred.make<void>();
      const recorded = yield* Deferred.make<void>();
      const ledger = Layer.succeed(
        RelayClientLedger.RelayClientLedger,
        RelayClientLedger.RelayClientLedger.of({
          track: () =>
            Deferred.succeed(recording, undefined).pipe(
              Effect.andThen(Deferred.await(recorded)),
              Effect.as(Effect.void),
            ),
        }),
      );
      const context = yield* Layer.build(
        ManagedEndpointRuntime.layer.pipe(
          Layer.provide(Layer.merge(runtimeDependencies(fixture.spawner), ledger)),
        ),
      );
      const runtime = yield* Effect.service(
        ManagedEndpointRuntime.CloudManagedEndpointRuntime,
      ).pipe(Effect.provide(context));

      const activation = yield* Effect.forkChild(runtime.applyConfig(tunnelConfig));
      yield* Deferred.await(recording);
      const interrupting = yield* Effect.forkChild(Fiber.interrupt(activation), {
        startImmediately: true,
      });
      yield* Deferred.succeed(recorded, undefined);
      yield* Fiber.join(interrupting);

      // The handed-over connector is supervised: its exit starts a replacement.
      expect(yield* Queue.take(fixture.started)).toBe(0);
      yield* Deferred.succeed(fixture.exits[0]!, ChildProcessSpawner.ExitCode(1));
      expect(yield* Queue.take(fixture.started)).toBe(1);

      yield* runtime.applyConfig(null);
      expect(fixture.killed).toEqual([800, 801]);
    }).pipe(
      Effect.provideService(HostProcess.Environment, {}),
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))),
    ),
  );

  it.effect("preserves an explicit transport choice despite repeated QUIC stalls", () =>
    Effect.gen(function* () {
      const fixture = yield* makeTransportSpawner({ transport: "quic" });
      const runtime = yield* buildCloudManagedEndpointRuntime(
        fixture.spawner,
        layerRelayClientAvailable,
        unusedHttpClient,
        emptySecretStoreLayer,
        fixture.env,
      );
      yield* runtime.applyConfig(tunnelConfig);
      yield* fixture.observe(runtime, 0, quicDialWarning.repeat(30));
      yield* fixture.observe(runtime, 0, quicDatagramWarning.repeat(30));
      expect(fixture.spawned).toHaveLength(1);
      expect(fixture.killed).toEqual([]);
      expect(fixture.spawned[0]!.args).not.toContain("--protocol");
      expect(fixture.spawned[0]!.options.env?.TUNNEL_TRANSPORT_PROTOCOL).toBe("quic");
    }),
  );

  it.effect(
    "retains automatic HTTP/2 fallback across restarts until expiry and respects overrides",
    () =>
      Effect.gen(function* () {
        const context = yield* Layer.build(
          ServerSecretStore.layer.pipe(
            Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-transport-test-" })),
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        );
        const secretStoreLayer = Layer.succeed(
          ServerSecretStore.ServerSecretStore,
          context.pipe(Context.get(ServerSecretStore.ServerSecretStore)),
        );
        const fixture = yield* makeTransportSpawner();
        const start = (spawner = fixture.spawner, env = fixture.env) =>
          buildCloudManagedEndpointRuntime(
            spawner,
            layerRelayClientAvailable,
            unusedHttpClient,
            secretStoreLayer,
            env,
          );
        yield* Effect.gen(function* () {
          const runtime = yield* start();
          yield* runtime.applyConfig(tunnelConfig);
          expect(yield* Queue.take(fixture.started)).toBe(0);
          expect(fixture.spawned[0]!.args).not.toContain("--protocol");
          yield* fixture.emit(0, quicDialWarning.repeat(30));
          expect(yield* Queue.take(fixture.started)).toBe(1);
          yield* fixture.observe(runtime, 1);
          expect(fixture.spawned[1]!.args.slice(-3)).toEqual(["--protocol", "http2", "run"]);
        }).pipe(Effect.scoped);

        yield* TestClock.adjust(Duration.hours(1));
        for (const transport of [undefined, "quic", "http2", "auto", undefined]) {
          yield* Effect.gen(function* () {
            const next = yield* makeTransportSpawner(transport ? { transport } : {});
            const restarted = yield* start(next.spawner, next.env);
            yield* restarted.applyConfig(tunnelConfig);
            if (transport === undefined) {
              expect(next.spawned[0]!.args.slice(-3)).toEqual(["--protocol", "http2", "run"]);
            } else {
              expect(next.spawned[0]!.args).not.toContain("--protocol");
              expect(next.spawned[0]!.options.env?.TUNNEL_TRANSPORT_PROTOCOL).toBe(transport);
              yield* next.observe(restarted, 0, quicDialWarning.repeat(30));
              expect(next.spawned).toHaveLength(1);
            }
          }).pipe(Effect.scoped);
        }

        // Reusing the hint one hour later must not extend its original lifetime.
        yield* TestClock.adjust(Duration.hours(23));
        yield* Effect.gen(function* () {
          const next = yield* makeTransportSpawner();
          const restarted = yield* start(next.spawner);
          yield* restarted.applyConfig(tunnelConfig);
          expect(next.spawned[0]!.args).not.toContain("--protocol");
          expect(yield* Queue.take(next.started)).toBe(0);
          yield* next.emit(0, quicDatagramWarning.repeat(30));
          expect(yield* Queue.take(next.started)).toBe(1);
          expect(next.spawned[1]!.args.slice(-3)).toEqual(["--protocol", "http2", "run"]);
        }).pipe(Effect.scoped);
      }),
  );

  it.effect("remembers an HTTP/2 fallback the relay client made on its own", () =>
    Effect.gen(function* () {
      const context = yield* Layer.build(
        ServerSecretStore.layer.pipe(
          Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-transport-test-" })),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      );
      const secretStoreLayer = Layer.succeed(
        ServerSecretStore.ServerSecretStore,
        context.pipe(Context.get(ServerSecretStore.ServerSecretStore)),
      );
      const start = (spawner: ReturnType<typeof ChildProcessSpawner.make>) =>
        buildCloudManagedEndpointRuntime(
          spawner,
          layerRelayClientAvailable,
          unusedHttpClient,
          secretStoreLayer,
        );
      const registered = (protocol: string) =>
        `2026-11-10T01:43:17Z INF Registered tunnel connection connIndex=0 connection=c1 event=0 ip=198.41.192.7 location=fra08 protocol=${protocol}\n`;

      yield* Effect.gen(function* () {
        const fixture = yield* makeTransportSpawner();
        const runtime = yield* start(fixture.spawner);
        yield* runtime.applyConfig(tunnelConfig);
        yield* fixture.emit(0, registered("quic"));
        yield* Stream.runHead(runtime.tunnelConnected);
      }).pipe(Effect.scoped);
      yield* Effect.gen(function* () {
        const fixture = yield* makeTransportSpawner();
        const runtime = yield* start(fixture.spawner);
        yield* runtime.applyConfig(tunnelConfig);
        expect(fixture.spawned[0]!.args).not.toContain("--protocol");
        // cloudflared, started with `auto`, gave up on QUIC itself.
        yield* fixture.emit(0, registered("http2"));
        yield* Stream.runHead(runtime.tunnelConnected);
        // The connector already runs on HTTP/2, so it is not restarted.
        expect(fixture.spawned).toHaveLength(1);
        expect(fixture.killed).toEqual([]);
      }).pipe(Effect.scoped);

      yield* Effect.gen(function* () {
        const fixture = yield* makeTransportSpawner();
        const runtime = yield* start(fixture.spawner);
        yield* runtime.applyConfig(tunnelConfig);
        expect(fixture.spawned[0]!.args.slice(-3)).toEqual(["--protocol", "http2", "run"]);
      }).pipe(Effect.scoped);
    }),
  );

  it.effect(
    "ignores invalid or unreadable fallback state and still falls back if persistence fails",
    () =>
      Effect.gen(function* () {
        for (const cached of [
          "not json",
          '{"fellBackAt":"invalid"}',
          '{"fellBackAt":9007199254740991}',
          null,
        ]) {
          yield* Effect.gen(function* () {
            const fixture = yield* makeTransportSpawner();
            const runtime = yield* buildCloudManagedEndpointRuntime(
              fixture.spawner,
              layerRelayClientAvailable,
              unusedHttpClient,
              Layer.mock(ServerSecretStore.ServerSecretStore)({
                get: () =>
                  cached === null
                    ? Effect.fail(
                        new ServerSecretStore.SecretStoreReadError({
                          resource: "test",
                          cause: "unreadable",
                        }),
                      )
                    : Effect.succeedSome(new TextEncoder().encode(cached)),
                set: () =>
                  Effect.fail(
                    new ServerSecretStore.SecretStorePersistError({
                      resource: "test",
                      cause: "read-only",
                    }),
                  ),
              }),
            );
            yield* runtime.applyConfig(tunnelConfig);
            expect(yield* Queue.take(fixture.started)).toBe(0);
            expect(fixture.spawned[0]!.args).not.toContain("--protocol");
            yield* fixture.emit(0, quicDialWarning.repeat(30));
            expect(yield* Queue.take(fixture.started)).toBe(1);
            expect(fixture.spawned[1]!.args.slice(-3)).toEqual(["--protocol", "http2", "run"]);
          }).pipe(Effect.scoped);
        }
      }),
  );

  it.effect("requests recovery after a failed HTTP/2 spawn and retries with HTTP/2", () =>
    Effect.gen(function* () {
      const fixture = yield* makeTransportSpawner({ failSpawn: 1 });
      const runtime = yield* buildCloudManagedEndpointRuntime(fixture.spawner);
      yield* runtime.applyConfig(tunnelConfig);
      expect(yield* Queue.take(fixture.started)).toBe(0);
      yield* fixture.emit(0, quicDialWarning.repeat(30));

      const requested = Option.getOrThrow(yield* Stream.runHead(runtime.recoveryRequests));
      expect(requested).toEqual(tunnelConfig);
      expect(fixture.killed).toEqual([800]);
      expect(fixture.spawned).toHaveLength(2);
      expect(fixture.spawned[1]!.args.slice(-3)).toEqual(["--protocol", "http2", "run"]);
      expect(yield* runtime.applyConfig(requested)).toMatchObject({ status: "running", pid: 802 });
      yield* fixture.observe(runtime, 2);
      expect(fixture.spawned[2]!.args.slice(-3)).toEqual(["--protocol", "http2", "run"]);
    }),
  );

  it.effect("decides a restart only once it holds the reconcile lock", () =>
    Effect.gen(function* () {
      const checking = yield* Deferred.make<void>();
      const releaseCheck = yield* Deferred.make<void>();
      const fixture = yield* makeTransportSpawner({
        isRunning: Deferred.succeed(checking, undefined).pipe(
          Effect.andThen(Deferred.await(releaseCheck)),
          Effect.as(true),
        ),
      });
      const runtime = yield* buildCloudManagedEndpointRuntime(fixture.spawner);
      yield* runtime.applyConfig(tunnelConfig);
      yield* fixture.observe(runtime, 0);

      // Hold reconciliation in a process probe so the restart waits for the lock.
      const probe = yield* runtime.applyConfig(tunnelConfig).pipe(Effect.forkChild);
      yield* Deferred.await(checking);
      let stillDead = true;
      const restart = yield* runtime
        .restartConnector(
          800,
          Effect.sync(() => stillDead),
        )
        .pipe(Effect.forkChild({ startImmediately: true }));
      stillDead = false;
      yield* Deferred.succeed(releaseCheck, undefined);
      yield* Fiber.join(probe);

      expect(yield* Fiber.join(restart)).toBe(false);
      expect(fixture.killed).toEqual([]);
    }),
  );

  it.effect("keeps redacted connector logs bounded even when rotation fails", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      for (const rotationBlocked of [false, true]) {
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-relay-client-log-" });
        const logPath = path.join(baseDir, "userdata", "logs", "relay-client.ndjson");
        const existingLog = "x".repeat(1024 * 1024);
        if (rotationBlocked) {
          yield* fs.makeDirectory(`${logPath}.2`, { recursive: true });
          yield* fs.writeFileString(`${logPath}.2/blocked`, "blocks rotation");
          yield* fs.writeFileString(logPath, existingLog);
        }
        const warnings: unknown[] = [];
        const logger = Logger.make(({ message }) => {
          if (Array.isArray(message) && message[0] === "Relay client log unavailable") {
            warnings.push(message);
          }
        });
        const fixture = yield* makeTransportSpawner();
        yield* Effect.gen(function* () {
          const context = yield* Layer.build(
            ManagedEndpointRuntime.layer.pipe(
              Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
              Layer.provide(runtimeDependencies(fixture.spawner)),
            ),
          );
          const runtime = yield* Effect.service(
            ManagedEndpointRuntime.CloudManagedEndpointRuntime,
          ).pipe(Effect.provide(context));
          yield* runtime.applyConfig({ ...tunnelConfig, connectorToken: "connector-secret" });
          yield* fixture.observe(
            runtime,
            0,
            '2026-10-16T20:29:40Z ERR Failed to serve tunnel connection error="rejected connector-secret" connIndex=0\n',
          );
        }).pipe(Effect.scoped, Effect.withLogger(logger));

        const log = yield* fs.readFileString(logPath);
        if (rotationBlocked) {
          expect(log.length).toBe(existingLog.length);
          expect(warnings).toHaveLength(1);
          continue;
        }
        const entries = log
          .trim()
          .split("\n")
          .map((line) => decodeLogEntry(line));
        expect(entries.map((entry) => [entry.level, entry.message[0]])).toEqual([
          ["INFO", "Relay client process started; waiting for tunnel connection"],
          ["WARN", "Relay client reported a transport warning"],
          ["INFO", "Relay client tunnel connection registered"],
          ["INFO", "Relay client stopped"],
        ]);
        expect(log).toContain("rejected <redacted>");
        expect(log).not.toContain("connector-secret");
        const oversizedFixture = yield* makeTransportSpawner();
        yield* Effect.gen(function* () {
          const context = yield* Layer.build(
            ManagedEndpointRuntime.layer.pipe(
              Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
              Layer.provide(runtimeDependencies(oversizedFixture.spawner)),
            ),
          );
          const runtime = yield* Effect.service(
            ManagedEndpointRuntime.CloudManagedEndpointRuntime,
          ).pipe(Effect.provide(context));
          yield* runtime.applyConfig(tunnelConfig);
          yield* oversizedFixture.observe(runtime, 0, "ERR " + "界".repeat(1024 * 1024) + "\n");
        }).pipe(Effect.scoped);
        const files = yield* fs.readDirectory(path.dirname(logPath));
        const allEntries = [];
        for (const file of files.filter((name) => name.startsWith("relay-client.ndjson"))) {
          const contents = yield* fs.readFileString(path.join(path.dirname(logPath), file));
          expect(Buffer.byteLength(contents)).toBeLessThanOrEqual(1024 * 1024);
          allEntries.push(
            ...contents
              .trim()
              .split("\n")
              .map((line) => decodeLogEntry(line)),
          );
        }
        expect(
          allEntries.some(
            (entry) => entry.message[0] === "Relay client log entry omitted: exceeds 1 MiB",
          ),
        ).toBe(true);
      }
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("discards a pending fallback when its connector is replaced or removed", () =>
    Effect.gen(function* () {
      for (const nextConfig of [{ ...tunnelConfig, connectorToken: "replacement" }, null]) {
        yield* Effect.gen(function* () {
          const checking = yield* Deferred.make<void>();
          const releaseCheck = yield* Deferred.make<void>();
          const fixture = yield* makeTransportSpawner({
            isRunning: Deferred.succeed(checking, undefined).pipe(
              Effect.andThen(Deferred.await(releaseCheck)),
              Effect.as(true),
            ),
          });
          const runtime = yield* buildCloudManagedEndpointRuntime(fixture.spawner);
          yield* runtime.applyConfig(tunnelConfig);
          yield* fixture.observe(runtime, 0);

          // Hold reconciliation in a process probe so config changes queue before fallback.
          const probe = yield* runtime.applyConfig(tunnelConfig).pipe(Effect.forkChild);
          yield* Deferred.await(checking);
          const change = yield* runtime
            .applyConfig(nextConfig)
            .pipe(Effect.forkChild({ startImmediately: true }));
          yield* fixture.observe(runtime, 0, quicDialWarning.repeat(30));
          yield* Deferred.succeed(releaseCheck, undefined);
          yield* Fiber.join(probe);
          yield* Fiber.join(change);
          yield* TestClock.adjust(Duration.zero);

          expect(fixture.killed).toEqual([800]);
          expect(fixture.spawned).toHaveLength(nextConfig ? 2 : 1);
          if (nextConfig) {
            expect(fixture.spawned[1]!.options.env?.TUNNEL_TOKEN).toBe("replacement");
            expect(fixture.spawned[1]!.args).not.toContain("--protocol");
          }
          yield* runtime.applyConfig(null);
          // Buffered output and the old exit cannot revive a removed configuration.
          yield* fixture.emit(0, quicDialWarning.repeat(30));
          yield* TestClock.adjust(Duration.minutes(5));
          expect(fixture.spawned).toHaveLength(nextConfig ? 2 : 1);
          expect(fixture.killed).toEqual(nextConfig ? [800, 801] : [800]);
        }).pipe(Effect.scoped);
      }
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("recovers a rejected tunnel without waiting for the connector to exit", () =>
    Effect.gen(function* () {
      const output = yield* Queue.unbounded<Uint8Array>();
      const firstBatchObserved = yield* Deferred.make<void>();
      const secondBatchObserved = yield* Deferred.make<void>();
      const recoveryRequested = yield* Deferred.make<RelayManagedEndpointRuntimeConfig>();
      const recoveryRetried = yield* Deferred.make<RelayManagedEndpointRuntimeConfig>();
      let recoveryRequestCount = 0;
      const spawned: Array<number> = [];
      const encoder = new TextEncoder();
      const connectorOutput = Stream.fromQueue(output).pipe(
        Stream.tap((chunk) => {
          const line = new TextDecoder().decode(chunk);
          if (line === "first checkpoint\n") {
            return Deferred.succeed(firstBatchObserved, undefined).pipe(Effect.asVoid);
          }
          if (line === "second checkpoint\n") {
            return Deferred.succeed(secondBatchObserved, undefined).pipe(Effect.asVoid);
          }
          return Effect.void;
        }),
      );
      const spawner = ChildProcessSpawner.make(() =>
        Effect.gen(function* () {
          const pid = 600;
          spawned.push(pid);
          const handle = makeHandle({ pid, onKill: () => {}, output: connectorOutput });
          yield* Effect.addFinalizer(() => handle.kill().pipe(Effect.ignore));
          return handle;
        }),
      );
      const runtime = yield* buildCloudManagedEndpointRuntime(spawner);
      const config = {
        providerKind: "cloudflare_tunnel" as const,
        connectorToken: "token",
        tunnelId: "deleted-tunnel",
      };
      const rejectedLine =
        '2026-09-15T06:30:43Z ERR Register tunnel error from server side error="Failed to get tunnel" connIndex=0 event=0 ip=198.41.200.23\n';

      yield* runtime.recoveryRequests.pipe(
        Stream.runForEach((requested) => {
          recoveryRequestCount += 1;
          return Deferred.succeed(
            recoveryRequestCount === 1 ? recoveryRequested : recoveryRetried,
            requested,
          ).pipe(Effect.asVoid);
        }),
        Effect.forkChild,
      );
      yield* runtime.applyConfig(config);

      yield* Queue.offer(output, encoder.encode(rejectedLine.repeat(3)));
      yield* Queue.offer(output, encoder.encode("first checkpoint\n"));
      yield* Deferred.await(firstBatchObserved);
      expect(yield* Deferred.isDone(recoveryRequested)).toBe(false);

      yield* Queue.offer(
        output,
        encoder.encode(
          "2026-06-17T02:00:00Z INF Registered tunnel connection connIndex=0\n" +
            rejectedLine.repeat(3),
        ),
      );
      yield* Queue.offer(output, encoder.encode("second checkpoint\n"));
      yield* Deferred.await(secondBatchObserved);
      expect(yield* Deferred.isDone(recoveryRequested)).toBe(false);

      yield* Queue.offer(output, encoder.encode(rejectedLine));

      expect(yield* Deferred.await(recoveryRequested)).toEqual(config);

      yield* Queue.offer(output, encoder.encode(rejectedLine.repeat(4)));

      expect(yield* Deferred.await(recoveryRetried)).toEqual(config);
      expect(spawned).toEqual([600]);
    }),
  );

  it.effect("starts, deduplicates, rotates, and stops the Cloudflare connector", () =>
    Effect.gen(function* () {
      const spawned: Array<ChildProcess.StandardCommand> = [];
      const killed: Array<number> = [];
      let nextPid = 100;
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          if (!ChildProcess.isStandardCommand(command)) {
            throw new Error("Expected standard command.");
          }
          spawned.push(command);
          const pid = nextPid;
          nextPid += 1;
          const handle = makeHandle({
            pid,
            onKill: () => {
              killed.push(pid);
            },
          });
          yield* Effect.addFinalizer(() => handle.kill().pipe(Effect.ignore));
          return handle;
        }),
      );
      const runtime = yield* buildCloudManagedEndpointRuntime(spawner);

      yield* runtime.applyConfig({
        providerKind: "cloudflare_tunnel",
        connectorToken: "token-1",
        tunnelId: "tunnel-1",
        tunnelName: "t3-code-env-1",
      });
      yield* runtime.applyConfig({
        providerKind: "cloudflare_tunnel",
        connectorToken: "token-1",
        tunnelId: "tunnel-1",
        tunnelName: "t3-code-env-1",
      });
      yield* runtime.applyConfig({
        providerKind: "cloudflare_tunnel",
        connectorToken: "token-2",
        tunnelId: "tunnel-1",
        tunnelName: "t3-code-env-1",
      });
      const stopped = yield* runtime.applyConfig(null);

      expect(spawned.map((command) => command.command)).toEqual(["cloudflared", "cloudflared"]);
      expect(spawned.map((command) => command.args)).toEqual([
        [
          "tunnel",
          "--no-autoupdate",
          "--loglevel",
          "info",
          "--output",
          "default",
          "--metrics",
          "127.0.0.1:0",
          "run",
        ],
        [
          "tunnel",
          "--no-autoupdate",
          "--loglevel",
          "info",
          "--output",
          "default",
          "--metrics",
          "127.0.0.1:0",
          "run",
        ],
      ]);
      expect(spawned.map((command) => command.options.env?.TUNNEL_TOKEN)).toEqual([
        "token-1",
        "token-2",
      ]);
      expect(spawned.map((command) => command.options.stdout)).toEqual(["pipe", "pipe"]);
      expect(spawned.map((command) => command.options.stderr)).toEqual(["pipe", "pipe"]);
      expect(spawned.map((command) => command.options.detached)).toEqual([false, false]);
      expect(spawned.map((command) => command.options.shell)).toEqual([false, false]);
      expect(killed).toEqual([100, 101]);
      expect(stopped).toEqual({ status: "disabled" });
    }),
  );

  it.effect("supervises the active connector and restarts it after process exit", () =>
    Effect.gen(function* () {
      const spawned: Array<number> = [];
      const killed: Array<number> = [];
      const firstExit = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const secondSpawned = yield* Deferred.make<void>();
      const spawner = ChildProcessSpawner.make(() =>
        Effect.gen(function* () {
          const pid = spawned.length === 0 ? 400 : 401;
          spawned.push(pid);
          if (pid === 401) {
            yield* Deferred.succeed(secondSpawned, undefined);
          }
          const handle = makeHandle({
            pid,
            exitCode:
              pid === 400
                ? Deferred.await(firstExit)
                : (Effect.never as Effect.Effect<ChildProcessSpawner.ExitCode>),
            onKill: () => {
              killed.push(pid);
            },
          });
          yield* Effect.addFinalizer(() => handle.kill().pipe(Effect.ignore));
          return handle;
        }),
      );
      const runtime = yield* buildCloudManagedEndpointRuntime(spawner);

      const started = yield* runtime.applyConfig({
        providerKind: "cloudflare_tunnel",
        connectorToken: "token",
        tunnelId: "tunnel-1",
      });
      yield* Deferred.succeed(firstExit, ChildProcessSpawner.ExitCode(1));
      yield* Deferred.await(secondSpawned);

      expect(started).toMatchObject({ status: "running", pid: 400 });
      expect(spawned).toEqual([400, 401]);
      expect(killed).toEqual([400]);
    }),
  );

  it.effect.each(["SIGINT", "SIGTERM"] as const)(
    "does not restart a connector that exits after the server receives %s",
    (signal) =>
      Effect.gen(function* () {
        const spawned: Array<number> = [];
        const firstExit = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
        const firstKilled = yield* Deferred.make<void>();
        const spawner = ChildProcessSpawner.make(() =>
          Effect.gen(function* () {
            const pid = 400 + spawned.length;
            spawned.push(pid);
            const handle = makeHandle({
              pid,
              exitCode:
                pid === 400
                  ? Deferred.await(firstExit)
                  : (Effect.never as Effect.Effect<ChildProcessSpawner.ExitCode>),
              onKill: () => {
                if (pid === 400) Deferred.doneUnsafe(firstKilled, Exit.void);
              },
            });
            yield* Effect.addFinalizer(() => handle.kill().pipe(Effect.ignore));
            return handle;
          }),
        );
        // Invoke only the runtime's own listeners; emitting would reach the test worker's too.
        const listenersBefore = new Set(process.listeners(signal));
        const runtime = yield* buildCloudManagedEndpointRuntime(spawner);
        const runtimeListeners = process
          .listeners(signal)
          .filter((listener) => !listenersBefore.has(listener));

        yield* runtime.applyConfig({
          providerKind: "cloudflare_tunnel",
          connectorToken: "token",
          tunnelId: "tunnel-1",
        });
        for (const listener of runtimeListeners) listener(signal);
        // The process group receives the signal too, so the connector exits cleanly.
        yield* Deferred.succeed(firstExit, ChildProcessSpawner.ExitCode(0));
        yield* Deferred.await(firstKilled);
        // Holding the reconcile lock waits out the supervisor's restart decision.
        yield* runtime.restartConnector(400, Effect.succeed(true));

        expect(spawned).toEqual([400]);
      }),
  );

  it.effect("serializes concurrent connector config changes", () =>
    Effect.gen(function* () {
      const spawned: Array<number> = [];
      const killed: Array<number> = [];
      const firstSpawnEntered = yield* Deferred.make<void>();
      const releaseFirstSpawn = yield* Deferred.make<void>();
      const spawner = ChildProcessSpawner.make(() =>
        Effect.gen(function* () {
          const pid = 500 + spawned.length;
          spawned.push(pid);
          if (pid === 500) {
            yield* Deferred.succeed(firstSpawnEntered, undefined);
            yield* Deferred.await(releaseFirstSpawn);
          }
          const handle = makeHandle({
            pid,
            onKill: () => {
              killed.push(pid);
            },
          });
          yield* Effect.addFinalizer(() => handle.kill().pipe(Effect.ignore));
          return handle;
        }),
      );
      const runtime = yield* buildCloudManagedEndpointRuntime(spawner);

      const first = yield* runtime
        .applyConfig({
          providerKind: "cloudflare_tunnel",
          connectorToken: "token-1",
        })
        .pipe(Effect.forkChild);
      yield* Deferred.await(firstSpawnEntered);
      const second = yield* runtime
        .applyConfig({
          providerKind: "cloudflare_tunnel",
          connectorToken: "token-2",
        })
        .pipe(Effect.forkChild);
      yield* Deferred.succeed(releaseFirstSpawn, undefined);

      yield* Fiber.join(first);
      const status = yield* Fiber.join(second);

      expect(status).toMatchObject({ status: "running", pid: 501 });
      expect(spawned).toEqual([500, 501]);
      expect(killed).toEqual([500]);
    }),
  );

  it.effect(
    "runs an older relay client while the pinned one installs, then hands off to it and prunes",
    () =>
      Effect.gen(function* () {
        const olderClient = {
          status: "available",
          executablePath: "/managed/2025.9.0/cloudflared",
          source: "managed",
          version: "2025.9.0",
        } as const;
        const pinnedClient = {
          status: "available",
          executablePath: "/managed/pinned/cloudflared",
          source: "managed",
          version: RelayClient.CLOUDFLARED_VERSION,
        } as const;
        let installed = false;
        const releaseInstall = yield* Deferred.make<void>();
        const pruned = yield* Deferred.make<void>();
        const spawned = yield* Queue.unbounded<string>();
        const olderStopped = yield* Deferred.make<void>();
        const output = yield* Queue.unbounded<Uint8Array>();
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            const executable = ChildProcess.isStandardCommand(command) ? command.command : "";
            yield* Queue.offer(spawned, executable);
            const handle = makeHandle({
              pid: executable === pinnedClient.executablePath ? 2 : 1,
              onKill: () => {
                if (executable === olderClient.executablePath) {
                  Deferred.doneUnsafe(olderStopped, Effect.void);
                }
              },
              ...(executable === pinnedClient.executablePath
                ? { output: Stream.fromQueue(output) }
                : {}),
            });
            yield* Effect.addFinalizer(() => handle.kill().pipe(Effect.ignore));
            return handle;
          }),
        );
        const runtime = yield* buildCloudManagedEndpointRuntime(
          spawner,
          Layer.succeed(
            RelayClient.RelayClient,
            RelayClient.RelayClient.of({
              resolve: Effect.sync(() => (installed ? pinnedClient : olderClient)),
              install: Deferred.await(releaseInstall).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    installed = true;
                    return pinnedClient;
                  }),
                ),
              ),
              installWithProgress: () => Effect.die("unused"),
              pruneManagedVersions: Deferred.succeed(pruned, undefined).pipe(Effect.asVoid),
            }),
          ),
        );

        const status = yield* runtime.applyConfig({
          providerKind: "cloudflare_tunnel",
          connectorToken: "token",
        });
        expect(status).toMatchObject({ status: "running", pid: 1 });
        expect(yield* Queue.take(spawned)).toBe(olderClient.executablePath);

        yield* Deferred.succeed(releaseInstall, undefined);
        expect(yield* Queue.take(spawned)).toBe(pinnedClient.executablePath);
        expect(Option.isNone(yield* Deferred.poll(olderStopped))).toBe(true);

        yield* Queue.offer(
          output,
          new TextEncoder().encode(
            "2026-10-08T00:00:00Z INF Registered tunnel connection connIndex=0\n",
          ),
        );
        yield* Deferred.await(olderStopped);
        yield* Deferred.await(pruned);
      }),
  );

  it.effect("installs a missing relay client in the background and then starts it", () =>
    Effect.gen(function* () {
      const pinnedClient = {
        status: "available",
        executablePath: "/managed/pinned/cloudflared",
        source: "managed",
        version: RelayClient.CLOUDFLARED_VERSION,
      } as const;
      let installed = false;
      const spawned = yield* Deferred.make<string>();
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(
            spawned,
            ChildProcess.isStandardCommand(command) ? command.command : "",
          );
          const handle = makeHandle({ pid: 3, onKill: () => {} });
          yield* Effect.addFinalizer(() => handle.kill().pipe(Effect.ignore));
          return handle;
        }),
      );
      const runtime = yield* buildCloudManagedEndpointRuntime(
        spawner,
        Layer.succeed(
          RelayClient.RelayClient,
          RelayClient.RelayClient.of({
            resolve: Effect.sync(() =>
              installed
                ? pinnedClient
                : { status: "missing" as const, version: RelayClient.CLOUDFLARED_VERSION },
            ),
            install: Effect.sync(() => {
              installed = true;
              return pinnedClient;
            }),
            installWithProgress: () => Effect.die("unused"),
            pruneManagedVersions: Effect.void,
          }),
        ),
      );

      const status = yield* runtime.applyConfig({
        providerKind: "cloudflare_tunnel",
        connectorToken: "token",
      });
      expect(status).toMatchObject({ status: "failed", failure: "not-installed" });
      expect(yield* Deferred.await(spawned)).toBe(pinnedClient.executablePath);
    }),
  );

  it.effect("keeps the older connector when the updated relay client fails to start", () =>
    Effect.gen(function* () {
      const olderClient = {
        status: "available",
        executablePath: "/managed/2025.9.0/cloudflared",
        source: "managed",
        version: "2025.9.0",
      } as const;
      const pinnedClient = {
        status: "available",
        executablePath: "/managed/pinned/cloudflared",
        source: "managed",
        version: RelayClient.CLOUDFLARED_VERSION,
      } as const;
      let installed = false;
      let olderKilled = false;
      const releaseInstall = yield* Deferred.make<void>();
      const pinnedAttempted = yield* Deferred.make<void>();
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          const executable = ChildProcess.isStandardCommand(command) ? command.command : "";
          if (executable === pinnedClient.executablePath) {
            yield* Deferred.succeed(pinnedAttempted, undefined);
            return yield* PlatformError.systemError({
              _tag: "PermissionDenied",
              module: "ChildProcess",
              method: "spawn",
            });
          }
          const handle = makeHandle({
            pid: 6,
            onKill: () => {
              olderKilled = true;
            },
          });
          yield* Effect.addFinalizer(() => handle.kill().pipe(Effect.ignore));
          return handle;
        }),
      );
      const runtime = yield* buildCloudManagedEndpointRuntime(
        spawner,
        Layer.succeed(
          RelayClient.RelayClient,
          RelayClient.RelayClient.of({
            resolve: Effect.sync(() => (installed ? pinnedClient : olderClient)),
            install: Deferred.await(releaseInstall).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  installed = true;
                  return pinnedClient;
                }),
              ),
            ),
            installWithProgress: () => Effect.die("unused"),
            pruneManagedVersions: Effect.void,
          }),
        ),
      );
      const config = { providerKind: "cloudflare_tunnel", connectorToken: "token" } as const;
      expect(yield* runtime.applyConfig(config)).toMatchObject({ status: "running", pid: 6 });

      yield* Deferred.succeed(releaseInstall, undefined);
      yield* Deferred.await(pinnedAttempted);
      expect(yield* runtime.applyConfig(config)).toMatchObject({ status: "running", pid: 6 });
      expect(olderKilled).toBe(false);
    }),
  );

  it.effect("requests recovery when the older connector exited during a failed swap", () =>
    Effect.gen(function* () {
      const olderClient = {
        status: "available",
        executablePath: "/managed/2025.9.0/cloudflared",
        source: "managed",
        version: "2025.9.0",
      } as const;
      const pinnedClient = {
        status: "available",
        executablePath: "/managed/pinned/cloudflared",
        source: "managed",
        version: RelayClient.CLOUDFLARED_VERSION,
      } as const;
      let installed = false;
      const releaseInstall = yield* Deferred.make<void>();
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          const executable = ChildProcess.isStandardCommand(command) ? command.command : "";
          if (executable === pinnedClient.executablePath) {
            return yield* PlatformError.systemError({
              _tag: "PermissionDenied",
              module: "ChildProcess",
              method: "spawn",
            });
          }
          const handle = makeHandle({ pid: 12, onKill: () => {}, isRunning: () => !installed });
          yield* Effect.addFinalizer(() => handle.kill().pipe(Effect.ignore));
          return handle;
        }),
      );
      const runtime = yield* buildCloudManagedEndpointRuntime(
        spawner,
        Layer.succeed(
          RelayClient.RelayClient,
          RelayClient.RelayClient.of({
            resolve: Effect.sync(() => (installed ? pinnedClient : olderClient)),
            install: Deferred.await(releaseInstall).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  installed = true;
                  return pinnedClient;
                }),
              ),
            ),
            installWithProgress: () => Effect.die("unused"),
            pruneManagedVersions: Effect.void,
          }),
        ),
      );
      const config = { providerKind: "cloudflare_tunnel", connectorToken: "token" } as const;
      expect(yield* runtime.applyConfig(config)).toMatchObject({ status: "running", pid: 12 });

      yield* Deferred.succeed(releaseInstall, undefined);
      expect(Option.getOrThrow(yield* Stream.runHead(runtime.recoveryRequests))).toEqual(config);
    }),
  );

  it.effect("restarts a self-updated pinned-folder connector once the pin is reinstalled", () =>
    Effect.gen(function* () {
      const executablePath = "/managed/pinned/cloudflared";
      let version = "2026.9.3";
      const releaseInstall = yield* Deferred.make<void>();
      const spawned = yield* Queue.unbounded<string>();
      const spawner = ChildProcessSpawner.make(() =>
        Effect.gen(function* () {
          yield* Queue.offer(spawned, version);
          const handle = makeHandle({ pid: 7, onKill: () => {} });
          yield* Effect.addFinalizer(() => handle.kill().pipe(Effect.ignore));
          return handle;
        }),
      );
      const current = () =>
        ({ status: "available", executablePath, source: "managed", version }) as const;
      const runtime = yield* buildCloudManagedEndpointRuntime(
        spawner,
        Layer.succeed(
          RelayClient.RelayClient,
          RelayClient.RelayClient.of({
            resolve: Effect.sync(current),
            install: Deferred.await(releaseInstall).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  version = RelayClient.CLOUDFLARED_VERSION;
                  return current();
                }),
              ),
            ),
            installWithProgress: () => Effect.die("unused"),
            pruneManagedVersions: Effect.void,
          }),
        ),
      );

      yield* runtime.applyConfig({ providerKind: "cloudflare_tunnel", connectorToken: "token" });
      expect(yield* Queue.take(spawned)).toBe("2026.9.3");
      yield* Deferred.succeed(releaseInstall, undefined);
      expect(yield* Queue.take(spawned)).toBe(RelayClient.CLOUDFLARED_VERSION);
    }),
  );

  describe("relayForceHttp2 setting & make-before-break protocol switching", () => {
    const tunnelConfig = {
      providerKind: "cloudflare_tunnel",
      connectorToken: "connector-token-secret",
      tunnelId: "tunnel-http2-1",
      tunnelName: "my-relay",
    } as const;

    interface SpawnedConnector {
      readonly pid: number;
      readonly args: ReadonlyArray<string>;
      readonly output: Queue.Queue<string>;
      readonly killed: Deferred.Deferred<void>;
      readonly isAlive: () => boolean;
      readonly register: (protocol?: "quic" | "http2") => Effect.Effect<void>;
      readonly crash: (code?: number) => Effect.Effect<void>;
    }

    const makeControllableSpawner = (options?: {
      readonly failOnSpawnNumber?: (spawnIndex: number) => boolean;
      readonly beforeKillComplete?: (spawnIndex: number, pid: number) => Effect.Effect<void>;
      readonly afterHandleAcquired?: (spawnIndex: number, pid: number) => Effect.Effect<void>;
      readonly beforeOutputLine?: (
        spawnIndex: number,
        pid: number,
        line: string,
      ) => Effect.Effect<void>;
    }) =>
      Effect.gen(function* () {
        const spawnedQueue = yield* Queue.unbounded<SpawnedConnector>();
        const livePids = new Set<number>();
        let maxConcurrentLive = 0;
        let nextPid = 100;
        let spawnCount = 0;

        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            spawnCount += 1;
            const currentSpawnIndex = spawnCount;
            if (options?.failOnSpawnNumber?.(currentSpawnIndex) === true) {
              return yield* PlatformError.systemError({
                _tag: "PermissionDenied",
                module: "ChildProcess",
                method: "spawn",
              });
            }
            const pid = nextPid++;
            const args = ChildProcess.isStandardCommand(command)
              ? command.args.map((arg) => (typeof arg === "string" ? arg : "[redacted]"))
              : [];
            const output = yield* Queue.unbounded<string>();
            const killed = yield* Deferred.make<void>();
            const exitCodeDeferred = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
            let alive = true;
            livePids.add(pid);
            maxConcurrentLive = Math.max(maxConcurrentLive, livePids.size);

            const finishKill = Effect.sync(() => {
              if (!alive) return;
              alive = false;
              livePids.delete(pid);
              Deferred.doneUnsafe(killed, Effect.void);
            });

            const baseHandle = makeHandle({
              pid,
              isRunning: () => alive,
              exitCode: Deferred.await(exitCodeDeferred),
              onKill: () => {},
              output: Stream.fromQueue(output).pipe(
                Stream.mapEffect((line) =>
                  (options?.beforeOutputLine?.(currentSpawnIndex, pid, line) ?? Effect.void).pipe(
                    Effect.as(new TextEncoder().encode(`${line}\n`)),
                  ),
                ),
              ),
            });
            const handle: ChildProcessSpawner.ChildProcessHandle = {
              ...baseHandle,
              kill: () =>
                (options?.beforeKillComplete?.(currentSpawnIndex, pid) ?? Effect.void).pipe(
                  Effect.andThen(finishKill),
                ),
            };
            yield* Effect.addFinalizer(() => handle.kill().pipe(Effect.ignore));

            const entry: SpawnedConnector = {
              pid,
              args,
              output,
              killed,
              isAlive: () => alive,
              register: (protocol = args.includes("http2") ? "http2" : "quic") =>
                Queue.offer(
                  output,
                  `2026-12-15T00:00:00Z INF Registered tunnel connection connIndex=0 protocol=${protocol}`,
                ).pipe(Effect.asVoid),
              crash: (code = 1) =>
                Effect.sync(() => {
                  alive = false;
                  livePids.delete(pid);
                }).pipe(
                  Effect.andThen(
                    Deferred.succeed(exitCodeDeferred, ChildProcessSpawner.ExitCode(code)),
                  ),
                  Effect.asVoid,
                ),
            };
            if (options?.afterHandleAcquired) {
              yield* options.afterHandleAcquired(currentSpawnIndex, pid);
            }
            yield* Queue.offer(spawnedQueue, entry);
            return handle;
          }),
        );

        return {
          spawner,
          takeSpawned: Queue.take(spawnedQueue),
          pollSpawned: Queue.poll(spawnedQueue),
          spawnCount: () => spawnCount,
          liveCount: () => livePids.size,
          maxConcurrentLive: () => maxConcurrentLive,
        };
      });

    const buildWithSettings = (input: {
      readonly spawner: ReturnType<typeof ChildProcessSpawner.make>;
      readonly initialRelayForceHttp2?: boolean;
      readonly secretStoreLayer?: Layer.Layer<ServerSecretStore.ServerSecretStore>;
      readonly relayClientLayer?: Layer.Layer<RelayClient.RelayClient>;
      readonly ledgerLayer?: Layer.Layer<RelayClientLedger.RelayClientLedger>;
      readonly env?: Record<string, string>;
    }) =>
      Effect.gen(function* () {
        const settingsContext = yield* Layer.build(
          ServerSettings.layerTest(
            input.initialRelayForceHttp2 === undefined
              ? undefined
              : { relayForceHttp2: input.initialRelayForceHttp2 },
          ).pipe(Layer.orDie),
        );
        const settingsService = yield* Effect.service(ServerSettings.ServerSettingsService).pipe(
          Effect.provide(settingsContext),
        );
        const deps = runtimeDependencies(
          input.spawner,
          input.relayClientLayer ?? layerRelayClientAvailable,
          unusedHttpClient,
          input.secretStoreLayer ?? emptySecretStoreLayer,
          Layer.succeed(ServerSettings.ServerSettingsService, settingsService),
        );
        const context = yield* Layer.build(
          ManagedEndpointRuntime.layer.pipe(
            Layer.provide(input.ledgerLayer ? Layer.merge(deps, input.ledgerLayer) : deps),
          ),
        );
        const runtime = yield* Effect.service(
          ManagedEndpointRuntime.CloudManagedEndpointRuntime,
        ).pipe(Effect.provide(context));
        return { runtime, settingsService };
      }).pipe(
        Effect.provideService(HostProcess.Environment, input.env ?? {}),
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: input.env ?? {} }))),
      );

    it.effect("defaults to auto (no --protocol) when relayForceHttp2 is false", () =>
      Effect.gen(function* () {
        const fixture = yield* makeControllableSpawner();
        const { runtime } = yield* buildWithSettings({ spawner: fixture.spawner });

        expect(yield* runtime.applyConfig(tunnelConfig)).toMatchObject({ status: "running" });
        const first = yield* fixture.takeSpawned;
        expect(first.args).not.toContain("--protocol");
        expect(first.args.at(-1)).toBe("run");
      }),
    );

    it.effect(
      "starts directly with --protocol http2 when relayForceHttp2 is true without writing cloud-endpoint-http2-fallback",
      () =>
        Effect.gen(function* () {
          const fixture = yield* makeControllableSpawner();
          const persistedSecrets: Array<string> = [];
          const secretStoreLayer = Layer.mock(ServerSecretStore.ServerSecretStore)({
            get: () => Effect.succeedNone,
            set: (name) =>
              Effect.sync(() => {
                persistedSecrets.push(name);
              }),
            remove: () => Effect.void,
          });
          const { runtime } = yield* buildWithSettings({
            spawner: fixture.spawner,
            initialRelayForceHttp2: true,
            secretStoreLayer,
          });

          expect(yield* runtime.applyConfig(tunnelConfig)).toMatchObject({ status: "running" });
          const first = yield* fixture.takeSpawned;
          expect(first.args.slice(-3)).toEqual(["--protocol", "http2", "run"]);

          yield* first.register("http2");
          yield* Stream.runHead(runtime.tunnelConnected);
          expect(persistedSecrets).toEqual([]);
        }),
    );

    it.effect(
      "performs make-before-break handoff on false -> true so old connector stays alive until new http2 connector registers",
      () =>
        Effect.gen(function* () {
          const fixture = yield* makeControllableSpawner();
          const { runtime, settingsService } = yield* buildWithSettings({
            spawner: fixture.spawner,
          });

          yield* runtime.applyConfig(tunnelConfig);
          const first = yield* fixture.takeSpawned;
          expect(first.args).not.toContain("--protocol");
          yield* first.register("quic");
          yield* Stream.runHead(runtime.tunnelConnected);

          // Enable forced HTTP/2 at runtime; replacement starts while first remains alive.
          yield* settingsService.updateSettings({ relayForceHttp2: true });
          const second = yield* fixture.takeSpawned;
          expect(second.args.slice(-3)).toEqual(["--protocol", "http2", "run"]);
          expect(first.isAlive()).toBe(true);
          expect(fixture.liveCount()).toBe(2);

          // Once the new HTTP/2 connector registers, the old connector is stopped automatically.
          yield* second.register("http2");
          yield* Deferred.await(first.killed);
          expect(first.isAlive()).toBe(false);
          expect(second.isAlive()).toBe(true);
          expect(fixture.liveCount()).toBe(1);
        }),
    );

    it.effect(
      "clears persisted cloud-endpoint-http2-fallback and quicStalls on true -> false and smoothly returns to auto without re-persisting fallback from draining http2 output",
      () =>
        Effect.gen(function* () {
          const fixture = yield* makeControllableSpawner();
          const secretValues = new Map<string, Uint8Array>([
            [
              "cloud-endpoint-http2-fallback",
              new TextEncoder().encode(JSON.stringify({ fellBackAt: 0 })),
            ],
          ]);
          const removedSecrets: Array<string> = [];
          const setSecrets: Array<string> = [];
          const secretStoreLayer = Layer.mock(ServerSecretStore.ServerSecretStore)({
            get: (name) => Effect.sync(() => Option.fromNullishOr(secretValues.get(name))),
            set: (name, value) =>
              Effect.sync(() => {
                setSecrets.push(name);
                secretValues.set(name, value);
              }),
            remove: (name) =>
              Effect.sync(() => {
                removedSecrets.push(name);
                secretValues.delete(name);
              }),
          });

          const { runtime, settingsService } = yield* buildWithSettings({
            spawner: fixture.spawner,
            initialRelayForceHttp2: true,
            secretStoreLayer,
          });

          yield* runtime.applyConfig(tunnelConfig);
          const first = yield* fixture.takeSpawned;
          expect(first.args.slice(-3)).toEqual(["--protocol", "http2", "run"]);
          yield* first.register("http2");
          yield* Stream.runHead(runtime.tunnelConnected);

          // Disabling forced HTTP/2 must clear the 24h fallback secret and launch an auto connector.
          yield* settingsService.updateSettings({ relayForceHttp2: false });
          const second = yield* fixture.takeSpawned;
          expect(removedSecrets).toContain("cloud-endpoint-http2-fallback");
          expect(second.args).not.toContain("--protocol");
          expect(first.isAlive()).toBe(true);

          // A late http2 registration log from the draining connector must not re-persist fallback.
          yield* first.register("http2");
          yield* second.register("quic");
          yield* Deferred.await(first.killed);
          expect(setSecrets).toEqual([]);
          expect(secretValues.has("cloud-endpoint-http2-fallback")).toBe(false);
        }),
    );

    it.effect(
      "caps concurrent processes at <= 2 across rapid false -> true -> false -> true toggles and converges to http2",
      () =>
        Effect.gen(function* () {
          const fixture = yield* makeControllableSpawner();
          const { runtime, settingsService } = yield* buildWithSettings({
            spawner: fixture.spawner,
          });

          yield* runtime.applyConfig(tunnelConfig);
          const c1 = yield* fixture.takeSpawned;
          expect(c1.args).not.toContain("--protocol");

          yield* settingsService.updateSettings({ relayForceHttp2: true });
          const c2 = yield* fixture.takeSpawned;
          expect(c2.args.slice(-3)).toEqual(["--protocol", "http2", "run"]);

          yield* settingsService.updateSettings({ relayForceHttp2: false });
          const c3 = yield* fixture.takeSpawned;
          expect(c3.args).not.toContain("--protocol");
          yield* Deferred.await(c1.killed);

          yield* settingsService.updateSettings({ relayForceHttp2: true });
          const c4 = yield* fixture.takeSpawned;
          expect(c4.args.slice(-3)).toEqual(["--protocol", "http2", "run"]);
          yield* Deferred.await(c2.killed);

          expect(fixture.maxConcurrentLive()).toBeLessThanOrEqual(2);

          yield* c4.register("http2");
          yield* Deferred.await(c3.killed);
          expect(fixture.liveCount()).toBe(1);
          expect(c4.isAlive()).toBe(true);
        }),
    );

    it.effect(
      "keeps the previous connector active when replacement spawn fails during protocol switch",
      () =>
        Effect.gen(function* () {
          const fixture = yield* makeControllableSpawner({
            failOnSpawnNumber: (spawnIndex) => spawnIndex === 2,
          });
          const { runtime, settingsService } = yield* buildWithSettings({
            spawner: fixture.spawner,
          });

          yield* runtime.applyConfig(tunnelConfig);
          const first = yield* fixture.takeSpawned;
          expect(first.isAlive()).toBe(true);

          yield* settingsService.updateSettings({ relayForceHttp2: true });
          // Let the settings observer run through the failed spawn and restore `first`.
          yield* TestClock.adjust(10);
          expect(first.isAlive()).toBe(true);
          expect(fixture.liveCount()).toBe(1);
          expect(yield* runtime.inspectConnector).toMatchObject({ pid: first.pid });
        }),
    );

    it.effect(
      "stops the draining connector after the 30s handoff timeout or on applyConfig(null)",
      () =>
        Effect.gen(function* () {
          // Case A: 30s timeout cleans up the draining connector even if replacement never registers.
          const timeoutFixture = yield* makeControllableSpawner();
          const timeoutRun = yield* buildWithSettings({ spawner: timeoutFixture.spawner });
          yield* timeoutRun.runtime.applyConfig(tunnelConfig);
          const t1 = yield* timeoutFixture.takeSpawned;
          yield* timeoutRun.settingsService.updateSettings({ relayForceHttp2: true });
          const t2 = yield* timeoutFixture.takeSpawned;
          expect(t1.isAlive()).toBe(true);
          expect(t2.isAlive()).toBe(true);

          yield* TestClock.adjust(Duration.seconds(30));
          yield* Deferred.await(t1.killed);
          expect(t1.isAlive()).toBe(false);
          expect(t2.isAlive()).toBe(true);
          expect(timeoutFixture.liveCount()).toBe(1);

          // Case B: applyConfig(null) immediately stops both active and draining connectors.
          const stopFixture = yield* makeControllableSpawner();
          const stopRun = yield* buildWithSettings({ spawner: stopFixture.spawner });
          yield* stopRun.runtime.applyConfig(tunnelConfig);
          const s1 = yield* stopFixture.takeSpawned;
          yield* stopRun.settingsService.updateSettings({ relayForceHttp2: true });
          const s2 = yield* stopFixture.takeSpawned;
          expect(stopFixture.liveCount()).toBe(2);

          expect(yield* stopRun.runtime.applyConfig(null)).toEqual({ status: "disabled" });
          yield* Deferred.await(s1.killed);
          yield* Deferred.await(s2.killed);
          expect(stopFixture.liveCount()).toBe(0);
        }),
    );

    it.effect(
      "keeps TUNNEL_TRANSPORT_PROTOCOL env override higher priority than relayForceHttp2",
      () =>
        Effect.gen(function* () {
          const fixture = yield* makeControllableSpawner();
          const { runtime, settingsService } = yield* buildWithSettings({
            spawner: fixture.spawner,
            initialRelayForceHttp2: true,
            env: { TUNNEL_TRANSPORT_PROTOCOL: "quic" },
          });

          yield* runtime.applyConfig(tunnelConfig);
          const first = yield* fixture.takeSpawned;
          // Env override wins: cloudflared must NOT receive --protocol http2.
          expect(first.args).not.toContain("--protocol");

          // Toggling relayForceHttp2 while TUNNEL_TRANSPORT_PROTOCOL is set does not restart.
          yield* settingsService.updateSettings({ relayForceHttp2: false });
          yield* settingsService.updateSettings({ relayForceHttp2: true });
          yield* TestClock.adjust(10);
          expect(first.isAlive()).toBe(true);
          expect(fixture.liveCount()).toBe(1);
        }),
    );

    it.effect(
      "waits for an asynchronously exiting draining connector before spawning a third process (maxConcurrentLive <= 2)",
      () =>
        Effect.gen(function* () {
          const firstKillEntered = yield* Deferred.make<void>();
          const releaseFirstKill = yield* Deferred.make<void>();
          const fixture = yield* makeControllableSpawner({
            beforeKillComplete: (spawnIndex) =>
              spawnIndex === 1
                ? Deferred.succeed(firstKillEntered, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseFirstKill)),
                  )
                : Effect.void,
          });
          const { runtime, settingsService } = yield* buildWithSettings({
            spawner: fixture.spawner,
          });

          yield* runtime.applyConfig(tunnelConfig);
          const first = yield* fixture.takeSpawned;
          yield* first.register("quic");
          yield* Stream.runHead(runtime.tunnelConnected);

          yield* settingsService.updateSettings({ relayForceHttp2: true });
          const second = yield* fixture.takeSpawned;
          yield* second.register("http2");
          // Wait until B's registration starts stopping A asynchronously and pauses in A's exit.
          yield* Deferred.await(firstKillEntered);
          expect(fixture.liveCount()).toBe(2);

          // Toggle back off while A has not finished exiting: C must NOT spawn yet!
          yield* settingsService.updateSettings({ relayForceHttp2: false });
          yield* TestClock.adjust(10);
          expect(Option.isNone(yield* fixture.pollSpawned)).toBe(true);
          expect(fixture.liveCount()).toBe(2);
          expect(fixture.maxConcurrentLive()).toBe(2);

          // Once A finishes exiting, C spawns cleanly and peak concurrency never exceeds 2.
          yield* Deferred.succeed(releaseFirstKill, undefined);
          yield* Deferred.await(first.killed);
          const third = yield* fixture.takeSpawned;
          expect(third.args).not.toContain("--protocol");
          expect(fixture.maxConcurrentLive()).toBe(2);

          yield* third.register("quic");
          yield* Deferred.await(second.killed);
          expect(fixture.liveCount()).toBe(1);
          expect(third.isAlive()).toBe(true);
        }),
    );

    it.effect(
      "preserves the healthy registered connector when an unregistered replacement exits early and retry spawn fails",
      () =>
        Effect.gen(function* () {
          const fixture = yield* makeControllableSpawner({
            failOnSpawnNumber: (spawnIndex) => spawnIndex === 3,
          });
          const { runtime, settingsService } = yield* buildWithSettings({
            spawner: fixture.spawner,
          });

          yield* runtime.applyConfig(tunnelConfig);
          const first = yield* fixture.takeSpawned;
          yield* first.register("quic");
          yield* Stream.runHead(runtime.tunnelConnected);

          yield* settingsService.updateSettings({ relayForceHttp2: true });
          const second = yield* fixture.takeSpawned;
          expect(first.isAlive()).toBe(true);
          expect(second.isAlive()).toBe(true);

          // Replacement B exits BEFORE registering; retry C fails to spawn.
          yield* second.crash(1);
          yield* TestClock.adjust(10);

          expect(first.isAlive()).toBe(true);
          expect(fixture.liveCount()).toBe(1);
          expect(yield* runtime.inspectConnector).toMatchObject({ pid: first.pid });
        }),
    );

    it.effect(
      "reuses the healthy registered connector with zero respawn when reversing toggle before replacement registers",
      () =>
        Effect.gen(function* () {
          const fixture = yield* makeControllableSpawner({
            failOnSpawnNumber: (spawnIndex) => spawnIndex >= 3,
          });
          const { runtime, settingsService } = yield* buildWithSettings({
            spawner: fixture.spawner,
          });

          yield* runtime.applyConfig(tunnelConfig);
          const first = yield* fixture.takeSpawned;
          yield* first.register("quic");
          yield* Stream.runHead(runtime.tunnelConnected);

          yield* settingsService.updateSettings({ relayForceHttp2: true });
          const second = yield* fixture.takeSpawned;
          expect(fixture.liveCount()).toBe(2);

          // Reverse toggle while B is unregistered: must stop B and immediately reuse healthy A!
          yield* settingsService.updateSettings({ relayForceHttp2: false });
          yield* Deferred.await(second.killed);
          yield* TestClock.adjust(10);

          expect(fixture.spawnCount()).toBe(2);
          expect(first.isAlive()).toBe(true);
          expect(second.isAlive()).toBe(false);
          expect(fixture.liveCount()).toBe(1);
          expect(yield* runtime.inspectConnector).toMatchObject({ pid: first.pid });
        }),
    );

    it.effect(
      "stops only the unregistered replacement and keeps the healthy registered connector alive when switching to another target fails",
      () =>
        Effect.gen(function* () {
          const olderClient = {
            status: "available",
            executablePath: "/managed/2025.9.0/cloudflared",
            source: "managed",
            version: "2025.9.0",
          } as const;
          const pinnedClient = {
            status: "available",
            executablePath: "/managed/pinned/cloudflared",
            source: "managed",
            version: RelayClient.CLOUDFLARED_VERSION,
          } as const;
          let installed = false;
          const releaseInstall = yield* Deferred.make<void>();
          const pinnedAttempted = yield* Deferred.make<void>();
          const fixture = yield* makeControllableSpawner({
            failOnSpawnNumber: (spawnIndex) => {
              if (spawnIndex >= 3) {
                Deferred.doneUnsafe(pinnedAttempted, Effect.void);
                return true;
              }
              return false;
            },
          });
          const relayClientLayer = Layer.succeed(
            RelayClient.RelayClient,
            RelayClient.RelayClient.of({
              resolve: Effect.sync(() => (installed ? pinnedClient : olderClient)),
              install: Deferred.await(releaseInstall).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    installed = true;
                    return pinnedClient;
                  }),
                ),
              ),
              installWithProgress: () => Effect.die("unused"),
              pruneManagedVersions: Effect.void,
            }),
          );
          const { runtime, settingsService } = yield* buildWithSettings({
            spawner: fixture.spawner,
            relayClientLayer,
          });

          yield* runtime.applyConfig(tunnelConfig);
          const first = yield* fixture.takeSpawned;
          yield* first.register("quic");
          yield* Stream.runHead(runtime.tunnelConnected);

          // Spawn unregistered B on HTTP/2 while A stays registered standby.
          yield* settingsService.updateSettings({ relayForceHttp2: true });
          const second = yield* fixture.takeSpawned;
          expect(fixture.liveCount()).toBe(2);

          // Trigger pinned binary switch (matches neither A nor B) whose spawn fails!
          yield* Deferred.succeed(releaseInstall, undefined);
          yield* Deferred.await(pinnedAttempted);
          yield* Deferred.await(second.killed);
          yield* TestClock.adjust(10);

          expect(first.isAlive()).toBe(true);
          expect(second.isAlive()).toBe(false);
          expect(fixture.liveCount()).toBe(1);
          expect(yield* runtime.inspectConnector).toMatchObject({ pid: first.pid });
        }),
    );

    it.effect(
      "preserves the same auto connector PID on repeated applyConfig after self-negotiating HTTP/2",
      () =>
        Effect.gen(function* () {
          const fixture = yield* makeControllableSpawner();
          const { runtime } = yield* buildWithSettings({ spawner: fixture.spawner });

          const initial = yield* runtime.applyConfig(tunnelConfig);
          const first = yield* fixture.takeSpawned;
          expect(initial).toMatchObject({ status: "running", pid: first.pid });

          // Auto connector self-negotiates HTTP/2 and records http2Ref=true.
          yield* first.register("http2");
          yield* Stream.runHead(runtime.tunnelConnected);

          // Re-applying the same config must keep the exact same healthy PID without restarting.
          const reapplied = yield* runtime.applyConfig(tunnelConfig);
          expect(reapplied).toMatchObject({ status: "running", pid: first.pid });
          expect(first.isAlive()).toBe(true);
          expect(fixture.spawnCount()).toBe(1);
          expect(fixture.liveCount()).toBe(1);
        }),
    );

    it.effect(
      "uses Make-Before-Break on repeated applyConfig after a failed forced HTTP/2 switch so consecutive spawn failures keep the healthy connector alive",
      () =>
        Effect.gen(function* () {
          const fixture = yield* makeControllableSpawner({
            failOnSpawnNumber: (spawnIndex) => spawnIndex >= 2,
          });
          const { runtime, settingsService } = yield* buildWithSettings({
            spawner: fixture.spawner,
          });

          yield* runtime.applyConfig(tunnelConfig);
          const first = yield* fixture.takeSpawned;
          yield* first.register("quic");
          yield* Stream.runHead(runtime.tunnelConnected);

          // First forced switch attempt (#2) fails -> healthy A stays active.
          yield* settingsService.updateSettings({ relayForceHttp2: true });
          yield* TestClock.adjust(10);
          expect(first.isAlive()).toBe(true);
          expect(yield* runtime.inspectConnector).toMatchObject({ pid: first.pid });

          // Repeated applyConfig(sameConfig) attempts #3 (also fails) -> healthy A MUST remain alive!
          const reapplied = yield* runtime.applyConfig(tunnelConfig);
          expect(reapplied).toMatchObject({ status: "running", pid: first.pid });
          expect(first.isAlive()).toBe(true);
          expect(fixture.liveCount()).toBe(1);
          expect(yield* runtime.inspectConnector).toMatchObject({ pid: first.pid });
        }),
    );

    it.effect(
      "serializes HTTP/2 fallback writes against clearHttp2Fallback on real filesystem so a paused rename cannot resurrect http2 on restart",
      () =>
        Effect.gen(function* () {
          const realFs = yield* FileSystem.FileSystem;
          const baseDir = yield* realFs.makeTempDirectoryScoped({
            prefix: "t3-http2-fallback-race-",
          });
          const renameEntered = yield* Deferred.make<void>();
          const releaseRename = yield* Deferred.make<void>();
          let pausedOnce = false;

          const gatingFsLayer = Layer.succeed(
            FileSystem.FileSystem,
            FileSystem.FileSystem.of({
              ...realFs,
              rename: (oldPath, newPath) =>
                Effect.gen(function* () {
                  if (!pausedOnce && newPath.endsWith("cloud-endpoint-http2-fallback.bin")) {
                    pausedOnce = true;
                    yield* Deferred.succeed(renameEntered, undefined);
                    yield* Deferred.await(releaseRename);
                  }
                  return yield* realFs.rename(oldPath, newPath);
                }),
            }),
          );

          const serverConfigLayer = ServerConfig.layerTest(process.cwd(), baseDir);
          const buildRuntimeWithRealSecrets = (
            spawner: ReturnType<typeof ChildProcessSpawner.make>,
            fsLayer: Layer.Layer<FileSystem.FileSystem>,
            initialRelayForceHttp2 = false,
          ) =>
            Effect.gen(function* () {
              const settingsContext = yield* Layer.build(
                ServerSettings.layerTest({ relayForceHttp2: initialRelayForceHttp2 }).pipe(
                  Layer.orDie,
                ),
              );
              const settingsService = yield* Effect.service(
                ServerSettings.ServerSettingsService,
              ).pipe(Effect.provide(settingsContext));
              const realSecretStoreLayer = ServerSecretStore.layer.pipe(
                Layer.provide(serverConfigLayer),
                Layer.provide(fsLayer),
                Layer.provide(NodeServices.layer),
                Layer.provide(NodeCrypto.layer),
              );
              const context = yield* Layer.build(
                ManagedEndpointRuntime.layer.pipe(
                  Layer.provide(serverConfigLayer),
                  Layer.provide(
                    Layer.mergeAll(
                      ManagedPolicy.layerTest(),
                      Layer.succeed(ServerSettings.ServerSettingsService, settingsService),
                      Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
                      Layer.succeed(HttpClient.HttpClient, unusedHttpClient),
                      layerRelayClientAvailable,
                      realSecretStoreLayer,
                      RelayClientLedger.layerTest,
                    ),
                  ),
                  Layer.provide(NodeServices.layer),
                  Layer.provide(NodeCrypto.layer),
                ),
              );
              const runtime = yield* Effect.service(
                ManagedEndpointRuntime.CloudManagedEndpointRuntime,
              ).pipe(Effect.provide(context));
              return { runtime, settingsService };
            });

          // First runtime: A self-negotiates HTTP/2 and pauses right before renaming fallback file.
          yield* Effect.gen(function* () {
            const fixture = yield* makeControllableSpawner();
            const { runtime, settingsService } = yield* buildRuntimeWithRealSecrets(
              fixture.spawner,
              gatingFsLayer,
              false,
            );

            yield* runtime.applyConfig(tunnelConfig);
            const first = yield* fixture.takeSpawned;
            expect(first.args).not.toContain("--protocol");

            yield* first.register("http2");
            yield* Deferred.await(renameEntered);

            // Toggle ON then OFF while A's fallback rename is paused in flight.
            yield* settingsService.updateSettings({ relayForceHttp2: true });
            const second = yield* fixture.takeSpawned;
            expect(second.args.slice(-3)).toEqual(["--protocol", "http2", "run"]);

            yield* settingsService.updateSettings({ relayForceHttp2: false });
            yield* TestClock.adjust(10);

            // Release the paused rename; clearHttp2Fallback must serialize strictly AFTER it and delete it!
            yield* Deferred.succeed(releaseRename, undefined);
            yield* Deferred.await(second.killed);
            expect(first.isAlive()).toBe(true);
            expect(yield* runtime.inspectConnector).toMatchObject({ pid: first.pid });
          }).pipe(Effect.scoped);

          // Second (restarted) runtime against the exact same real secrets directory must start in `auto`!
          yield* Effect.gen(function* () {
            const fixture = yield* makeControllableSpawner();
            const { runtime } = yield* buildRuntimeWithRealSecrets(
              fixture.spawner,
              Layer.succeed(FileSystem.FileSystem, realFs),
              false,
            );
            yield* runtime.applyConfig(tunnelConfig);
            const restarted = yield* fixture.takeSpawned;
            expect(restarted.args).not.toContain("--protocol");
          }).pipe(Effect.scoped);
        }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
    );

    it.effect.each(["resolve", "spawn", "ledger"] as const)(
      "does not leak standby ownership, unpublished scope, or ledger entries when retry applyConfig is interrupted during %s",
      (pauseStage) =>
        Effect.gen(function* () {
          const pauseEntered = yield* Deferred.make<void>();
          const releasePause = yield* Deferred.make<void>();
          const trackedPids = new Set<number>();
          let resolveCount = 0;
          let trackCount = 0;

          const fixture = yield* makeControllableSpawner({
            failOnSpawnNumber: (spawnIndex) => spawnIndex === 2,
            afterHandleAcquired: (spawnIndex) =>
              pauseStage === "spawn" && spawnIndex === 3
                ? Deferred.succeed(pauseEntered, undefined).pipe(
                    Effect.andThen(Deferred.await(releasePause)),
                  )
                : Effect.void,
          });
          const relayClientLayer = Layer.succeed(
            RelayClient.RelayClient,
            RelayClient.RelayClient.of({
              resolve: Effect.gen(function* () {
                resolveCount += 1;
                if (pauseStage === "resolve" && resolveCount === 3) {
                  yield* Deferred.succeed(pauseEntered, undefined);
                  yield* Deferred.await(releasePause);
                }
                return {
                  status: "available" as const,
                  executablePath: "cloudflared",
                  source: "path" as const,
                  version: RelayClient.CLOUDFLARED_VERSION,
                };
              }),
              install: Effect.die("unused"),
              installWithProgress: () => Effect.die("unused"),
              pruneManagedVersions: Effect.void,
            }),
          );
          const ledgerLayer = Layer.succeed(
            RelayClientLedger.RelayClientLedger,
            RelayClientLedger.RelayClientLedger.of({
              track: (pid) =>
                Effect.gen(function* () {
                  trackCount += 1;
                  if (pauseStage === "ledger" && trackCount === 2) {
                    yield* Deferred.succeed(pauseEntered, undefined);
                    yield* Deferred.await(releasePause);
                  }
                  trackedPids.add(pid);
                  return Effect.sync(() => {
                    trackedPids.delete(pid);
                  });
                }),
            }),
          );

          yield* Effect.gen(function* () {
            const { runtime, settingsService } = yield* buildWithSettings({
              spawner: fixture.spawner,
              relayClientLayer,
              ledgerLayer,
            });

            // A registers -> toggle ON -> B (#2) spawn fails -> A stays active.
            yield* runtime.applyConfig(tunnelConfig);
            const first = yield* fixture.takeSpawned;
            yield* first.register("quic");
            yield* Stream.runHead(runtime.tunnelConnected);

            yield* settingsService.updateSettings({ relayForceHttp2: true });
            yield* TestClock.adjust(10);
            expect(first.isAlive()).toBe(true);
            expect(fixture.liveCount()).toBe(1);
            expect(trackedPids.size).toBe(1);

            // Re-apply same config (#3) and interrupt at the target async boundary.
            const retryFiber = yield* Effect.forkChild(runtime.applyConfig(tunnelConfig));
            yield* Deferred.await(pauseEntered);
            const interrupting = yield* Effect.forkChild(Fiber.interrupt(retryFiber), {
              startImmediately: true,
            });
            if (pauseStage === "ledger") {
              // Ledger handoff is uninterruptible to guarantee ownership; release it while interrupt is pending.
              yield* Deferred.succeed(releasePause, undefined);
            }
            yield* Fiber.join(interrupting);

            // Disabling must stop every live connector and clear the ledger completely.
            expect(yield* runtime.applyConfig(null)).toEqual({ status: "disabled" });
            expect(fixture.liveCount()).toBe(0);
            expect(trackedPids.size).toBe(0);

            // Re-enabling and toggling must stay within the <= 2 concurrency cap.
            yield* runtime.applyConfig(tunnelConfig);
            const restarted = yield* fixture.takeSpawned;
            yield* restarted.register("http2");
            yield* settingsService.updateSettings({ relayForceHttp2: false });
            const switched = yield* fixture.takeSpawned;
            yield* switched.register("quic");
            yield* Deferred.await(restarted.killed);
            expect(fixture.maxConcurrentLive()).toBeLessThanOrEqual(2);
          }).pipe(Effect.scoped);

          // Closing runtimeScope leaves zero processes and zero ledger entries.
          expect(fixture.liveCount()).toBe(0);
          expect(trackedPids.size).toBe(0);
        }),
    );

    it.effect(
      "cleans up the unpublished scope and child handle when initial spawn is interrupted after acquiring a process",
      () =>
        Effect.gen(function* () {
          const spawnAcquired = yield* Deferred.make<void>();
          const releaseSpawn = yield* Deferred.make<void>();
          const fixture = yield* makeControllableSpawner({
            afterHandleAcquired: () =>
              Deferred.succeed(spawnAcquired, undefined).pipe(
                Effect.andThen(Deferred.await(releaseSpawn)),
              ),
          });
          const { runtime } = yield* buildWithSettings({ spawner: fixture.spawner });

          const activation = yield* Effect.forkChild(runtime.applyConfig(tunnelConfig));
          yield* Deferred.await(spawnAcquired);
          expect(fixture.liveCount()).toBe(1);

          yield* Fiber.interrupt(activation);
          expect(fixture.liveCount()).toBe(0);
          expect(yield* runtime.inspectConnector).toBeNull();
        }),
    );

    it.effect(
      "does not retire the only healthy connector when a buffered registration log arrives after the replacement exited",
      () =>
        Effect.gen(function* () {
          const releaseBufferedLog = yield* Deferred.make<void>();
          const fixture = yield* makeControllableSpawner({
            failOnSpawnNumber: (spawnIndex) => spawnIndex === 3,
            beforeOutputLine: (spawnIndex) =>
              spawnIndex === 2 ? Deferred.await(releaseBufferedLog) : Effect.void,
          });
          const { runtime, settingsService } = yield* buildWithSettings({
            spawner: fixture.spawner,
          });

          yield* runtime.applyConfig(tunnelConfig);
          const first = yield* fixture.takeSpawned;
          yield* first.register("quic");
          yield* Stream.runHead(runtime.tunnelConnected);

          yield* settingsService.updateSettings({ relayForceHttp2: true });
          const second = yield* fixture.takeSpawned;
          expect(fixture.liveCount()).toBe(2);

          // B enqueues its registration log line and immediately exits before the log is processed.
          yield* second.register("http2");
          yield* second.crash(1);
          // Now release the buffered registration line; healthy A must NOT be retired and retry C fails.
          yield* Deferred.succeed(releaseBufferedLog, undefined);
          yield* TestClock.adjust(10);

          expect(first.isAlive()).toBe(true);
          expect(fixture.liveCount()).toBe(1);
          expect(yield* runtime.inspectConnector).toMatchObject({ pid: first.pid });
        }),
    );

    it.effect(
      "does not retire the only healthy connector when the registered replacement exits before handoff acquires the reconcile lock",
      () =>
        Effect.gen(function* () {
          const lockHeld = yield* Deferred.make<void>();
          const releaseLock = yield* Deferred.make<void>();
          const fixture = yield* makeControllableSpawner({
            failOnSpawnNumber: (spawnIndex) => spawnIndex === 3,
          });
          const { runtime, settingsService } = yield* buildWithSettings({
            spawner: fixture.spawner,
          });

          yield* runtime.applyConfig(tunnelConfig);
          const first = yield* fixture.takeSpawned;
          yield* first.register("quic");
          yield* Stream.runHead(runtime.tunnelConnected);

          yield* settingsService.updateSettings({ relayForceHttp2: true });
          const second = yield* fixture.takeSpawned;
          expect(fixture.liveCount()).toBe(2);

          // Hold reconcileSemaphore via restartConnector while B registers and then exits.
          const lockHolder = yield* Effect.forkChild(
            runtime.restartConnector(
              second.pid,
              Deferred.succeed(lockHeld, undefined).pipe(
                Effect.andThen(Deferred.await(releaseLock)),
                Effect.as(false),
              ),
            ),
          );
          yield* Deferred.await(lockHeld);

          // B registers (waking watchReplacementHandoff, which blocks on reconcileSemaphore) and then exits!
          yield* second.register("http2");
          yield* Stream.runHead(runtime.tunnelConnected);
          yield* second.crash(1);
          yield* TestClock.adjust(10);

          // Release reconcileSemaphore: handoff must see B exited and preserve healthy A even though C fails!
          yield* Deferred.succeed(releaseLock, undefined);
          expect(yield* Fiber.join(lockHolder)).toBe(false);
          yield* TestClock.adjust(10);

          expect(first.isAlive()).toBe(true);
          expect(fixture.liveCount()).toBe(1);
          expect(yield* runtime.inspectConnector).toMatchObject({ pid: first.pid });
        }),
    );

    it.effect.each(["registered", "timeout"] as const)(
      "does not deadlock closing runtimeScope when watchReplacementHandoff (%s) queues behind reconcileSemaphore",
      (handoffTrigger) =>
        Effect.gen(function* () {
          const lockHeld = yield* Deferred.make<void>();
          const releaseLock = yield* Deferred.make<void>();
          const trackedPids = new Set<number>();
          const fixture = yield* makeControllableSpawner();
          const ledgerLayer = Layer.succeed(
            RelayClientLedger.RelayClientLedger,
            RelayClientLedger.RelayClientLedger.of({
              track: (pid) =>
                Effect.sync(() => {
                  trackedPids.add(pid);
                  return Effect.sync(() => {
                    trackedPids.delete(pid);
                  });
                }),
            }),
          );

          const runtimeScope = yield* Scope.make();
          const { runtime, settingsService } = yield* buildWithSettings({
            spawner: fixture.spawner,
            ledgerLayer,
          }).pipe(Effect.provideService(Scope.Scope, runtimeScope));

          yield* runtime.applyConfig(tunnelConfig);
          const first = yield* fixture.takeSpawned;
          yield* first.register("quic");
          yield* Stream.runHead(runtime.tunnelConnected);

          yield* settingsService.updateSettings({ relayForceHttp2: true });
          const second = yield* fixture.takeSpawned;
          expect(fixture.liveCount()).toBe(2);
          expect(trackedPids.size).toBe(2);

          // Hold reconcileSemaphore while handoff queues behind it.
          const lockHolder = yield* Effect.forkChild(
            runtime.restartConnector(
              second.pid,
              Deferred.succeed(lockHeld, undefined).pipe(
                Effect.andThen(Deferred.await(releaseLock)),
                Effect.as(false),
              ),
            ),
          );
          yield* Deferred.await(lockHeld);

          if (handoffTrigger === "registered") {
            yield* second.register("http2");
            yield* Stream.runHead(runtime.tunnelConnected);
          } else {
            yield* TestClock.adjust(Duration.seconds(30));
          }
          yield* TestClock.adjust(10);

          // Start closing runtimeScope while reconcileSemaphore is still held, then release the lock.
          const closeFiber = yield* Effect.forkChild(Scope.close(runtimeScope, Exit.void), {
            startImmediately: true,
          });
          yield* TestClock.adjust(10);
          yield* Deferred.succeed(releaseLock, undefined);

          expect(yield* Fiber.join(lockHolder)).toBe(false);
          yield* Fiber.join(closeFiber);

          expect(first.isAlive()).toBe(false);
          expect(second.isAlive()).toBe(false);
          expect(fixture.liveCount()).toBe(0);
          expect(trackedPids.size).toBe(0);
        }),
    );

    it.effect(
      "stops both active and draining connectors cleanly when applyConfig(null) is interrupted during active async exit",
      () =>
        Effect.gen(function* () {
          const secondKillEntered = yield* Deferred.make<void>();
          const releaseSecondKill = yield* Deferred.make<void>();
          const trackedPids = new Set<number>();
          const fixture = yield* makeControllableSpawner({
            beforeKillComplete: (spawnIndex) =>
              spawnIndex === 2
                ? Deferred.succeed(secondKillEntered, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseSecondKill)),
                  )
                : Effect.void,
          });
          const ledgerLayer = Layer.succeed(
            RelayClientLedger.RelayClientLedger,
            RelayClientLedger.RelayClientLedger.of({
              track: (pid) =>
                Effect.sync(() => {
                  trackedPids.add(pid);
                  return Effect.sync(() => {
                    trackedPids.delete(pid);
                  });
                }),
            }),
          );
          const { runtime, settingsService } = yield* buildWithSettings({
            spawner: fixture.spawner,
            ledgerLayer,
          });

          yield* runtime.applyConfig(tunnelConfig);
          const first = yield* fixture.takeSpawned;
          yield* first.register("quic");
          yield* Stream.runHead(runtime.tunnelConnected);

          yield* settingsService.updateSettings({ relayForceHttp2: true });
          const second = yield* fixture.takeSpawned;
          expect(fixture.liveCount()).toBe(2);

          // Interrupt applyConfig(null) while B is blocked in async exit.
          const disableFiber = yield* Effect.forkChild(runtime.applyConfig(null));
          yield* Deferred.await(secondKillEntered);
          yield* Fiber.interrupt(disableFiber);

          // Once B's async exit unblocks, BOTH A and B must be completely stopped with 0 ledger entries.
          yield* Deferred.succeed(releaseSecondKill, undefined);
          yield* Deferred.await(first.killed);
          yield* Deferred.await(second.killed);
          yield* TestClock.adjust(10);

          expect(first.isAlive()).toBe(false);
          expect(second.isAlive()).toBe(false);
          expect(fixture.liveCount()).toBe(0);
          expect(trackedPids.size).toBe(0);
          expect(yield* runtime.inspectConnector).toBeNull();
        }),
    );

    it.effect(
      "stops both connectors when tunnel switch is interrupted during active async exit and never restores old tunnel across switch failure",
      () =>
        Effect.gen(function* () {
          const secondKillEntered = yield* Deferred.make<void>();
          const releaseSecondKill = yield* Deferred.make<void>();
          const trackedPids = new Set<number>();
          const tunnelConfig2: RelayManagedEndpointRuntimeConfig = {
            providerKind: "cloudflare_tunnel",
            connectorToken: "token-2",
            tunnelId: "tunnel-2",
            tunnelName: "t3-code-env-2",
          };
          const fixture = yield* makeControllableSpawner({
            failOnSpawnNumber: (spawnIndex) => spawnIndex >= 3,
            beforeKillComplete: (spawnIndex) =>
              spawnIndex === 2
                ? Deferred.succeed(secondKillEntered, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseSecondKill)),
                  )
                : Effect.void,
          });
          const ledgerLayer = Layer.succeed(
            RelayClientLedger.RelayClientLedger,
            RelayClientLedger.RelayClientLedger.of({
              track: (pid) =>
                Effect.sync(() => {
                  trackedPids.add(pid);
                  return Effect.sync(() => {
                    trackedPids.delete(pid);
                  });
                }),
            }),
          );
          const { runtime, settingsService } = yield* buildWithSettings({
            spawner: fixture.spawner,
            ledgerLayer,
          });

          // T1: A registered, B unregistered.
          yield* runtime.applyConfig(tunnelConfig);
          const first = yield* fixture.takeSpawned;
          yield* first.register("quic");
          yield* Stream.runHead(runtime.tunnelConnected);

          yield* settingsService.updateSettings({ relayForceHttp2: true });
          const second = yield* fixture.takeSpawned;
          expect(fixture.liveCount()).toBe(2);

          // Switch to T2 and interrupt while T1's B is blocked in async exit.
          const switchFiber = yield* Effect.forkChild(runtime.applyConfig(tunnelConfig2));
          yield* Deferred.await(secondKillEntered);
          yield* Fiber.interrupt(switchFiber);

          // Release B's exit: both T1 connectors A and B must exit completely.
          yield* Deferred.succeed(releaseSecondKill, undefined);
          yield* Deferred.await(first.killed);
          yield* Deferred.await(second.killed);
          yield* TestClock.adjust(10);

          expect(first.isAlive()).toBe(false);
          expect(second.isAlive()).toBe(false);
          expect(fixture.liveCount()).toBe(0);
          expect(trackedPids.size).toBe(0);

          // Subsequent toggle / T2 retry spawn failure must NEVER resurrect T1's A.
          yield* settingsService.updateSettings({ relayForceHttp2: false });
          const retryStatus = yield* runtime.applyConfig(tunnelConfig2);
          expect(retryStatus).toMatchObject({ status: "failed", failure: "spawn-failed" });
          expect(first.isAlive()).toBe(false);
          expect(fixture.liveCount()).toBe(0);
          expect(trackedPids.size).toBe(0);
          expect(yield* runtime.inspectConnector).toBeNull();
        }),
    );
  });
});
