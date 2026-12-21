import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import {
  AuthOrchestrationReadScope,
  AuthSessionId,
  AuthSettingsWriteScope,
  type AuthClientSession,
  type AuthEnvironmentScope,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Digest from "effect/crypto/Digest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { HttpClient, HttpClientResponse } from "effect/http";
import { expect, vi } from "vite-plus/test";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CloudSpeech from "./CloudSpeech.ts";
import * as OpenRouterSignIn from "./OpenRouterSignIn.ts";

const INITIATOR_SESSION_ID = AuthSessionId.make("openrouter-initiator-session");
const REQUIRED_SCOPES: ReadonlyArray<AuthEnvironmentScope> = [AuthSettingsWriteScope];

const makeActiveSession = (
  sessionId: AuthSessionId,
  scopes: ReadonlyArray<AuthEnvironmentScope>,
): AuthClientSession =>
  ({
    sessionId,
    scopes,
  }) as unknown as AuthClientSession;

const setup = (
  respond: (body: Record<string, string>) => Response,
  initialSessions: ReadonlyArray<AuthClientSession> = [
    makeActiveSession(INITIATOR_SESSION_ID, REQUIRED_SCOPES),
  ],
) => {
  const exchanges: Array<{ url: string; body: Record<string, string> }> = [];
  const setKey = vi.fn((_provider: string, _key: unknown) => Effect.void);
  let activeSessions = [...initialSessions];
  const layer = OpenRouterSignIn.layer.pipe(
    Layer.provide(Layer.mock(CloudSpeech.CloudSpeech)({ setKey })),
    Layer.provide(
      Layer.mock(EnvironmentAuth.EnvironmentAuth)({
        listSessions: () => Effect.sync(() => [...activeSessions]),
      }),
    ),
    Layer.provide(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.sync(() => {
            const body =
              request.body._tag === "Uint8Array"
                ? JSON.parse(new TextDecoder().decode(request.body.body))
                : {};
            exchanges.push({ url: request.url, body });
            return HttpClientResponse.fromWeb(request, respond(body));
          }),
        ),
      ),
    ),
    Layer.provide(NodeCrypto.layer),
  );
  return {
    exchanges,
    setKey,
    layer,
    revokeAllSessions: () => {
      activeSessions = [];
    },
    setActiveSessions: (next: ReadonlyArray<AuthClientSession>) => {
      activeSessions = [...next];
    },
  };
};

it.effect("saves the key OpenRouter returns for a started sign-in, once", () => {
  const fake = setup(() => Response.json({ key: "sk-or-v1-signed-in" }));
  return Effect.gen(function* () {
    const signIn = yield* OpenRouterSignIn.OpenRouterSignIn;
    const { authorizationUrl, state } = yield* signIn.start({
      callbackUrl: "http://localhost:7243/api/voice/cloud/openrouter/callback",
      label: "T3 Code (Laptop)",
      initiatorSessionId: INITIATOR_SESSION_ID,
      requiredScopes: REQUIRED_SCOPES,
    });
    const url = new URL(authorizationUrl);
    expect(url.origin + url.pathname).toBe("https://openrouter.ai/auth");
    expect(url.searchParams.get("callback_url")).toBe(
      "http://localhost:7243/api/voice/cloud/openrouter/callback",
    );
    expect(url.searchParams.get("state")).toBe(state);
    expect(url.searchParams.get("key_label")).toBe("T3 Code (Laptop)");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(yield* signIn.status(state)).toBe("pending");

    yield* signIn.finish(state, "returned-code");
    expect(yield* signIn.status(state)).toBe("signed-in");
    const [exchange] = fake.exchanges;
    expect(exchange?.url).toBe("https://openrouter.ai/api/v1/auth/keys");
    expect(exchange?.body).toMatchObject({ code: "returned-code", code_challenge_method: "S256" });
    // The verifier sent is the one the challenge was made from.
    const digest = yield* Digest.Digest;
    const challenge = Base64Url.encode(
      yield* digest.digest(Digest.sha256, new TextEncoder().encode(exchange!.body.code_verifier)),
    );
    expect(url.searchParams.get("code_challenge")).toBe(challenge);
    expect(fake.setKey).toHaveBeenCalledTimes(1);
    const [provider, key] = fake.setKey.mock.calls[0]!;
    expect(provider).toBe("openrouter");
    expect(Redacted.value(key as Redacted.Redacted<string>)).toBe("sk-or-v1-signed-in");

    // A state works once, so a replayed callback cannot save another key.
    const replay = yield* signIn.finish(state, "returned-code").pipe(Effect.flip);
    expect(replay.reason).toBe("expired");
    expect(fake.exchanges).toHaveLength(1);
    // The replay does not change how the real sign-in ended.
    expect(yield* signIn.status(state)).toBe("signed-in");
  }).pipe(Effect.provide(Layer.merge(fake.layer, NodeCrypto.layer)));
});

it.effect("asks for a code to paste without a callback, and reports a refused code", () => {
  const fake = setup(() => new Response("Invalid code or code_verifier", { status: 403 }));
  return Effect.gen(function* () {
    const signIn = yield* OpenRouterSignIn.OpenRouterSignIn;
    const { authorizationUrl, state } = yield* signIn.start({
      callbackUrl: null,
      label: "T3",
      initiatorSessionId: INITIATOR_SESSION_ID,
      requiredScopes: REQUIRED_SCOPES,
    });
    expect(new URL(authorizationUrl).searchParams.has("callback_url")).toBe(false);
    const refused = yield* signIn.finish(state, "typo").pipe(Effect.flip);
    expect(refused.reason).toBe("rejected");
    expect(yield* signIn.status(state)).toBe("rejected");
    expect(yield* signIn.status("never-started")).toBe("expired");
    expect(fake.setKey).not.toHaveBeenCalled();
    expect((yield* signIn.finish("never-started", "code").pipe(Effect.flip)).reason).toBe(
      "expired",
    );
  }).pipe(Effect.provide(fake.layer));
});

it.effect(
  "aborts before exchanging or writing a key when the initiating session is revoked or loses write scope",
  () => {
    const fake = setup(() => Response.json({ key: "sk-or-v1-should-never-save" }));
    return Effect.gen(function* () {
      const signIn = yield* OpenRouterSignIn.OpenRouterSignIn;

      // Case 1: initiator session revoked before callback.
      const revokedFlow = yield* signIn.start({
        callbackUrl: "http://localhost:7243/api/voice/cloud/openrouter/callback",
        label: "T3 Code (Laptop)",
        initiatorSessionId: INITIATOR_SESSION_ID,
        requiredScopes: REQUIRED_SCOPES,
      });
      fake.revokeAllSessions();
      const revokedError = yield* signIn
        .finish(revokedFlow.state, "returned-code")
        .pipe(Effect.flip);
      expect(revokedError.reason).toBe("rejected");
      expect(yield* signIn.status(revokedFlow.state)).toBe("rejected");
      expect(fake.exchanges).toHaveLength(0);
      expect(fake.setKey).not.toHaveBeenCalled();
      // Pending transaction was cleaned up on rejection.
      expect(
        (yield* signIn.finish(revokedFlow.state, "returned-code").pipe(Effect.flip)).reason,
      ).toBe("expired");

      // Case 2: initiator session still exists but no longer holds required write scope.
      fake.setActiveSessions([
        makeActiveSession(INITIATOR_SESSION_ID, [AuthOrchestrationReadScope]),
      ]);
      const degradedFlow = yield* signIn.start({
        callbackUrl: "http://localhost:7243/api/voice/cloud/openrouter/callback",
        label: "T3 Code (Laptop)",
        initiatorSessionId: INITIATOR_SESSION_ID,
        requiredScopes: REQUIRED_SCOPES,
      });
      const degradedError = yield* signIn
        .finish(degradedFlow.state, "returned-code")
        .pipe(Effect.flip);
      expect(degradedError.reason).toBe("rejected");
      expect(fake.exchanges).toHaveLength(0);
      expect(fake.setKey).not.toHaveBeenCalled();
    }).pipe(Effect.provide(fake.layer));
  },
);

it.effect(
  "does not persist the exchanged key when the initiating session is revoked during the outbound OpenRouter request",
  () => {
    let onExchange: (() => void) | undefined;
    const fake = setup(() => {
      onExchange?.();
      return Response.json({ key: "sk-or-v1-revoked-mid-flight" });
    });
    onExchange = () => fake.revokeAllSessions();
    return Effect.gen(function* () {
      const signIn = yield* OpenRouterSignIn.OpenRouterSignIn;
      const { state } = yield* signIn.start({
        callbackUrl: "http://localhost:7243/api/voice/cloud/openrouter/callback",
        label: "T3 Code (Laptop)",
        initiatorSessionId: INITIATOR_SESSION_ID,
        requiredScopes: REQUIRED_SCOPES,
      });
      const error = yield* signIn.finish(state, "returned-code").pipe(Effect.flip);
      expect(error.reason).toBe("rejected");
      expect(yield* signIn.status(state)).toBe("rejected");
      expect(fake.exchanges).toHaveLength(1);
      expect(fake.setKey).not.toHaveBeenCalled();
    }).pipe(Effect.provide(fake.layer));
  },
);

it.effect(
  "rejects at the ServerSettings write-lock commit boundary with 0 persisted key writes when the initiating session is revoked while awaiting writeLock",
  () =>
    Effect.gen(function* () {
      const lockHeld = yield* Deferred.make<void>();
      const releaseLock = yield* Deferred.make<void>();
      const readyToAwaitLock = yield* Deferred.make<void>();
      let sessionActive = true;
      let sessionChecks = 0;

      const settingsLayer = ServerSettings.layerTest();
      const httpLayer = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({ key: "sk-or-v1-revoked-at-commit-boundary" }),
            ),
          ),
        ),
      );
      const authLayer = Layer.mock(EnvironmentAuth.EnvironmentAuth)({
        listSessions: () =>
          Effect.gen(function* () {
            sessionChecks += 1;
            const result = sessionActive
              ? [makeActiveSession(INITIATOR_SESSION_ID, REQUIRED_SCOPES)]
              : [];
            // Check #1 is before outbound exchange; check #2 is right after exchange before setKey
            // acquires ServerSettings.writeSemaphore.
            if (sessionChecks === 2) {
              yield* Deferred.succeed(readyToAwaitLock, undefined);
            }
            return result;
          }),
      });
      const testLayer = OpenRouterSignIn.layer.pipe(
        Layer.provideMerge(
          CloudSpeech.layer.pipe(
            Layer.provide(Layer.mock(SecretResolver.SecretResolver)({})),
            Layer.provideMerge(settingsLayer),
            Layer.provide(httpLayer),
          ),
        ),
        Layer.provide(authLayer),
        Layer.provide(httpLayer),
        Layer.provide(NodeCrypto.layer),
      );

      yield* Effect.gen(function* () {
        const signIn = yield* OpenRouterSignIn.OpenRouterSignIn;
        const settings = yield* ServerSettings.ServerSettingsService;

        const { state } = yield* signIn.start({
          callbackUrl: "http://localhost:7243/api/voice/cloud/openrouter/callback",
          label: "T3 Code (Laptop)",
          initiatorSessionId: INITIATOR_SESSION_ID,
          requiredScopes: REQUIRED_SCOPES,
        });

        // Occupy ServerSettings writeSemaphore via a concurrent writer's beforeCommit hook.
        const blockerFiber = yield* Effect.forkChild(
          settings.updateSettings(
            { defaultAutoPull: true },
            {
              beforeCommit: Deferred.succeed(lockHeld, undefined).pipe(
                Effect.andThen(Deferred.await(releaseLock)),
                Effect.as(true),
              ),
            },
          ),
        );
        yield* Deferred.await(lockHeld);

        // Start finish() while writeSemaphore is held: outbound exchange completes, then finish()
        // queues on ServerSettings writeSemaphore.
        const finishFiber = yield* Effect.forkChild(
          signIn.finish(state, "returned-code").pipe(Effect.result),
        );
        yield* Deferred.await(readyToAwaitLock);

        // Revoke the initiating session after the outbound exchange succeeded, before writeSemaphore releases.
        sessionActive = false;
        yield* Deferred.succeed(releaseLock, undefined);

        yield* Fiber.join(blockerFiber);
        const finishResult = yield* Fiber.join(finishFiber);
        expect(finishResult._tag).toBe("Failure");
        if (finishResult._tag === "Failure") {
          expect(finishResult.failure.reason).toBe("rejected");
        }
        expect(yield* signIn.status(state)).toBe("rejected");
        // Check #3 ran inside ServerSettings writeSemaphore before commit, so 0 key was persisted.
        expect(sessionChecks).toBe(3);
        const finalSettings = yield* settings.getSettings;
        expect(finalSettings.defaultAutoPull).toBe(true);
        expect(finalSettings.cloudSpeechCredentials.openrouter).toBe("");
      }).pipe(Effect.provide(testLayer));
    }),
);

it.effect(
  "runs production ServerSettings beforeCommit after SecretStore.get so revocation during SecretStore.get performs 0 SecretStore.set writes",
  () =>
    Effect.gen(function* () {
      const secretGetStarted = yield* Deferred.make<void>();
      const releaseSecretGet = yield* Deferred.make<void>();
      const secretSetSpy = vi.fn((_name: string, _value: Uint8Array) => Effect.void);
      let sessionActive = true;

      const secretStoreLayer = Layer.succeed(
        ServerSecretStore.ServerSecretStore,
        ServerSecretStore.ServerSecretStore.of({
          get: () =>
            Deferred.succeed(secretGetStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseSecretGet)),
              Effect.as(Option.none()),
            ),
          set: (name, value) => secretSetSpy(name, value),
          create: () => Effect.succeed(false),
          remove: () => Effect.void,
          getOrCreateRandom: () => Effect.succeed(new Uint8Array(32)),
        }),
      );

      const prodSettingsLayer = ServerSettings.layer.pipe(
        Layer.provide(secretStoreLayer),
        Layer.provide(ManagedPolicy.layerTest()),
        Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
        Layer.provideMerge(
          Layer.fresh(
            ServerConfig.layerTest(process.cwd(), {
              prefix: "t3code-openrouter-prod-commit-test-",
            }),
          ),
        ),
        Layer.provide(NodeServices.layer),
      );

      const httpLayer = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({ key: "sk-or-v1-revoked-during-secret-get" }),
            ),
          ),
        ),
      );

      const authLayer = Layer.mock(EnvironmentAuth.EnvironmentAuth)({
        listSessions: () =>
          Effect.sync(() =>
            sessionActive ? [makeActiveSession(INITIATOR_SESSION_ID, REQUIRED_SCOPES)] : [],
          ),
      });

      const testLayer = OpenRouterSignIn.layer.pipe(
        Layer.provideMerge(
          CloudSpeech.layer.pipe(
            Layer.provide(Layer.mock(SecretResolver.SecretResolver)({})),
            Layer.provideMerge(prodSettingsLayer),
            Layer.provide(httpLayer),
          ),
        ),
        Layer.provide(authLayer),
        Layer.provide(httpLayer),
        Layer.provide(NodeCrypto.layer),
      );

      yield* Effect.gen(function* () {
        const signIn = yield* OpenRouterSignIn.OpenRouterSignIn;
        const settings = yield* ServerSettings.ServerSettingsService;

        const { state } = yield* signIn.start({
          callbackUrl: "http://localhost:7243/api/voice/cloud/openrouter/callback",
          label: "T3 Code (Laptop)",
          initiatorSessionId: INITIATOR_SESSION_ID,
          requiredScopes: REQUIRED_SCOPES,
        });

        // Start finish(): outbound exchange completes, enters production ServerSettings write lock,
        // and pauses inside SecretStore.get (reading rollback snapshot BEFORE beforeCommit).
        const finishFiber = yield* Effect.forkChild(
          signIn.finish(state, "returned-code").pipe(Effect.result),
        );
        yield* Deferred.await(secretGetStarted);

        // Revoke the initiating session while SecretStore.get is in flight, then release it.
        sessionActive = false;
        yield* Deferred.succeed(releaseSecretGet, undefined);

        const finishResult = yield* Fiber.join(finishFiber);
        expect(finishResult._tag).toBe("Failure");
        if (finishResult._tag === "Failure") {
          expect(finishResult.failure.reason).toBe("rejected");
        }
        expect(yield* signIn.status(state)).toBe("rejected");
        expect(secretSetSpy).not.toHaveBeenCalled();
        expect((yield* settings.getSettings).cloudSpeechCredentials.openrouter).toBe("");
      }).pipe(Effect.provide(testLayer));
    }),
);
