import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type { ManagedPolicyDocument } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as RelayTracing from "@t3tools/shared/relayTracing";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { FetchHttpClient, HttpServerRequest } from "effect/http";
import { OtlpSerialization, OtlpTracer } from "effect/observability";

import * as ServerConfig from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { relayLayer } from "./relayTracing.ts";
import { traceAuthenticatedRelayRequest, traceLocalHandlerWork } from "./traceRelayRequest.ts";

const tracesTo = (policy?: ManagedPolicyDocument) =>
  Effect.service(RelayTracing.RelayClientTracer).pipe(
    Effect.provide(
      relayLayer(
        { serviceName: "t3code-server", runtime: "node", client: "environment-server" },
        { tracesUrl: "https://traces.example.com", tracesDataset: "relay", tracesToken: "token" },
      ).pipe(
        Layer.provide(ManagedPolicy.layerTest(policy)),
        Layer.provide(
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-relay-tracing-" }).pipe(
            Layer.provide(NodeServices.layer),
          ),
        ),
        Layer.provide(FetchHttpClient.layer),
      ),
    ),
    Effect.map(Option.isSome),
  );

it.effect("a policy with telemetry off stops relay tracing to T3 Connect", () =>
  Effect.gen(function* () {
    assert.isTrue(yield* tracesTo());
    assert.isFalse(
      yield* tracesTo({
        schemaVersion: 1,
        organization: "Example Corp",
        limits: { telemetry: false },
      }),
    );
  }),
);

it.effect("honors late login-shell telemetry opt-in after desktop startup", () =>
  Effect.gen(function* () {
    const exportedBodies: Array<string> = [];
    const env: NodeJS.ProcessEnv = {
      T3CODE_DESKTOP_SHELL_DISCOVERY_PENDING: "1",
      T3CODE_RELAY_CLIENT_OTLP_TRACES_URL: "https://traces.example.test/v1/traces",
      T3CODE_RELAY_CLIENT_OTLP_TRACES_DATASET: "relay",
      T3CODE_RELAY_CLIENT_OTLP_TRACES_TOKEN: "token",
    };
    const fakeHttp = HttpClient.make((request) =>
      Effect.sync(() => {
        if (request.body._tag === "Uint8Array") {
          exportedBodies.push(new TextDecoder().decode(request.body.body));
        }
        return HttpClientResponse.fromWeb(request, new Response(null, { status: 202 }));
      }),
    );

    const layer = relayLayer({
      serviceName: "t3code-server",
      runtime: "node",
      client: "environment-server",
    }).pipe(
      Layer.provide(ManagedPolicy.layerTest()),
      Layer.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-relay-late-opt-in-" }).pipe(
          Layer.provide(NodeServices.layer),
        ),
      ),
      Layer.provide(Layer.succeed(HttpClient.HttpClient, fakeHttp)),
      Layer.provide(Layer.succeed(HostProcess.Environment, env)),
    );

    yield* Effect.gen(function* () {
      yield* Effect.void.pipe(
        Effect.withSpan("relay.before-discovery"),
        RelayTracing.withRelayClientTracing,
      );
      delete env.T3CODE_DESKTOP_SHELL_DISCOVERY_PENDING;
      yield* Effect.void.pipe(
        Effect.withSpan("relay.default-off"),
        RelayTracing.withRelayClientTracing,
      );
      env.T3CODE_TELEMETRY_ENABLED = "true";
      yield* Effect.void.pipe(
        Effect.withSpan("relay.late-opt-in"),
        RelayTracing.withRelayClientTracing,
      );
    }).pipe(Effect.provide(layer), Effect.scoped);

    const joined = exportedBodies.join("\n");
    assert.isFalse(joined.includes("relay.before-discovery"));
    assert.isFalse(joined.includes("relay.default-off"));
    assert.isTrue(joined.includes("relay.late-opt-in"));
  }),
);

it.effect(
  "preserves user OTLP collector spans for relay operations when relay telemetry is off",
  () =>
    Effect.gen(function* () {
      const userCollectorBodies: Array<string> = [];
      const relayCollectorBodies: Array<string> = [];
      const env: NodeJS.ProcessEnv = {
        T3CODE_DESKTOP_SHELL_DISCOVERY_PENDING: "1",
        T3CODE_RELAY_CLIENT_OTLP_TRACES_URL: "https://relay-collector.example.test/v1/traces",
        T3CODE_RELAY_CLIENT_OTLP_TRACES_DATASET: "relay",
        T3CODE_RELAY_CLIENT_OTLP_TRACES_TOKEN: "token",
      };
      const fakeHttp = HttpClient.make((request) =>
        Effect.sync(() => {
          const payload =
            request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
          if (request.url.startsWith("https://user-collector.example.test")) {
            userCollectorBodies.push(payload);
          } else if (request.url.startsWith("https://relay-collector.example.test")) {
            relayCollectorBodies.push(payload);
          }
          return HttpClientResponse.fromWeb(request, new Response(null, { status: 202 }));
        }),
      );

      const userOtlpLayer = OtlpTracer.layer({
        url: "https://user-collector.example.test/v1/traces",
        resource: { serviceName: "t3code-user-otlp" },
      }).pipe(
        Layer.provide(OtlpSerialization.layerJson),
        Layer.provide(Layer.succeed(HttpClient.HttpClient, fakeHttp)),
      );

      const serverRelayLayer = relayLayer({
        serviceName: "t3code-server",
        runtime: "node",
        client: "environment-server",
      }).pipe(
        Layer.provide(ManagedPolicy.layerTest()),
        Layer.provide(
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-relay-user-otlp-" }).pipe(
            Layer.provide(NodeServices.layer),
          ),
        ),
        Layer.provide(Layer.succeed(HttpClient.HttpClient, fakeHttp)),
        Layer.provide(Layer.succeed(HostProcess.Environment, env)),
      );

      const request = HttpServerRequest.fromWeb(
        new Request("https://environment.example.test/api/orchestration/threads/thread-1"),
      );

      yield* Effect.gen(function* () {
        // Before shell discovery completes: relay telemetry is off, user OTLP receives everything.
        yield* Effect.void.pipe(Effect.withSpan("user.before-discovery"));
        yield* Effect.void.pipe(
          Effect.withSpan("relay.before-discovery"),
          RelayTracing.withRelayClientTracing,
        );

        // After shell discovery completes without opt-in: relay telemetry remains off, user OTLP still receives relay spans.
        delete env.T3CODE_DESKTOP_SHELL_DISCOVERY_PENDING;
        yield* Effect.void.pipe(Effect.withSpan("user.default-off"));
        yield* Effect.void.pipe(
          Effect.withSpan("relay.default-off"),
          RelayTracing.withRelayClientTracing,
        );
        yield* traceAuthenticatedRelayRequest(
          Effect.void.pipe(Effect.withSpan("relay.auth-default-off")),
          { startTime: 1_000n, endTime: 2_000n },
        ).pipe(Effect.provideService(HttpServerRequest.HttpServerRequest, request));

        // After explicit opt-in: relay spans route to relay collector, while normal/local spans stay on user collector.
        env.T3CODE_TELEMETRY_ENABLED = "true";
        yield* Effect.void.pipe(Effect.withSpan("user.opt-in"));
        yield* Effect.void.pipe(
          Effect.withSpan("relay.opt-in"),
          Effect.andThen(
            Effect.void.pipe(Effect.withSpan("local.inside-opt-in"), traceLocalHandlerWork),
          ),
          RelayTracing.withRelayClientTracing,
        );
      }).pipe(Effect.provide(Layer.merge(userOtlpLayer, serverRelayLayer)), Effect.scoped);

      const userJoined = userCollectorBodies.join("\n");
      const relayJoined = relayCollectorBodies.join("\n");

      assert.isTrue(userJoined.includes("user.before-discovery"));
      assert.isTrue(userJoined.includes("relay.before-discovery"));
      assert.isTrue(userJoined.includes("user.default-off"));
      assert.isTrue(userJoined.includes("relay.default-off"));
      assert.isTrue(userJoined.includes("relay.auth-default-off"));
      assert.isTrue(userJoined.includes("user.opt-in"));
      assert.isTrue(userJoined.includes("local.inside-opt-in"));
      assert.isFalse(userJoined.includes("environment.relay.request"));
      assert.isFalse(userJoined.includes("relay.opt-in"));

      assert.isFalse(relayJoined.includes("relay.before-discovery"));
      assert.isFalse(relayJoined.includes("relay.default-off"));
      assert.isFalse(relayJoined.includes("relay.auth-default-off"));
      assert.isFalse(relayJoined.includes("local.inside-opt-in"));
      assert.isTrue(relayJoined.includes("relay.opt-in"));
    }),
);
