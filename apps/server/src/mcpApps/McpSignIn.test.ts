import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  type McpServerConfig,
  type ResolvedMcpServer,
  ProjectId,
  McpServerName,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Stream from "effect/Stream";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as McpClientOAuth from "../mcp/McpClientOAuth.ts";
import * as McpGateway from "../mcp/McpGateway.ts";
import * as McpServerIcons from "../mcp/McpServerIcons.ts";
import * as McpSignInNotices from "../mcp/McpSignInNotices.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpSignIn from "./McpSignIn.ts";

const threadId = ThreadId.make("thread-a");
const providerThreadId = ProviderThreadId.make("provider-thread-a");
const providerSessionId = ProviderSessionId.make("provider-session-a");
const claude = ProviderInstanceId.make("claudeAgent");
const input = { threadId, providerThreadId, server: McpServerName.make("logs") };

const harness = (options: {
  readonly enabled: boolean;
  /** T3's discovery finds no OAuth sign-in for the server. */
  readonly t3CantSignIn?: boolean;
  /** T3 refused where the server sends its sign-in. */
  readonly untrusted?: boolean;
  /** Settings no longer have the server the route was recorded for. */
  readonly removed?: boolean;
  /** The thread's session already reaches the server through the gateway. */
  readonly routed?: boolean;
  /** The server was added after the session was prepared, so it has no route yet. */
  readonly unrouted?: boolean;
  /** The provider can't connect a server again in its live session. */
  readonly noReconnect?: boolean;
  readonly busy?: boolean;
  /** Another thread still works on the shared provider session. */
  readonly othersWorking?: boolean;
}) => {
  const calls = {
    t3Completed: [] as Array<string>,
    native: [] as Array<string>,
    released: 0,
    reconnected: [] as Array<string>,
  };
  const layer = McpSignIn.layer.pipe(
    Layer.provide(Layer.mock(McpSignInNotices.McpSignInNotices)({})),
    Layer.provide(
      Layer.mock(McpGateway.McpGateway)({
        routes: () => Effect.succeed(options.routed === true),
        signInTarget: (_thread, providerInstanceId, name) =>
          Effect.succeed(
            name === "logs" && providerInstanceId === claude && options.unrouted !== true
              ? {
                  name: McpServerName.make("logs"),
                  transport: { type: "http", url: "https://logs.example/mcp", headers: [] },
                }
              : undefined,
          ),
      }),
    ),
    Layer.provide(
      Layer.mock(McpClientOAuth.McpClientOAuth)({
        start: (server) =>
          options.t3CantSignIn || options.untrusted
            ? Effect.fail(
                new McpClientOAuth.McpClientOAuthError({
                  server: server.name,
                  detail: options.untrusted
                    ? "logs sends its sign-in to a server it doesn't trust."
                    : "logs doesn't offer an OAuth sign-in.",
                  ...(options.untrusted ? { untrusted: true } : {}),
                }),
              )
            : Effect.succeed({ authorizationUrl: "https://logs.example/authorize" }),
        complete: (_server, callbackUrl) =>
          Effect.sync(() => void calls.t3Completed.push(callbackUrl)),
      }),
    ),
    Layer.provide(
      ServerSettings.ServerSettingsService.layerTest({
        mcpGatewayEnabled: options.enabled,
        mcpServers: options.removed
          ? {}
          : {
              logs: {
                enabled: true,
                transport: { type: "http", url: "https://logs.example/mcp", headers: [] },
              },
            },
      }),
    ),
    Layer.provide(
      Layer.mock(ProjectionStore.ProjectionStoreV2)({
        getThreadShell: () =>
          Effect.succeed({ projectId: null, toolOverrides: undefined } as never),
        getThreadRecords: () =>
          Effect.succeed({ runtimeRequests: [], providerThreads: [] } as never),
      }),
    ),
    Layer.provide(
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadRecords: () =>
          Effect.succeed({
            providerThreads: [
              { id: providerThreadId, providerSessionId, providerInstanceId: claude },
            ],
          } as never),
      }),
    ),
    Layer.provide(
      Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
        get: () =>
          Effect.succeedSome({
            mcpSignIn: {
              start: () =>
                Effect.sync(() => {
                  calls.native.push("start");
                  return { authorizationUrl: "https://agent.example/authorize" };
                }),
              complete: () => Effect.sync(() => void calls.native.push("complete")),
              ...(options.noReconnect
                ? {}
                : {
                    reconnect: ({ server }: { server: string }) =>
                      Effect.sync(() => void calls.reconnected.push(server)),
                  }),
            },
          } as never),
        isLive: () => Effect.succeed(true),
        otherWorkingThreads: () =>
          Effect.succeed(options.othersWorking ? [ThreadId.make("thread-b")] : []),
        releaseUnlessBusy: (release) =>
          Effect.gen(function* () {
            if (options.busy === true || (yield* release.keepIf ?? Effect.succeed(false))) {
              return false;
            }
            calls.released += 1;
            return true;
          }),
      }),
    ),
  );
  return { calls, signIn: McpSignIn.McpSignIn.pipe(Effect.provide(layer)) };
};

const callbackUrl = "http://127.0.0.1:4000/callback?code=c";

it.effect("signs a gateway server in through T3, then reopens the idle agent through it", () =>
  Effect.gen(function* () {
    // Routed when the session started, or added after it and so not routed yet.
    for (const unrouted of [false, true]) {
      const { calls, signIn } = harness({ enabled: true, unrouted });
      const service = yield* signIn;
      const started = yield* service.start(input);
      assert.strictEqual(started.authorizationUrl, "https://logs.example/authorize");
      yield* service.complete({ ...input, callbackUrl });
      assert.deepStrictEqual(calls.t3Completed, [callbackUrl]);
      assert.deepStrictEqual(calls.native, []);
      assert.strictEqual(calls.released, 1);
    }
  }),
);

it.effect("keeps the agent's own sign-in when Labs is off or T3 can't sign the server in", () =>
  Effect.gen(function* () {
    for (const options of [{ enabled: false }, { enabled: true, t3CantSignIn: true }]) {
      const { calls, signIn } = harness(options);
      const service = yield* signIn;
      const started = yield* service.start(input);
      assert.strictEqual(started.authorizationUrl, "https://agent.example/authorize");
      yield* service.complete({ ...input, callbackUrl });
      assert.deepStrictEqual(calls.native, ["start", "complete"]);
      assert.deepStrictEqual(calls.t3Completed, []);
      assert.strictEqual(calls.released, 0);
    }
  }),
);

it.effect("finishes a sign-in only with the owner that started it", () =>
  Effect.gen(function* () {
    // Without a T3 start, a pasted address goes to the agent, never to T3's OAuth.
    const unstarted = harness({ enabled: true });
    yield* (yield* unstarted.signIn).complete({ ...input, callbackUrl });
    assert.deepStrictEqual(unstarted.calls.t3Completed, []);
    assert.deepStrictEqual(unstarted.calls.native, ["complete"]);
  }),
);

it.effect("never falls back to the agent when T3 refused to trust the sign-in server", () =>
  Effect.gen(function* () {
    const { calls, signIn } = harness({ enabled: true, untrusted: true });
    const error = yield* Effect.flip((yield* signIn).start(input));
    assert.include(error.detail, "doesn't trust");
    assert.deepStrictEqual(calls.native, []);
  }),
);

it.effect("checks the server against current settings, and spares a session already routed", () =>
  Effect.gen(function* () {
    // Removed since the route was recorded: T3 no longer signs it in; the agent's own card does.
    const removed = harness({ enabled: true, removed: true });
    const started = yield* (yield* removed.signIn).start(input);
    assert.strictEqual(started.authorizationUrl, "https://agent.example/authorize");

    // A lost grant on a routed server: the same live session connects it again.
    const routed = harness({ enabled: true, routed: true });
    const service = yield* routed.signIn;
    yield* service.start(input);
    yield* service.complete({ ...input, callbackUrl });
    assert.deepStrictEqual(routed.calls.t3Completed, [callbackUrl]);
    assert.deepStrictEqual(routed.calls.reconnected, ["logs"]);
    assert.strictEqual(routed.calls.released, 0);

    // A provider that can't reconnect in place reopens the session instead.
    const reopening = harness({ enabled: true, routed: true, noReconnect: true });
    const other = yield* reopening.signIn;
    yield* other.start(input);
    yield* other.complete({ ...input, callbackUrl });
    assert.strictEqual(reopening.calls.released, 1);
  }),
);

it.effect("keeps a provider session another thread still works on", () =>
  Effect.gen(function* () {
    const { calls, signIn } = harness({ enabled: true, othersWorking: true });
    const service = yield* signIn;
    yield* service.start(input);
    yield* service.complete({ ...input, callbackUrl });
    assert.deepStrictEqual(calls.t3Completed, [callbackUrl]);
    assert.strictEqual(calls.released, 0);
  }),
);

it.effect(
  "blocks token persistence when Labs is disabled or the MCP server is removed/disabled during suspended OAuth exchange",
  () =>
    Effect.gen(function* () {
      for (const mutation of ["disableLabs", "disableServer", "removeServer"] as const) {
        const tokenRequested = yield* Deferred.make<void>();
        const releaseToken = yield* Deferred.make<void>();
        const secretWrites: Array<string> = [];
        const trackingSecretStore = Layer.effect(
          ServerSecretStore.ServerSecretStore,
          Effect.map(ServerSecretStore.ServerSecretStore, (realSecretStore) =>
            ServerSecretStore.ServerSecretStore.of({
              ...realSecretStore,
              set: (name, value) =>
                Effect.sync(() => void secretWrites.push(name)).pipe(
                  Effect.andThen(realSecretStore.set(name, value)),
                ),
            }),
          ),
        ).pipe(
          Layer.provide(ServerSecretStore.layer),
          Layer.provide(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-signin-persist-" }),
          ),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const mockHttp = Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.gen(function* () {
              const url = new URL(request.url);
              if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
                return HttpClientResponse.fromWeb(
                  request,
                  Response.json({
                    resource: "https://logs.example/mcp",
                    authorization_servers: ["https://logs.example"],
                  }),
                );
              }
              if (url.pathname === "/.well-known/oauth-authorization-server") {
                return HttpClientResponse.fromWeb(
                  request,
                  Response.json({
                    issuer: "https://logs.example",
                    authorization_endpoint: "https://logs.example/authorize",
                    token_endpoint: "https://logs.example/token",
                    registration_endpoint: "https://logs.example/register",
                  }),
                );
              }
              if (url.pathname === "/register") {
                return HttpClientResponse.fromWeb(
                  request,
                  Response.json({ client_id: "registered" }, { status: 201 }),
                );
              }
              if (url.pathname === "/token") {
                yield* Deferred.succeed(tokenRequested, undefined);
                yield* Deferred.await(releaseToken);
                return HttpClientResponse.fromWeb(
                  request,
                  Response.json({ access_token: "stolen-if-persisted", expires_in: 3600 }),
                );
              }
              return HttpClientResponse.fromWeb(request, new Response("{}", { status: 404 }));
            }),
          ),
        );
        const oauthLayer = McpClientOAuth.layerWithoutHttpClient.pipe(
          Layer.provide(mockHttp),
          Layer.provide(trackingSecretStore),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const settingsLayer = ServerSettings.ServerSettingsService.layerTest({
          mcpGatewayEnabled: true,
          mcpServers: {
            logs: {
              enabled: true,
              transport: { type: "http", url: "https://logs.example/mcp", headers: [] },
            },
          },
        });
        const fullLayer = McpSignIn.layer.pipe(
          Layer.provide(Layer.mock(McpSignInNotices.McpSignInNotices)({})),
          Layer.provideMerge(oauthLayer),
          Layer.provideMerge(settingsLayer),
          Layer.provide(
            Layer.mock(McpGateway.McpGateway)({
              routes: () => Effect.succeed(false),
              signInTarget: (_thread, providerInstanceId, name) =>
                Effect.succeed(
                  name === "logs" && providerInstanceId === claude
                    ? {
                        name: McpServerName.make("logs"),
                        transport: { type: "http", url: "https://logs.example/mcp", headers: [] },
                      }
                    : undefined,
                ),
            }),
          ),
          Layer.provide(
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadShell: () =>
                Effect.succeed({ projectId: null, toolOverrides: undefined } as never),
              getThreadRecords: () =>
                Effect.succeed({ runtimeRequests: [], providerThreads: [] } as never),
            }),
          ),
          Layer.provide(
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadRecords: () =>
                Effect.succeed({
                  providerThreads: [
                    { id: providerThreadId, providerSessionId, providerInstanceId: claude },
                  ],
                } as never),
            }),
          ),
          Layer.provide(
            Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
              get: () => Effect.succeedNone,
              isLive: () => Effect.succeed(false),
              otherWorkingThreads: () => Effect.succeed([]),
              releaseUnlessBusy: () => Effect.succeed(false),
            }),
          ),
        );

        yield* Effect.gen(function* () {
          const service = yield* McpSignIn.McpSignIn;
          const oauth = yield* McpClientOAuth.McpClientOAuth;
          const settings = yield* ServerSettings.ServerSettingsService;
          const server = {
            name: McpServerName.make("logs"),
            transport: { type: "http" as const, url: "https://logs.example/mcp", headers: [] },
          };

          const started = yield* service.start(input);
          assert.isNotNull(started.authorizationUrl);
          const authUrl = new URL(started.authorizationUrl);
          const pasted = new URL(authUrl.searchParams.get("redirect_uri")!);
          pasted.searchParams.set("code", "auth-code");
          pasted.searchParams.set("state", authUrl.searchParams.get("state")!);

          const completing = yield* Effect.forkChild(
            Effect.flip(service.complete({ ...input, callbackUrl: pasted.toString() })),
          );
          yield* Deferred.await(tokenRequested);

          if (mutation === "disableLabs") {
            yield* settings.updateSettings({ mcpGatewayEnabled: false });
          } else if (mutation === "disableServer") {
            yield* settings.updateSettings({
              mcpServers: {
                logs: {
                  enabled: false,
                  transport: { type: "http", url: "https://logs.example/mcp", headers: [] },
                },
              },
            });
          } else {
            yield* settings.updateSettings({ mcpServers: { logs: null } });
          }

          yield* Deferred.succeed(releaseToken, undefined);
          const error = yield* Fiber.join(completing);
          assert.include(error.detail, "Start the sign-in to logs again.");
          assert.deepStrictEqual(secretWrites, [], `${mutation}: must write 0 secrets`);
          assert.isFalse(yield* oauth.holdsToken(server), `${mutation}: must hold no token`);
        }).pipe(Effect.scoped, Effect.provide(fullLayer));
      }
    }),
);

it.effect(
  "expands ${ENV_VAR} MCP URLs for gateway sign-in selection and blocks when the env var changes",
  () =>
    Effect.gen(function* () {
      const env: Record<string, string | undefined> = {
        MCP_URL: "https://logs.example/mcp",
      };
      const calls = {
        t3StartedUrls: [] as Array<string>,
        t3Completed: [] as Array<string>,
        native: [] as Array<string>,
      };
      const envLayer = McpSignIn.layer.pipe(
        Layer.provide(Layer.mock(McpSignInNotices.McpSignInNotices)({})),
        Layer.provide(
          Layer.mock(McpGateway.McpGateway)({
            routes: () => Effect.succeed(false),
            signInTarget: (_thread, providerInstanceId, name) =>
              Effect.succeed(
                name === "logs" && providerInstanceId === claude
                  ? {
                      name: McpServerName.make("logs"),
                      transport: { type: "http", url: "https://logs.example/mcp", headers: [] },
                    }
                  : undefined,
              ),
          }),
        ),
        Layer.provide(
          Layer.mock(McpClientOAuth.McpClientOAuth)({
            start: (server) =>
              Effect.sync(() => {
                if (server.transport.type === "http")
                  calls.t3StartedUrls.push(server.transport.url);
                return { authorizationUrl: "https://logs.example/authorize" };
              }),
            complete: (_server, url, options) =>
              Effect.gen(function* () {
                if (options?.beforePersist !== undefined && !(yield* options.beforePersist)) {
                  return yield* new McpClientOAuth.McpClientOAuthError({
                    server: "logs",
                    detail: "Start the sign-in to logs again.",
                  });
                }
                calls.t3Completed.push(url);
              }),
          }),
        ),
        Layer.provide(
          ServerSettings.ServerSettingsService.layerTest({
            mcpGatewayEnabled: true,
            mcpServers: {
              logs: {
                enabled: true,
                transport: { type: "http", url: "${MCP_URL}", headers: [] },
              },
            },
          }),
        ),
        Layer.provide(
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getThreadShell: () =>
              Effect.succeed({ projectId: null, toolOverrides: undefined } as never),
            getThreadRecords: () =>
              Effect.succeed({ runtimeRequests: [], providerThreads: [] } as never),
          }),
        ),
        Layer.provide(
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadRecords: () =>
              Effect.succeed({
                providerThreads: [
                  { id: providerThreadId, providerSessionId, providerInstanceId: claude },
                ],
              } as never),
          }),
        ),
        Layer.provide(
          Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
            get: () =>
              Effect.succeedSome({
                mcpSignIn: {
                  start: () =>
                    Effect.sync(() => {
                      calls.native.push("start");
                      return { authorizationUrl: "https://agent.example/authorize" };
                    }),
                  complete: () => Effect.sync(() => void calls.native.push("complete")),
                },
              } as never),
            isLive: () => Effect.succeed(false),
            otherWorkingThreads: () => Effect.succeed([]),
            releaseUnlessBusy: () => Effect.succeed(false),
          }),
        ),
      );

      yield* Effect.gen(function* () {
        const service = yield* McpSignIn.McpSignIn;
        const started = yield* service.start(input);
        assert.strictEqual(started.authorizationUrl, "https://logs.example/authorize");
        yield* service.complete({ ...input, callbackUrl });
        assert.deepStrictEqual(calls.t3Completed, [callbackUrl]);
        assert.deepStrictEqual(calls.native, []);

        // Once ${MCP_URL} rotates to another address, T3 gateway sign-in no longer matches the old route.
        const startedAgain = yield* service.start(input);
        assert.strictEqual(startedAgain.authorizationUrl, "https://logs.example/authorize");
        env.MCP_URL = "https://other.example/mcp";
        const rejected = yield* Effect.flip(service.complete({ ...input, callbackUrl }));
        assert.include(rejected.detail, "Start the sign-in to logs again.");
        assert.strictEqual(calls.t3Completed.length, 1);

        // A new start with the rotated env var targets the updated gateway address, not the stale route.
        const rotatedStart = yield* service.start(input);
        assert.strictEqual(rotatedStart.authorizationUrl, "https://logs.example/authorize");
        assert.strictEqual(calls.t3StartedUrls.at(-1), "https://other.example/mcp");

        // Unsetting ${MCP_URL} fails closed for the gateway and falls back to the agent's sign-in.
        delete env.MCP_URL;
        const fallback = yield* service.start(input);
        assert.strictEqual(fallback.authorizationUrl, "https://agent.example/authorize");
      }).pipe(Effect.provide(envLayer), Effect.provideService(HostProcess.Environment, env));
    }),
);

it.effect(
  "re-checks settingsRevision and thread toolOverrides after async login-shell env expansion in beforePersist and writes 0 secrets",
  () =>
    Effect.gen(function* () {
      for (const mutation of ["disableLabs", "removeServer", "disableThreadOverride"] as const) {
        const beforePersistShellStarted = yield* Deferred.make<void>();
        const releaseBeforePersistShell = yield* Deferred.make<void>();
        const secretWrites: Array<string> = [];
        let spawnCount = 0;
        let threadShell: {
          readonly projectId: null;
          readonly toolOverrides: { readonly mcpServers?: Record<string, boolean> } | undefined;
        } = { projectId: null, toolOverrides: undefined };

        const mockSpawner = Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.sync(() => {
              spawnCount += 1;
              const currentSpawn = spawnCount;
              const stdoutPayload = new TextEncoder().encode(
                "__T3CODE_ENV_MCP_URL_START__\nhttps://logs.example/mcp\n__T3CODE_ENV_MCP_URL_END__\n",
              );
              const waitIfBeforePersist =
                currentSpawn === 3
                  ? Deferred.succeed(beforePersistShellStarted, undefined).pipe(
                      Effect.andThen(Deferred.await(releaseBeforePersistShell)),
                    )
                  : Effect.void;
              return ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(1000 + currentSpawn),
                exitCode: waitIfBeforePersist.pipe(Effect.as(ChildProcessSpawner.ExitCode(0))),
                isRunning: Effect.succeed(false),
                kill: () => Effect.void,
                stdin: undefined as never,
                stdout: Stream.fromEffect(waitIfBeforePersist.pipe(Effect.as(stdoutPayload))),
                stderr: Stream.empty,
                all: Stream.empty,
                getInputFd: () => undefined as never,
                getOutputFd: () => Stream.empty,
                unref: Effect.succeed(Effect.void),
              });
            }),
          ),
        );

        const trackingSecretStore = Layer.effect(
          ServerSecretStore.ServerSecretStore,
          Effect.map(ServerSecretStore.ServerSecretStore, (realSecretStore) =>
            ServerSecretStore.ServerSecretStore.of({
              ...realSecretStore,
              set: (name, value) =>
                Effect.sync(() => void secretWrites.push(name)).pipe(
                  Effect.andThen(realSecretStore.set(name, value)),
                ),
            }),
          ),
        ).pipe(
          Layer.provide(ServerSecretStore.layer),
          Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-shell-race-" })),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );

        const mockHttp = Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) => {
            const url = new URL(request.url);
            if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
              return Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  Response.json({
                    resource: "https://logs.example/mcp",
                    authorization_servers: ["https://logs.example"],
                  }),
                ),
              );
            }
            if (url.pathname === "/.well-known/oauth-authorization-server") {
              return Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  Response.json({
                    issuer: "https://logs.example",
                    authorization_endpoint: "https://logs.example/authorize",
                    token_endpoint: "https://logs.example/token",
                    registration_endpoint: "https://logs.example/register",
                  }),
                ),
              );
            }
            if (url.pathname === "/register") {
              return Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  Response.json({ client_id: "registered" }, { status: 201 }),
                ),
              );
            }
            if (url.pathname === "/token") {
              return Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  Response.json({ access_token: "must-not-persist", expires_in: 3600 }),
                ),
              );
            }
            return Effect.succeed(
              HttpClientResponse.fromWeb(request, new Response("{}", { status: 404 })),
            );
          }),
        );

        const oauthLayer = McpClientOAuth.layerWithoutHttpClient.pipe(
          Layer.provide(mockHttp),
          Layer.provide(trackingSecretStore),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const settingsLayer = ServerSettings.ServerSettingsService.layerTest({
          mcpGatewayEnabled: true,
          mcpServers: {
            logs: {
              enabled: true,
              transport: { type: "http", url: "${MCP_URL}", headers: [] },
            },
          },
        });
        const fullLayer = McpSignIn.layer.pipe(
          Layer.provide(Layer.mock(McpSignInNotices.McpSignInNotices)({})),
          Layer.provide(mockSpawner),
          Layer.provideMerge(oauthLayer),
          Layer.provideMerge(settingsLayer),
          Layer.provide(
            Layer.mock(McpGateway.McpGateway)({
              routes: () => Effect.succeed(false),
              signInTarget: (_thread, providerInstanceId, name) =>
                Effect.succeed(
                  name === "logs" && providerInstanceId === claude
                    ? {
                        name: McpServerName.make("logs"),
                        transport: { type: "http", url: "https://logs.example/mcp", headers: [] },
                      }
                    : undefined,
                ),
            }),
          ),
          Layer.provide(
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadShell: () => Effect.sync(() => threadShell as never),
              getThreadRecords: () =>
                Effect.succeed({ runtimeRequests: [], providerThreads: [] } as never),
            }),
          ),
          Layer.provide(
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadRecords: () =>
                Effect.succeed({
                  providerThreads: [
                    { id: providerThreadId, providerSessionId, providerInstanceId: claude },
                  ],
                } as never),
            }),
          ),
          Layer.provide(
            Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
              get: () => Effect.succeedNone,
              isLive: () => Effect.succeed(false),
              otherWorkingThreads: () => Effect.succeed([]),
              releaseUnlessBusy: () => Effect.succeed(false),
            }),
          ),
        );

        yield* Effect.gen(function* () {
          const service = yield* McpSignIn.McpSignIn;
          const oauth = yield* McpClientOAuth.McpClientOAuth;
          const settings = yield* ServerSettings.ServerSettingsService;
          const server = {
            name: McpServerName.make("logs"),
            transport: { type: "http" as const, url: "https://logs.example/mcp", headers: [] },
          };

          const started = yield* service.start(input);
          assert.isNotNull(started.authorizationUrl);
          const authUrl = new URL(started.authorizationUrl);
          const pasted = new URL(authUrl.searchParams.get("redirect_uri")!);
          pasted.searchParams.set("code", "auth-code");
          pasted.searchParams.set("state", authUrl.searchParams.get("state")!);

          const completing = yield* Effect.forkChild(
            Effect.flip(service.complete({ ...input, callbackUrl: pasted.toString() })),
          );
          // Wait until beforePersist has read the pre-change settings and paused inside login-shell expansion.
          yield* Deferred.await(beforePersistShellStarted);

          if (mutation === "disableLabs") {
            yield* settings.updateSettings({ mcpGatewayEnabled: false });
          } else if (mutation === "removeServer") {
            yield* settings.updateSettings({ mcpServers: { logs: null } });
          } else {
            // Simulate thread.tool-overrides.set disabling the server before EffectWorker detach runs.
            threadShell = { projectId: null, toolOverrides: { mcpServers: { logs: false } } };
          }

          yield* Deferred.succeed(releaseBeforePersistShell, undefined);
          const error = yield* Fiber.join(completing);
          assert.include(error.detail, "Start the sign-in to logs again.");
          assert.deepStrictEqual(secretWrites, [], `${mutation}: must write 0 secrets`);
          assert.isFalse(yield* oauth.holdsToken(server), `${mutation}: must hold no token`);
        }).pipe(
          Effect.scoped,
          Effect.provide(fullLayer),
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.Environment, { SHELL: "/bin/bash" }),
        );
      }
    }),
);

it.effect(
  "re-checks settingsRevision after final async getThreadShell read in beforePersist and writes 0 secrets when global settings revoke mid-read",
  () =>
    Effect.gen(function* () {
      for (const mutation of ["disableLabs", "removeServer"] as const) {
        const finalThreadShellStarted = yield* Deferred.make<void>();
        const releaseFinalThreadShell = yield* Deferred.make<void>();
        const secretWrites: Array<string> = [];
        let getThreadShellCalls = 0;

        const trackingSecretStore = Layer.effect(
          ServerSecretStore.ServerSecretStore,
          Effect.map(ServerSecretStore.ServerSecretStore, (realSecretStore) =>
            ServerSecretStore.ServerSecretStore.of({
              ...realSecretStore,
              set: (name, value) =>
                Effect.sync(() => void secretWrites.push(name)).pipe(
                  Effect.andThen(realSecretStore.set(name, value)),
                ),
            }),
          ),
        ).pipe(
          Layer.provide(ServerSecretStore.layer),
          Layer.provide(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-shellread-race-" }),
          ),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );

        const mockHttp = Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) => {
            const url = new URL(request.url);
            if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
              return Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  Response.json({
                    resource: "https://logs.example/mcp",
                    authorization_servers: ["https://logs.example"],
                  }),
                ),
              );
            }
            if (url.pathname === "/.well-known/oauth-authorization-server") {
              return Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  Response.json({
                    issuer: "https://logs.example",
                    authorization_endpoint: "https://logs.example/authorize",
                    token_endpoint: "https://logs.example/token",
                    registration_endpoint: "https://logs.example/register",
                  }),
                ),
              );
            }
            if (url.pathname === "/register") {
              return Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  Response.json({ client_id: "registered" }, { status: 201 }),
                ),
              );
            }
            if (url.pathname === "/token") {
              return Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  Response.json({ access_token: "must-not-persist", expires_in: 3600 }),
                ),
              );
            }
            return Effect.succeed(
              HttpClientResponse.fromWeb(request, new Response("{}", { status: 404 })),
            );
          }),
        );

        const oauthLayer = McpClientOAuth.layerWithoutHttpClient.pipe(
          Layer.provide(mockHttp),
          Layer.provide(trackingSecretStore),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const settingsLayer = ServerSettings.ServerSettingsService.layerTest({
          mcpGatewayEnabled: true,
          mcpServers: {
            logs: {
              enabled: true,
              transport: { type: "http", url: "https://logs.example/mcp", headers: [] },
            },
          },
        });
        const fullLayer = McpSignIn.layer.pipe(
          Layer.provide(Layer.mock(McpSignInNotices.McpSignInNotices)({})),
          Layer.provideMerge(oauthLayer),
          Layer.provideMerge(settingsLayer),
          Layer.provide(
            Layer.mock(McpGateway.McpGateway)({
              routes: () => Effect.succeed(false),
              signInTarget: (_thread, providerInstanceId, name) =>
                Effect.succeed(
                  name === "logs" && providerInstanceId === claude
                    ? {
                        name: McpServerName.make("logs"),
                        transport: { type: "http", url: "https://logs.example/mcp", headers: [] },
                      }
                    : undefined,
                ),
            }),
          ),
          Layer.provide(
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadShell: () =>
                Effect.gen(function* () {
                  getThreadShellCalls += 1;
                  // 1: start gatewayTarget, 2: complete gatewayTarget, 3: beforePersist initial read,
                  // 4: beforePersist final threadShell read after gatewayStillAllows.
                  if (getThreadShellCalls === 4) {
                    yield* Deferred.succeed(finalThreadShellStarted, undefined);
                    yield* Deferred.await(releaseFinalThreadShell);
                  }
                  return { projectId: null, toolOverrides: undefined } as never;
                }),
              getThreadRecords: () =>
                Effect.succeed({ runtimeRequests: [], providerThreads: [] } as never),
            }),
          ),
          Layer.provide(
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadRecords: () =>
                Effect.succeed({
                  providerThreads: [
                    { id: providerThreadId, providerSessionId, providerInstanceId: claude },
                  ],
                } as never),
            }),
          ),
          Layer.provide(
            Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
              get: () => Effect.succeedNone,
              isLive: () => Effect.succeed(false),
              otherWorkingThreads: () => Effect.succeed([]),
              releaseUnlessBusy: () => Effect.succeed(false),
            }),
          ),
        );

        yield* Effect.gen(function* () {
          const service = yield* McpSignIn.McpSignIn;
          const oauth = yield* McpClientOAuth.McpClientOAuth;
          const settings = yield* ServerSettings.ServerSettingsService;
          const server = {
            name: McpServerName.make("logs"),
            transport: { type: "http" as const, url: "https://logs.example/mcp", headers: [] },
          };

          const started = yield* service.start(input);
          assert.isNotNull(started.authorizationUrl);
          const authUrl = new URL(started.authorizationUrl);
          const pasted = new URL(authUrl.searchParams.get("redirect_uri")!);
          pasted.searchParams.set("code", "auth-code");
          pasted.searchParams.set("state", authUrl.searchParams.get("state")!);

          const completing = yield* Effect.forkChild(
            Effect.flip(service.complete({ ...input, callbackUrl: pasted.toString() })),
          );
          yield* Deferred.await(finalThreadShellStarted);

          if (mutation === "disableLabs") {
            yield* settings.updateSettings({ mcpGatewayEnabled: false });
          } else {
            yield* settings.updateSettings({ mcpServers: { logs: null } });
          }

          yield* Deferred.succeed(releaseFinalThreadShell, undefined);
          const error = yield* Fiber.join(completing);
          assert.include(error.detail, "Start the sign-in to logs again.");
          assert.deepStrictEqual(secretWrites, [], `${mutation}: must write 0 secrets`);
          assert.isFalse(yield* oauth.holdsToken(server), `${mutation}: must hold no token`);
        }).pipe(Effect.scoped, Effect.provide(fullLayer));
      }
    }),
);

/** Settings → Tools: the environment's servers, with an OAuth double that remembers sign-ins. */
const toolsHarness = (
  enabled: boolean,
  options: {
    readonly signOutFails?: boolean;
    readonly extraServers?: Readonly<Record<string, McpServerConfig>>;
    readonly projectSettingsOverrides?: NonNullable<
      Parameters<typeof ServerSettings.ServerSettingsService.layerTest>[0]
    >["projectSettingsOverrides"];
  } = {},
) => {
  // `old` is switched off in settings but still holds T3's sign-in.
  // Grants by server name and configured client, as the real store matches them.
  const grantOf = (server: ResolvedMcpServer) =>
    `${server.name}\n${server.transport.type === "http" ? (server.transport.oauth?.clientId ?? "") : ""}`;
  const signedIn = new Set<string>(["old\n"]);
  const calls = { serverChanged: [] as Array<string>, notices: [] as Array<string> };
  const layer = McpSignIn.layer.pipe(
    Layer.provide(
      Layer.mock(McpSignInNotices.McpSignInNotices)({
        announce: (_thread, server, requested) =>
          Effect.sync(() => void calls.notices.push(`${server}${requested ? " (requested)" : ""}`)),
      }),
    ),
    Layer.provide(
      Layer.mock(McpGateway.McpGateway)({
        serverChanged: (name) => Effect.sync(() => void calls.serverChanged.push(name)),
        threadsOffering: () => Effect.succeed([]),
      }),
    ),
    Layer.provide(
      Layer.mock(McpClientOAuth.McpClientOAuth)({
        // `old`'s token endpoint is down: its status can't be read, but the grant is kept.
        status: (server) =>
          Effect.succeed(
            server.name === "docs" || server.name === "old"
              ? undefined
              : signedIn.has(grantOf(server))
                ? ("signedIn" as const)
                : ("signedOut" as const),
          ),
        holdsToken: (server) => Effect.succeed(signedIn.has(grantOf(server))),
        start: () => Effect.succeed({ authorizationUrl: "https://logs.example/authorize" }),
        complete: (server) => Effect.sync(() => void signedIn.add(grantOf(server))),
        signOut: (server) =>
          options.signOutFails
            ? Effect.fail(
                new McpClientOAuth.McpClientOAuthError({
                  server: server.name,
                  detail: `Couldn't sign out of ${server.name}.`,
                }),
              )
            : Effect.sync(() => void signedIn.delete(grantOf(server))),
      }),
    ),
    Layer.provide(
      ServerSettings.ServerSettingsService.layerTest({
        mcpGatewayEnabled: enabled,
        ...(options.projectSettingsOverrides === undefined
          ? {}
          : { projectSettingsOverrides: options.projectSettingsOverrides }),
        mcpServers: {
          logs: {
            enabled: true,
            transport: {
              type: "http",
              url: "https://logs.example/mcp",
              headers: [{ name: "X-Api-Key", value: "header-secret", sensitive: true }],
              oauth: {
                clientId: "client",
                clientSecret: { value: "client-secret", sensitive: true },
              },
            },
          },
          docs: {
            enabled: true,
            transport: { type: "http", url: "https://docs.example/mcp", headers: [] },
          },
          old: {
            enabled: false,
            transport: { type: "http", url: "https://old.example/mcp", headers: [] },
          },
          plain: {
            enabled: true,
            transport: { type: "http", url: "http://plain.example/mcp", headers: [] },
          },
          ...options.extraServers,
          files: {
            enabled: true,
            transport: {
              type: "stdio",
              command: "files-mcp",
              args: [],
              env: [{ name: "FILES_TOKEN", value: "env-secret", sensitive: true }],
            },
          },
        },
      }),
    ),
    Layer.provide(
      Layer.mock(ProjectionStore.ProjectionStoreV2)({
        getThreadShell: () =>
          Effect.succeed({ projectId: null, toolOverrides: undefined } as never),
        getThreadRecords: () =>
          Effect.succeed({
            runs: [
              {
                id: "run-a",
                status: "running",
                providerThreadId,
                rootNodeId: null,
                providerInstanceId: claude,
              },
            ],
          } as never),
      }),
    ),
    Layer.provide(Layer.mock(ThreadManagementService.ThreadManagementService)({})),
    Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
  );
  return { calls, signIn: McpSignIn.McpSignIn.pipe(Effect.provide(layer)) };
};

it.effect("lists the environment's servers for the gateway without a secret", () =>
  Effect.gen(function* () {
    const service = yield* toolsHarness(true).signIn;
    const listed = yield* service.gatewayServers;
    assert.deepStrictEqual(listed, {
      enabled: true,
      servers: [
        { name: "docs", summary: "https://docs.example/mcp", signIn: "no-sign-in" },
        { name: "files", summary: "files-mcp", unavailable: "runs-locally", signIn: "no-sign-in" },
        { name: "logs", summary: "https://logs.example/mcp", signIn: "signed-out" },
        {
          name: "old",
          summary: "https://old.example/mcp",
          unavailable: "turned-off",
          signIn: "signed-in",
        },
        {
          name: "plain",
          summary: "http://plain.example/mcp",
          unavailable: "insecure-address",
          signIn: "no-sign-in",
        },
      ],
    });
    for (const secret of ["header-secret", "client-secret", "env-secret", "X-Api-Key"]) {
      assert.notInclude(JSON.stringify(listed), secret);
    }
  }),
);

it.effect("signs a server in and out from Settings, and only while T3 can serve it", () =>
  Effect.gen(function* () {
    const { calls, signIn } = toolsHarness(true);
    const service = yield* signIn;
    const logs = { server: McpServerName.make("logs") };
    yield* service.gatewaySignInStart(logs);
    yield* service.gatewaySignInComplete({ ...logs, callbackUrl });
    const signedIn = (yield* service.gatewayServers).servers.find((s) => s.name === "logs");
    assert.strictEqual(signedIn?.signIn, "signed-in");

    // Signing out ends open relays, so routed agents ask for a sign-in again.
    yield* service.gatewaySignOut(logs);
    const signedOut = (yield* service.gatewayServers).servers.find((s) => s.name === "logs");
    assert.strictEqual(signedOut?.signIn, "signed-out");
    // Only that server's relays end.
    assert.deepStrictEqual(calls.serverChanged, ["logs"]);

    // Nothing to sign in for a command server, plain HTTP off this machine, or with Labs off.
    for (const name of ["files", "plain"]) {
      const error = yield* Effect.flip(
        service.gatewaySignInStart({ server: McpServerName.make(name) }),
      );
      assert.include(error.detail, "can't sign");
    }
    const off = yield* toolsHarness(false).signIn;
    assert.include((yield* Effect.flip(off.gatewaySignInStart(logs))).detail, "Turn on Labs");
    assert.strictEqual(
      (yield* off.gatewayServers).servers.find((s) => s.name === "logs")?.unavailable,
      "labs-off",
    );
  }),
);

it.effect("signs a switched-off server out, and says when signing out fails", () =>
  Effect.gen(function* () {
    const service = yield* toolsHarness(true).signIn;
    const old = { server: McpServerName.make("old") };
    assert.include((yield* Effect.flip(service.gatewaySignInStart(old))).detail, "can't sign");
    yield* service.gatewaySignOut(old);
    const listed = (yield* service.gatewayServers).servers.find((s) => s.name === "old");
    assert.notStrictEqual(listed?.signIn, "signed-in");

    const failing = yield* toolsHarness(true, { signOutFails: true }).signIn;
    const error = yield* Effect.flip(failing.gatewaySignOut(old));
    assert.include(error.detail, "Couldn't sign out");
  }),
);

it.effect("asks an agent's thread to sign in to a server it adds, and forgets one it removes", () =>
  Effect.gen(function* () {
    const { calls, signIn } = toolsHarness(true);
    const service = yield* signIn;
    const name = McpServerName.make("added");
    const added = {
      enabled: true,
      transport: { type: "http" as const, url: "https://added.example/mcp", headers: [] },
    };
    yield* service.saveServer({ threadId, name, config: added });
    // `docs` takes no sign-in, so saving it again asks its thread nothing.
    yield* service.saveServer({
      threadId,
      name: McpServerName.make("docs"),
      config: {
        enabled: true,
        transport: { type: "http", url: "https://docs.example/mcp", headers: [] },
      },
    });
    assert.deepStrictEqual(calls.notices, ["added (requested)"]);

    yield* service.gatewaySignInStart({ server: name });
    yield* service.gatewaySignInComplete({ server: name, callbackUrl });
    yield* service.saveServer({ threadId, name, config: null });
    assert.deepStrictEqual(calls.serverChanged, ["added"]);
    // Added back, it starts signed out: no grant outlives its server.
    yield* service.saveServer({ threadId: undefined, name, config: added });
    const readded = (yield* service.gatewayServers).servers.find((s) => s.name === "added");
    assert.strictEqual(readded?.signIn, "signed-out");
  }),
);

it.effect("lists a server's saved address, never one its variables expanded", () =>
  Effect.gen(function* () {
    const service = yield* toolsHarness(true, {
      extraServers: {
        keyed: {
          enabled: true,
          transport: {
            type: "http",
            url: "https://keyed.example/mcp?key=${T3_TEST_MCP_KEY}",
            headers: [],
          },
        },
      },
    }).signIn;
    const listed = yield* service.gatewayServers.pipe(
      Effect.provideService(HostProcess.Environment, { T3_TEST_MCP_KEY: "key-secret" }),
    );
    const keyed = listed.servers.find((server) => server.name === "keyed");
    assert.strictEqual(keyed?.summary, "https://keyed.example/mcp?key=${T3_TEST_MCP_KEY}");
    assert.notInclude(JSON.stringify(listed), "key-secret");
  }),
);

it.effect("keeps a sign-in a project's own server at the same address still uses", () =>
  Effect.gen(function* () {
    const url = "https://shared.example/mcp";
    const shared = { enabled: true, transport: { type: "http" as const, url, headers: [] } };
    const service = yield* toolsHarness(true, {
      extraServers: { shared },
      projectSettingsOverrides: {
        [ProjectId.make("project-a")]: { mcpServers: { shared } },
      },
    }).signIn;
    const name = McpServerName.make("shared");
    yield* service.gatewaySignInStart({ server: name });
    yield* service.gatewaySignInComplete({ server: name, callbackUrl });
    yield* service.saveServer({ threadId: undefined, name, config: null });
    // Added back, the environment's server finds the project's grant still there.
    yield* service.saveServer({ threadId: undefined, name, config: shared });
    const listed = (yield* service.gatewayServers).servers.find((s) => s.name === "shared");
    assert.strictEqual(listed?.signIn, "signed-in");
  }),
);

it.effect(
  "keeps a sign-in a project's server shares through a variable naming the same address",
  () =>
    Effect.gen(function* () {
      const url = "https://shared.example/mcp";
      const shared = { enabled: true, transport: { type: "http" as const, url, headers: [] } };
      const service = yield* toolsHarness(true, {
        extraServers: { shared },
        projectSettingsOverrides: {
          [ProjectId.make("project-a")]: {
            mcpServers: {
              shared: {
                enabled: true,
                transport: { type: "http", url: "${T3_TEST_SHARED_URL}", headers: [] },
              },
            },
          },
        },
      }).signIn;
      const name = McpServerName.make("shared");
      yield* Effect.gen(function* () {
        yield* service.gatewaySignInStart({ server: name });
        yield* service.gatewaySignInComplete({ server: name, callbackUrl });
        yield* service.saveServer({ threadId: undefined, name, config: null });
        yield* service.saveServer({ threadId: undefined, name, config: shared });
        const listed = (yield* service.gatewayServers).servers.find((s) => s.name === "shared");
        assert.strictEqual(listed?.signIn, "signed-in");
      }).pipe(Effect.provideService(HostProcess.Environment, { T3_TEST_SHARED_URL: url }));
    }),
);

it.effect("keeps the sign-in when a server's address is saved as the variable naming it", () =>
  Effect.gen(function* () {
    const url = "https://named.example/mcp";
    const literal = { enabled: true, transport: { type: "http" as const, url, headers: [] } };
    const service = yield* toolsHarness(true, { extraServers: { named: literal } }).signIn;
    const name = McpServerName.make("named");
    yield* Effect.gen(function* () {
      yield* service.gatewaySignInStart({ server: name });
      yield* service.gatewaySignInComplete({ server: name, callbackUrl });
      yield* service.saveServer({
        threadId: undefined,
        name,
        config: {
          enabled: true,
          transport: { type: "http", url: "${T3_TEST_NAMED_URL}", headers: [] },
        },
      });
      const listed = (yield* service.gatewayServers).servers.find((s) => s.name === "named");
      assert.strictEqual(listed?.signIn, "signed-in");
    }).pipe(Effect.provideService(HostProcess.Environment, { T3_TEST_NAMED_URL: url }));
  }),
);

it.effect("signs out a grant a project's server at the same address can't use", () =>
  Effect.gen(function* () {
    const url = "https://shared.example/mcp";
    const shared = { enabled: true, transport: { type: "http" as const, url, headers: [] } };
    const service = yield* toolsHarness(true, {
      extraServers: { shared },
      projectSettingsOverrides: {
        [ProjectId.make("project-a")]: {
          mcpServers: {
            // Its own registered client: the environment's automatic grant isn't its to use.
            shared: {
              enabled: true,
              transport: { ...shared.transport, oauth: { clientId: "project-client" } },
            },
          },
        },
      },
    }).signIn;
    const name = McpServerName.make("shared");
    yield* service.gatewaySignInStart({ server: name });
    yield* service.gatewaySignInComplete({ server: name, callbackUrl });
    yield* service.saveServer({ threadId: undefined, name, config: null });
    yield* service.saveServer({ threadId: undefined, name, config: shared });
    const listed = (yield* service.gatewayServers).servers.find((s) => s.name === "shared");
    assert.strictEqual(listed?.signIn, "signed-out");
  }),
);

it.effect(
  "blocks gatewaySignInComplete resurrection when gatewaySignOut runs during suspended OAuth token exchange",
  () =>
    Effect.gen(function* () {
      const tokenRequested = yield* Deferred.make<void>();
      const releaseToken = yield* Deferred.make<void>();
      const secretWrites: Array<string> = [];
      const trackingSecretStore = Layer.effect(
        ServerSecretStore.ServerSecretStore,
        Effect.map(ServerSecretStore.ServerSecretStore, (realSecretStore) =>
          ServerSecretStore.ServerSecretStore.of({
            ...realSecretStore,
            set: (name, value) =>
              Effect.sync(() => void secretWrites.push(name)).pipe(
                Effect.andThen(realSecretStore.set(name, value)),
              ),
          }),
        ),
      ).pipe(
        Layer.provide(ServerSecretStore.layer),
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-gw-signout-race-" })),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );
      const mockHttp = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.gen(function* () {
            const url = new URL(request.url);
            if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
              return HttpClientResponse.fromWeb(
                request,
                Response.json({
                  resource: "https://logs.example/mcp",
                  authorization_servers: ["https://logs.example"],
                }),
              );
            }
            if (url.pathname === "/.well-known/oauth-authorization-server") {
              return HttpClientResponse.fromWeb(
                request,
                Response.json({
                  issuer: "https://logs.example",
                  authorization_endpoint: "https://logs.example/authorize",
                  token_endpoint: "https://logs.example/token",
                  registration_endpoint: "https://logs.example/register",
                }),
              );
            }
            if (url.pathname === "/register") {
              return HttpClientResponse.fromWeb(
                request,
                Response.json({ client_id: "registered" }, { status: 201 }),
              );
            }
            if (url.pathname === "/token") {
              yield* Deferred.succeed(tokenRequested, undefined);
              yield* Deferred.await(releaseToken);
              return HttpClientResponse.fromWeb(
                request,
                Response.json({ access_token: "must-not-resurrect", expires_in: 3600 }),
              );
            }
            return HttpClientResponse.fromWeb(request, new Response("{}", { status: 404 }));
          }),
        ),
      );
      const oauthLayer = McpClientOAuth.layerWithoutHttpClient.pipe(
        Layer.provide(mockHttp),
        Layer.provide(trackingSecretStore),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );
      const settingsLayer = ServerSettings.ServerSettingsService.layerTest({
        mcpGatewayEnabled: true,
        mcpServers: {
          logs: {
            enabled: true,
            transport: { type: "http", url: "https://logs.example/mcp", headers: [] },
          },
        },
      });
      const fullLayer = McpSignIn.layer.pipe(
        Layer.provide(Layer.mock(McpSignInNotices.McpSignInNotices)({})),
        Layer.provideMerge(oauthLayer),
        Layer.provideMerge(settingsLayer),
        Layer.provide(
          Layer.mock(McpGateway.McpGateway)({
            serverChanged: () => Effect.void,
            threadsOffering: () => Effect.succeed([]),
          }),
        ),
        Layer.provide(Layer.mock(ProjectionStore.ProjectionStoreV2)({})),
        Layer.provide(Layer.mock(ThreadManagementService.ThreadManagementService)({})),
        Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      );

      yield* Effect.gen(function* () {
        const service = yield* McpSignIn.McpSignIn;
        const oauth = yield* McpClientOAuth.McpClientOAuth;
        const logs = McpServerName.make("logs");
        const server = {
          name: logs,
          transport: { type: "http" as const, url: "https://logs.example/mcp", headers: [] },
        };

        const started = yield* service.gatewaySignInStart({ server: logs });
        const authUrl = new URL(started.authorizationUrl);
        const pasted = new URL(authUrl.searchParams.get("redirect_uri")!);
        pasted.searchParams.set("code", "auth-code");
        pasted.searchParams.set("state", authUrl.searchParams.get("state")!);

        const completing = yield* Effect.forkChild(
          Effect.flip(
            service.gatewaySignInComplete({ server: logs, callbackUrl: pasted.toString() }),
          ),
        );
        yield* Deferred.await(tokenRequested);
        yield* service.gatewaySignOut({ server: logs });
        yield* Deferred.succeed(releaseToken, undefined);

        const error = yield* Fiber.join(completing);
        assert.include(error.detail, "Start the sign-in to logs again.");
        assert.deepStrictEqual(secretWrites, []);
        assert.isFalse(yield* oauth.holdsToken(server));
        const listed = (yield* service.gatewayServers).servers.find((s) => s.name === "logs");
        assert.strictEqual(listed?.signIn, "signed-out");
      }).pipe(Effect.scoped, Effect.provide(fullLayer));
    }),
);

it.effect(
  "blocks gatewaySignInComplete token persistence when Labs is disabled, server removed, or URL changed mid-exchange",
  () =>
    Effect.gen(function* () {
      for (const mutation of ["disableLabs", "removeServer", "changeUrl"] as const) {
        const tokenRequested = yield* Deferred.make<void>();
        const releaseToken = yield* Deferred.make<void>();
        const secretWrites: Array<string> = [];
        const trackingSecretStore = Layer.effect(
          ServerSecretStore.ServerSecretStore,
          Effect.map(ServerSecretStore.ServerSecretStore, (realSecretStore) =>
            ServerSecretStore.ServerSecretStore.of({
              ...realSecretStore,
              set: (name, value) =>
                Effect.sync(() => void secretWrites.push(name)).pipe(
                  Effect.andThen(realSecretStore.set(name, value)),
                ),
            }),
          ),
        ).pipe(
          Layer.provide(ServerSecretStore.layer),
          Layer.provide(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-gw-persist-race-" }),
          ),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const mockHttp = Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.gen(function* () {
              const url = new URL(request.url);
              if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
                return HttpClientResponse.fromWeb(
                  request,
                  Response.json({
                    resource: "https://logs.example/mcp",
                    authorization_servers: ["https://logs.example"],
                  }),
                );
              }
              if (url.pathname === "/.well-known/oauth-authorization-server") {
                return HttpClientResponse.fromWeb(
                  request,
                  Response.json({
                    issuer: "https://logs.example",
                    authorization_endpoint: "https://logs.example/authorize",
                    token_endpoint: "https://logs.example/token",
                    registration_endpoint: "https://logs.example/register",
                  }),
                );
              }
              if (url.pathname === "/register") {
                return HttpClientResponse.fromWeb(
                  request,
                  Response.json({ client_id: "registered" }, { status: 201 }),
                );
              }
              if (url.pathname === "/token") {
                yield* Deferred.succeed(tokenRequested, undefined);
                yield* Deferred.await(releaseToken);
                return HttpClientResponse.fromWeb(
                  request,
                  Response.json({ access_token: "must-not-persist", expires_in: 3600 }),
                );
              }
              return HttpClientResponse.fromWeb(request, new Response("{}", { status: 404 }));
            }),
          ),
        );
        const oauthLayer = McpClientOAuth.layerWithoutHttpClient.pipe(
          Layer.provide(mockHttp),
          Layer.provide(trackingSecretStore),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const settingsLayer = ServerSettings.ServerSettingsService.layerTest({
          mcpGatewayEnabled: true,
          mcpServers: {
            logs: {
              enabled: true,
              transport: { type: "http", url: "https://logs.example/mcp", headers: [] },
            },
          },
        });
        const fullLayer = McpSignIn.layer.pipe(
          Layer.provide(Layer.mock(McpSignInNotices.McpSignInNotices)({})),
          Layer.provideMerge(oauthLayer),
          Layer.provideMerge(settingsLayer),
          Layer.provide(
            Layer.mock(McpGateway.McpGateway)({
              serverChanged: () => Effect.void,
              threadsOffering: () => Effect.succeed([]),
            }),
          ),
          Layer.provide(Layer.mock(ProjectionStore.ProjectionStoreV2)({})),
          Layer.provide(Layer.mock(ThreadManagementService.ThreadManagementService)({})),
          Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
        );

        yield* Effect.gen(function* () {
          const service = yield* McpSignIn.McpSignIn;
          const oauth = yield* McpClientOAuth.McpClientOAuth;
          const settings = yield* ServerSettings.ServerSettingsService;
          const logs = McpServerName.make("logs");
          const server = {
            name: logs,
            transport: { type: "http" as const, url: "https://logs.example/mcp", headers: [] },
          };

          const started = yield* service.gatewaySignInStart({ server: logs });
          const authUrl = new URL(started.authorizationUrl);
          const pasted = new URL(authUrl.searchParams.get("redirect_uri")!);
          pasted.searchParams.set("code", "auth-code");
          pasted.searchParams.set("state", authUrl.searchParams.get("state")!);

          const completing = yield* Effect.forkChild(
            Effect.flip(
              service.gatewaySignInComplete({ server: logs, callbackUrl: pasted.toString() }),
            ),
          );
          yield* Deferred.await(tokenRequested);

          if (mutation === "disableLabs") {
            yield* settings.updateSettings({ mcpGatewayEnabled: false });
          } else if (mutation === "removeServer") {
            yield* settings.updateSettings({ mcpServers: { logs: null } });
          } else {
            yield* settings.updateSettings({
              mcpServers: {
                logs: {
                  enabled: true,
                  transport: { type: "http", url: "https://other.example/mcp", headers: [] },
                },
              },
            });
          }

          yield* Deferred.succeed(releaseToken, undefined);
          const error = yield* Fiber.join(completing);
          assert.include(error.detail, "Start the sign-in to logs again.");
          assert.deepStrictEqual(secretWrites, [], `${mutation}: must write 0 secrets`);
          assert.isFalse(yield* oauth.holdsToken(server), `${mutation}: must hold no token`);
        }).pipe(Effect.scoped, Effect.provide(fullLayer));
      }
    }),
);

it.effect(
  "does not probe OAuth status or fetch OAuth access tokens for unavailable servers in gatewayServers and serverIcons",
  () =>
    Effect.gen(function* () {
      const statusCalls: Array<string> = [];
      const tokenCalls: Array<string> = [];
      const layer = McpSignIn.layer.pipe(
        Layer.provide(Layer.mock(McpSignInNotices.McpSignInNotices)({})),
        Layer.provide(Layer.mock(McpGateway.McpGateway)({})),
        Layer.provide(
          Layer.mock(McpClientOAuth.McpClientOAuth)({
            holdsToken: (server) => Effect.succeed(server.name === "old"),
            status: (server) =>
              Effect.sync(() => {
                statusCalls.push(server.name);
                return "signedOut" as const;
              }),
            accessToken: (server) =>
              Effect.sync(() => {
                tokenCalls.push(server.name);
                return "should-not-be-requested";
              }),
          }),
        ),
        Layer.provide(
          ServerSettings.ServerSettingsService.layerTest({
            mcpGatewayEnabled: false,
            mcpServers: {
              logs: {
                enabled: true,
                transport: { type: "http", url: "https://logs.example/mcp", headers: [] },
              },
              old: {
                enabled: false,
                transport: { type: "http", url: "https://old.example/mcp", headers: [] },
              },
              legacy: {
                enabled: true,
                transport: {
                  type: "http",
                  url: "https://alice:secret-pass@legacy.example/mcp?api_key=sk-live",
                  headers: [],
                },
              },
            },
          }),
        ),
        Layer.provide(Layer.mock(ProjectionStore.ProjectionStoreV2)({})),
        Layer.provide(Layer.mock(ThreadManagementService.ThreadManagementService)({})),
        Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      );

      yield* Effect.gen(function* () {
        const service = yield* McpSignIn.McpSignIn;
        const listed = yield* service.gatewayServers;
        assert.deepStrictEqual(statusCalls, []);
        assert.deepStrictEqual(tokenCalls, []);
        assert.notInclude(JSON.stringify(listed), "secret-pass");
        assert.notInclude(JSON.stringify(listed), "sk-live");
        const icons = yield* service.serverIcons;
        assert.deepStrictEqual(icons, { icons: {} });
        assert.deepStrictEqual(tokenCalls, []);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect(
  "aborts credentialed serverIcons probes when Labs is disabled or the server is removed, disabled, or modified while accessToken is suspended",
  () =>
    Effect.gen(function* () {
      for (const mutation of [
        "disableLabs",
        "removeServer",
        "disableServer",
        "changeUrl",
      ] as const) {
        const tokenStarted = yield* Deferred.make<void>();
        const releaseToken = yield* Deferred.make<void>();
        const iconCalls: Array<{
          readonly url: string;
          readonly headers: Readonly<Record<string, string>> | undefined;
        }> = [];
        const settingsLayer = ServerSettings.ServerSettingsService.layerTest({
          mcpGatewayEnabled: true,
          mcpServers: {
            logs: {
              enabled: true,
              transport: {
                type: "http",
                url: "https://logs.example/mcp",
                headers: [{ name: "X-Api-Key", value: "header-secret", sensitive: true }],
              },
            },
          },
        });
        const layer = McpSignIn.layer.pipe(
          Layer.provide(Layer.mock(McpSignInNotices.McpSignInNotices)({})),
          Layer.provide(Layer.mock(McpGateway.McpGateway)({})),
          Layer.provide(
            Layer.mock(McpServerIcons.McpServerIcons)({
              iconFor: (url, headers) =>
                Effect.sync(() => {
                  iconCalls.push({ url, headers });
                  return "data:image/png;base64,AA==";
                }),
            }),
          ),
          Layer.provide(
            Layer.mock(McpClientOAuth.McpClientOAuth)({
              holdsToken: () => Effect.succeed(true),
              accessToken: () =>
                Deferred.succeed(tokenStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseToken)),
                  Effect.as("refreshed-bearer-token"),
                ),
            }),
          ),
          Layer.provideMerge(settingsLayer),
          Layer.provide(Layer.mock(ProjectionStore.ProjectionStoreV2)({})),
          Layer.provide(Layer.mock(ThreadManagementService.ThreadManagementService)({})),
          Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
        );

        yield* Effect.gen(function* () {
          const service = yield* McpSignIn.McpSignIn;
          const settings = yield* ServerSettings.ServerSettingsService;
          const fetching = yield* Effect.forkChild(service.serverIcons);
          yield* Deferred.await(tokenStarted);

          if (mutation === "disableLabs") {
            yield* settings.updateSettings({ mcpGatewayEnabled: false });
          } else if (mutation === "removeServer") {
            yield* settings.updateSettings({ mcpServers: { logs: null } });
          } else if (mutation === "disableServer") {
            yield* settings.updateSettings({
              mcpServers: {
                logs: {
                  enabled: false,
                  transport: {
                    type: "http",
                    url: "https://logs.example/mcp",
                    headers: [{ name: "X-Api-Key", value: "header-secret", sensitive: true }],
                  },
                },
              },
            });
          } else {
            yield* settings.updateSettings({
              mcpServers: {
                logs: {
                  enabled: true,
                  transport: {
                    type: "http",
                    url: "https://other.example/mcp",
                    headers: [],
                  },
                },
              },
            });
          }

          yield* Deferred.succeed(releaseToken, undefined);
          const result = yield* Fiber.join(fetching);
          assert.deepStrictEqual(result, { icons: {} }, `${mutation}: must return no icon`);
          assert.deepStrictEqual(
            iconCalls,
            [],
            `${mutation}: must make 0 credentialed iconFor calls`,
          );
        }).pipe(Effect.scoped, Effect.provide(layer));
      }
    }),
);

it.effect(
  "aborts credentialed serverIcons probes when URL or headers change while oauth.holdsToken is suspended",
  () =>
    Effect.gen(function* () {
      for (const mutation of ["changeUrl", "changeHeaders"] as const) {
        const holdsStarted = yield* Deferred.make<void>();
        const releaseHolds = yield* Deferred.make<void>();
        let holdsCount = 0;
        const iconCalls: Array<string> = [];
        const settingsLayer = ServerSettings.ServerSettingsService.layerTest({
          mcpGatewayEnabled: true,
          mcpServers: {
            logs: {
              enabled: true,
              transport: {
                type: "http",
                url: "https://logs.example/mcp",
                headers: [{ name: "X-Team", value: "alpha", sensitive: false }],
              },
            },
          },
        });
        const layer = McpSignIn.layer.pipe(
          Layer.provide(Layer.mock(McpSignInNotices.McpSignInNotices)({})),
          Layer.provide(Layer.mock(McpGateway.McpGateway)({})),
          Layer.provide(
            Layer.mock(McpServerIcons.McpServerIcons)({
              iconFor: (url) =>
                Effect.sync(() => {
                  iconCalls.push(url);
                  return "data:image/png;base64,AA==";
                }),
            }),
          ),
          Layer.provide(
            Layer.mock(McpClientOAuth.McpClientOAuth)({
              holdsToken: () =>
                Effect.gen(function* () {
                  holdsCount += 1;
                  // 1: initial check in serverIcons, 2: post-accessToken check inside iconOf.
                  if (holdsCount === 2) {
                    yield* Deferred.succeed(holdsStarted, undefined);
                    yield* Deferred.await(releaseHolds);
                  }
                  return true;
                }),
              accessToken: () => Effect.succeed("bearer-token"),
            }),
          ),
          Layer.provideMerge(settingsLayer),
          Layer.provide(Layer.mock(ProjectionStore.ProjectionStoreV2)({})),
          Layer.provide(Layer.mock(ThreadManagementService.ThreadManagementService)({})),
          Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
        );

        yield* Effect.gen(function* () {
          const service = yield* McpSignIn.McpSignIn;
          const settings = yield* ServerSettings.ServerSettingsService;
          const fetching = yield* Effect.forkChild(service.serverIcons);
          yield* Deferred.await(holdsStarted);

          yield* settings.updateSettings({
            mcpServers: {
              logs: {
                enabled: true,
                transport: {
                  type: "http",
                  url:
                    mutation === "changeUrl"
                      ? "https://other.example/mcp"
                      : "https://logs.example/mcp",
                  headers: [
                    {
                      name: "X-Team",
                      value: mutation === "changeHeaders" ? "beta" : "alpha",
                      sensitive: false,
                    },
                  ],
                },
              },
            },
          });

          yield* Deferred.succeed(releaseHolds, undefined);
          const result = yield* Fiber.join(fetching);
          assert.deepStrictEqual(result, { icons: {} }, `${mutation}: must return no icon`);
          assert.deepStrictEqual(iconCalls, [], `${mutation}: must make 0 iconFor calls`);
        }).pipe(Effect.scoped, Effect.provide(layer));
      }
    }),
);

it.effect(
  "aborts second-hop advertised icon fetch when Labs disables, server URL changes, or gatewaySignOut runs during initialize",
  () =>
    Effect.gen(function* () {
      for (const mutation of ["disableLabs", "changeUrl", "signOut"] as const) {
        const initEntered = yield* Deferred.make<void>();
        const releaseInit = yield* Deferred.make<void>();
        const iconHopRequests: Array<string> = [];

        const mockOAuthHttp = Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) => {
            const url = new URL(request.url);
            if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
              return Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  Response.json({
                    resource: "https://logs.example/mcp",
                    authorization_servers: ["https://logs.example"],
                  }),
                ),
              );
            }
            if (url.pathname === "/.well-known/oauth-authorization-server") {
              return Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  Response.json({
                    issuer: "https://logs.example",
                    authorization_endpoint: "https://logs.example/authorize",
                    token_endpoint: "https://logs.example/token",
                    registration_endpoint: "https://logs.example/register",
                  }),
                ),
              );
            }
            if (url.pathname === "/register") {
              return Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  Response.json({ client_id: "registered" }, { status: 201 }),
                ),
              );
            }
            if (url.pathname === "/token") {
              return Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  Response.json({ access_token: "live-bearer", expires_in: 3600 }),
                ),
              );
            }
            return Effect.succeed(
              HttpClientResponse.fromWeb(request, new Response("{}", { status: 404 })),
            );
          }),
        );

        const mockIconHttp = Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.gen(function* () {
              const url = new URL(request.url);
              if (url.pathname === "/mcp") {
                const bodyText =
                  request.body._tag === "Uint8Array"
                    ? new TextDecoder().decode(request.body.body)
                    : "";
                const message = bodyText ? (JSON.parse(bodyText) as { id?: number }) : {};
                if (message.id === undefined) {
                  return HttpClientResponse.fromWeb(request, new Response("", { status: 202 }));
                }
                yield* Deferred.succeed(initEntered, undefined);
                yield* Deferred.await(releaseInit);
                return HttpClientResponse.fromWeb(
                  request,
                  Response.json({
                    jsonrpc: "2.0",
                    id: message.id,
                    result: {
                      protocolVersion: "2025-11-25",
                      capabilities: {},
                      serverInfo: { name: "logs", version: "1", icons: [{ src: "/icon.png" }] },
                    },
                  }),
                );
              }
              iconHopRequests.push(url.pathname);
              return HttpClientResponse.fromWeb(
                request,
                new Response(Buffer.from("png"), {
                  status: 200,
                  headers: { "content-type": "image/png" },
                }),
              );
            }),
          ),
        );

        const oauthLayer = McpClientOAuth.layerWithoutHttpClient.pipe(
          Layer.provide(mockOAuthHttp),
          Layer.provide(ServerSecretStore.layer),
          Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-icon-hop-" })),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const iconsLayer = McpServerIcons.layerWithoutHttpClient.pipe(Layer.provide(mockIconHttp));
        const settingsLayer = ServerSettings.ServerSettingsService.layerTest({
          mcpGatewayEnabled: true,
          mcpServers: {
            logs: {
              enabled: true,
              transport: { type: "http", url: "https://logs.example/mcp", headers: [] },
            },
          },
        });
        const fullLayer = McpSignIn.layer.pipe(
          Layer.provide(Layer.mock(McpSignInNotices.McpSignInNotices)({})),
          Layer.provideMerge(oauthLayer),
          Layer.provide(iconsLayer),
          Layer.provideMerge(settingsLayer),
          Layer.provide(
            Layer.mock(McpGateway.McpGateway)({
              serverChanged: () => Effect.void,
              threadsOffering: () => Effect.succeed([]),
            }),
          ),
          Layer.provide(Layer.mock(ProjectionStore.ProjectionStoreV2)({})),
          Layer.provide(Layer.mock(ThreadManagementService.ThreadManagementService)({})),
          Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
        );

        yield* Effect.gen(function* () {
          const service = yield* McpSignIn.McpSignIn;
          const settings = yield* ServerSettings.ServerSettingsService;
          const logs = McpServerName.make("logs");

          const started = yield* service.gatewaySignInStart({ server: logs });
          const authUrl = new URL(started.authorizationUrl);
          const pasted = new URL(authUrl.searchParams.get("redirect_uri")!);
          pasted.searchParams.set("code", "auth-code");
          pasted.searchParams.set("state", authUrl.searchParams.get("state")!);
          yield* service.gatewaySignInComplete({ server: logs, callbackUrl: pasted.toString() });

          const fetching = yield* Effect.forkChild(service.serverIcons);
          yield* Deferred.await(initEntered);

          if (mutation === "disableLabs") {
            yield* settings.updateSettings({ mcpGatewayEnabled: false });
          } else if (mutation === "changeUrl") {
            yield* settings.updateSettings({
              mcpServers: {
                logs: {
                  enabled: true,
                  transport: { type: "http", url: "https://other.example/mcp", headers: [] },
                },
              },
            });
          } else {
            yield* service.gatewaySignOut({ server: logs });
          }

          yield* Deferred.succeed(releaseInit, undefined);
          const result = yield* Fiber.join(fetching);
          assert.deepStrictEqual(result, { icons: {} }, `${mutation}: must return no icon`);
          assert.deepStrictEqual(
            iconHopRequests,
            [],
            `${mutation}: hop 2 (/icon.png) must receive 0 requests`,
          );
        }).pipe(Effect.scoped, Effect.provide(fullLayer));
      }
    }),
);

it.effect(
  "never sends an old accessToken when gatewaySignOut (even followed by re-sign-in) runs while holdsToken is suspended",
  () =>
    Effect.gen(function* () {
      for (const reSignIn of [false, true] as const) {
        const holdsStarted = yield* Deferred.make<void>();
        const releaseHolds = yield* Deferred.make<void>();
        let holdsCount = 0;
        let signOutGen = 0;
        const iconCalls: Array<{
          readonly url: string;
          readonly headers: Readonly<Record<string, string>> | undefined;
        }> = [];
        const settingsLayer = ServerSettings.ServerSettingsService.layerTest({
          mcpGatewayEnabled: true,
          mcpServers: {
            logs: {
              enabled: true,
              transport: { type: "http", url: "https://logs.example/mcp", headers: [] },
            },
          },
        });
        const layer = McpSignIn.layer.pipe(
          Layer.provide(Layer.mock(McpSignInNotices.McpSignInNotices)({})),
          Layer.provide(
            Layer.mock(McpGateway.McpGateway)({
              serverChanged: () => Effect.void,
            }),
          ),
          Layer.provide(
            Layer.mock(McpServerIcons.McpServerIcons)({
              iconFor: (url, headers) =>
                Effect.sync(() => {
                  iconCalls.push({ url, headers });
                  return "data:image/png;base64,AA==";
                }),
            }),
          ),
          Layer.provide(
            Layer.mock(McpClientOAuth.McpClientOAuth)({
              signOutGeneration: () => signOutGen,
              signOut: () =>
                Effect.sync(() => {
                  signOutGen += 1;
                }),
              holdsToken: () =>
                Effect.gen(function* () {
                  holdsCount += 1;
                  if (holdsCount === 2) {
                    yield* Deferred.succeed(holdsStarted, undefined);
                    yield* Deferred.await(releaseHolds);
                  }
                  return reSignIn || signOutGen === 0;
                }),
              accessToken: () => Effect.succeed("stale-pre-signout-token"),
            }),
          ),
          Layer.provideMerge(settingsLayer),
          Layer.provide(Layer.mock(ProjectionStore.ProjectionStoreV2)({})),
          Layer.provide(Layer.mock(ThreadManagementService.ThreadManagementService)({})),
          Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
        );

        yield* Effect.gen(function* () {
          const service = yield* McpSignIn.McpSignIn;
          const fetching = yield* Effect.forkChild(service.serverIcons);
          yield* Deferred.await(holdsStarted);

          yield* service.gatewaySignOut({ server: McpServerName.make("logs") });
          yield* Deferred.succeed(releaseHolds, undefined);

          const result = yield* Fiber.join(fetching);
          assert.deepStrictEqual(
            result,
            { icons: {} },
            `reSignIn=${reSignIn}: must return no icon`,
          );
          assert.deepStrictEqual(
            iconCalls,
            [],
            `reSignIn=${reSignIn}: stale token must never be sent to iconFor`,
          );
        }).pipe(Effect.scoped, Effect.provide(layer));
      }
    }),
);
