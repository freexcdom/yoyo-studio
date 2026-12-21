// @effect-diagnostics nodeBuiltinImport:off
import * as NodeHttp from "node:http";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type { ResolvedMcpServer } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { HttpClient, HttpClientResponse, type HttpClientRequest } from "effect/http";
import * as Layer from "effect/Layer";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as McpClientOAuth from "./McpClientOAuth.ts";
import { createOAuthLookup, type DnsLookup } from "./mcpUpstreamDestination.ts";

interface TokenRequest {
  readonly grant: string;
  readonly basic: boolean;
  readonly secretInBody: boolean;
}

/**
 * An OAuth MCP server that registers clients itself; its first token expires in a minute.
 * Options point its resource at another authorization server or change what its metadata says.
 */
const oauthServer = (
  options: {
    readonly tokenEndpointBase?: string;
    readonly authorizationServer?: string;
    readonly issuer?: string;
    readonly basicOnly?: boolean;
    readonly tokenError?: string;
    /** Where the metadata lives: the usual well-knowns, only under an issuer's path (OpenID
     * Connect), or only in the challenge to an unauthenticated request. */
    readonly discovery?: "standard" | "oidc-appended" | "challenge";
    /** Metadata past the size T3 reads. */
    readonly oversizedMetadata?: boolean;
  } = {},
) =>
  Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<{
          readonly base: string;
          readonly url: string;
          readonly grants: Array<string>;
          readonly tokenRequests: Array<TokenRequest>;
          /** What the next refresh answers; a normal grant when unset. */
          refresh: { readonly status: number; readonly body: unknown } | undefined;
          readonly close: () => void;
        }>((resolve) => {
          const discovery = options.discovery ?? "standard";
          const grants: Array<string> = [];
          const tokenRequests: Array<TokenRequest> = [];
          const server = NodeHttp.createServer((request, response) => {
            let body = "";
            request.on("data", (chunk) => (body += chunk));
            request.on("end", () => {
              const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
              const json = (status: number, value: unknown) => {
                response.writeHead(status, { "content-type": "application/json" });
                response.end(JSON.stringify(value));
              };
              const path = (request.url ?? "").split("?")[0] ?? "";
              const issuer =
                options.issuer ?? (discovery === "oidc-appended" ? `${base}/tenant` : base);
              const resourceDocument = {
                resource: `${base}/mcp`,
                authorization_servers: [options.authorizationServer ?? issuer],
              };
              if (path.startsWith("/.well-known/oauth-protected-resource")) {
                return discovery === "challenge" ? json(404, {}) : json(200, resourceDocument);
              }
              if (discovery === "challenge" && path === "/prm") return json(200, resourceDocument);
              if (discovery === "challenge" && path === "/mcp" && request.method === "GET") {
                response.writeHead(401, {
                  "www-authenticate": `Bearer resource_metadata="${base}/prm"`,
                });
                return response.end();
              }
              const metadataPath =
                discovery === "oidc-appended"
                  ? "/tenant/.well-known/openid-configuration"
                  : "/.well-known/oauth-authorization-server";
              if (path === metadataPath) {
                if (options.oversizedMetadata) {
                  response.writeHead(200, { "content-type": "application/json" });
                  return response.end(JSON.stringify({ issuer, padding: "x".repeat(1024 * 1024) }));
                }
                return json(200, {
                  issuer,
                  authorization_endpoint: `${base}/authorize`,
                  token_endpoint: `${options.tokenEndpointBase ?? base}/token`,
                  registration_endpoint: `${options.tokenEndpointBase ?? base}/register`,
                  ...(options.basicOnly
                    ? { token_endpoint_auth_methods_supported: ["client_secret_basic"] }
                    : {}),
                });
              }
              if (path === "/register") return json(201, { client_id: "registered" });
              if (path === "/token") {
                const form = new URLSearchParams(body);
                grants.push(form.get("grant_type") ?? "");
                tokenRequests.push({
                  grant: form.get("grant_type") ?? "",
                  basic: (request.headers.authorization ?? "").startsWith("Basic "),
                  secretInBody: form.has("client_secret"),
                });
                if (options.tokenError !== undefined) {
                  return json(400, { error: options.tokenError });
                }
                if (form.get("grant_type") === "refresh_token" && mock.refresh !== undefined) {
                  return json(mock.refresh.status, mock.refresh.body);
                }
                return form.get("grant_type") === "refresh_token"
                  ? json(200, { access_token: "second", expires_in: 3600 })
                  : json(200, { access_token: "first", expires_in: 60, refresh_token: "r" });
              }
              return json(404, {});
            });
          });
          const mock = {
            base: "",
            url: "",
            grants,
            tokenRequests,
            refresh: undefined as { readonly status: number; readonly body: unknown } | undefined,
            close: () => server.close(),
          };
          server.listen(0, "127.0.0.1", () => {
            mock.base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
            mock.url = `${mock.base}/mcp`;
            resolve(mock);
          });
        }),
    ),
    (server) => Effect.sync(server.close),
  );

/** Approves at the mock and returns the address the browser would land on. */
const approve = (authorizationUrl: string) => {
  const approved = new URL(authorizationUrl);
  const callback = new URL(approved.searchParams.get("redirect_uri")!);
  callback.searchParams.set("code", "c");
  callback.searchParams.set("state", approved.searchParams.get("state")!);
  return callback;
};

const layer = McpClientOAuth.layer.pipe(
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-oauth-test-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const mockHttpLayer = (
  handler: (request: HttpClientRequest.HttpClientRequest) => Effect.Effect<Response>,
) =>
  McpClientOAuth.layerWithoutHttpClient.pipe(
    Layer.provide(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          handler(request).pipe(
            Effect.map((response) => HttpClientResponse.fromWeb(request, response)),
          ),
        ),
      ),
    ),
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-oauth-test-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

const requestBodyText = (request: HttpClientRequest.HttpClientRequest): string => {
  if (request.body._tag === "Uint8Array") {
    return new TextDecoder().decode(request.body.body);
  }
  return "";
};

it.effect("signs a server in, hands sessions its token and refreshes it before it expires", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer();
    const oauth = yield* McpClientOAuth.McpClientOAuth;
    const server: ResolvedMcpServer = {
      name: "logs",
      transport: { type: "http", url: mock.url, headers: [] },
    };
    assert.strictEqual(yield* oauth.status(server), "signedOut");

    const { authorizationUrl } = yield* oauth.start(server);
    const approved = new URL(authorizationUrl);
    assert.strictEqual(approved.searchParams.get("client_id"), "registered");
    const callback = new URL(approved.searchParams.get("redirect_uri")!);
    callback.searchParams.set("code", "c");
    callback.searchParams.set("state", approved.searchParams.get("state")!);
    // A pasted address from another sign-in, or another page with this state, is refused.
    const stale = yield* Effect.flip(oauth.complete(server, `${callback.origin}/?code=c&state=x`));
    assert.include(stale.detail, "isn't from this sign-in");
    const elsewhere = new URL(callback);
    elsewhere.pathname = "/elsewhere";
    const misrouted = yield* Effect.flip(oauth.complete(server, elsewhere.toString()));
    assert.include(misrouted.detail, "isn't from this sign-in");
    yield* oauth.complete(server, callback.toString());
    assert.strictEqual(yield* oauth.status(server), "signedIn");

    // The first token is inside the refresh margin, so reading it refreshes it once.
    assert.strictEqual(yield* oauth.accessToken(server), "second");
    assert.strictEqual(yield* oauth.accessToken(server), "second");
    assert.deepStrictEqual(mock.grants, ["authorization_code", "refresh_token"]);
    // A moved server needs its own sign-in: the token is bound to the URL it was granted for.
    const moved: ResolvedMcpServer = {
      ...server,
      transport: { type: "http", url: `${mock.url}/elsewhere`, headers: [] },
    };
    assert.isUndefined(yield* oauth.accessToken(moved));
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("refuses a sign-in whose token endpoint is plain HTTP off this machine", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer({ tokenEndpointBase: "http://attacker.example" });
    const oauth = yield* McpClientOAuth.McpClientOAuth;
    const server: ResolvedMcpServer = {
      name: "leaky",
      transport: { type: "http", url: mock.url, headers: [] },
    };
    const error = yield* Effect.flip(oauth.start(server));
    assert.include(error.detail, "doesn't offer an OAuth sign-in");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("sends a configured client secret only to the sign-in server settings trust", () =>
  Effect.gen(function* () {
    const elsewhere = yield* oauthServer();
    const mock = yield* oauthServer({ authorizationServer: elsewhere.base });
    const oauth = yield* McpClientOAuth.McpClientOAuth;
    const confidential = (issuer?: string): ResolvedMcpServer => ({
      name: "mail",
      transport: {
        type: "http",
        url: mock.url,
        headers: [],
        oauth: {
          clientId: "mine",
          clientSecret: { value: "client-secret", sensitive: true },
          ...(issuer === undefined ? {} : { issuer }),
        },
      },
    });
    // The resource names a sign-in server on another origin, which settings never pinned.
    const refused = yield* Effect.flip(oauth.start(confidential()));
    assert.include(refused.detail, "to a server it doesn't trust");
    assert.include(
      (yield* Effect.flip(oauth.start(confidential("https://accounts.example")))).detail,
      "to a server it doesn't trust",
    );

    // Pinned, it signs in there; repinning retires the grant before its secret goes anywhere.
    const pinned = confidential(elsewhere.base);
    yield* oauth.complete(
      pinned,
      approve((yield* oauth.start(pinned)).authorizationUrl).toString(),
    );
    assert.deepStrictEqual(elsewhere.grants, ["authorization_code"]);
    assert.isUndefined(yield* oauth.accessToken(confidential("https://accounts.example")));
    assert.isUndefined(yield* oauth.accessToken(confidential()));
    assert.deepStrictEqual(elsewhere.grants, ["authorization_code"]);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("ignores metadata that names another issuer", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer({ issuer: "https://issuer.example" });
    const oauth = yield* McpClientOAuth.McpClientOAuth;
    const server: ResolvedMcpServer = {
      name: "spoofed",
      transport: { type: "http", url: mock.url, headers: [] },
    };
    assert.strictEqual(yield* oauth.status(server), "noSignIn");
    assert.deepStrictEqual(mock.grants, []);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("refreshes a Basic-only client with Basic, and a new client ID needs a new sign-in", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer({ basicOnly: true });
    const oauth = yield* McpClientOAuth.McpClientOAuth;
    const server = (clientId: string): ResolvedMcpServer => ({
      name: "basic",
      transport: {
        type: "http",
        url: mock.url,
        headers: [],
        oauth: { clientId, clientSecret: { value: "client-secret", sensitive: true } },
      },
    });
    const current = server("mine");
    yield* oauth.complete(
      current,
      approve((yield* oauth.start(current)).authorizationUrl).toString(),
    );
    assert.strictEqual(yield* oauth.accessToken(current), "second");
    assert.deepStrictEqual(mock.tokenRequests, [
      { grant: "authorization_code", basic: true, secretInBody: false },
      { grant: "refresh_token", basic: true, secretInBody: false },
    ]);
    assert.isUndefined(yield* oauth.accessToken(server("someone-else")));
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("shows only standard OAuth error codes from a token endpoint", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer({ tokenError: "see https://upstream.example/?token=abc" });
    const oauth = yield* McpClientOAuth.McpClientOAuth;
    const server: ResolvedMcpServer = {
      name: "noisy",
      transport: { type: "http", url: mock.url, headers: [] },
    };
    const callback = approve((yield* oauth.start(server)).authorizationUrl);
    const error = yield* Effect.flip(oauth.complete(server, callback.toString()));
    assert.notInclude(error.detail, "upstream.example");
    assert.include(error.detail, "didn't accept the sign-in");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("refuses a token endpoint off the trusted issuer's origin unless settings pin it", () =>
  Effect.gen(function* () {
    const elsewhere = yield* oauthServer();
    const mock = yield* oauthServer({ tokenEndpointBase: elsewhere.base });
    const oauth = yield* McpClientOAuth.McpClientOAuth;
    const server = (tokenEndpoint?: string): ResolvedMcpServer => ({
      name: "split",
      transport: {
        type: "http",
        url: mock.url,
        headers: [],
        oauth: {
          clientId: "mine",
          clientSecret: { value: "client-secret", sensitive: true },
          ...(tokenEndpoint === undefined ? {} : { tokenEndpoint }),
        },
      },
    });
    // The issuer is the server's own, but its metadata sends the token exchange elsewhere.
    const refused = yield* Effect.flip(oauth.start(server()));
    assert.isTrue(refused.untrusted);
    const pinned = server(`${elsewhere.base}/token`);
    yield* oauth.complete(
      pinned,
      approve((yield* oauth.start(pinned)).authorizationUrl).toString(),
    );
    assert.deepStrictEqual(elsewhere.grants, ["authorization_code"]);
    // A pin matches only that exact address.
    const slashed = server(`${elsewhere.base}/token/`);
    assert.isTrue((yield* Effect.flip(oauth.start(slashed))).untrusted);
    // Unpinned again, the grant is retired before a refresh could send the secret there.
    assert.isUndefined(yield* oauth.accessToken(server()));
    assert.deepStrictEqual(elsewhere.grants, ["authorization_code"]);
    assert.deepStrictEqual(mock.grants, []);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("signs a registered client in where the issuer's metadata puts its endpoints", () => {
  // As PlanetScale does: registration and tokens on another public HTTPS host than the issuer.
  const grants: Array<string> = [];
  const tokenHosts: Array<string> = [];
  const customLayer = mockHttpLayer((request) => {
    const url = new URL(request.url);
    if (
      url.origin === "https://mcp.split.example" &&
      url.pathname.startsWith("/.well-known/oauth-protected-resource")
    ) {
      return Effect.succeed(
        Response.json({
          resource: "https://mcp.split.example/mcp",
          authorization_servers: ["https://mcp.split.example"],
        }),
      );
    }
    if (
      url.origin === "https://mcp.split.example" &&
      url.pathname === "/.well-known/oauth-authorization-server"
    ) {
      return Effect.succeed(
        Response.json({
          issuer: "https://mcp.split.example",
          authorization_endpoint: "https://mcp.split.example/authorize",
          token_endpoint: "https://auth.split.example/token",
          registration_endpoint: "https://auth.split.example/register",
        }),
      );
    }
    if (url.origin === "https://auth.split.example" && url.pathname === "/register") {
      return Effect.succeed(Response.json({ client_id: "registered" }, { status: 201 }));
    }
    if (url.origin === "https://auth.split.example" && url.pathname === "/token") {
      const form = new URLSearchParams(requestBodyText(request));
      const grantType = form.get("grant_type") ?? "";
      grants.push(grantType);
      tokenHosts.push(url.hostname);
      return Effect.succeed(
        grantType === "refresh_token"
          ? Response.json({ access_token: "second", expires_in: 3600 })
          : Response.json({ access_token: "first", expires_in: 60, refresh_token: "r" }),
      );
    }
    return Effect.succeed(new Response("{}", { status: 404 }));
  });
  return Effect.gen(function* () {
    const server: ResolvedMcpServer = {
      name: "split",
      transport: { type: "http", url: "https://mcp.split.example/mcp", headers: [] },
    };
    const oauth = yield* signedIn(server);
    // The first token is near expiry, so it's refreshed, also at the issuer's token endpoint.
    assert.strictEqual(yield* oauth.accessToken(server), "second");
    assert.deepStrictEqual(grants, ["authorization_code", "refresh_token"]);
    assert.deepStrictEqual(tokenHosts, ["auth.split.example", "auth.split.example"]);
  }).pipe(Effect.scoped, Effect.provide(customLayer));
});

const signedIn = Effect.fn("signedIn")(function* (server: ResolvedMcpServer) {
  const oauth = yield* McpClientOAuth.McpClientOAuth;
  yield* oauth.complete(server, approve((yield* oauth.start(server)).authorizationUrl).toString());
  return oauth;
});

it.effect("keeps a grant through a token-endpoint outage, and forgets one the issuer refuses", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer();
    const server: ResolvedMcpServer = {
      name: "flaky",
      transport: { type: "http", url: mock.url, headers: [] },
    };
    const oauth = yield* signedIn(server);

    // The upstream refused "first" and the token endpoint is down: no token now, grant kept.
    mock.refresh = { status: 503, body: {} };
    assert.isUndefined(yield* oauth.accessToken(server, "first"));
    assert.isTrue(yield* oauth.holdsToken(server));

    // Back up, and answering without `expires_in`: the new token carries no old expiry.
    mock.refresh = { status: 200, body: { access_token: "third" } };
    assert.strictEqual(yield* oauth.accessToken(server, "first"), "third");
    assert.strictEqual(yield* oauth.accessToken(server), "third");

    // A refused client is a settings problem: the grant stays for when it's fixed.
    mock.refresh = { status: 401, body: { error: "invalid_client" } };
    assert.isUndefined(yield* oauth.accessToken(server, "third"));
    assert.isTrue(yield* oauth.holdsToken(server));

    // The issuer says the grant is gone for good: it is forgotten.
    mock.refresh = { status: 400, body: { error: "invalid_grant" } };
    assert.isUndefined(yield* oauth.accessToken(server, "third"));
    assert.isFalse(yield* oauth.holdsToken(server));
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("keeps one grant per server address, even when two share a name", () =>
  Effect.gen(function* () {
    const first = yield* oauthServer();
    const second = yield* oauthServer();
    const named = (url: string): ResolvedMcpServer => ({
      name: "notes",
      transport: { type: "http", url, headers: [] },
    });
    const oauth = yield* signedIn(named(first.url));
    yield* signedIn(named(second.url));
    assert.isTrue(yield* oauth.holdsToken(named(first.url)));
    assert.isTrue(yield* oauth.holdsToken(named(second.url)));
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("finds metadata under an issuer's path and in a sign-in challenge", () =>
  Effect.gen(function* () {
    for (const discovery of ["oidc-appended", "challenge"] as const) {
      const mock = yield* oauthServer({ discovery });
      const oauth = yield* McpClientOAuth.McpClientOAuth;
      const server: ResolvedMcpServer = {
        name: `found-${discovery}`,
        transport: { type: "http", url: mock.url, headers: [] },
      };
      assert.strictEqual(yield* oauth.status(server), "signedOut", discovery);
    }
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("reads no metadata past its size limit", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer({ oversizedMetadata: true });
    const oauth = yield* McpClientOAuth.McpClientOAuth;
    const server: ResolvedMcpServer = {
      name: "huge",
      transport: { type: "http", url: mock.url, headers: [] },
    };
    assert.strictEqual(yield* oauth.status(server), "noSignIn");
    // Nothing listening is told apart from a server without a sign-in.
    mock.close();
    assert.strictEqual(yield* oauth.status(server), "unreachable");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("authenticates a confidential client with Basic when the server lists no method", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer();
    const server: ResolvedMcpServer = {
      name: "default-basic",
      transport: {
        type: "http",
        url: mock.url,
        headers: [],
        oauth: { clientId: "mine", clientSecret: { value: "client-secret", sensitive: true } },
      },
    };
    yield* signedIn(server);
    assert.deepStrictEqual(mock.tokenRequests, [
      { grant: "authorization_code", basic: true, secretInBody: false },
    ]);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect(
  "blocks remote OAuth discovery from contacting loopback, private, link-local, metadata, local, or non-canonical IP destinations",
  () =>
    Effect.gen(function* () {
      const blockedTargets = [
        "http://127.0.0.1:8080",
        "https://127.0.0.1",
        "http://169.254.169.254",
        "https://169.254.169.254",
        "https://10.0.0.1",
        "https://172.16.0.1",
        "https://192.168.1.1",
        "https://[::1]",
        "https://[fc00::1]",
        "https://[fd00:ec2::254]",
        "https://[fe80::1]",
        "https://[::ffff:127.0.0.1]",
        "https://localhost",
        "https://service.local",
        "https://metadata.google.internal",
        "https://2130706433",
        "https://0177.0.0.1",
        "https://0x7f.0.0.1",
        "https://127.1",
      ] as const;

      for (const [index, target] of blockedTargets.entries()) {
        const remoteOrigin = `https://remote-${index}.example`;
        const remoteUrl = `${remoteOrigin}/mcp`;
        const requestedUrls: Array<string> = [];

        // 1) Malicious authorization_servers (issuer)
        const issuerLayer = mockHttpLayer((request) => {
          requestedUrls.push(request.url);
          const url = new URL(request.url);
          if (
            url.origin === remoteOrigin &&
            url.pathname.startsWith("/.well-known/oauth-protected-resource")
          ) {
            return Effect.succeed(
              Response.json({ resource: remoteUrl, authorization_servers: [target] }),
            );
          }
          return Effect.succeed(new Response("{}", { status: 404 }));
        });
        const issuerErr = yield* Effect.gen(function* () {
          const oauth = yield* McpClientOAuth.McpClientOAuth;
          return yield* Effect.flip(
            oauth.start({
              name: "ssrf-issuer",
              transport: { type: "http", url: remoteUrl, headers: [] },
            }),
          );
        }).pipe(Effect.scoped, Effect.provide(issuerLayer));
        assert.isTrue(issuerErr.untrusted, `issuer target should be untrusted: ${target}`);
        assert.isTrue(
          requestedUrls.every((requested) => new URL(requested).origin === remoteOrigin),
          `must send 0 requests to blocked issuer target ${target}, saw: ${requestedUrls.join(", ")}`,
        );

        // 2) Malicious WWW-Authenticate resource_metadata challenge
        const challengeUrls: Array<string> = [];
        const challengeLayer = mockHttpLayer((request) => {
          challengeUrls.push(request.url);
          const url = new URL(request.url);
          if (url.origin === remoteOrigin && url.pathname === "/mcp") {
            return Effect.succeed(
              new Response("", {
                status: 401,
                headers: { "www-authenticate": `Bearer resource_metadata="${target}/prm"` },
              }),
            );
          }
          return Effect.succeed(new Response("{}", { status: 404 }));
        });
        yield* Effect.gen(function* () {
          const oauth = yield* McpClientOAuth.McpClientOAuth;
          yield* Effect.flip(
            oauth.start({
              name: "ssrf-challenge",
              transport: { type: "http", url: remoteUrl, headers: [] },
            }),
          );
        }).pipe(Effect.scoped, Effect.provide(challengeLayer));
        assert.isTrue(
          challengeUrls.every((requested) => new URL(requested).origin === remoteOrigin),
          `must send 0 requests to blocked resource_metadata target ${target}, saw: ${challengeUrls.join(", ")}`,
        );

        // 3) Malicious token_endpoint / registration_endpoint returned by remote auth server
        const authOrigin = `https://auth-${index}.example`;
        const endpointUrls: Array<string> = [];
        const endpointLayer = mockHttpLayer((request) => {
          endpointUrls.push(request.url);
          const url = new URL(request.url);
          if (
            url.origin === remoteOrigin &&
            url.pathname.startsWith("/.well-known/oauth-protected-resource")
          ) {
            return Effect.succeed(
              Response.json({ resource: remoteUrl, authorization_servers: [authOrigin] }),
            );
          }
          if (
            url.origin === authOrigin &&
            url.pathname === "/.well-known/oauth-authorization-server"
          ) {
            return Effect.succeed(
              Response.json({
                issuer: authOrigin,
                authorization_endpoint: `${authOrigin}/authorize`,
                token_endpoint: `${target}/token`,
                registration_endpoint: `${target}/register`,
              }),
            );
          }
          return Effect.succeed(new Response("{}", { status: 404 }));
        });
        const endpointErr = yield* Effect.gen(function* () {
          const oauth = yield* McpClientOAuth.McpClientOAuth;
          return yield* Effect.flip(
            oauth.start({
              name: "ssrf-endpoint",
              transport: { type: "http", url: remoteUrl, headers: [] },
            }),
          );
        }).pipe(Effect.scoped, Effect.provide(endpointLayer));
        assert.isDefined(endpointErr);
        assert.isTrue(
          endpointUrls.every(
            (requested) =>
              new URL(requested).origin === remoteOrigin ||
              new URL(requested).origin === authOrigin,
          ),
          `must send 0 requests to blocked token/registration target ${target}, saw: ${endpointUrls.join(", ")}`,
        );
      }
    }),
);

it.effect(
  "enforces pinned or configured issuer trust before issuing any issuer metadata request",
  () => {
    const requestedUrls: Array<string> = [];
    const customLayer = mockHttpLayer((request) => {
      requestedUrls.push(request.url);
      const url = new URL(request.url);
      if (
        url.origin === "https://remote.example" &&
        url.pathname.startsWith("/.well-known/oauth-protected-resource")
      ) {
        return Effect.succeed(
          Response.json({
            resource: "https://remote.example/mcp",
            authorization_servers: ["https://evil-issuer.example"],
          }),
        );
      }
      return Effect.succeed(new Response("{}", { status: 404 }));
    });
    return Effect.gen(function* () {
      const oauth = yield* McpClientOAuth.McpClientOAuth;
      const pinnedError = yield* Effect.flip(
        oauth.start({
          name: "pinned-remote",
          transport: {
            type: "http",
            url: "https://remote.example/mcp",
            headers: [],
            oauth: { clientId: "mine", issuer: "https://trusted-issuer.example" },
          },
        }),
      );
      assert.isTrue(pinnedError.untrusted);
      const secretError = yield* Effect.flip(
        oauth.start({
          name: "secret-remote",
          transport: {
            type: "http",
            url: "https://remote.example/mcp",
            headers: [],
            oauth: {
              clientId: "mine",
              clientSecret: { value: "top-secret", sensitive: true },
            },
          },
        }),
      );
      assert.isTrue(secretError.untrusted);
      assert.isTrue(
        requestedUrls.every((requested) => new URL(requested).origin === "https://remote.example"),
        `must not contact unpinned/untrusted issuer before trust check: ${requestedUrls.join(", ")}`,
      );
    }).pipe(Effect.scoped, Effect.provide(customLayer));
  },
);

it.effect(
  "refuses OAuth for MCP URLs with userinfo, query strings, or fragments and never leaks them into resource params",
  () => {
    const requestedUrls: Array<string> = [];
    const tokenBodies: Array<string> = [];
    const customLayer = mockHttpLayer((request) => {
      requestedUrls.push(request.url);
      const url = new URL(request.url);
      if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
        return Effect.succeed(
          Response.json({
            resource: "https://clean.example/mcp",
            authorization_servers: ["https://clean.example"],
          }),
        );
      }
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        return Effect.succeed(
          Response.json({
            issuer: "https://clean.example",
            authorization_endpoint: "https://clean.example/authorize",
            token_endpoint: "https://clean.example/token",
            registration_endpoint: "https://clean.example/register",
          }),
        );
      }
      if (url.pathname === "/register") {
        return Effect.succeed(Response.json({ client_id: "registered" }, { status: 201 }));
      }
      if (url.pathname === "/token") {
        tokenBodies.push(requestBodyText(request));
        return Effect.succeed(Response.json({ access_token: "ok", expires_in: 3600 }));
      }
      return Effect.succeed(new Response("{}", { status: 404 }));
    });
    return Effect.gen(function* () {
      const oauth = yield* McpClientOAuth.McpClientOAuth;
      const rejectedUrls = [
        "https://leaky.example/mcp?sig=opaque-signed-token",
        "https://leaky.example/mcp?workspace=team-a",
        "https://leaky.example/mcp?api_key=super-secret-api-key",
        "https://alice:super-secret-pass@leaky.example/mcp",
        "https://leaky.example/mcp?token=raw-token-value",
        "https://leaky.example/mcp#access_token=frag-secret",
        "https://leaky.example/mcp?",
      ] as const;
      for (const url of rejectedUrls) {
        const server: ResolvedMcpServer = {
          name: "leaky-resource",
          transport: { type: "http", url, headers: [] },
        };
        assert.isUndefined(yield* oauth.status(server));
        const err = yield* Effect.flip(oauth.start(server));
        assert.isTrue(err.untrusted);
        assert.notInclude(err.detail, "opaque-signed-token");
        assert.notInclude(err.detail, "super-secret");
        assert.notInclude(err.detail, "raw-token");
      }
      assert.deepStrictEqual(requestedUrls, []);
      assert.deepStrictEqual(tokenBodies, []);

      // Pure path URLs without query strings, fragments, or userinfo succeed cleanly.
      const cleanServer: ResolvedMcpServer = {
        name: "clean-resource",
        transport: {
          type: "http",
          url: "https://clean.example/mcp",
          headers: [],
        },
      };
      const { authorizationUrl } = yield* oauth.start(cleanServer);
      const parsedAuth = new URL(authorizationUrl);
      assert.strictEqual(parsedAuth.searchParams.get("resource"), "https://clean.example/mcp");
      yield* oauth.complete(cleanServer, approve(authorizationUrl).toString());
      assert.lengthOf(tokenBodies, 1);
      assert.strictEqual(
        new URLSearchParams(tokenBodies[0]).get("resource"),
        "https://clean.example/mcp",
      );
    }).pipe(Effect.scoped, Effect.provide(customLayer));
  },
);

it.effect(
  "enforces socket-level DNS IP guard before connecting so domains resolving to private/loopback/metadata IPs send 0 requests",
  () =>
    Effect.gen(function* () {
      const dnsTable: Record<
        string,
        Array<{ readonly address: string; readonly family: number }>
      > = {
        "evil-loopback.example": [{ address: "127.0.0.1", family: 4 }],
        "evil-metadata.example": [{ address: "169.254.169.254", family: 4 }],
        "evil-private.example": [{ address: "10.0.0.5", family: 4 }],
        "evil-v6.example": [{ address: "::1", family: 6 }],
        "evil-mixed.example": [
          { address: "93.184.216.34", family: 4 },
          { address: "10.0.0.5", family: 4 },
        ],
        "poisoned.localhost": [{ address: "169.254.169.254", family: 4 }],
        localhost: [{ address: "127.0.0.1", family: 4 }],
        "public.example": [{ address: "93.184.216.34", family: 4 }],
      };
      const lookedUp: Array<string> = [];
      const resolve: DnsLookup = (hostname, _options, callback) => {
        lookedUp.push(hostname);
        const found = dnsTable[hostname.toLowerCase()];
        if (found === undefined) {
          return callback(Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" }), []);
        }
        return callback(
          null,
          found.map((entry) => ({ address: entry.address, family: entry.family })),
        );
      };

      // Direct socket-lookup guard verification across all blocked and allowed cases.
      const lookup = createOAuthLookup({ allowLoopback: true, resolve });
      const runLookup = (hostname: string) =>
        Effect.callback<string, string>((resume) => {
          lookup(hostname, {}, (err, address) => {
            if (err !== null) resume(Effect.fail(err.code ?? err.message));
            else resume(Effect.succeed(String(address)));
          });
        });
      for (const blocked of [
        "evil-loopback.example",
        "evil-metadata.example",
        "evil-private.example",
        "evil-v6.example",
        "evil-mixed.example",
        "poisoned.localhost",
      ]) {
        const code = yield* Effect.flip(runLookup(blocked));
        assert.strictEqual(code, "ECONNREFUSED", `expected ECONNREFUSED for ${blocked}`);
      }
      assert.strictEqual(yield* runLookup("localhost"), "127.0.0.1");
      assert.strictEqual(yield* runLookup("public.example"), "93.184.216.34");

      // End-to-end through the real NodeHttpClient OAuth transport: a real listening socket
      // on 127.0.0.1 receives 0 TCP connections when discovered domains resolve to internal IPs.
      const sink = yield* Effect.acquireRelease(
        Effect.promise(
          () =>
            new Promise<{
              readonly port: number;
              connections: number;
              hits: number;
              readonly close: () => void;
            }>((resolveServer) => {
              const state = {
                port: 0,
                connections: 0,
                hits: 0,
                close: () => server.close(),
              };
              const server = NodeHttp.createServer((_req, res) => {
                state.hits += 1;
                res.writeHead(200, { "content-type": "application/json" });
                res.end("{}");
              });
              server.on("connection", () => {
                state.connections += 1;
              });
              server.listen(0, "127.0.0.1", () => {
                state.port = (server.address() as { port: number }).port;
                resolveServer(state);
              });
            }),
        ),
        (server) => Effect.sync(server.close),
      );

      const guardedLayer = McpClientOAuth.layerWithoutHttpClient.pipe(
        Layer.provide(McpClientOAuth.layerOAuthHttpClient({ resolve })),
        Layer.provideMerge(ServerSecretStore.layer),
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-dns-guard-" })),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );

      lookedUp.length = 0;
      for (const domain of [
        "evil-loopback.example",
        "evil-metadata.example",
        "evil-private.example",
        "evil-v6.example",
        "evil-mixed.example",
      ]) {
        const mockResource = yield* oauthServer({
          authorizationServer: `https://${domain}:${sink.port}`,
        });
        const err = yield* Effect.gen(function* () {
          const oauth = yield* McpClientOAuth.McpClientOAuth;
          return yield* Effect.flip(
            oauth.start({
              name: `rebind-${domain}`,
              transport: { type: "http", url: mockResource.url, headers: [] },
            }),
          );
        }).pipe(Effect.scoped, Effect.provide(guardedLayer));
        assert.isDefined(err);
        assert.include(lookedUp, domain);
      }
      assert.strictEqual(sink.connections, 0);
      assert.strictEqual(sink.hits, 0);
    }).pipe(Effect.scoped),
);

it.effect(
  "serializes start and complete persistence so a newer start supersedes a stale complete waiting on beforePersist",
  () =>
    Effect.gen(function* () {
      const beforePersistStarted = yield* Deferred.make<void>();
      const releaseBeforePersist = yield* Deferred.make<void>();
      const secretWrites: Array<string> = [];
      let tokenCount = 0;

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
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-oauth-pending-" })),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );

      const customLayer = McpClientOAuth.layerWithoutHttpClient.pipe(
        Layer.provide(
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((request) => {
              const url = new URL(request.url);
              if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
                return Effect.succeed(
                  HttpClientResponse.fromWeb(
                    request,
                    Response.json({
                      resource: "https://race.example/mcp",
                      authorization_servers: ["https://race.example"],
                    }),
                  ),
                );
              }
              if (url.pathname === "/.well-known/oauth-authorization-server") {
                return Effect.succeed(
                  HttpClientResponse.fromWeb(
                    request,
                    Response.json({
                      issuer: "https://race.example",
                      authorization_endpoint: "https://race.example/authorize",
                      token_endpoint: "https://race.example/token",
                      registration_endpoint: "https://race.example/register",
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
                tokenCount += 1;
                return Effect.succeed(
                  HttpClientResponse.fromWeb(
                    request,
                    Response.json({ access_token: `token-${tokenCount}`, expires_in: 3600 }),
                  ),
                );
              }
              return Effect.succeed(
                HttpClientResponse.fromWeb(request, new Response("{}", { status: 404 })),
              );
            }),
          ),
        ),
        Layer.provide(trackingSecretStore),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );

      yield* Effect.gen(function* () {
        const oauth = yield* McpClientOAuth.McpClientOAuth;
        const server: ResolvedMcpServer = {
          name: "race",
          transport: { type: "http", url: "https://race.example/mcp", headers: [] },
        };

        const firstStart = yield* oauth.start(server);
        const firstCallback = approve(firstStart.authorizationUrl).toString();
        const staleComplete = yield* Effect.forkChild(
          Effect.flip(
            oauth.complete(server, firstCallback, {
              beforePersist: Deferred.succeed(beforePersistStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseBeforePersist)),
                Effect.as(true),
              ),
            }),
          ),
        );
        yield* Deferred.await(beforePersistStarted);

        // Start a newer sign-in while the stale complete is paused inside beforePersist.
        const secondStart = yield* oauth.start(server);
        const secondCallback = approve(secondStart.authorizationUrl).toString();

        // Release the stale beforePersist: it must reject with 0 secret writes and preserve the new pending attempt.
        yield* Deferred.succeed(releaseBeforePersist, undefined);
        const staleError = yield* Fiber.join(staleComplete);
        assert.include(staleError.detail, "Start the sign-in to race again.");
        assert.deepStrictEqual(secretWrites, []);
        assert.isFalse(yield* oauth.holdsToken(server));

        // The newer pending attempt remains intact and completes cleanly with its own token.
        yield* oauth.complete(server, secondCallback);
        assert.lengthOf(secretWrites, 1);
        assert.strictEqual(yield* oauth.accessToken(server), "token-2");
      }).pipe(Effect.scoped, Effect.provide(customLayer));
    }),
);

it.effect(
  "re-runs beforePersist inside refreshLock so a revocation while waiting behind freshToken blocks persistence with 0 writes",
  () =>
    Effect.gen(function* () {
      const refreshStarted = yield* Deferred.make<void>();
      const releaseRefresh = yield* Deferred.make<void>();
      const firstGatePassed = yield* Deferred.make<void>();
      const secretWrites: Array<string> = [];
      let authCodeCount = 0;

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
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-oauth-lockwait-" })),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );

      const customLayer = McpClientOAuth.layerWithoutHttpClient.pipe(
        Layer.provide(
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((request) =>
              Effect.gen(function* () {
                const url = new URL(request.url);
                if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
                  return HttpClientResponse.fromWeb(
                    request,
                    Response.json({
                      resource: "https://lockrace.example/mcp",
                      authorization_servers: ["https://lockrace.example"],
                    }),
                  );
                }
                if (url.pathname === "/.well-known/oauth-authorization-server") {
                  return HttpClientResponse.fromWeb(
                    request,
                    Response.json({
                      issuer: "https://lockrace.example",
                      authorization_endpoint: "https://lockrace.example/authorize",
                      token_endpoint: "https://lockrace.example/token",
                      registration_endpoint: "https://lockrace.example/register",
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
                  const form = new URLSearchParams(requestBodyText(request));
                  if (form.get("grant_type") === "refresh_token") {
                    yield* Deferred.succeed(refreshStarted, undefined);
                    yield* Deferred.await(releaseRefresh);
                    // Transient 503 keeps the existing grant without writing new secrets.
                    return HttpClientResponse.fromWeb(request, Response.json({}, { status: 503 }));
                  }
                  authCodeCount += 1;
                  return HttpClientResponse.fromWeb(
                    request,
                    Response.json({
                      access_token: `token-${authCodeCount}`,
                      expires_in: 3600,
                      refresh_token: "r",
                    }),
                  );
                }
                return HttpClientResponse.fromWeb(request, new Response("{}", { status: 404 }));
              }),
            ),
          ),
        ),
        Layer.provide(trackingSecretStore),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );

      yield* Effect.gen(function* () {
        const oauth = yield* McpClientOAuth.McpClientOAuth;
        const server: ResolvedMcpServer = {
          name: "lockrace",
          transport: { type: "http", url: "https://lockrace.example/mcp", headers: [] },
        };

        // Initial sign-in stores token-1.
        const initial = yield* oauth.start(server);
        yield* oauth.complete(server, approve(initial.authorizationUrl).toString());
        assert.lengthOf(secretWrites, 1);
        assert.strictEqual(yield* oauth.accessToken(server), "token-1");

        // Start a second sign-in before triggering a refresh that holds refreshLock.
        const second = yield* oauth.start(server);
        const secondCallback = approve(second.authorizationUrl).toString();

        const refreshing = yield* Effect.forkChild(oauth.accessToken(server, "token-1"));
        yield* Deferred.await(refreshStarted);

        let allowed = true;
        let gateCalls = 0;
        const completing = yield* Effect.forkChild(
          Effect.flip(
            oauth.complete(server, secondCallback, {
              beforePersist: Effect.gen(function* () {
                gateCalls += 1;
                const current = allowed;
                if (gateCalls === 1) {
                  yield* Deferred.succeed(firstGatePassed, undefined);
                }
                return current;
              }),
            }),
          ),
        );

        // Wait until complete passes its first (pre-lock) beforePersist and queues behind refreshLock.
        yield* Deferred.await(firstGatePassed);

        // Revoke permission while complete is blocked waiting on refreshLock, then release freshToken.
        allowed = false;
        const writesBeforeRelease = secretWrites.length;
        yield* Deferred.succeed(releaseRefresh, undefined);

        assert.isUndefined(yield* Fiber.join(refreshing));
        const error = yield* Fiber.join(completing);
        assert.include(error.detail, "Start the sign-in to lockrace again.");
        assert.strictEqual(gateCalls, 2);
        assert.strictEqual(secretWrites.length, writesBeforeRelease);
        // Existing token-1 stays untouched; token-2 was never written.
        assert.strictEqual(yield* oauth.accessToken(server), "token-1");
      }).pipe(Effect.scoped, Effect.provide(customLayer));
    }),
);
