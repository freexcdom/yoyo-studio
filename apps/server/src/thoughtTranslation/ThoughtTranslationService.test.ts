import { NodeHttpServer } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as ThoughtTranslationService from "./ThoughtTranslationService.ts";

const textEncoder = new TextEncoder();

describe("ThoughtTranslationService", () => {
  it.effect(
    "normalizes OpenAI-compatible base URLs and rejects invalid schemes or credentials",
    () =>
      Effect.gen(function* () {
        const base = yield* ThoughtTranslationService.normalizeThoughtTranslationEndpoint(
          "http://localhost:11434/v1",
        );
        expect(base.toString()).toBe("http://localhost:11434/v1/chat/completions");

        const bare =
          yield* ThoughtTranslationService.normalizeThoughtTranslationEndpoint(
            "http://127.0.0.1:11434/",
          );
        expect(bare.toString()).toBe("http://127.0.0.1:11434/v1/chat/completions");

        const full = yield* ThoughtTranslationService.normalizeThoughtTranslationEndpoint(
          "https://api.example.com/v1/chat/completions",
        );
        expect(full.toString()).toBe("https://api.example.com/v1/chat/completions");

        for (const bad of [
          "file:///etc/passwd",
          "ftp://example.com/v1",
          "http://user:pass@localhost:11434/v1",
        ]) {
          const error = yield* ThoughtTranslationService.normalizeThoughtTranslationEndpoint(
            bad,
          ).pipe(Effect.flip);
          expect(error.reason).toBe("invalid_endpoint");
        }
      }),
  );

  it.effect(
    "blocks cloud metadata hosts, link-local ranges, and IPv4-mapped metadata addresses",
    () =>
      Effect.gen(function* () {
        for (const addr of [
          "169.254.169.254",
          "169.254.170.2",
          "100.100.100.200",
          "0.0.0.0",
          "fe80::1",
          "fd00:ec2::254",
          "::ffff:169.254.169.254",
          "::ffff:a9fe:a9fe",
        ]) {
          expect(ThoughtTranslationService.isBlockedThoughtTranslationAddress(addr)).toBe(true);
        }

        // Local loopback and LAN addresses remain allowed for Ollama / LM Studio / self-hosted vLLM.
        for (const allowed of ["127.0.0.1", "::1", "192.168.1.25", "10.0.0.5", "8.8.8.8"]) {
          expect(ThoughtTranslationService.isBlockedThoughtTranslationAddress(allowed)).toBe(false);
        }

        for (const blockedUrl of [
          "http://169.254.169.254/latest/meta-data",
          "http://metadata.google.internal/computeMetadata/v1",
          "http://[::ffff:169.254.169.254]/v1",
          "http://[fd00:ec2::254]/latest/meta-data",
        ]) {
          const error = yield* ThoughtTranslationService.normalizeThoughtTranslationEndpoint(
            blockedUrl,
          ).pipe(Effect.flip);
          expect(error.reason).toBe("blocked_endpoint");
        }
      }),
  );

  it.live(
    "binds DNS validation to socket lookup so DNS rebinding between preflight and connect is blocked",
    () =>
      Effect.gen(function* () {
        let serverHit = false;
        yield* HttpRouter.serve(
          HttpRouter.add(
            "POST",
            "/v1/chat/completions",
            Effect.sync(() => {
              serverHit = true;
              return HttpServerResponse.text(
                '{"choices":[{"message":{"content":"should not reach"}}]}',
                { contentType: "application/json" },
              );
            }),
          ),
          { disableListenLog: true, disableLogger: true },
        ).pipe(Layer.build);
        const port = new URL(HttpServer.formatAddress((yield* HttpServer.HttpServer).address)).port;

        // First lookup (preflight) returns allowed 127.0.0.1; second lookup (at socket connect)
        // simulates DNS rebinding to AWS metadata 169.254.169.254 and must be blocked at connect.
        let calls = 0;
        const service = yield* ThoughtTranslationService.make({
          resolveAddresses: (_host, _options, cb) => {
            calls += 1;
            if (calls === 1) {
              cb(null, [{ address: "127.0.0.1", family: 4 }]);
              return;
            }
            cb(null, [{ address: "169.254.169.254", family: 4 }]);
          },
        });

        const error = yield* service
          .translate({
            endpoint: `http://rebind.local.test:${port}/v1`,
            model: "qwen2.5:3b",
            text: "Checking the repository layout.",
          })
          .pipe(Effect.flip);

        expect(calls).toBeGreaterThanOrEqual(2);
        expect(error.reason).toBe("blocked_endpoint");
        expect(serverHit).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest)),
  );

  it.live("rejects 3xx redirects without following them and never leaks apiKey in errors", () =>
    Effect.gen(function* () {
      const secretKey = "sk-super-secret-do-not-leak-999";
      let redirectTargetHit = false;
      let capturedAuth: string | undefined;

      yield* HttpRouter.serve(
        Layer.mergeAll(
          HttpRouter.add(
            "POST",
            "/v1/chat/completions",
            Effect.gen(function* () {
              const req = yield* HttpServerRequest.HttpServerRequest;
              capturedAuth = req.headers.authorization;
              return HttpServerResponse.redirect("/target");
            }),
          ),
          HttpRouter.add(
            "POST",
            "/target",
            Effect.sync(() => {
              redirectTargetHit = true;
              return HttpServerResponse.text('{"choices":[{"message":{"content":"leaked"}}]}', {
                contentType: "application/json",
              });
            }),
          ),
        ),
        { disableListenLog: true, disableLogger: true },
      ).pipe(Layer.build);
      const port = new URL(HttpServer.formatAddress((yield* HttpServer.HttpServer).address)).port;

      const service = yield* ThoughtTranslationService.make();
      const error = yield* service
        .translate({
          endpoint: `http://127.0.0.1:${port}/v1`,
          model: "gpt-4o-mini",
          apiKey: secretKey,
          text: "Inspecting the build configuration.",
        })
        .pipe(Effect.flip);

      expect(capturedAuth).toBe(`Bearer ${secretKey}`);
      expect(redirectTargetHit).toBe(false);
      expect(error.reason).toBe("redirect_blocked");
      expect(error.status).toBe(302);
      expect(error.detail).not.toContain(secretKey);
    }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest)),
  );

  it.live("translates via local loopback without an API key and strips think tags", () =>
    Effect.gen(function* () {
      let capturedAuth: string | undefined;
      yield* HttpRouter.serve(
        HttpRouter.add(
          "POST",
          "/v1/chat/completions",
          Effect.gen(function* () {
            const req = yield* HttpServerRequest.HttpServerRequest;
            capturedAuth = req.headers.authorization;
            return HttpServerResponse.text(
              '{"choices":[{"message":{"content":"<think>translating</think>\\n我们来检查 `apps/server/src/ws.ts` 第 `#L42` 行。"}}]}',
              { contentType: "application/json" },
            );
          }),
        ),
        { disableListenLog: true, disableLogger: true },
      ).pipe(Layer.build);
      const port = new URL(HttpServer.formatAddress((yield* HttpServer.HttpServer).address)).port;

      const service = yield* ThoughtTranslationService.make({
        resolveAddresses: (_host, _options, cb) => cb(null, [{ address: "127.0.0.1", family: 4 }]),
      });

      const result = yield* service.translate({
        endpoint: `http://localhost:${port}/v1`,
        model: "qwen2.5:3b",
        text: "Let's inspect `apps/server/src/ws.ts` line `#L42`.",
      });

      expect(capturedAuth).toBeUndefined();
      expect(result.translatedText).toBe("我们来检查 `apps/server/src/ws.ts` 第 `#L42` 行。");
      expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest)),
  );

  it.live("holds the concurrency permit across full streaming response body reads (max 3)", () =>
    Effect.gen(function* () {
      let activeBodyStreams = 0;
      let peakBodyStreams = 0;
      const bodyGates = yield* Queue.bounded<Deferred.Deferred<void>>(10);

      yield* HttpRouter.serve(
        HttpRouter.add(
          "POST",
          "/v1/chat/completions",
          Effect.gen(function* () {
            const gate = yield* Deferred.make<void>();
            const stream = Stream.concat(
              Stream.fromEffect(
                Effect.sync(() => {
                  activeBodyStreams += 1;
                  peakBodyStreams = Math.max(peakBodyStreams, activeBodyStreams);
                  Queue.offerUnsafe(bodyGates, gate);
                  return textEncoder.encode('{"choices":[{"message":{"content":"已完成');
                }),
              ),
              Stream.fromEffect(
                Deferred.await(gate).pipe(
                  Effect.map(() => textEncoder.encode('分析"}}]}')),
                  Effect.ensuring(
                    Effect.sync(() => {
                      activeBodyStreams -= 1;
                    }),
                  ),
                ),
              ),
            );
            return HttpServerResponse.stream(stream, { contentType: "application/json" });
          }),
        ),
        { disableListenLog: true, disableLogger: true },
      ).pipe(Layer.build);
      const port = new URL(HttpServer.formatAddress((yield* HttpServer.HttpServer).address)).port;

      const service = yield* ThoughtTranslationService.make();
      const fibers = yield* Effect.forEach([1, 2, 3, 4, 5], (index) =>
        Effect.forkChild(
          service.translate({
            endpoint: `http://127.0.0.1:${port}/v1`,
            model: "qwen2.5:3b",
            text: `Step ${index} analysis`,
          }),
        ),
      );

      const firstThree = [
        yield* Queue.take(bodyGates),
        yield* Queue.take(bodyGates),
        yield* Queue.take(bodyGates),
      ];
      // Even after headers and first body chunk arrived, permit stays held until body completes.
      expect(peakBodyStreams).toBe(3);
      expect(activeBodyStreams).toBe(3);

      for (const gate of firstThree) {
        yield* Deferred.succeed(gate, undefined);
      }

      const nextTwo = [yield* Queue.take(bodyGates), yield* Queue.take(bodyGates)];
      for (const gate of nextTwo) {
        yield* Deferred.succeed(gate, undefined);
      }

      const results = yield* Effect.forEach(fibers, Fiber.join);
      expect(results).toHaveLength(5);
      expect(peakBodyStreams).toBe(3);
    }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest)),
  );

  it.live("times out and cancels stalled response body streams", () =>
    Effect.gen(function* () {
      const streamFinalized = yield* Deferred.make<void>();
      yield* HttpRouter.serve(
        HttpRouter.add(
          "POST",
          "/v1/chat/completions",
          Effect.sync(() => {
            const stalled = Stream.concat(
              Stream.succeed(textEncoder.encode('{"choices":[{"message":{"content":"partial')),
              Stream.fromEffect(Effect.never),
            ).pipe(Stream.ensuring(Deferred.succeed(streamFinalized, undefined)));
            return HttpServerResponse.stream(stalled, { contentType: "application/json" });
          }),
        ),
        { disableListenLog: true, disableLogger: true },
      ).pipe(Layer.build);
      const port = new URL(HttpServer.formatAddress((yield* HttpServer.HttpServer).address)).port;

      const service = yield* ThoughtTranslationService.make({
        requestTimeoutMs: 120,
      });

      const error = yield* service
        .translate({
          endpoint: `http://127.0.0.1:${port}/v1`,
          model: "qwen2.5:3b",
          text: "Stalled streaming body test.",
        })
        .pipe(Effect.flip);

      expect(error.reason).toBe("timeout");
      // Server stream finalizer runs when client closes/destroys the timed-out response.
      yield* Deferred.await(streamFinalized);
    }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest)),
  );

  it.live("reports Connected and sanitized Failed results in testConnection", () =>
    Effect.gen(function* () {
      yield* HttpRouter.serve(
        HttpRouter.add(
          "POST",
          "/v1/chat/completions",
          HttpServerResponse.text('{"choices":[{"message":{"content":"OK"}}]}', {
            contentType: "application/json",
          }),
        ),
        { disableListenLog: true, disableLogger: true },
      ).pipe(Layer.build);
      const port = new URL(HttpServer.formatAddress((yield* HttpServer.HttpServer).address)).port;

      const service = yield* ThoughtTranslationService.make();
      const ok = yield* service.testConnection({
        endpoint: `http://127.0.0.1:${port}/v1`,
        model: "qwen2.5:3b",
      });
      expect(ok._tag).toBe("Connected");

      const blocked = yield* service.testConnection({
        endpoint: "http://169.254.169.254/latest/meta-data",
        model: "qwen2.5:3b",
        apiKey: "sk-hidden-key",
      });
      expect(blocked._tag).toBe("Failed");
      if (blocked._tag === "Failed") {
        expect(blocked.reason).toBe("blocked_endpoint");
        expect(blocked.detail).not.toContain("sk-hidden-key");
      }
    }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest)),
  );
});
