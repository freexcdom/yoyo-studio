// T3 Code signs agents' MCP servers in itself and keeps the tokens in its secret store.
// Only the MCP gateway reads them, to add them to the upstream request; they never reach
// provider config, logs, transcripts or tool output.
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import type { ResolvedMcpServer } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as KeyedLock from "@t3tools/shared/KeyedLock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import {
  createOAuthLookup,
  type DnsLookup,
  parseCredentialDestination,
  parseDiscoveredOAuthDestination,
  parseOAuthResource,
} from "./mcpUpstreamDestination.ts";

/** Safe to show: never carries a URL with a code, a token or a secret. */
export class McpClientOAuthError extends Schema.TaggedError<McpClientOAuthError>()(
  "McpClientOAuthError",
  {
    server: Schema.String,
    detail: Schema.String,
    /** T3 refused where the server sends its sign-in; no other client may sign it in either. */
    untrusted: Schema.optional(Schema.Boolean),
    /** The authorization server refused the grant or client; retrying won't help. */
    rejected: Schema.optional(Schema.Boolean),
  },
) {}

const StoredToken = Schema.fromJsonString(
  Schema.Struct({
    accessToken: Schema.String,
    refreshToken: Schema.optional(Schema.String),
    /** Epoch milliseconds. */
    expiresAt: Schema.optional(Schema.Number),
    tokenEndpoint: Schema.String,
    clientId: Schema.String,
    /** Only a secret the server issued at registration; a registered client's stays in settings. */
    issuedClientSecret: Schema.optional(Schema.String),
    /** The client came from settings, so its secret is read from there and only for this client. */
    configuredClient: Schema.optional(Schema.Boolean),
    /** The authorization server that issued the grant; refresh only goes to its token endpoint. */
    issuer: Schema.String,
    /** The token endpoint takes the client secret only as HTTP Basic. */
    basicAuth: Schema.optional(Schema.Boolean),
    resource: Schema.String,
    /** The server's URL when it was signed in; a changed URL needs a new sign-in. */
    url: Schema.String,
  }),
);
type StoredToken = typeof StoredToken.Type;
const decodeStored = Schema.decodeUnknownOption(StoredToken);
const encodeStored = Schema.encodeEffect(StoredToken);
const JsonObject = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const decodeJsonObject = Schema.decodeUnknownOption(JsonObject);
const encodeRegistration = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

interface Discovery {
  readonly issuer: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly registrationEndpoint: string | undefined;
  readonly scopes: ReadonlyArray<string>;
  readonly basicAuthOnly: boolean;
}

interface PendingSignIn {
  readonly startedAt: number;
  readonly configuredClient: boolean;
  readonly state: string;
  readonly verifier: string;
  readonly redirectUri: string;
  readonly clientId: string;
  readonly issuedClientSecret: string | undefined;
  readonly discovery: Discovery;
  readonly resource: string;
  readonly url: string;
}

type DiscoveryOutcome =
  | { readonly kind: "found"; readonly discovery: Discovery }
  | { readonly kind: "untrusted" }
  | { readonly kind: "none" };

const REFRESH_MARGIN_MS = 5 * 60_000;
const PENDING_TTL_MS = 10 * 60_000;
/** RFC 6749 token error codes; anything else an upstream sends is not shown. */
const OAUTH_ERROR_CODES: ReadonlySet<string> = new Set([
  "invalid_request",
  "invalid_client",
  "invalid_grant",
  "unauthorized_client",
  "unsupported_grant_type",
  "invalid_scope",
  "access_denied",
  "server_error",
  "temporarily_unavailable",
]);
const DISCOVERY_TTL_MS = 10 * 60_000;
/** Metadata and token responses are small JSON; a larger body is not one T3 will hold. */
const MAX_RESPONSE_BYTES = 256 * 1024;
/**
 * Token errors that mean the grant itself is gone. A refused client (`invalid_client`,
 * `unauthorized_client`) is a settings problem: fixing the client recovers the same grant.
 */
const TERMINAL_OAUTH_ERRORS: ReadonlySet<string> = new Set(["invalid_grant"]);
const REQUEST_TIMEOUT = "15 seconds";

const stringOf = (value: unknown) => (typeof value === "string" ? value : undefined);

/** The body as text, or undefined once it passes `MAX_RESPONSE_BYTES`; it is read no further. */
const readCapped = <E>(body: Stream.Stream<Uint8Array, E>) =>
  Effect.suspend(() => {
    const chunks: Array<Uint8Array> = [];
    let size = 0;
    let over = false;
    return body.pipe(
      Stream.takeWhile((chunk) => {
        size += chunk.byteLength;
        over = size > MAX_RESPONSE_BYTES;
        if (!over) chunks.push(chunk);
        return !over;
      }),
      Stream.runDrain,
      Effect.map(() => {
        if (over) return undefined;
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
        return new TextDecoder().decode(bytes);
      }),
    );
  });

/** A pasted address may lack its scheme. */
function parsePasted(text: string): URL | undefined {
  for (const candidate of [text.trim(), `http://${text.trim()}`]) {
    if (URL.canParse(candidate)) return new URL(candidate);
  }
  return undefined;
}

/** Equal as identifiers: RFC 8414 and 9728 compare them exactly, a trailing slash aside. */
const sameIdentifier = (left: string, right: string) =>
  left.replace(/\/$/, "") === right.replace(/\/$/, "");

const configuredOAuth = (server: ResolvedMcpServer) =>
  server.transport.type === "http" ? server.transport.oauth : undefined;
const configuredSecret = (server: ResolvedMcpServer) =>
  configuredOAuth(server)?.clientSecret?.value || undefined;

/**
 * Where a client from settings may sign in: the issuer pinned in settings, else, when it has a
 * secret, only the server's own origin. Discovery alone never decides where a secret goes.
 */
const configuredIssuerAllowed = (server: ResolvedMcpServer, issuer: string) => {
  const pinned = configuredOAuth(server)?.issuer;
  if (pinned !== undefined) return sameIdentifier(pinned, issuer);
  if (configuredSecret(server) === undefined || server.transport.type !== "http") return true;
  return new URL(issuer).origin === new URL(server.transport.url).origin;
};

/**
 * A client secret from settings goes only to the issuer's own origin or the exact endpoint pinned
 * in settings. Without one, everything sent there (codes, verifiers, a secret the issuer itself
 * issued, refresh tokens) came from that issuer, so the token endpoint its verified metadata
 * names is trusted: providers such as PlanetScale serve it from another host.
 */
const tokenEndpointTrusted = (server: ResolvedMcpServer, issuer: string, endpoint: string) => {
  const pinned = configuredOAuth(server)?.tokenEndpoint;
  // Exactly the pinned address: secrets go where the request goes, slash and all.
  if (pinned !== undefined) return URL.canParse(pinned) && new URL(pinned).href === endpoint;
  if (configuredSecret(server) === undefined) return true;
  return new URL(endpoint).origin === new URL(issuer).origin;
};

/**
 * A grant serves the client and endpoints it was issued for: a settings change of client, issuer
 * or token endpoint retires it before anything is sent with it.
 */
const grantMatches = (
  server: ResolvedMcpServer,
  grant: {
    readonly configuredClient?: boolean | undefined;
    readonly clientId: string;
    readonly issuer: string;
    readonly tokenEndpoint: string;
  },
) => {
  const configured = configuredOAuth(server);
  if (!tokenEndpointTrusted(server, grant.issuer, grant.tokenEndpoint)) return false;
  if (grant.configuredClient !== true) return configured === undefined;
  return configured?.clientId === grant.clientId && configuredIssuerAllowed(server, grant.issuer);
};

function discoveryFrom(
  server: ResolvedMcpServer,
  resource: URL,
  issuer: string,
  pinnedOrigin: string | undefined,
  pinnedTokenEndpoint: string | undefined,
  protectedResource: Readonly<Record<string, unknown>> | undefined,
  authServer: Readonly<Record<string, unknown>> | undefined,
): DiscoveryOutcome {
  // The metadata must name the issuer it was fetched for, or another server's endpoints could
  // stand in for it (RFC 8414 §3.3).
  const named = stringOf(authServer?.issuer);
  if (named === undefined || !sameIdentifier(named, issuer)) return { kind: "none" };
  const destinationOptions = {
    resource,
    ...(pinnedOrigin === undefined ? {} : { pinnedOrigin }),
  };
  const checkEndpoint = (
    value: unknown,
    pinnedUrl?: string,
  ):
    | { readonly kind: "ok"; readonly url: string }
    | { readonly kind: "untrusted" }
    | { readonly kind: "invalid" } => {
    const text = stringOf(value);
    if (text === undefined || parseCredentialDestination(text) === undefined) {
      return { kind: "invalid" };
    }
    const allowed = parseDiscoveredOAuthDestination(text, {
      ...destinationOptions,
      ...(pinnedUrl === undefined ? {} : { pinnedUrl }),
    });
    return allowed === undefined ? { kind: "untrusted" } : { kind: "ok", url: allowed.toString() };
  };

  const authEndpoint = checkEndpoint(authServer?.authorization_endpoint);
  if (authEndpoint.kind === "invalid") return { kind: "none" };
  if (authEndpoint.kind === "untrusted") return { kind: "untrusted" };

  const rawTokenText = stringOf(authServer?.token_endpoint);
  const rawTokenUrl =
    rawTokenText === undefined ? undefined : parseCredentialDestination(rawTokenText);
  if (rawTokenUrl === undefined) return { kind: "none" };
  if (!tokenEndpointTrusted(server, issuer, rawTokenUrl.href)) {
    return { kind: "untrusted" };
  }
  const tokenEndpoint = checkEndpoint(rawTokenText, pinnedTokenEndpoint);
  if (tokenEndpoint.kind === "invalid") return { kind: "none" };
  if (tokenEndpoint.kind === "untrusted") return { kind: "untrusted" };

  let registrationEndpoint: string | undefined;
  if (authServer?.registration_endpoint !== undefined) {
    const reg = checkEndpoint(authServer.registration_endpoint);
    if (reg.kind === "ok") {
      registrationEndpoint = reg.url;
    } else if (reg.kind === "untrusted" && configuredOAuth(server) === undefined) {
      return { kind: "untrusted" };
    }
  }

  const scopes = protectedResource?.scopes_supported;
  const methods = authServer?.token_endpoint_auth_methods_supported;
  return {
    kind: "found",
    discovery: {
      issuer,
      authorizationEndpoint: authEndpoint.url,
      tokenEndpoint: tokenEndpoint.url,
      // Like the token endpoint, wherever the issuer's verified metadata puts it: registration
      // sends no secret, and any secret it issues is the issuer's own.
      registrationEndpoint,
      scopes: Array.isArray(scopes)
        ? scopes.filter((scope): scope is string => typeof scope === "string")
        : [],
      // RFC 8414 §2: without the list, the server takes `client_secret_basic`.
      basicAuthOnly:
        methods === undefined ||
        (Array.isArray(methods) &&
          methods.includes("client_secret_basic") &&
          !methods.includes("client_secret_post")),
    },
  };
}

export class McpClientOAuth extends Context.Service<
  McpClientOAuth,
  {
    /** The page to approve on. Its redirect is a loopback address the user pastes back. */
    readonly start: (
      server: ResolvedMcpServer,
    ) => Effect.Effect<{ readonly authorizationUrl: string }, McpClientOAuthError>;
    readonly complete: (
      server: ResolvedMcpServer,
      callbackUrl: string,
      options?: {
        /** Final re-check run under the refresh lock right before persisting the grant. */
        readonly beforePersist?: Effect.Effect<boolean>;
      },
    ) => Effect.Effect<void, McpClientOAuthError>;
    /**
     * `noSignIn`: it answers but offers no OAuth sign-in; `unreachable`: nothing answered.
     * Undefined for a server with no address, which runs as a command.
     */
    readonly status: (
      server: ResolvedMcpServer,
    ) => Effect.Effect<"signedIn" | "signedOut" | "noSignIn" | "unreachable" | undefined>;
    /** A fresh access token; undefined when T3 holds no usable sign-in for the server's URL. */
    readonly accessToken: (
      server: ResolvedMcpServer,
      refused?: string,
    ) => Effect.Effect<string | undefined>;
    readonly holdsToken: (server: ResolvedMcpServer) => Effect.Effect<boolean>;
    /** Synchronous monotonically increasing counter bumped on sign-out or grant eviction. */
    readonly signOutGeneration?: (server: ResolvedMcpServer) => number;
    /** Forgets T3's sign-in to the server, and any sign-in still waiting for its address. */
    readonly signOut: (server: ResolvedMcpServer) => Effect.Effect<void, McpClientOAuthError>;
  }
>()("t3/mcp/McpClientOAuth") {}

const make = Effect.gen(function* () {
  const store = yield* ServerSecretStore.ServerSecretStore;
  const http = yield* HttpClient.HttpClient;
  const digest = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;
  const pending = new Map<string, PendingSignIn>();
  const discovered = new Map<string, { readonly at: number; readonly value: Discovery | null }>();
  // Per server, so one slow sign-in server never holds another server's requests.
  const refreshLock = yield* KeyedLock.make<string>();
  /** Grants a refresh rotated that couldn't be saved yet; they stay authoritative until saved. */
  const unsaved = new Map<string, StoredToken>();
  /** Sign-outs per server, so a start that began before one never publishes its attempt. */
  const signOuts = new Map<string, number>();
  /** Synchronous generation counters for immediate revocation detection without async hashing. */
  const signOutGenerations = new Map<string, number>();

  // Name and URL: two projects can give one name different servers, each with its own grant.
  const keyOf = (server: ResolvedMcpServer) =>
    digest
      .digestHex(
        Digest.sha256,
        new TextEncoder().encode(`${server.name}\u0000${urlOf(server) ?? ""}`),
      )
      .pipe(Effect.map((hex) => `mcp-client-oauth-${hex.slice(0, 32)}`));
  const urlOf = (server: ResolvedMcpServer) =>
    server.transport.type === "http" ? server.transport.url : undefined;
  const syncGrantKey = (server: ResolvedMcpServer) =>
    `${server.name}\u0000${urlOf(server) ?? ""}\u0000${configuredOAuth(server)?.clientId ?? ""}`;
  const syncServerKey = (server: ResolvedMcpServer) => `${server.name}\u0000*`;
  const bumpSignOutGeneration = (server: ResolvedMcpServer) => {
    const grantKey = syncGrantKey(server);
    const serverKey = syncServerKey(server);
    signOutGenerations.set(grantKey, (signOutGenerations.get(grantKey) ?? 0) + 1);
    signOutGenerations.set(serverKey, (signOutGenerations.get(serverKey) ?? 0) + 1);
  };
  const signOutGeneration = (server: ResolvedMcpServer) =>
    (signOutGenerations.get(syncGrantKey(server)) ?? 0) +
    (signOutGenerations.get(syncServerKey(server)) ?? 0);
  const fail = (server: ResolvedMcpServer, detail: string) =>
    new McpClientOAuthError({ server: server.name, detail });
  const refuseTrust = (server: ResolvedMcpServer) =>
    new McpClientOAuthError({
      server: server.name,
      detail: `${server.name} sends its sign-in to a server it doesn't trust. Set its OAuth issuer and token endpoint to trust them.`,
      untrusted: true,
    });
  const randomText = (bytes: number) =>
    random.randomBytes(bytes).pipe(Effect.map(Base64Url.encode));

  /** Status and a JSON object body; redirects are never followed, so a token can't leave. */
  const send = (request: HttpClientRequest.HttpClientRequest) =>
    http.execute(HttpClientRequest.acceptJson(request)).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      // Span attributes would record discovered and configured URLs.
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      Effect.flatMap((response) =>
        readCapped(response.stream).pipe(
          Effect.map((text) => ({
            status: response.status,
            body: text === undefined ? undefined : Option.getOrUndefined(decodeJsonObject(text)),
          })),
        ),
      ),
      Effect.timeout(REQUEST_TIMEOUT),
    );

  /**
   * A server may name its resource metadata only in the challenge to an unauthenticated request
   * (MCP authorization, RFC 9728 §5.1). Only an address on the server's own origin is followed.
   */
  const challengedMetadata = (resource: URL) =>
    http.execute(HttpClientRequest.get(resource.toString())).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      Effect.timeout(REQUEST_TIMEOUT),
      Effect.map((response) => {
        const challenge = response.headers["www-authenticate"] ?? "";
        const named = /resource_metadata="([^"]+)"/i.exec(challenge)?.[1];
        const url =
          named === undefined ? undefined : parseDiscoveredOAuthDestination(named, { resource });
        return response.status === 401 && url?.origin === resource.origin ? url : undefined;
      }),
      Effect.orElseSucceed(() => undefined),
      Effect.flatMap((url) => (url === undefined ? Effect.undefined : metadata(url.toString()))),
    );

  const metadata = (url: string) =>
    send(HttpClientRequest.get(url)).pipe(
      Effect.map((response) => (response.status === 200 ? response.body : undefined)),
      Effect.orElseSucceed(() => undefined),
    );

  const discoveryCacheKey = (server: ResolvedMcpServer, canonicalResource: string) => {
    const oauthConfig = configuredOAuth(server);
    return `${canonicalResource}\u0000${oauthConfig === undefined ? "0" : "1"}\u0000${
      configuredSecret(server) === undefined ? "0" : "1"
    }\u0000${oauthConfig?.issuer ?? ""}\u0000${oauthConfig?.tokenEndpoint ?? ""}`;
  };

  /** RFC 9728 resource metadata, then RFC 8414 server metadata; null when it takes no OAuth. */
  const discover = Effect.fn("McpClientOAuth.discover")(function* (
    server: ResolvedMcpServer,
  ): Effect.fn.Return<DiscoveryOutcome> {
    const rawUrl = urlOf(server);
    if (rawUrl === undefined) return { kind: "none" };
    const parsedResource = parseOAuthResource(rawUrl);
    if (parsedResource === undefined) return { kind: "none" };
    const { url: resource, resource: canonicalResource } = parsedResource;
    const oauthConfig = configuredOAuth(server);
    const pinnedIssuer = oauthConfig?.issuer;
    const pinnedIssuerUrl =
      pinnedIssuer === undefined ? undefined : parseCredentialDestination(pinnedIssuer);
    const pinnedTokenEndpoint = oauthConfig?.tokenEndpoint;
    const pinnedTokenEndpointUrl =
      pinnedTokenEndpoint === undefined
        ? undefined
        : parseCredentialDestination(pinnedTokenEndpoint);
    const cacheKey = discoveryCacheKey(server, canonicalResource);
    const now = yield* Clock.currentTimeMillis;
    const cached = discovered.get(cacheKey);
    if (cached !== undefined && now - cached.at < DISCOVERY_TTL_MS) {
      return cached.value === null ? { kind: "none" } : { kind: "found", discovery: cached.value };
    }
    const resourcePath = resource.pathname === "/" ? "" : resource.pathname;
    const protectedResource =
      (yield* metadata(`${resource.origin}/.well-known/oauth-protected-resource${resourcePath}`)) ??
      (yield* metadata(`${resource.origin}/.well-known/oauth-protected-resource`)) ??
      (yield* challengedMetadata(resource));
    // A resource document naming another resource describes some other server (RFC 9728 §3.3).
    const named = stringOf(protectedResource?.resource);
    if (named !== undefined && !sameIdentifier(named, canonicalResource)) {
      discovered.set(cacheKey, { at: now, value: null });
      return { kind: "none" };
    }
    const servers = protectedResource?.authorization_servers;
    const declaredIssuer =
      Array.isArray(servers) && typeof servers[0] === "string" ? servers[0] : undefined;
    const issuerText = declaredIssuer ?? resource.origin;
    const rawIssuer = parseCredentialDestination(issuerText);
    if (rawIssuer === undefined) {
      return declaredIssuer === undefined ? { kind: "none" } : { kind: "untrusted" };
    }
    // Enforce configured/pinned issuer trust BEFORE issuing any metadata request to that issuer.
    if (oauthConfig !== undefined && !configuredIssuerAllowed(server, rawIssuer.toString())) {
      return { kind: "untrusted" };
    }
    const issuer = parseDiscoveredOAuthDestination(issuerText, {
      resource,
      ...(pinnedIssuerUrl === undefined ? {} : { pinnedOrigin: pinnedIssuerUrl.origin }),
    });
    if (issuer === undefined) {
      return { kind: "untrusted" };
    }
    const issuerPath = issuer.pathname === "/" ? "" : issuer.pathname;
    const authServer =
      (yield* metadata(`${issuer.origin}/.well-known/oauth-authorization-server${issuerPath}`)) ??
      (yield* metadata(`${issuer.origin}/.well-known/openid-configuration${issuerPath}`)) ??
      // OpenID Connect Discovery appends to an issuer's path instead.
      (issuerPath === ""
        ? undefined
        : yield* metadata(`${issuer.origin}${issuerPath}/.well-known/openid-configuration`));
    const outcome = discoveryFrom(
      server,
      resource,
      issuer.toString(),
      pinnedIssuerUrl?.origin,
      pinnedTokenEndpointUrl?.href,
      protectedResource,
      authServer,
    );
    if (outcome.kind === "found") {
      discovered.set(cacheKey, { at: now, value: outcome.discovery });
    } else if (outcome.kind === "none") {
      discovered.set(cacheKey, { at: now, value: null });
    }
    return outcome;
  });

  const readStored = Effect.fn("McpClientOAuth.readStored")(function* (server: ResolvedMcpServer) {
    const key = yield* keyOf(server);
    const held = unsaved.get(key);
    const stored =
      held !== undefined
        ? Option.some(held)
        : Option.flatMap(
            yield* store.get(key).pipe(Effect.orElseSucceed(() => Option.none<Uint8Array>())),
            (value) => decodeStored(new TextDecoder().decode(value)),
          );
    return stored.pipe(
      Option.filter(
        (token) =>
          token.url === urlOf(server) &&
          parseOAuthResource(token.url) !== undefined &&
          parseOAuthResource(token.resource) !== undefined &&
          grantMatches(server, token),
      ),
    );
  });
  const writeStored = Effect.fn("McpClientOAuth.writeStored")(function* (
    server: ResolvedMcpServer,
    token: StoredToken,
  ) {
    const text = yield* encodeStored(token);
    yield* store.set(yield* keyOf(server), new TextEncoder().encode(text));
  });
  const forget = (server: ResolvedMcpServer) =>
    Effect.sync(() => bumpSignOutGeneration(server)).pipe(
      Effect.andThen(keyOf(server)),
      Effect.tap((key) => Effect.sync(() => unsaved.delete(key))),
      Effect.flatMap(store.remove),
      Effect.ignore,
    );

  /** Only for a grant `readStored` matched to the current client. */
  const clientSecretOf = (server: ResolvedMcpServer, token: StoredToken) =>
    token.issuedClientSecret ??
    (token.configuredClient === true ? configuredSecret(server) : undefined);

  const tokenRequest = Effect.fn("McpClientOAuth.tokenRequest")(function* (
    server: ResolvedMcpServer,
    endpoint: string,
    form: Record<string, string>,
    client: { readonly id: string; readonly secret: string | undefined },
    basicAuthOnly: boolean,
  ) {
    const fields: Record<string, string> = { ...form, client_id: client.id };
    let request = HttpClientRequest.post(endpoint);
    if (client.secret !== undefined) {
      if (basicAuthOnly) {
        request = HttpClientRequest.basicAuth(
          request,
          encodeURIComponent(client.id),
          encodeURIComponent(client.secret),
        );
      } else {
        fields.client_secret = client.secret;
      }
    }
    const response = yield* send(HttpClientRequest.bodyUrlParams(request, fields)).pipe(
      Effect.mapError(() => fail(server, `Couldn't reach ${server.name}'s sign-in server.`)),
    );
    const accessToken = stringOf(response.body?.access_token);
    if (response.status === 200 && accessToken !== undefined) {
      const expiresIn = response.body?.expires_in;
      const refreshToken = stringOf(response.body?.refresh_token);
      const now = yield* Clock.currentTimeMillis;
      return {
        accessToken,
        ...(refreshToken === undefined ? {} : { refreshToken }),
        ...(typeof expiresIn === "number" ? { expiresAt: now + expiresIn * 1000 } : {}),
      };
    }
    // The server's error code only: some descriptions echo the request.
    const sent = stringOf(response.body?.error);
    const code = sent !== undefined && OAUTH_ERROR_CODES.has(sent) ? sent : "";
    return yield* new McpClientOAuthError({
      server: server.name,
      ...((response.status === 400 || response.status === 401) && TERMINAL_OAUTH_ERRORS.has(code)
        ? { rejected: true }
        : {}),
      detail:
        code === "invalid_client"
          ? `${server.name} didn't accept the client. Check its client ID and secret.`
          : `${server.name} didn't accept the sign-in${code ? ` (${code})` : ""}. Start again.`,
    });
  });

  const register = Effect.fn("McpClientOAuth.register")(function* (
    server: ResolvedMcpServer,
    endpoint: string,
    redirectUri: string,
  ) {
    const body = yield* encodeRegistration({
      client_name: "T3 Code",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }).pipe(Effect.orDie);
    const response = yield* send(
      HttpClientRequest.post(endpoint).pipe(HttpClientRequest.bodyText(body, "application/json")),
    ).pipe(Effect.mapError(() => fail(server, `Couldn't reach ${server.name}'s sign-in server.`)));
    const clientId = stringOf(response.body?.client_id);
    if (clientId === undefined) {
      return yield* fail(server, `${server.name} didn't register T3 Code as a client.`);
    }
    return { clientId, issuedClientSecret: stringOf(response.body?.client_secret) };
  });

  const start = Effect.fn("McpClientOAuth.start")(function* (server: ResolvedMcpServer) {
    const key = yield* keyOf(server);
    const signOutsAtStart = signOuts.get(key) ?? 0;
    const url = urlOf(server);
    if (url === undefined) {
      return yield* fail(server, `${server.name} runs locally; it has no sign-in.`);
    }
    const parsedResource = parseOAuthResource(url);
    if (parsedResource === undefined) {
      return yield* new McpClientOAuthError({
        server: server.name,
        detail: `${server.name}'s URL cannot be used for OAuth sign-in.`,
        untrusted: true,
      });
    }
    const outcome = yield* discover(server);
    if (outcome.kind === "untrusted") {
      return yield* refuseTrust(server);
    }
    if (outcome.kind === "none") {
      return yield* fail(server, `${server.name} doesn't offer an OAuth sign-in.`);
    }
    const { discovery } = outcome;
    if (!tokenEndpointTrusted(server, discovery.issuer, discovery.tokenEndpoint)) {
      return yield* refuseTrust(server);
    }
    // Nothing listens here: the user pastes back the address the browser was sent to.
    const port = yield* random.intBetween(20_000, 60_000);
    const redirectUri = `http://127.0.0.1:${port}/callback`;
    const registered =
      server.transport.type === "http" ? server.transport.oauth?.clientId : undefined;
    let client: { readonly clientId: string; readonly issuedClientSecret: string | undefined };
    if (registered !== undefined) {
      if (!configuredIssuerAllowed(server, discovery.issuer)) return yield* refuseTrust(server);
      client = { clientId: registered, issuedClientSecret: undefined };
    } else if (discovery.registrationEndpoint !== undefined) {
      client = yield* register(server, discovery.registrationEndpoint, redirectUri);
    } else {
      return yield* fail(
        server,
        `${server.name} needs a client you register with it. Add its client ID (and secret) to the server.`,
      );
    }
    const verifier = yield* randomText(32);
    const state = yield* randomText(16);
    const challenge = Base64Url.encode(
      yield* digest.digest(Digest.sha256, new TextEncoder().encode(verifier)),
    );
    const authorization = new URL(discovery.authorizationEndpoint);
    const params = authorization.searchParams;
    params.set("response_type", "code");
    params.set("client_id", client.clientId);
    params.set("redirect_uri", redirectUri);
    params.set("state", state);
    params.set("code_challenge", challenge);
    params.set("code_challenge_method", "S256");
    params.set("resource", parsedResource.resource);
    if (discovery.scopes.length > 0) params.set("scope", discovery.scopes.join(" "));
    // Google issues a refresh token only when asked for offline access.
    if (authorization.hostname.endsWith("google.com")) {
      params.set("access_type", "offline");
      params.set("prompt", "consent");
    }
    const startedAt = yield* Clock.currentTimeMillis;
    const cancelled = yield* refreshLock.withLock(
      key,
      Effect.sync(() => {
        if ((signOuts.get(key) ?? 0) !== signOutsAtStart) return true;
        pending.set(key, {
          startedAt,
          configuredClient: registered !== undefined,
          state,
          verifier,
          redirectUri,
          clientId: client.clientId,
          issuedClientSecret: client.issuedClientSecret,
          discovery,
          resource: parsedResource.resource,
          url,
        });
        return false;
      }),
    );
    if (cancelled) {
      return yield* fail(server, `Start the sign-in to ${server.name} again.`);
    }
    return { authorizationUrl: authorization.toString() };
  });

  const complete = Effect.fn("McpClientOAuth.complete")(function* (
    server: ResolvedMcpServer,
    callbackUrl: string,
    options?: {
      readonly beforePersist?: Effect.Effect<boolean>;
    },
  ) {
    const key = yield* keyOf(server);
    const signOutsAtComplete = signOuts.get(key) ?? 0;
    const attempt = pending.get(key);
    const now = yield* Clock.currentTimeMillis;
    const currentUrl = urlOf(server);
    const parsedResource = currentUrl === undefined ? undefined : parseOAuthResource(currentUrl);
    // The attempt must still be fresh, for the same credential-free resource, URL, client and trusted issuer.
    if (
      attempt === undefined ||
      parsedResource === undefined ||
      now - attempt.startedAt > PENDING_TTL_MS ||
      attempt.url !== currentUrl ||
      attempt.resource !== parsedResource.resource ||
      !grantMatches(server, {
        configuredClient: attempt.configuredClient,
        clientId: attempt.clientId,
        issuer: attempt.discovery.issuer,
        tokenEndpoint: attempt.discovery.tokenEndpoint,
      })
    ) {
      // A newer attempt stored meanwhile stays: only this one is stale.
      if (pending.get(key) === attempt) pending.delete(key);
      return yield* fail(server, `Start the sign-in to ${server.name} again.`);
    }
    const callback = parsePasted(callbackUrl);
    if (callback === undefined) {
      return yield* fail(
        server,
        "That isn't an address. Paste the whole address from your browser.",
      );
    }
    if (
      `${callback.origin}${callback.pathname}` !== attempt.redirectUri ||
      callback.searchParams.get("state") !== attempt.state
    ) {
      return yield* fail(
        server,
        "That address isn't from this sign-in. Paste the address your browser went to after you approved.",
      );
    }
    const code = callback.searchParams.get("code");
    if (code === null) {
      return yield* fail(
        server,
        callback.searchParams.get("error") === "access_denied"
          ? `The sign-in to ${server.name} was declined.`
          : `${server.name} didn't finish the sign-in. Start again.`,
      );
    }
    const granted = yield* tokenRequest(
      server,
      attempt.discovery.tokenEndpoint,
      {
        grant_type: "authorization_code",
        code,
        redirect_uri: attempt.redirectUri,
        code_verifier: attempt.verifier,
        resource: attempt.resource,
      },
      {
        id: attempt.clientId,
        secret:
          attempt.issuedClientSecret ??
          (attempt.configuredClient ? configuredSecret(server) : undefined),
      },
      attempt.discovery.basicAuthOnly,
    );
    const grant: StoredToken = {
      ...granted,
      tokenEndpoint: attempt.discovery.tokenEndpoint,
      clientId: attempt.clientId,
      issuer: attempt.discovery.issuer,
      ...(attempt.configuredClient ? { configuredClient: true } : {}),
      ...(attempt.discovery.basicAuthOnly ? { basicAuth: true } : {}),
      ...(attempt.issuedClientSecret === undefined
        ? {}
        : { issuedClientSecret: attempt.issuedClientSecret }),
      resource: attempt.resource,
      url: attempt.url,
    };
    if (pending.get(key) !== attempt || (signOuts.get(key) ?? 0) !== signOutsAtComplete) {
      return yield* fail(server, `Start the sign-in to ${server.name} again.`);
    }
    if (options?.beforePersist !== undefined) {
      const allowed = yield* options.beforePersist.pipe(Effect.orElseSucceed(() => false));
      if (!allowed) {
        yield* refreshLock.withLock(
          key,
          Effect.sync(() => {
            if (pending.get(key) === attempt) pending.delete(key);
          }),
        );
        return yield* fail(server, `Start the sign-in to ${server.name} again.`);
      }
    }
    // Under the refresh lock: serialize with `start`, `signOut`, and refreshes, re-verify `pending`,
    // and run the final `beforePersist` gate inside the lock right before `writeStored`.
    yield* refreshLock.withLock(
      key,
      Effect.gen(function* () {
        if (pending.get(key) !== attempt || (signOuts.get(key) ?? 0) !== signOutsAtComplete) {
          return yield* fail(server, `Start the sign-in to ${server.name} again.`);
        }
        if (options?.beforePersist !== undefined) {
          const stillAllowed = yield* options.beforePersist.pipe(Effect.orElseSucceed(() => false));
          if (
            !stillAllowed ||
            pending.get(key) !== attempt ||
            (signOuts.get(key) ?? 0) !== signOutsAtComplete
          ) {
            if (pending.get(key) === attempt) pending.delete(key);
            return yield* fail(server, `Start the sign-in to ${server.name} again.`);
          }
        }
        yield* writeStored(server, grant).pipe(
          Effect.mapError(() => fail(server, `Couldn't save the sign-in to ${server.name}.`)),
        );
        unsaved.delete(key);
        if (pending.get(key) === attempt) pending.delete(key);
      }),
    );
  });

  /**
   * A token good for a few more minutes, refreshed when it isn't or when the upstream just
   * refused it; none once it can't be.
   */
  const freshToken = (server: ResolvedMcpServer, refused?: string) =>
    keyOf(server).pipe(
      Effect.flatMap((key) =>
        refreshLock.withLock(
          key,
          Effect.gen(function* () {
            const stored = yield* readStored(server);
            if (Option.isNone(stored)) return undefined;
            const token = stored.value;
            if (unsaved.has(key)) {
              yield* writeStored(server, token).pipe(
                Effect.tap(() => Effect.sync(() => unsaved.delete(key))),
                Effect.ignore,
              );
            }
            const now = yield* Clock.currentTimeMillis;
            const rejected = refused !== undefined && refused === token.accessToken;
            if (
              !rejected &&
              (token.expiresAt === undefined || token.expiresAt - now > REFRESH_MARGIN_MS)
            ) {
              return token;
            }
            if (token.refreshToken === undefined) {
              // A token that still works lasts until it expires; then the user signs in again.
              if (!rejected && token.expiresAt !== undefined && token.expiresAt > now) return token;
              yield* forget(server);
              return undefined;
            }
            const refreshed = yield* tokenRequest(
              server,
              token.tokenEndpoint,
              {
                grant_type: "refresh_token",
                refresh_token: token.refreshToken,
                resource: token.resource,
              },
              { id: token.clientId, secret: clientSecretOf(server, token) },
              token.basicAuth === true,
            ).pipe(Effect.result);
            if (refreshed._tag === "Failure") {
              // The request took time: the old token must still be good now, not when it began.
              const after = yield* Clock.currentTimeMillis;
              const usable =
                !rejected && token.expiresAt !== undefined && token.expiresAt > after
                  ? token
                  : undefined;
              // Only a refused grant is forgotten; an outage keeps it for the next try.
              if (refreshed.failure.rejected === true && usable === undefined) {
                yield* forget(server);
              }
              return usable;
            }
            // A refresh without `expires_in` leaves no expiry, not the old token's.
            const { expiresAt: _previous, ...kept } = token;
            const next: StoredToken = {
              ...kept,
              ...refreshed.success,
              refreshToken: refreshed.success.refreshToken ?? token.refreshToken,
            };
            // The issuer may already have retired the old refresh token: until the new grant is
            // saved, it stays the one this process uses.
            yield* writeStored(server, next).pipe(
              Effect.tap(() => Effect.sync(() => unsaved.delete(key))),
              Effect.catch(() =>
                Effect.sync(() => unsaved.set(key, next)).pipe(
                  Effect.andThen(
                    Effect.logWarning("mcp-client-oauth.save-failed", { server: server.name }),
                  ),
                ),
              ),
            );
            return next;
          }),
        ),
      ),
    );

  /**
   * Whether anything answers at the server's address, whatever the status. HEAD, since a GET to
   * an MCP endpoint may open an event stream nobody reads; even a 405 is an answer.
   */
  const answers = (url: string) =>
    http.execute(HttpClientRequest.head(url)).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      Effect.timeout(REQUEST_TIMEOUT),
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );

  const status = Effect.fn("McpClientOAuth.status")(function* (server: ResolvedMcpServer) {
    const url = urlOf(server);
    const parsedResource = url === undefined ? undefined : parseOAuthResource(url);
    if (url === undefined || parsedResource === undefined) return undefined;
    if ((yield* freshToken(server)) !== undefined) return "signedIn" as const;
    const outcome = yield* discover(server);
    if (outcome.kind === "found") return "signedOut" as const;
    if (outcome.kind === "untrusted") return undefined;
    if (yield* answers(url)) return "noSignIn" as const;
    // Asked again next time, rather than reporting a server that's back as having no sign-in.
    discovered.delete(discoveryCacheKey(server, parsedResource.resource));
    return "unreachable" as const;
  });

  /** A token a request can carry now; one the upstream just refused is refreshed first. */
  const accessToken = Effect.fn("McpClientOAuth.accessToken")(function* (
    server: ResolvedMcpServer,
    refused?: string,
  ) {
    return (yield* freshToken(server, refused))?.accessToken;
  });

  /** Whether T3 holds a sign-in for this server at its current URL; reads only the store. */
  const holdsToken = Effect.fn("McpClientOAuth.holdsToken")(function* (server: ResolvedMcpServer) {
    const stored = yield* readStored(server);
    if (Option.isNone(stored)) return false;
    const { expiresAt, refreshToken } = stored.value;
    return (
      refreshToken !== undefined ||
      expiresAt === undefined ||
      expiresAt > (yield* Clock.currentTimeMillis)
    );
  });

  const signOut = Effect.fn("McpClientOAuth.signOut")(function* (server: ResolvedMcpServer) {
    bumpSignOutGeneration(server);
    const key = yield* keyOf(server);
    yield* refreshLock.withLock(
      key,
      Effect.gen(function* () {
        bumpSignOutGeneration(server);
        signOuts.set(key, (signOuts.get(key) ?? 0) + 1);
        pending.delete(key);
        // Unlike a lapsed grant's cleanup, a sign-out the user asked for must not pretend.
        yield* store
          .remove(key)
          .pipe(Effect.mapError(() => fail(server, `Couldn't sign out of ${server.name}.`)));
        // Only now: if the removal failed, a rotated grant held here is still the current one.
        unsaved.delete(key);
      }),
    );
  });

  return McpClientOAuth.of({
    start,
    complete,
    status,
    accessToken,
    holdsToken,
    signOutGeneration,
    signOut,
  });
});

export const layerOAuthHttpClient = (options?: { readonly resolve?: DnsLookup }) =>
  NodeHttpClient.layerNodeHttpOptions({
    lookup: createOAuthLookup({
      allowLoopback: true,
      ...(options?.resolve === undefined ? {} : { resolve: options.resolve }),
    }),
  });

export const layerWithoutHttpClient = Layer.effect(McpClientOAuth, make);
export const layer = layerWithoutHttpClient.pipe(Layer.provide(layerOAuthHttpClient()));
