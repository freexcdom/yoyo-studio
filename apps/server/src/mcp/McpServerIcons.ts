/**
 * MCP server icons for Settings → Tools, sent as data URLs so clients load no arbitrary hosts. A
 * server T3 is signed in to is asked for the icon it advertises (`serverInfo.icons`, over
 * `effect/ai`'s McpClient); otherwise, or failing that, the configured address's favicon.
 */
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeNet from "node:net";

import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import { hasPlaintextMcpUrlCredentials } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { McpClient, McpProtocol } from "effect/ai";
import { FetchHttpClient, HttpClient, HttpClientError, HttpClientRequest } from "effect/http";
import { parse } from "tldts";

import {
  createOAuthLookup,
  type DnsLookup,
  parseCredentialDestination,
} from "./mcpUpstreamDestination.ts";
import { isGloballyRoutable } from "./McpWebhookTransport.ts";

/** Kept small: every icon travels with each listing. */
const MAX_ICON_BYTES = 24 * 1024;
const MAX_REDIRECTS = 2;
const LOOKUP_TIMEOUT = "4 seconds";
const FOUND_TTL_MS = 6 * 60 * 60_000;
const MISSING_TTL_MS = 10 * 60_000;

const VALID_INLINE_IMAGE_DATA_URL =
  /^data:image\/(?:png|jpeg|jpg|gif|webp|avif|x-icon|vnd\.microsoft\.icon|svg\+xml)(?:;charset=[a-z0-9_-]+)?;base64,([A-Za-z0-9+/]+={0,2})$/i;

const isSafeInlineImageDataUrl = (source: string): boolean => {
  if (source.length > Math.ceil((MAX_ICON_BYTES * 4) / 3) + 64) return false;
  const match = VALID_INLINE_IMAGE_DATA_URL.exec(source);
  if (match === null) return false;
  const payload = match[1]!;
  if (payload.length === 0 || payload.length % 4 !== 0) return false;
  const decoded = Base64.decode(payload);
  return (
    decoded._tag === "Success" &&
    decoded.success.byteLength > 0 &&
    decoded.success.byteLength <= MAX_ICON_BYTES
  );
};

const headerFingerprint = (headers: Readonly<Record<string, string>> | undefined): string => {
  if (headers === undefined) return "public";
  const canonical = Object.entries(headers)
    .toSorted(([left], [right]) => left.toLowerCase().localeCompare(right.toLowerCase()))
    .map(([name, value]) => `${name.toLowerCase()}:${value}`)
    .join("\u0000");
  return `signed-in:${NodeCrypto.createHash("sha256").update(canonical).digest("hex").slice(0, 16)}`;
};

/** Reads at most `limit` bytes; undefined past it. */
const readCapped = <E>(body: Stream.Stream<Uint8Array, E>, limit: number) =>
  Effect.suspend(() => {
    const chunks: Array<Uint8Array> = [];
    let size = 0;
    return body.pipe(
      Stream.takeWhile((chunk) => {
        size += chunk.byteLength;
        if (size <= limit) chunks.push(chunk);
        return size <= limit;
      }),
      Stream.runDrain,
      Effect.map(() => {
        if (size > limit) return undefined;
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
        return bytes;
      }),
    );
  });

const INTERNAL_ICON_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".localdomain",
  ".home.arpa",
  ".lan",
  ".home",
  ".corp",
  ".intranet",
] as const;

const isLoopbackIp = (host: string): boolean => {
  const family = NodeNet.isIP(host);
  if (family === 4) return host.startsWith("127.");
  if (family === 6) return host === "::1" || /^0{1,4}(?::0{1,4}){6}:0{0,3}1$/i.test(host);
  return false;
};

const isAllowedIconHost = (hostname: string, allowLoopback: boolean): boolean => {
  const unwrapped =
    hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
  const host = unwrapped.toLowerCase().replace(/\.+$/, "");
  if (host === "") return false;
  if (NodeNet.isIP(host) !== 0) {
    return (allowLoopback && isLoopbackIp(host)) || isGloballyRoutable(host);
  }
  if (host === "localhost" || host.endsWith(".localhost")) return allowLoopback;
  if (!host.includes(".") || INTERNAL_ICON_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    return false;
  }
  return true;
};

/**
 * Icon destinations must be public HTTPS or explicit loopback; non-loopback private, link-local,
 * cloud-metadata, or reserved IP literals (including IPv4-mapped/compatible/NAT64 IPv6) and
 * internal hostnames are rejected before any outbound request.
 */
const parseIconDestination = (
  text: string,
  options?: { readonly allowLoopback?: boolean },
): URL | undefined => {
  if (hasPlaintextMcpUrlCredentials(text)) return undefined;
  const url = parseCredentialDestination(text);
  if (url === undefined) return undefined;
  const allowLoopback = options?.allowLoopback ?? true;
  if (!allowLoopback && url.protocol !== "https:") return undefined;
  return isAllowedIconHost(url.hostname, allowLoopback) ? url : undefined;
};

/**
 * The server's own address, port included, then its public HTTPS registrable domain on the
 * default port (`mcp.axiom.co` -> `axiom.co`, never a suffix such as `co.uk` or `vercel.app`,
 * never local/private/plain-HTTP targets, and none for unlisted suffixes like `app.localhost`).
 */
export function faviconCandidates(url: URL): ReadonlyArray<string> {
  const own = `${url.protocol}//${url.host}/favicon.ico`;
  if (parseIconDestination(own) === undefined) return [];
  const { domain, isIcann, isPrivate } = parse(url.hostname, { allowPrivateDomains: true });
  if (domain === null || !(isIcann || isPrivate) || url.protocol !== "https:") return [own];
  const fallback = `${url.protocol}//${domain}/favicon.ico`;
  if (fallback === own || parseIconDestination(fallback, { allowLoopback: false }) === undefined) {
    return [own];
  }
  return [own, fallback];
}

/**
 * Where a redirect may go: only within the origin it came from, and never to a disallowed host.
 */
export function redirectAllowed(from: URL, to: URL): boolean {
  return to.origin === from.origin && parseIconDestination(to.href) !== undefined;
}

export class McpServerIcons extends Context.Service<
  McpServerIcons,
  {
    /**
     * A data URL for the server at this address, or undefined when it shows none. `headers` are
     * the ones an MCP request to it carries once signed in, T3's token included: with them, the
     * icon it advertises comes first.
     */
    readonly iconFor: (
      url: string,
      headers?: Readonly<Record<string, string>>,
      options?: {
        /**
         * Checked synchronously before every credentialed outbound request hop (initialize,
         * advertised icon fetch, and redirects). Returning false aborts with 0 requests and
         * skips negative caching.
         */
        readonly canSendCredentials?: Effect.Effect<boolean>;
      },
    ) => Effect.Effect<string | undefined>;
  }
>()("t3/mcp/McpServerIcons") {}

const make = Effect.gen(function* () {
  const http = yield* HttpClient.HttpClient;
  const cache = new Map<string, { readonly at: number; readonly icon: string | undefined }>();

  const get = (url: string, headers?: Readonly<Record<string, string>>) =>
    http.execute(HttpClientRequest.get(url, headers === undefined ? {} : { headers })).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
    );

  const checkCredentialsAllowed = (
    headers: Readonly<Record<string, string>> | undefined,
    canSendCredentials: Effect.Effect<boolean> | undefined,
    aborted: { value: boolean },
  ): Effect.Effect<boolean> =>
    headers === undefined || canSendCredentials === undefined
      ? Effect.succeed(true)
      : canSendCredentials.pipe(
          Effect.orElseSucceed(() => false),
          Effect.tap((allowed) =>
            Effect.sync(() => {
              if (!allowed) aborted.value = true;
            }),
          ),
        );

  /** An image at this address as a data URL; `headers` only go to the address's own origin. */
  const image = Effect.fn("McpServerIcons.image")(function* (
    address: string,
    headers?: Readonly<Record<string, string>>,
    canSendCredentials?: Effect.Effect<boolean>,
    aborted: { value: boolean } = { value: false },
  ) {
    const initialUrl = parseIconDestination(address);
    if (initialUrl === undefined) return undefined;
    let url: URL = initialUrl;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      if (!(yield* checkCredentialsAllowed(headers, canSendCredentials, aborted))) {
        return undefined;
      }
      const response = yield* get(url.toString(), headers);
      // A response not read for its icon is cancelled, so its connection doesn't stay open.
      const discard = readCapped(response.stream, 0).pipe(Effect.ignore);
      const location = response.headers.location;
      if (response.status >= 300 && response.status < 400 && location !== undefined) {
        yield* discard;
        const next = URL.canParse(location, url.href) ? new URL(location, url.href) : undefined;
        if (next === undefined || !redirectAllowed(url, next)) return undefined;
        url = next;
        continue;
      }
      // Media types are case-insensitive: `Image/PNG` is an image too.
      const type =
        (response.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
      // The `.ico` name stands in for a type only when the server names none of its own.
      const untypedIco =
        url.pathname.endsWith(".ico") && (type === "" || type === "application/octet-stream");
      if (response.status !== 200 || !(type.startsWith("image/") || untypedIco)) {
        yield* discard;
        return undefined;
      }
      const bytes = yield* readCapped(response.stream, MAX_ICON_BYTES);
      if (bytes === undefined || bytes.byteLength === 0) return undefined;
      const mime = type.startsWith("image/") ? type : "image/x-icon";
      return `data:${mime};base64,${Base64.encode(bytes)}`;
    }
    return undefined;
  });

  /** The first icon `initialize` advertises, from a session that closes as soon as it's read. */
  const advertised = Effect.fn("McpServerIcons.advertised")(
    function* (
      url: URL,
      headers: Readonly<Record<string, string>>,
      canSendCredentials: Effect.Effect<boolean> | undefined,
      aborted: { value: boolean },
    ) {
      if (!(yield* checkCredentialsAllowed(headers, canSendCredentials, aborted))) {
        return undefined;
      }
      const gatedHttp =
        canSendCredentials === undefined
          ? http
          : HttpClient.make((request) =>
              Effect.gen(function* () {
                if (!(yield* checkCredentialsAllowed(headers, canSendCredentials, aborted))) {
                  return yield* new HttpClientError.HttpClientError({
                    reason: new HttpClientError.TransportError({
                      request,
                      cause: new Error("credential gate aborted"),
                    }),
                  });
                }
                return yield* http.execute(request);
              }),
            );
      const client = yield* McpClient.make({ name: "t3-code", version: "1.0.0" }).pipe(
        Effect.provideServiceEffect(
          McpClient.Transport,
          McpClient.http({ url, protocol: McpProtocol.v2025_11_25, headers }),
        ),
        Effect.provideService(HttpClient.HttpClient, gatedHttp),
      );
      return client.serverInfo?.icons?.[0]?.src;
    },
    Effect.scoped,
    // The address and token are the user's; neither goes into traces.
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
    Effect.orElseSucceed(() => undefined),
  );

  /**
   * An advertised icon T3 may fetch: strictly validated base64 `data:image/...`, or an address on
   * the server's own origin. Anything cross-origin or malformed is refused.
   */
  const advertisedImage = (
    server: URL,
    source: string,
    headers: Readonly<Record<string, string>>,
    canSendCredentials: Effect.Effect<boolean> | undefined,
    aborted: { value: boolean },
  ) => {
    if (source.startsWith("data:")) {
      return Effect.succeed(isSafeInlineImageDataUrl(source) ? source : undefined);
    }
    const address = URL.canParse(source, server.href) ? new URL(source, server.href) : undefined;
    return address !== undefined &&
      address.origin === server.origin &&
      parseIconDestination(address.href) !== undefined
      ? image(address.href, headers, canSendCredentials, aborted).pipe(
          Effect.orElseSucceed(() => undefined),
        )
      : Effect.undefined;
  };

  const lookUp = Effect.fn("McpServerIcons.lookUp")(
    function* (
      destination: URL,
      headers: Readonly<Record<string, string>> | undefined,
      canSendCredentials: Effect.Effect<boolean> | undefined,
      aborted: { value: boolean },
    ) {
      if (headers !== undefined) {
        const source = yield* advertised(destination, headers, canSendCredentials, aborted);
        if (aborted.value) return undefined;
        const icon =
          source === undefined
            ? undefined
            : yield* advertisedImage(destination, source, headers, canSendCredentials, aborted);
        if (aborted.value) return undefined;
        if (icon !== undefined) return icon;
      }
      for (const candidate of faviconCandidates(destination)) {
        const icon = yield* image(candidate).pipe(Effect.orElseSucceed(() => undefined));
        if (icon !== undefined) return icon;
      }
      return undefined;
    },
    // The whole lookup, body reads included: a server that stalls gets no icon, not a hung list.
    Effect.timeout(LOOKUP_TIMEOUT),
    Effect.orElseSucceed(() => undefined),
  );

  const iconFor = Effect.fn("McpServerIcons.iconFor")(function* (
    url: string,
    headers?: Readonly<Record<string, string>>,
    options?: { readonly canSendCredentials?: Effect.Effect<boolean> },
  ) {
    const destination = parseIconDestination(url);
    if (destination === undefined) return undefined;
    const aborted = { value: false };
    if (!(yield* checkCredentialsAllowed(headers, options?.canSendCredentials, aborted))) {
      return undefined;
    }
    const now = yield* Clock.currentTimeMillis;
    const key = `${headerFingerprint(headers)}\n${destination.href}`;
    const cached = cache.get(key);
    if (
      cached !== undefined &&
      now - cached.at < (cached.icon === undefined ? MISSING_TTL_MS : FOUND_TTL_MS)
    ) {
      return cached.icon;
    }
    const icon = yield* lookUp(destination, headers, options?.canSendCredentials, aborted);
    if (!aborted.value) {
      cache.set(key, { at: now, icon });
    }
    return icon;
  });

  return McpServerIcons.of({ iconFor });
});

export const layerIconHttpClient = (options?: { readonly resolve?: DnsLookup }) =>
  NodeHttpClient.layerNodeHttpOptions({
    lookup: createOAuthLookup({
      allowLoopback: true,
      ...(options?.resolve === undefined ? {} : { resolve: options.resolve }),
    }),
  });

export const layerWithoutHttpClient = Layer.effect(McpServerIcons, make);
export const layer = layerWithoutHttpClient.pipe(Layer.provide(layerIconHttpClient()));
