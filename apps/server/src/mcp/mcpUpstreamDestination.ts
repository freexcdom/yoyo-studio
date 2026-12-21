// @effect-diagnostics nodeBuiltinImport:off
import * as NodeDns from "node:dns";
import * as NodeNet from "node:net";

import { hasPlaintextMcpUrlCredentials } from "@t3tools/contracts";

import { isGloballyRoutable } from "./McpWebhookTransport.ts";

const CANONICAL_HTTP_SCHEME = /^https?:\/\//i;

const LOCAL_HOST_SUFFIXES = [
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

export type DnsLookup = (
  hostname: string,
  options: NodeDns.LookupAllOptions,
  callback: (err: NodeJS.ErrnoException | null, addresses: Array<NodeDns.LookupAddress>) => void,
) => void;

const stripBrackets = (hostname: string): string =>
  hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;

const parseIPv6Groups = (host: string): ReadonlyArray<number> | undefined => {
  if (!NodeNet.isIPv6(host) || host.includes(".") || host.includes("%")) return undefined;
  const halves = host.split("::");
  if (halves.length > 2) return undefined;
  const parsePart = (part: string): ReadonlyArray<number> | undefined => {
    if (part === "") return [];
    const tokens = part.split(":");
    const groups: Array<number> = [];
    for (const token of tokens) {
      if (!/^[0-9a-f]{1,4}$/i.test(token)) return undefined;
      groups.push(Number.parseInt(token, 16));
    }
    return groups;
  };
  const left = parsePart(halves[0] ?? "");
  if (left === undefined) return undefined;
  if (halves.length === 1) return left.length === 8 ? left : undefined;
  const right = parsePart(halves[1] ?? "");
  if (right === undefined) return undefined;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return undefined;
  return [...left, ...Array.from({ length: missing }, () => 0), ...right];
};

const isLoopbackIPv6 = (host: string): boolean => {
  const groups = parseIPv6Groups(host);
  if (groups === undefined) return false;
  return (
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0 &&
    groups[6] === 0 &&
    groups[7] === 1
  );
};

const isLoopbackHost = (hostname: string): boolean => {
  const unwrapped = stripBrackets(hostname).toLowerCase().replace(/\.+$/, "");
  if (unwrapped === "localhost" || unwrapped.endsWith(".localhost")) return true;
  if (NodeNet.isIPv4(unwrapped)) return unwrapped.startsWith("127.");
  return isLoopbackIPv6(unwrapped);
};

const isLoopbackIpAddress = (address: string): boolean => {
  const family = NodeNet.isIP(address);
  if (family === 4) return address.startsWith("127.");
  if (family === 6) return isLoopbackIPv6(address);
  return false;
};

const isLocalOrInternalHostname = (hostname: string): boolean => {
  const normalized = hostname.toLowerCase().replace(/\.+$/, "");
  if (normalized === "" || normalized === "localhost") return true;
  if (LOCAL_HOST_SUFFIXES.some((suffix) => normalized.endsWith(suffix))) return true;
  return !normalized.includes(".");
};

/** Raw authority host from a canonical `http(s)://` URL before WHATWG IP normalization. */
const extractRawHost = (text: string): string | undefined => {
  if (!CANONICAL_HTTP_SCHEME.test(text)) return undefined;
  const schemeEnd = text.indexOf("://");
  if (schemeEnd === -1) return undefined;
  const rest = text.slice(schemeEnd + 3);
  const authorityEnd = rest.search(/[/?#\\]/);
  const authority = authorityEnd === -1 ? rest : rest.slice(0, authorityEnd);
  if (authority === "" || authority.includes("@")) return undefined;
  if (authority.startsWith("[")) {
    const close = authority.indexOf("]");
    if (close === -1) return undefined;
    return authority.slice(0, close + 1);
  }
  const colon = authority.lastIndexOf(":");
  return colon === -1 ? authority : authority.slice(0, colon);
};

const hasNonCanonicalIpLiteral = (rawHost: string, normalizedHostname: string): boolean => {
  if (NodeNet.isIPv4(normalizedHostname)) {
    return rawHost !== normalizedHostname;
  }
  if (rawHost.startsWith("[") && rawHost.endsWith("]")) {
    return rawHost.toLowerCase() !== normalizedHostname.toLowerCase();
  }
  return false;
};

const isPublicRemoteHost = (hostname: string, rawHost: string): boolean => {
  if (hasNonCanonicalIpLiteral(rawHost, hostname)) return false;
  if (NodeNet.isIPv4(hostname)) return isGloballyRoutable(hostname);
  if (hostname.startsWith("[") && hostname.endsWith("]")) {
    const unwrapped = stripBrackets(hostname);
    return NodeNet.isIPv6(unwrapped) && isGloballyRoutable(unwrapped);
  }
  return !isLocalOrInternalHostname(hostname);
};

/**
 * Socket-level DNS lookup guard for OAuth HTTP requests: verifies every resolved IP at connect
 * time so DNS rebinding cannot reach loopback, private, link-local, or cloud-metadata addresses.
 */
export const createOAuthLookup = (options?: {
  readonly allowLoopback?: boolean;
  readonly resolve?: DnsLookup;
}): NodeNet.LookupFunction => {
  const allowLoopback = options?.allowLoopback === true;
  const resolve: DnsLookup =
    options?.resolve ??
    ((hostname, lookupOptions, callback) => {
      NodeDns.lookup(hostname, lookupOptions, callback);
    });
  return (hostname, lookupOptions, callback) => {
    const normalizedHost = stripBrackets(hostname).toLowerCase().replace(/\.+$/, "");
    const loopbackPermitted = allowLoopback && isLoopbackHost(normalizedHost);
    resolve(hostname, { ...lookupOptions, all: true }, (error, addresses) => {
      if (error !== null) return callback(error, "");
      const allowed =
        addresses.length > 0 &&
        addresses.every((entry) =>
          loopbackPermitted
            ? isLoopbackIpAddress(entry.address)
            : isGloballyRoutable(entry.address),
        );
      if (!allowed) {
        return callback(
          Object.assign(new Error(`${hostname} resolved to a non-public address`), {
            code: "ECONNREFUSED",
          }),
          "",
        );
      }
      if (lookupOptions.all === true) return callback(null, addresses);
      const [first] = addresses;
      return callback(null, first!.address, first!.family);
    });
  };
};

/**
 * Where T3 may send an upstream credential for an admin-configured server: HTTPS anywhere,
 * plain HTTP only to this machine. Userinfo and non-canonical IP literals are refused.
 */
export const parseCredentialDestination = (text: string): URL | undefined => {
  const rawHost = extractRawHost(text);
  if (rawHost === undefined || !URL.canParse(text)) return undefined;
  const url = new URL(text);
  if (url.username !== "" || url.password !== "") return undefined;
  if (hasNonCanonicalIpLiteral(rawHost, url.hostname)) return undefined;
  if (url.protocol === "https:") return url;
  return url.protocol === "http:" && isLoopbackHost(url.hostname) ? url : undefined;
};

/**
 * Discovered OAuth endpoints must be public HTTPS for remote MCP servers; loopback MCP
 * servers may also discover same-origin loopback or explicitly admin-pinned destinations.
 */
export const parseDiscoveredOAuthDestination = (
  text: string,
  options: {
    readonly resource: URL;
    readonly pinnedOrigin?: string;
    readonly pinnedUrl?: string;
  },
): URL | undefined => {
  const url = parseCredentialDestination(text);
  const rawHost = extractRawHost(text);
  if (url === undefined || rawHost === undefined) return undefined;
  if (options.pinnedUrl !== undefined && url.href === options.pinnedUrl) return url;
  if (options.pinnedOrigin !== undefined && url.origin === options.pinnedOrigin) return url;
  if (isLoopbackHost(options.resource.hostname) && url.origin === options.resource.origin) {
    return url;
  }
  return url.protocol === "https:" && isPublicRemoteHost(url.hostname, rawHost) ? url : undefined;
};

/**
 * Canonical credential-free RFC 8707 resource identifier for an MCP server URL.
 * Fails closed when the URL carries userinfo, any query string, or a fragment.
 */
export const parseOAuthResource = (
  text: string,
): { readonly url: URL; readonly resource: string } | undefined => {
  if (hasPlaintextMcpUrlCredentials(text)) return undefined;
  const url = parseCredentialDestination(text);
  if (
    url === undefined ||
    url.search !== "" ||
    url.hash !== "" ||
    text.includes("?") ||
    text.includes("#")
  ) {
    return undefined;
  }
  return { url, resource: url.href };
};
