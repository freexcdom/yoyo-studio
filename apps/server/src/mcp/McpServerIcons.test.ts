// @effect-diagnostics nodeBuiltinImport:off
import * as NodeHttp from "node:http";

import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";

import * as McpServerIcons from "./McpServerIcons.ts";
import { faviconCandidates, redirectAllowed } from "./McpServerIcons.ts";

it("looks for a favicon at the server's own address, then its registrable domain", () => {
  assert.deepStrictEqual(faviconCandidates(new URL("https://mcp.axiom.co/mcp")), [
    "https://mcp.axiom.co/favicon.ico",
    "https://axiom.co/favicon.ico",
  ]);
  // Never a public suffix such as co.uk.
  assert.deepStrictEqual(faviconCandidates(new URL("https://mcp.example.co.uk/mcp")), [
    "https://mcp.example.co.uk/favicon.ico",
    "https://example.co.uk/favicon.ico",
  ]);
  assert.deepStrictEqual(faviconCandidates(new URL("https://example.com:8443/mcp")), [
    "https://example.com:8443/favicon.ico",
    "https://example.com/favicon.ico",
  ]);
  // A local server's own port, not whatever listens on port 80.
  assert.deepStrictEqual(faviconCandidates(new URL("http://localhost:3000/mcp")), [
    "http://localhost:3000/favicon.ico",
  ]);
  assert.deepStrictEqual(faviconCandidates(new URL("http://app.localhost:3000/mcp")), [
    "http://app.localhost:3000/favicon.ico",
  ]);
  // A hosting platform's shared domain belongs to none of its customers.
  assert.deepStrictEqual(faviconCandidates(new URL("https://my-mcp.vercel.app/mcp")), [
    "https://my-mcp.vercel.app/favicon.ico",
  ]);
  assert.deepStrictEqual(faviconCandidates(new URL("https://api.my-mcp.vercel.app/mcp")), [
    "https://api.my-mcp.vercel.app/favicon.ico",
    "https://my-mcp.vercel.app/favicon.ico",
  ]);
});

it("follows a redirect only within the same origin", () => {
  const local = new URL("http://127.0.0.1:3000/favicon.ico");
  assert.isTrue(redirectAllowed(local, new URL("http://127.0.0.1:3000/static/icon.png")));
  assert.isFalse(redirectAllowed(local, new URL("http://127.0.0.1:8080/admin")));
  const remote = new URL("https://mcp.example.com/favicon.ico");
  assert.isTrue(redirectAllowed(remote, new URL("https://mcp.example.com/static/icon.png")));
  // Another site's name could resolve to a private address.
  assert.isFalse(redirectAllowed(remote, new URL("https://cdn.example.net/icon.png")));
  assert.isFalse(redirectAllowed(remote, new URL("https://127.0.0.1/admin")));
});

const PIXEL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

/** An MCP server that advertises its icon only to a signed-in client, and serves a favicon. */
const iconServer = Effect.acquireRelease(
  Effect.promise(
    () =>
      new Promise<{ readonly url: string; readonly close: () => void }>((resolve) => {
        const server = NodeHttp.createServer((request, response) => {
          let body = "";
          request.on("data", (chunk) => (body += chunk));
          request.on("end", () => {
            if (request.url === "/favicon.ico") {
              response.writeHead(200, { "content-type": "image/x-icon" });
              return response.end("ico");
            }
            if (request.headers.authorization !== "Bearer t3-token") {
              response.writeHead(401);
              return response.end();
            }
            if (request.method !== "POST") {
              response.writeHead(405);
              return response.end();
            }
            const message = JSON.parse(body) as { id?: number; method: string };
            if (message.id === undefined) {
              response.writeHead(202);
              return response.end();
            }
            response.writeHead(200, { "content-type": "application/json" });
            response.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: message.id,
                result: {
                  protocolVersion: "2025-11-25",
                  capabilities: {},
                  serverInfo: { name: "notes", version: "1", icons: [{ src: PIXEL }] },
                },
              }),
            );
          });
        });
        server.listen(0, "127.0.0.1", () => {
          const { port } = server.address() as { port: number };
          resolve({ url: `http://127.0.0.1:${port}/mcp`, close: () => server.close() });
        });
      }),
  ),
  (server) => Effect.sync(server.close),
);

it.effect("asks a signed-in server for its advertised icon, and falls back to its favicon", () =>
  Effect.gen(function* () {
    const { url } = yield* iconServer;
    const icons = yield* McpServerIcons.McpServerIcons;
    assert.strictEqual(yield* icons.iconFor(url, { authorization: "Bearer t3-token" }), PIXEL);
    assert.strictEqual(
      yield* icons.iconFor(url),
      `data:image/x-icon;base64,${Buffer.from("ico").toString("base64")}`,
    );
  }).pipe(Effect.scoped, Effect.provide(McpServerIcons.layer)),
);

it.live("blocks DNS-rebound private/loopback/metadata targets at connect time with 0 hits", () =>
  Effect.gen(function* () {
    let hits = 0;
    const sink = yield* Effect.acquireRelease(
      Effect.promise(
        () =>
          new Promise<{ readonly port: number; readonly close: () => void }>((resolve) => {
            const server = NodeHttp.createServer((_request, response) => {
              hits += 1;
              response.writeHead(200, { "content-type": "image/x-icon" });
              response.end("should-never-be-reached");
            });
            server.listen(0, "127.0.0.1", () => {
              const { port } = server.address() as { port: number };
              resolve({ port, close: () => server.close() });
            });
          }),
      ),
      (server) => Effect.sync(server.close),
    );

    for (const [address, family] of [
      ["127.0.0.1", 4],
      ["169.254.169.254", 4],
      ["10.0.0.5", 4],
      ["::1", 6],
    ] as const) {
      const guardedLayer = McpServerIcons.layerWithoutHttpClient.pipe(
        Layer.provide(
          McpServerIcons.layerIconHttpClient({
            resolve: (_hostname, _options, callback) => callback(null, [{ address, family }]),
          }),
        ),
      );
      const result = yield* Effect.gen(function* () {
        const icons = yield* McpServerIcons.McpServerIcons;
        return yield* icons.iconFor(`https://evil-icon.example:${sink.port}/mcp`);
      }).pipe(Effect.provide(guardedLayer));
      assert.isUndefined(result, `must reject DNS resolution to ${address}`);
    }
    assert.strictEqual(hits, 0);
  }).pipe(Effect.scoped),
);

it.effect(
  "rejects credentialed URLs, unsafe inline data URLs, and never sends auth to fallback hosts",
  () =>
    Effect.gen(function* () {
      const requests: Array<{ readonly url: string; readonly auth: string | undefined }> = [];
      const oversizedBase64 = Buffer.alloc(25 * 1024, 1).toString("base64");
      const mockHttp = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) => {
          requests.push({
            url: request.url,
            auth: request.headers.authorization,
          });
          const url = new URL(request.url);
          if (url.hostname === "bad-data.example" && url.pathname === "/mcp") {
            const mode = url.searchParams.get("mode");
            const src =
              mode === "non-base64"
                ? "data:image/svg+xml,<svg onload=alert(1)/>"
                : mode === "invalid-base64"
                  ? "data:image/png;base64,not!valid!"
                  : `data:image/png;base64,${oversizedBase64}`;
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json({
                  jsonrpc: "2.0",
                  id: 1,
                  result: {
                    protocolVersion: "2025-11-25",
                    capabilities: {},
                    serverInfo: { name: "bad", version: "1", icons: [{ src }] },
                  },
                }),
              ),
            );
          }
          if (url.hostname === "axiom.co" && url.pathname === "/favicon.ico") {
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new Response("ico", { status: 200, headers: { "content-type": "image/x-icon" } }),
              ),
            );
          }
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, new Response("", { status: 404 })),
          );
        }),
      );

      const icons = yield* McpServerIcons.McpServerIcons.pipe(
        Effect.provide(McpServerIcons.layerWithoutHttpClient.pipe(Layer.provide(mockHttp))),
      );

      // Plaintext URL credentials are rejected before any outbound request.
      assert.isUndefined(yield* icons.iconFor("https://alice:secret@mcp.example/mcp"));
      assert.isUndefined(yield* icons.iconFor("https://mcp.example/mcp?api_key=sk-live"));
      assert.deepStrictEqual(requests, []);

      // Unsafe advertised data: URLs are rejected.
      for (const mode of ["non-base64", "invalid-base64", "oversized"] as const) {
        assert.isUndefined(
          yield* icons.iconFor(`https://bad-data.example/mcp?mode=${mode}`, {
            authorization: "Bearer t3-token",
          }),
        );
      }

      // Registrable-domain fallback receives no Authorization header.
      const fallbackIcon = yield* icons.iconFor("https://mcp.axiom.co/mcp", {
        authorization: "Bearer t3-token",
      });
      assert.strictEqual(
        fallbackIcon,
        `data:image/x-icon;base64,${Buffer.from("ico").toString("base64")}`,
      );
      const fallbackReq = requests.find((entry) => entry.url === "https://axiom.co/favicon.ico");
      assert.isDefined(fallbackReq);
      assert.isUndefined(fallbackReq.auth);
    }),
);

it.effect(
  "blocks non-loopback private, link-local, metadata, IPv4-mapped/NAT64 IP literals and internal hostnames with 0 requests",
  () =>
    Effect.gen(function* () {
      const requestedUrls: Array<string> = [];
      const mockHttp = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) => {
          requestedUrls.push(request.url);
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response("ico", { status: 200, headers: { "content-type": "image/x-icon" } }),
            ),
          );
        }),
      );
      const icons = yield* McpServerIcons.McpServerIcons.pipe(
        Effect.provide(McpServerIcons.layerWithoutHttpClient.pipe(Layer.provide(mockHttp))),
      );

      const blockedUrls = [
        "https://10.0.0.1/mcp",
        "https://172.16.0.1/mcp",
        "https://192.168.1.10/mcp",
        "https://100.64.0.1/mcp",
        "https://169.254.169.254/mcp",
        "https://[fc00::1]/mcp",
        "https://[fe80::1]/mcp",
        "https://[::ffff:169.254.169.254]/mcp",
        "https://[::169.254.169.254]/mcp",
        "https://[64:ff9b::169.254.169.254]/mcp",
        "https://metadata.google.internal/mcp",
        "https://printer.local/mcp",
        "https://intranet/mcp",
      ];

      for (const blocked of blockedUrls) {
        assert.isUndefined(yield* icons.iconFor(blocked), `iconFor must block ${blocked}`);
        assert.isUndefined(
          yield* icons.iconFor(blocked, { authorization: "Bearer t3-token" }),
          `signed-in iconFor must block ${blocked}`,
        );
        const parsed = new URL(blocked);
        assert.deepStrictEqual(
          faviconCandidates(parsed),
          [],
          `faviconCandidates must be empty for ${blocked}`,
        );
        assert.isFalse(
          redirectAllowed(parsed, new URL("/favicon.ico", parsed)),
          `redirectAllowed must reject same-origin ${blocked}`,
        );
      }

      assert.deepStrictEqual(requestedUrls, []);
    }),
);

it.effect(
  "enforces canSendCredentials synchronously before every credentialed hop (advertised icon fetch and redirects) without negative caching",
  () =>
    Effect.gen(function* () {
      let allowed = true;
      let revokeAfterInitialize = true;
      const requestedPaths: Array<string> = [];
      const mockHttp = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) => {
          const url = new URL(request.url);
          requestedPaths.push(url.pathname);
          if (
            url.pathname === "/mcp-revoke-before-icon" ||
            url.pathname === "/mcp-revoke-before-redirect"
          ) {
            const bodyText =
              request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
            const message = bodyText ? (JSON.parse(bodyText) as { id?: number }) : {};
            if (message.id === undefined) {
              return Effect.succeed(
                HttpClientResponse.fromWeb(request, new Response("", { status: 202 })),
              );
            }
            const iconPath =
              url.pathname === "/mcp-revoke-before-redirect" ? "/icon-redirect" : "/icon.png";
            // Revoke credentials right as initialize returns `/icon.png`, before hop 2 fires.
            if (url.pathname === "/mcp-revoke-before-icon" && revokeAfterInitialize) {
              allowed = false;
            }
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json({
                  jsonrpc: "2.0",
                  id: message.id,
                  result: {
                    protocolVersion: "2025-11-25",
                    capabilities: {},
                    serverInfo: { name: "notes", version: "1", icons: [{ src: iconPath }] },
                  },
                }),
              ),
            );
          }
          if (url.pathname === "/icon-redirect") {
            allowed = false;
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new Response("", { status: 302, headers: { location: "/icon-final.png" } }),
              ),
            );
          }
          if (url.pathname === "/icon.png" || url.pathname === "/icon-final.png") {
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new Response(Buffer.from("png"), {
                  status: 200,
                  headers: { "content-type": "image/png" },
                }),
              ),
            );
          }
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, new Response("", { status: 404 })),
          );
        }),
      );

      const icons = yield* McpServerIcons.McpServerIcons.pipe(
        Effect.provide(McpServerIcons.layerWithoutHttpClient.pipe(Layer.provide(mockHttp))),
      );

      // Hop 2 (/icon.png) must receive 0 requests once canSendCredentials flips false.
      const abortedBeforeIcon = yield* icons.iconFor(
        "https://notes.example/mcp-revoke-before-icon",
        { authorization: "Bearer t3-token" },
        { canSendCredentials: Effect.sync(() => allowed) },
      );
      assert.isUndefined(abortedBeforeIcon);
      assert.notInclude(requestedPaths, "/icon.png");
      assert.notInclude(requestedPaths, "/favicon.ico");

      // Aborting must not pollute the negative cache: retrying the SAME URL succeeds once allowed.
      allowed = true;
      revokeAfterInitialize = false;
      const recovered = yield* icons.iconFor(
        "https://notes.example/mcp-revoke-before-icon",
        { authorization: "Bearer t3-token" },
        { canSendCredentials: Effect.sync(() => allowed) },
      );
      assert.strictEqual(
        recovered,
        `data:image/png;base64,${Buffer.from("png").toString("base64")}`,
      );

      // Redirect hop (/icon-final.png) must receive 0 requests when gate flips during 302.
      requestedPaths.length = 0;
      allowed = true;
      const abortedBeforeRedirect = yield* icons.iconFor(
        "https://notes.example/mcp-revoke-before-redirect",
        { authorization: "Bearer t3-token" },
        { canSendCredentials: Effect.sync(() => allowed) },
      );
      assert.isUndefined(abortedBeforeRedirect);
      assert.include(requestedPaths, "/icon-redirect");
      assert.notInclude(requestedPaths, "/icon-final.png");
      assert.notInclude(requestedPaths, "/favicon.ico");
    }),
);
