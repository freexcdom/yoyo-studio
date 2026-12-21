import * as NodeDns from "node:dns";
import * as NodeNet from "node:net";

import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import {
  ThoughtTranslationError,
  type ThoughtTranslationInput,
  type ThoughtTranslationResult,
  type ThoughtTranslationTestInput,
  type ThoughtTranslationTestResult,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { HttpBody, HttpClient, type HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

const DEFAULT_REQUEST_TIMEOUT_MS = 25_000;
const DNS_TIMEOUT = "5 seconds";
const MAX_CONCURRENT_REQUESTS = 3;
const MAX_RESPONSE_BYTES = 256 * 1024;

const JsonStringUnknown = Schema.fromJsonString(Schema.Unknown);
const encodeJsonString = Schema.encodeEffect(JsonStringUnknown);
const decodeJsonString = Schema.decodeUnknownEffect(JsonStringUnknown);
const isThoughtTranslationError = Schema.is(ThoughtTranslationError);

const SYSTEM_PROMPT = [
  "You translate AI coding-agent reasoning traces into concise, natural Simplified Chinese.",
  "Strict preservation rules:",
  "1. Keep all Markdown structure (headings, lists, blockquotes, emphasis, tables) intact.",
  "2. Never translate fenced code blocks (```), inline code (`...`), identifiers, CLI flags, symbol names, file paths, file:// URLs, or #L line-number anchors.",
  "3. Output only the translated Simplified Chinese text with no preamble, notes, or extra wrappers.",
].join("\n");

const BLOCKED_METADATA_HOSTS = new Set([
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "metadata.azure.internal",
  "metadata.tencentyun.com",
  "instance-data",
  "instance-data.ec2.internal",
]);

const blockedV4 = new NodeNet.BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["169.254.0.0", 16],
  ["100.100.100.200", 32],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  blockedV4.addSubnet(network, prefix, "ipv4");
}

const blockedV6 = new NodeNet.BlockList();
blockedV6.addAddress("::", "ipv6");
blockedV6.addSubnet("fe80::", 10, "ipv6");
blockedV6.addSubnet("ff00::", 8, "ipv6");
blockedV6.addAddress("fd00:ec2::254", "ipv6");

function extractMappedIpv4(address: string): string | null {
  const lower = address.toLowerCase();
  if (!lower.startsWith("::ffff:")) return null;
  const tail = lower.slice("::ffff:".length);
  if (NodeNet.isIPv4(tail)) return tail;
  const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail);
  if (!hexMatch) return null;
  const hi = Number.parseInt(hexMatch[1]!, 16);
  const lo = Number.parseInt(hexMatch[2]!, 16);
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

export function isBlockedThoughtTranslationAddress(address: string): boolean {
  const trimmed = address.trim().replace(/^\[(.*)\]$/, "$1");
  const family = NodeNet.isIP(trimmed);
  if (family === 4) {
    return blockedV4.check(trimmed, "ipv4");
  }
  if (family === 6) {
    const mappedV4 = extractMappedIpv4(trimmed);
    if (mappedV4 !== null && blockedV4.check(mappedV4, "ipv4")) {
      return true;
    }
    return blockedV6.check(trimmed, "ipv6");
  }
  return true;
}

export function normalizeThoughtTranslationEndpoint(
  rawEndpoint: string,
): Effect.Effect<URL, ThoughtTranslationError> {
  return Effect.suspend(() => {
    let parsed: URL;
    try {
      parsed = new URL(rawEndpoint.trim());
    } catch {
      return Effect.fail(
        new ThoughtTranslationError({
          reason: "invalid_endpoint",
          detail: "Endpoint must be a valid http:// or https:// URL.",
        }),
      );
    }

    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return Effect.fail(
        new ThoughtTranslationError({
          reason: "invalid_endpoint",
          detail: "Only http:// and https:// endpoints are supported.",
        }),
      );
    }

    if (parsed.username !== "" || parsed.password !== "") {
      return Effect.fail(
        new ThoughtTranslationError({
          reason: "invalid_endpoint",
          detail: "Endpoint URL must not contain embedded credentials.",
        }),
      );
    }

    const cleanHost = parsed.hostname
      .replace(/^\[(.*)\]$/, "$1")
      .replace(/\.+$/, "")
      .toLowerCase();
    if (cleanHost === "") {
      return Effect.fail(
        new ThoughtTranslationError({
          reason: "invalid_endpoint",
          detail: "Endpoint hostname is empty.",
        }),
      );
    }

    if (BLOCKED_METADATA_HOSTS.has(cleanHost)) {
      return Effect.fail(
        new ThoughtTranslationError({
          reason: "blocked_endpoint",
          detail: "Metadata endpoints are blocked.",
        }),
      );
    }

    if (NodeNet.isIP(cleanHost) !== 0 && isBlockedThoughtTranslationAddress(cleanHost)) {
      return Effect.fail(
        new ThoughtTranslationError({
          reason: "blocked_endpoint",
          detail: "Target IP address is in a blocked link-local or metadata range.",
        }),
      );
    }

    const normalizedPath = parsed.pathname.replace(/\/+$/, "");
    if (normalizedPath.endsWith("/chat/completions")) {
      parsed.pathname = normalizedPath;
    } else if (normalizedPath === "") {
      parsed.pathname = "/v1/chat/completions";
    } else {
      parsed.pathname = `${normalizedPath}/chat/completions`;
    }
    parsed.hash = "";

    return Effect.succeed(parsed);
  });
}

const BLOCKED_ADDRESS_ERROR_CODE = "EBLOCKED_THOUGHT_TRANSLATION_ADDRESS";

function createBlockedAddressError(): NodeJS.ErrnoException {
  return Object.assign(new Error("Target resolved to a blocked link-local or metadata address."), {
    code: BLOCKED_ADDRESS_ERROR_CODE,
  });
}

type ThoughtTranslationAddressResolver = (
  hostname: string,
  options: NodeDns.LookupAllOptions,
  callback: (
    err: NodeJS.ErrnoException | null,
    addresses: ReadonlyArray<NodeDns.LookupAddress>,
  ) => void,
) => void;

function defaultResolveAddresses(
  hostname: string,
  options: NodeDns.LookupAllOptions,
  callback: (
    err: NodeJS.ErrnoException | null,
    addresses: ReadonlyArray<NodeDns.LookupAddress>,
  ) => void,
): void {
  NodeDns.lookup(hostname, options, (error, addresses) => {
    if (error !== null) {
      callback(error, []);
      return;
    }
    callback(null, addresses);
  });
}

function resolveAllAddresses(
  resolveAddresses: ThoughtTranslationAddressResolver,
  hostname: string,
): Effect.Effect<ReadonlyArray<NodeDns.LookupAddress>, NodeJS.ErrnoException> {
  return Effect.callback((resume) => {
    resolveAddresses(hostname, { all: true }, (error, addresses) => {
      if (error !== null) {
        resume(Effect.fail(error));
        return;
      }
      resume(Effect.succeed(addresses));
    });
  });
}

/**
 * Custom socket lookup passed to `NodeHttpClient.layerNodeHttpOptions` so DNS
 * validation is bound to the exact IP address connected, preventing DNS
 * rebinding while preserving TLS SNI and hostname certificate verification.
 */
function createValidatedLookup(
  resolveAddresses: ThoughtTranslationAddressResolver,
): NodeNet.LookupFunction {
  return (hostname, lookupOptions, callback) => {
    const cleanHost = hostname
      .replace(/^\[(.*)\]$/, "$1")
      .replace(/\.+$/, "")
      .toLowerCase();
    if (BLOCKED_METADATA_HOSTS.has(cleanHost)) {
      callback(createBlockedAddressError(), "");
      return;
    }
    const ipFamily = NodeNet.isIP(cleanHost);
    if (ipFamily !== 0) {
      if (isBlockedThoughtTranslationAddress(cleanHost)) {
        callback(createBlockedAddressError(), "");
        return;
      }
      if (lookupOptions.all === true) {
        callback(null, [{ address: cleanHost, family: ipFamily }]);
        return;
      }
      callback(null, cleanHost, ipFamily);
      return;
    }

    resolveAddresses(hostname, { ...lookupOptions, all: true }, (error, addresses) => {
      if (error !== null) {
        callback(error, "");
        return;
      }
      if (addresses.length === 0) {
        callback(
          Object.assign(new Error("Hostname resolved to no addresses."), { code: "ENOTFOUND" }),
          "",
        );
        return;
      }
      if (addresses.some((entry) => isBlockedThoughtTranslationAddress(entry.address))) {
        callback(createBlockedAddressError(), "");
        return;
      }
      if (lookupOptions.all === true) {
        callback(null, [...addresses]);
        return;
      }
      const [first] = addresses;
      callback(null, first!.address, first!.family);
    });
  };
}

function stripThinkingTags(text: string): string {
  return text.replace(/^\s*<think>[\s\S]*?<\/think>\s*/i, "").trim();
}

function extractTranslatedContent(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null) return null;
  const choices = (payload as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return null;
  const first = choices[0] as { message?: { content?: unknown }; text?: unknown } | undefined;
  const rawContent = first?.message?.content ?? first?.text;
  if (typeof rawContent === "string") {
    return stripThinkingTags(rawContent);
  }
  if (Array.isArray(rawContent)) {
    const joined = rawContent
      .flatMap((part) => {
        if (typeof part === "string") return [part];
        if (
          typeof part === "object" &&
          part !== null &&
          "text" in part &&
          typeof (part as { text?: unknown }).text === "string"
        ) {
          return [(part as { text: string }).text];
        }
        return [];
      })
      .join("");
    return joined.length > 0 ? stripThinkingTags(joined) : null;
  }
  return null;
}

function hasBlockedAddressCause(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current !== null && current !== undefined && !seen.has(current)) {
    seen.add(current);
    if (typeof current === "object") {
      if ((current as { code?: unknown }).code === BLOCKED_ADDRESS_ERROR_CODE) {
        return true;
      }
      if ("reason" in current) {
        const reason = (current as { reason?: unknown }).reason;
        if (reason !== undefined && hasBlockedAddressCause(reason)) {
          return true;
        }
      }
      if ("cause" in current) {
        current = (current as { cause?: unknown }).cause;
        continue;
      }
    }
    break;
  }
  return false;
}

const readBoundedResponseText = Effect.fn("ThoughtTranslationService.readBoundedResponseText")(
  function* (response: HttpClientResponse.HttpClientResponse) {
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;

    yield* Stream.runForEach(response.stream, (chunk) => {
      totalBytes += chunk.byteLength;
      if (totalBytes > MAX_RESPONSE_BYTES) {
        return Effect.fail(
          new ThoughtTranslationError({
            reason: "invalid_response",
            detail: "Translation response body exceeded the size limit.",
          }),
        );
      }
      chunks.push(chunk);
      return Effect.void;
    }).pipe(
      Effect.mapError((cause) =>
        isThoughtTranslationError(cause)
          ? cause
          : new ThoughtTranslationError({
              reason: "network_error",
              detail: "Failed while reading the translation response.",
            }),
      ),
    );

    return Buffer.concat(chunks).toString("utf8");
  },
);

export interface ThoughtTranslationServiceDependencies {
  readonly resolveAddresses?: ThoughtTranslationAddressResolver;
  readonly requestTimeoutMs?: number;
}

export class ThoughtTranslationService extends Context.Service<
  ThoughtTranslationService,
  {
    readonly translate: (
      input: ThoughtTranslationInput,
    ) => Effect.Effect<ThoughtTranslationResult, ThoughtTranslationError>;
    readonly testConnection: (
      input: ThoughtTranslationTestInput,
    ) => Effect.Effect<ThoughtTranslationTestResult>;
  }
>()("t3/thoughtTranslation/ThoughtTranslationService") {}

export const make = Effect.fn("ThoughtTranslationService.make")(function* (
  deps: ThoughtTranslationServiceDependencies = {},
) {
  const resolveAddresses = deps.resolveAddresses ?? defaultResolveAddresses;
  const lookup = createValidatedLookup(resolveAddresses);
  const requestTimeout = Duration.millis(deps.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
  const semaphore = yield* Semaphore.make(MAX_CONCURRENT_REQUESTS);
  // NodeHttpClient uses node:http with our socket-bound lookup (no undici
  // static import, never follows redirects, preserves TLS SNI/hostname check).
  const httpClientLayer = NodeHttpClient.layerNodeHttpOptions({ lookup });

  const preflightResolveHost = Effect.fn("ThoughtTranslationService.preflightResolveHost")(
    function* (url: URL) {
      const cleanHost = url.hostname
        .replace(/^\[(.*)\]$/, "$1")
        .replace(/\.+$/, "")
        .toLowerCase();
      if (NodeNet.isIP(cleanHost) !== 0) return;
      const addresses = yield* resolveAllAddresses(resolveAddresses, cleanHost).pipe(
        Effect.timeout(DNS_TIMEOUT),
        Effect.mapError(
          () =>
            new ThoughtTranslationError({
              reason: "network_error",
              detail: "Could not resolve endpoint hostname.",
            }),
        ),
      );
      if (addresses.length === 0) {
        return yield* new ThoughtTranslationError({
          reason: "network_error",
          detail: "Endpoint hostname resolved to no addresses.",
        });
      }
      if (addresses.some((entry) => isBlockedThoughtTranslationAddress(entry.address))) {
        return yield* new ThoughtTranslationError({
          reason: "blocked_endpoint",
          detail: "Endpoint hostname resolved to a blocked link-local or metadata address.",
        });
      }
    },
  );

  const invokeChatCompletion = Effect.fn("ThoughtTranslationService.invokeChatCompletion")(
    function* (params: {
      readonly endpoint: string;
      readonly model: string;
      readonly apiKey?: string | undefined;
      readonly messages: ReadonlyArray<{
        readonly role: "system" | "user";
        readonly content: string;
      }>;
      readonly maxTokens?: number | undefined;
    }) {
      const targetUrl = yield* normalizeThoughtTranslationEndpoint(params.endpoint);
      yield* preflightResolveHost(targetUrl);
      const startedAt = yield* Clock.currentTimeMillis;

      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        Accept: "application/json",
      };
      const trimmedApiKey = params.apiKey?.trim();
      if (trimmedApiKey && trimmedApiKey.length > 0) {
        headers.Authorization = `Bearer ${trimmedApiKey}`;
      }

      const requestBody = yield* encodeJsonString({
        model: params.model,
        temperature: 0.1,
        stream: false,
        ...(params.maxTokens !== undefined ? { max_tokens: params.maxTokens } : {}),
        messages: params.messages,
      }).pipe(
        Effect.mapError(
          () =>
            new ThoughtTranslationError({
              reason: "invalid_response",
              detail: "Failed to encode translation request.",
            }),
        ),
      );

      // Hold the concurrency permit and request timeout across the full scoped
      // HTTP exchange (connect + headers + bounded response body stream read).
      // Interrupting on timeout or failure closes the scope and cancels the stream.
      const rawBody = yield* semaphore.withPermits(1)(
        Effect.gen(function* () {
          const httpClient = yield* HttpClient.HttpClient;
          const response = yield* HttpClient.withScope(httpClient)
            .post(targetUrl.toString(), {
              headers,
              body: HttpBody.text(requestBody, "application/json"),
            })
            .pipe(
              Effect.mapError((cause) =>
                hasBlockedAddressCause(cause)
                  ? new ThoughtTranslationError({
                      reason: "blocked_endpoint",
                      detail:
                        "Endpoint hostname resolved to a blocked link-local or metadata address.",
                    })
                  : new ThoughtTranslationError({
                      reason: "network_error",
                      detail: "Failed to reach the translation endpoint.",
                    }),
              ),
            );

          if (response.status >= 300 && response.status < 400) {
            return yield* new ThoughtTranslationError({
              reason: "redirect_blocked",
              detail: "Endpoint redirects are blocked to protect credentials.",
              status: response.status,
            });
          }

          if (response.status < 200 || response.status >= 300) {
            return yield* new ThoughtTranslationError({
              reason: "http_error",
              detail: `Translation endpoint returned HTTP ${response.status}.`,
              status: response.status,
            });
          }

          return yield* readBoundedResponseText(response);
        }).pipe(
          Effect.scoped,
          Effect.provide(httpClientLayer),
          Effect.timeout(requestTimeout),
          Effect.catchTags({
            TimeoutError: () =>
              Effect.fail(
                new ThoughtTranslationError({
                  reason: "timeout",
                  detail: "Translation request timed out.",
                }),
              ),
          }),
          Effect.withTracerEnabled(false),
        ),
      );

      const parsedJson = yield* decodeJsonString(rawBody).pipe(
        Effect.mapError(
          () =>
            new ThoughtTranslationError({
              reason: "invalid_response",
              detail: "Translation endpoint did not return valid JSON.",
            }),
        ),
      );

      const translatedText = extractTranslatedContent(parsedJson);
      if (translatedText === null || translatedText.length === 0) {
        return yield* new ThoughtTranslationError({
          reason: "invalid_response",
          detail: "Translation response contained no text output.",
        });
      }

      const latencyMs = Math.max(0, (yield* Clock.currentTimeMillis) - startedAt);
      return { translatedText, latencyMs } satisfies ThoughtTranslationResult;
    },
  );

  const translate = Effect.fn("ThoughtTranslationService.translate")(function* (
    input: ThoughtTranslationInput,
  ) {
    return yield* invokeChatCompletion({
      endpoint: input.endpoint,
      model: input.model,
      apiKey: input.apiKey,
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: input.text },
      ],
    });
  });

  const testConnection = Effect.fn("ThoughtTranslationService.testConnection")(function* (
    input: ThoughtTranslationTestInput,
  ) {
    return yield* invokeChatCompletion({
      endpoint: input.endpoint,
      model: input.model,
      apiKey: input.apiKey,
      maxTokens: 16,
      messages: [
        { role: "system", content: "Reply with OK only." },
        { role: "user", content: "Ping" },
      ],
    }).pipe(
      Effect.map(({ latencyMs }): ThoughtTranslationTestResult => ({
        _tag: "Connected",
        latencyMs,
      })),
      Effect.catchTags({
        ThoughtTranslationError: (error) =>
          Effect.succeed<ThoughtTranslationTestResult>({
            _tag: "Failed",
            reason: error.reason,
            detail: error.detail,
            ...(error.status !== undefined ? { status: error.status } : {}),
          }),
      }),
    );
  });

  return ThoughtTranslationService.of({ translate, testConnection });
});

export const layer = Layer.effect(ThoughtTranslationService, make());
