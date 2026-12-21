import {
  type AntigravityLocalUsageThresholds,
  type AntigravityLocalWindowModelUsage,
  type AntigravityLocalWindowUsage,
  type AntigravityManualCheckCapability,
  type AntigravityOfficialQuotaBucket,
  type AntigravityOfficialQuotaCheckInput,
  type AntigravityOfficialQuotaGroup,
  type AntigravityOfficialQuotaSnapshot,
  AntigravitySettings,
  type AntigravityUsageStatus,
  type AntigravityUsageStatusInput,
  ProviderDriverKind,
  ProviderInstanceId,
  resolveProviderInstanceEnabled,
  type ServerSettings as ServerSettingsValue,
  UsageReadError,
} from "@t3tools/contracts";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import type { ProviderUsageInstance, UsageRecord } from "@t3tools/provider-core/server/usage";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as AntigravityCooldown from "../provider/AntigravityCooldown.ts";
import * as AntigravityInstallation from "../provider/AntigravityInstallation.ts";
import * as AntigravityUsage from "../provider/Drivers/AntigravityUsage.ts";
import * as ServerSettings from "../serverSettings.ts";

const DRIVER = ProviderDriverKind.make("antigravity");
const DEFAULT_INSTANCE_ID = ProviderInstanceId.make("antigravity");
const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const MANUAL_CHECK_TIMEOUT_MS = 15_000;
const MAX_RAW_OUTPUT_BYTES = 16_384;
const MAX_RAW_OUTPUT_CHARS = 8_192;
const TEMP_DIR_CLEANUP_RETRY_DELAYS_MS = [50, 150] as const;
const STREAMING_AUTH_PROMPT_PATTERN =
  /(?:^|[\r\n])\s*authentication required\b|please visit the url to log in/i;
const AUTH_REQUIRED_TEXT_PATTERN =
  /(?<!\bno\s+)\bauthentication (?:required|failed)\b|please visit the url to log in|please (?:sign|log) in(?: again)?|(?<!\bno\s+)\bsign[- ]?in required\b|(?<!\b(?:not|don't|do not)(?:\s+need)?\s+to\s+)\bre-?authenticate\b/i;

const SENSITIVE_URL_PATTERN = /https?:\/\/[^\s"'<>)]+/gi;
const SENSITIVE_URL_HOST_OR_PATH =
  /(?:^https?:\/\/(?:accounts\.google\.com|oauth2\.googleapis\.com|localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(?::\d+)?(?:\/|\?|$)|\/(?:oauth2?|authorize|callback|signin|login)(?:\/|\?|$)|[?&#](?:code|code_verifier|code_challenge|state|token|access_token|id_token|refresh_token|key|api_key|secret|client_secret|session|auth|nonce)=)/i;
const SENSITIVE_JSON_KEY_PATTERN =
  /^(?:.*(?:access_?token|refresh_?token|id_?token|client_?secret|api_?key|private_?key|code_?verifier|code_?challenge|pkce|password|passwd|authorization|credentials?|oauth|bearer|jwt|cookie).*|secret|.*[_-]secret|token|.*[_-]token|code|auth_?code|state|session|session_?id)$/i;
const UNICODE_ESCAPED_JSON_KEY_PATTERN =
  /"((?:[^"\\]|\\.)*\\u[0-9a-fA-F]{4}(?:[^"\\]|\\.)*)"(\s*:)/g;
const QUOTED_JSON_SECRET_PATTERN =
  /("(?:access_?token|refresh_?token|id_?token|client_?secret|api_?key|private_?key|code_?verifier|code_?challenge|pkce|secret|token|authorization|credentials?|oauth|bearer|code|auth_?code|state|password|passwd|cookie|session)"\s*:\s*)"(?:[^"\\]|\\[\s\S])*(?:\\|"|$)/gi;
const SENSITIVE_KEY_VALUE_PATTERN =
  /(\b(?:access_?token|refresh_?token|id_?token|client_?secret|api_?key|code_?verifier|code_?challenge|pkce|password|passwd)\s*[:=]\s*)[^\s"',;}\]]+/gi;
const CANONICAL_QUOTA_WINDOWS = new Set([
  "5h",
  "weekly",
  "daily",
  "monthly",
  "hourly",
  "1h",
  "24h",
  "7d",
  "30d",
  "other",
]);
const SAFE_QUOTA_DISPLAY_LABEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 .+&/()-]{0,63}$/;
const SENSITIVE_LABEL_TERMS_PATTERN =
  /(?:^|[^A-Za-z0-9])(?:code_?verifier|code_?challenge|pkce|access_?token|refresh_?token|id_?token|client_?secret|api_?key|private_?key|secret|token|credentials?|oauth|authorization|password|passwd|cookie|bearer)(?:$|[^A-Za-z0-9])/i;
const CREDENTIAL_PREFIX_PATTERN =
  /AIza[0-9A-Za-z_-]{10,}|ya29\.[0-9A-Za-z._-]+|(?:^|[^A-Za-z0-9])(?:sk-[0-9A-Za-z_-]{10,}|gh[pousr]_[0-9A-Za-z_]{10,})/i;

const STRIPPED_CLI_ENV_KEYS = new Set([
  "SSH_CONNECTION",
  "SSH_CLIENT",
  "SSH_TTY",
  "GEMINI_HOME",
  "AGY_ACP_FORCE_FILE_STORAGE",
  "ELECTRON_RUN_AS_NODE",
  "CHROME_CRASHPAD_PIPE_NAME",
]);

const decodeAntigravitySettings = Schema.decodeUnknownOption(AntigravitySettings);

const OfficialQuotaBucketJson = Schema.Struct({
  id: Schema.optional(Schema.String),
  name: Schema.String,
  description: Schema.optional(Schema.String),
  window: Schema.optional(Schema.String),
  remaining_fraction: Schema.optional(Schema.Number),
  reset_time: Schema.optional(Schema.NullOr(Schema.String)),
});

const OfficialQuotaGroupJson = Schema.Struct({
  name: Schema.String,
  description: Schema.optional(Schema.String),
  buckets: Schema.Array(OfficialQuotaBucketJson),
});

const OfficialUsageJsonResponse = Schema.Struct({
  status: Schema.optional(Schema.String),
  error: Schema.optional(Schema.Unknown),
  response: Schema.optional(Schema.NullOr(Schema.String)),
  command: Schema.optional(
    Schema.Struct({
      name: Schema.optional(Schema.String),
      data: Schema.optional(
        Schema.Struct({
          description: Schema.optional(Schema.String),
          groups: Schema.optional(Schema.Array(OfficialQuotaGroupJson)),
        }),
      ),
    }),
  ),
});

const decodeOfficialUsageJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(OfficialUsageJsonResponse),
);

function normalizeIsoTimestamp(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const parsed = DateTime.make(trimmed);
  if (Option.isNone(parsed) || DateTime.toEpochMillis(parsed.value) <= 0) return null;
  return DateTime.formatIso(parsed.value);
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, Math.round(value)));
}

function containsSensitiveLabelContent(value: string): boolean {
  return (
    SENSITIVE_LABEL_TERMS_PATTERN.test(value) ||
    CREDENTIAL_PREFIX_PATTERN.test(value) ||
    sanitizeAntigravityCliOutput(value) !== value
  );
}

function inferWindowKind(label: string, explicitWindow?: string): string {
  const normalized = explicitWindow?.trim().toLowerCase();
  if (normalized && CANONICAL_QUOTA_WINDOWS.has(normalized)) {
    return normalized;
  }
  if (/5[- ]?hour|five hour/i.test(label)) return "5h";
  if (/week/i.test(label)) return "weekly";
  if (/day|daily|24[- ]?hour/i.test(label)) return "daily";
  return "other";
}

function sanitizeQuotaDisplayLabel(raw: string | undefined, fallback: string): string {
  const collapsed = (raw ?? "").replace(/ +/g, " ").trim();
  if (
    !collapsed ||
    !SAFE_QUOTA_DISPLAY_LABEL_PATTERN.test(collapsed) ||
    containsSensitiveLabelContent(collapsed)
  ) {
    return fallback;
  }
  return collapsed;
}

type AntigravityQuotaPool = "gemini" | "3p" | "all";

function classifyPoolText(text: string): AntigravityQuotaPool | null {
  const hasShared = /(?:^|[^a-z0-9])(?:all\s+models|shared|global)(?:$|[^a-z0-9])/i.test(text);
  const hasGemini = /(?:^|[^a-z0-9])gemini(?:$|[^a-z0-9])/i.test(text);
  const hasThirdParty =
    /(?:^|[^a-z0-9])(?:3p|third[- ]?party|claude|gpt|openai|anthropic)(?:$|[^a-z0-9])/i.test(text);
  if (hasShared || (hasGemini && hasThirdParty)) return "all";
  if (hasGemini) return "gemini";
  if (hasThirdParty) return "3p";
  return null;
}

function inferQuotaPool(
  rawGroupName: string,
  rawBucketName: string,
  rawBucketId?: string,
): AntigravityQuotaPool {
  const bucketId = rawBucketId?.trim() ?? "";
  if (bucketId) {
    if (/^(?:all|shared|global)(?:[-_:]|$)/i.test(bucketId)) return "all";
    if (/^(?:gemini|1p)(?:[-_:]|$)/i.test(bucketId)) return "gemini";
    if (/^(?:3p|third[-_]?party|claude|gpt|openai|anthropic)(?:[-_:]|$)/i.test(bucketId)) {
      return "3p";
    }
  }
  const fromBucketName = classifyPoolText(rawBucketName);
  if (fromBucketName !== null) return fromBucketName;
  return classifyPoolText(rawGroupName) ?? "all";
}

function makeServerQuotaBucketId(
  pool: AntigravityQuotaPool,
  groupIndex: number,
  bucketIndex: number,
  window: string,
): string {
  return `${pool}-group-${groupIndex + 1}-bucket-${bucketIndex + 1}-${window}`;
}

function decodeUnicodeEscapedJsonKeys(text: string): string {
  return text.replace(UNICODE_ESCAPED_JSON_KEY_PATTERN, (match, rawKey: string, colon: string) => {
    try {
      const decoded = JSON.parse(`"${rawKey}"`) as unknown;
      return typeof decoded === "string" ? `${JSON.stringify(decoded)}${colon}` : match;
    } catch {
      return match;
    }
  });
}

function sanitizeEmbeddedJsonObjects(text: string): string {
  if (!text.includes("{")) return text;
  let result = "";
  let index = 0;
  while (index < text.length) {
    const start = text.indexOf("{", index);
    if (start === -1) {
      result += text.slice(index);
      break;
    }
    result += text.slice(index, start);
    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    for (let cursor = start; cursor < text.length; cursor += 1) {
      const ch = text[cursor];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === "{") {
        depth += 1;
      } else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          end = cursor;
          break;
        }
      }
    }
    if (end !== -1) {
      const candidate = text.slice(start, end + 1);
      const sanitized = trySanitizeJsonText(candidate);
      if (sanitized !== null) {
        result += sanitized;
        index = end + 1;
        continue;
      }
    }
    result += "{";
    index = start + 1;
  }
  return result;
}

function sanitizeTextCore(text: string): string {
  return decodeUnicodeEscapedJsonKeys(sanitizeEmbeddedJsonObjects(text))
    .replace(SENSITIVE_URL_PATTERN, (url) =>
      SENSITIVE_URL_HOST_OR_PATH.test(url) ? "[redacted URL]" : url,
    )
    .replace(QUOTED_JSON_SECRET_PATTERN, '$1"[redacted]"')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
    .replace(/ya29\.[A-Za-z0-9._-]+/g, "[redacted token]")
    .replace(/AIza[0-9A-Za-z_-]{10,}/g, "[redacted key]")
    .replace(SENSITIVE_KEY_VALUE_PATTERN, "$1[redacted]");
}

function sanitizeJsonValue(value: unknown, depth = 0): unknown {
  if (depth > 16) return "[redacted]";
  if (typeof value === "string") {
    const nestedJson = trySanitizeJsonText(value);
    return nestedJson ?? sanitizeTextCore(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeJsonValue(item, depth + 1));
  }
  if (value !== null && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (SENSITIVE_JSON_KEY_PATTERN.test(key)) {
        result[key] = "[redacted]";
      } else {
        result[key] = sanitizeJsonValue(entry, depth + 1);
      }
    }
    return result;
  }
  return value;
}

function trySanitizeJsonText(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return JSON.stringify(sanitizeJsonValue(parsed));
  } catch {
    return null;
  }
}

/** Strips OAuth/callback URLs and credential tokens before surfacing CLI output to clients. */
export function sanitizeAntigravityCliOutput(text: string): string | null {
  const jsonSanitized = trySanitizeJsonText(text);
  const cleaned = (jsonSanitized ?? sanitizeTextCore(text)).trim();
  if (!cleaned) return null;
  return cleaned.length > MAX_RAW_OUTPUT_CHARS
    ? `${cleaned.slice(0, MAX_RAW_OUTPUT_CHARS)}…`
    : cleaned;
}

function formatVerifiedQuotaGroupsTsv(
  groups: ReadonlyArray<AntigravityOfficialQuotaGroup>,
): string | null {
  const lines: string[] = [];
  for (const group of groups) {
    for (const bucket of group.buckets) {
      const resetSuffix = bucket.resetTime ? `\t${bucket.resetTime}` : "";
      lines.push(`${group.name}\t${bucket.name}\t${bucket.remainingPercent}%${resetSuffix}`);
    }
  }
  return lines.length > 0 ? lines.join("\n") : null;
}

export function buildAntigravityManualCheckEnvironment(
  baseEnv: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (!STRIPPED_CLI_ENV_KEYS.has(key.toUpperCase())) {
      env[key] = value;
    }
  }
  env.AGY_CLI_DISABLE_AUTO_UPDATE = "1";
  return env;
}

function extractJsonErrorText(error: unknown): string {
  if (typeof error === "string") return error;
  if (typeof error === "object" && error !== null) {
    try {
      return JSON.stringify(error);
    } catch {
      return "";
    }
  }
  return "";
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function isAuthRequiredJsonRecord(record: Record<string, unknown>): boolean {
  const errorText = extractJsonErrorText(record["error"]);
  if (errorText && AUTH_REQUIRED_TEXT_PATTERN.test(errorText)) {
    return true;
  }
  const status = record["status"];
  if (typeof status === "string" && /^success$/i.test(status.trim())) {
    return false;
  }
  const message = record["message"];
  if (typeof message === "string" && AUTH_REQUIRED_TEXT_PATTERN.test(message)) {
    return true;
  }
  const response = record["response"];
  return (
    typeof status === "string" &&
    /^(?:error|failed|fail)$/i.test(status.trim()) &&
    typeof response === "string" &&
    AUTH_REQUIRED_TEXT_PATTERN.test(response)
  );
}

function isAuthRequiredOutput(stdout: string, stderr: string): boolean {
  const stdoutRecord = parseJsonObject(stdout);
  const stdoutAuthRequired =
    stdoutRecord !== null
      ? isAuthRequiredJsonRecord(stdoutRecord)
      : AUTH_REQUIRED_TEXT_PATTERN.test(stdout);
  if (stdoutAuthRequired) {
    return true;
  }
  const stderrRecord = parseJsonObject(stderr);
  return stderrRecord !== null
    ? isAuthRequiredJsonRecord(stderrRecord)
    : AUTH_REQUIRED_TEXT_PATTERN.test(stderr);
}

function extractSafeErrorCategory(error: unknown): string {
  if (typeof error === "object" && error !== null) {
    if ("reason" in error) {
      const reasonTag = (error as { readonly reason?: { readonly _tag?: unknown } }).reason?._tag;
      if (typeof reasonTag === "string" && /^[A-Za-z0-9_-]{1,40}$/.test(reasonTag)) {
        return reasonTag;
      }
    }
    if ("_tag" in error) {
      const tag = (error as { readonly _tag?: unknown })._tag;
      if (typeof tag === "string" && /^[A-Za-z0-9_-]{1,40}$/.test(tag)) {
        return tag;
      }
    }
    if ("code" in error) {
      const code = (error as { readonly code?: unknown }).code;
      if (typeof code === "string" && /^[A-Za-z0-9_-]{1,40}$/.test(code)) {
        return code;
      }
    }
  }
  return "unknown";
}

function isTransientTempDirRemoveError(error: unknown): boolean {
  if (typeof error === "object" && error !== null) {
    if ("reason" in error) {
      const reason = (error as { readonly reason?: { readonly _tag?: unknown } }).reason;
      if (
        reason?._tag === "Busy" ||
        reason?._tag === "PermissionDenied" ||
        reason?._tag === "Unknown"
      ) {
        return true;
      }
    }
    if ("code" in error) {
      const code = (error as { readonly code?: unknown }).code;
      if (code === "EBUSY" || code === "EPERM") {
        return true;
      }
    }
    if (
      "cause" in error &&
      isTransientTempDirRemoveError((error as { readonly cause?: unknown }).cause)
    ) {
      return true;
    }
  }
  return /\b(?:EBUSY|EPERM)\b/i.test(String(error));
}

// Windows may keep a brief directory handle on cwd after killing the CLI; attempt removal
// immediately outside the execution scope, then schedule transient EBUSY/EPERM retries in the
// background so cleanup can neither overwrite the check result nor block callers.
function removeTempDirectoryBestEffort(
  fileSystem: FileSystem.FileSystem,
  directory: string,
): Effect.Effect<void> {
  const retryDelayed = (retryIndex: number): Effect.Effect<void> => {
    const delayMs = TEMP_DIR_CLEANUP_RETRY_DELAYS_MS[retryIndex];
    if (delayMs === undefined) {
      return Effect.void;
    }
    return Effect.sleep(delayMs).pipe(
      Effect.andThen(
        Effect.suspend(() => fileSystem.remove(directory, { recursive: true, force: true })),
      ),
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.void;
        }
        return isTransientTempDirRemoveError(Cause.squash(cause))
          ? retryDelayed(retryIndex + 1)
          : Effect.void;
      }),
    );
  };

  return Effect.suspend(() => fileSystem.remove(directory, { recursive: true, force: true })).pipe(
    Effect.catchCause((cause) => {
      if (Cause.hasInterruptsOnly(cause)) {
        return Effect.void;
      }
      if (isTransientTempDirRemoveError(Cause.squash(cause))) {
        return retryDelayed(0).pipe(Effect.forkDetach, Effect.asVoid);
      }
      return Effect.void;
    }),
  );
}

function formatInteractiveUsageCommand(executablePath: string | null): string {
  const binary = executablePath?.trim()
    ? executablePath.includes(" ")
      ? `"${executablePath}"`
      : executablePath
    : "agy";
  return `${binary} -p "/usage"`;
}

export function parseAntigravityOfficialQuotaOutput(stdout: string): {
  readonly description: string | null;
  readonly groups: ReadonlyArray<AntigravityOfficialQuotaGroup>;
  readonly rawOutput: string | null;
  readonly hasErrorEnvelope: boolean;
} {
  const trimmed = stdout.trim();
  const decoded = decodeOfficialUsageJson(trimmed);
  if (Option.isSome(decoded)) {
    const payload = decoded.value;
    const hasErrorEnvelope =
      (typeof payload.status === "string" &&
        /^(?:error|failed|fail)$/i.test(payload.status.trim())) ||
      (payload.error !== undefined && payload.error !== null && payload.error !== "");
    if (hasErrorEnvelope) {
      return {
        description: null,
        groups: [],
        rawOutput: null,
        hasErrorEnvelope: true,
      };
    }
    const data = payload.command?.data;
    const rawGroups = data?.groups ?? [];
    if (rawGroups.length > 0) {
      const groups: AntigravityOfficialQuotaGroup[] = [];
      for (const group of rawGroups) {
        if (!group.name.trim()) continue;
        const groupIndex = groups.length;
        const groupName = sanitizeQuotaDisplayLabel(group.name, `Model group ${groupIndex + 1}`);
        const buckets: AntigravityOfficialQuotaBucket[] = [];
        for (const bucket of group.buckets) {
          if (!bucket.name.trim() || typeof bucket.remaining_fraction !== "number") continue;
          const bucketIndex = buckets.length;
          const name = sanitizeQuotaDisplayLabel(bucket.name, `Quota bucket ${bucketIndex + 1}`);
          const window = inferWindowKind(name, bucket.window);
          const pool = inferQuotaPool(group.name, bucket.name, bucket.id);
          buckets.push({
            id: makeServerQuotaBucketId(pool, groupIndex, bucketIndex, window),
            name,
            window,
            remainingPercent: clampPercent(bucket.remaining_fraction * 100),
            resetTime: normalizeIsoTimestamp(bucket.reset_time),
          });
        }
        if (buckets.length > 0) {
          groups.push({
            name: groupName,
            buckets,
          });
        }
      }
      if (groups.length > 0) {
        return {
          description: null,
          groups,
          rawOutput: formatVerifiedQuotaGroupsTsv(groups),
          hasErrorEnvelope: false,
        };
      }
    }
    if (payload.response) {
      const fallback = parseTabSeparatedQuotaLines(payload.response);
      return {
        description: null,
        groups: fallback,
        rawOutput: formatVerifiedQuotaGroupsTsv(fallback),
        hasErrorEnvelope: false,
      };
    }
    return {
      description: null,
      groups: [],
      rawOutput: null,
      hasErrorEnvelope: false,
    };
  }
  const fallbackGroups = parseTabSeparatedQuotaLines(trimmed);
  return {
    description: null,
    groups: fallbackGroups,
    rawOutput: formatVerifiedQuotaGroupsTsv(fallbackGroups),
    hasErrorEnvelope: false,
  };
}

function parseTabSeparatedQuotaLines(text: string): ReadonlyArray<AntigravityOfficialQuotaGroup> {
  const grouped = new Map<
    string,
    {
      readonly groupIndex: number;
      readonly displayName: string;
      readonly buckets: AntigravityOfficialQuotaBucket[];
    }
  >();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.includes("\t")) continue;
    const parts = line.split("\t").map((part) => part.trim());
    if (parts.length < 3) continue;
    const [rawGroupName, rawBucketName, percentRaw, resetRaw] = parts;
    if (!rawGroupName || !rawBucketName || !percentRaw) continue;
    const percentMatch = /^(\d+(?:\.\d+)?)%$/.exec(percentRaw);
    if (!percentMatch) continue;
    const groupKey = rawGroupName.replace(/\s+/g, " ").trim();
    let entry = grouped.get(groupKey);
    if (entry === undefined) {
      const groupIndex = grouped.size;
      entry = {
        groupIndex,
        displayName: sanitizeQuotaDisplayLabel(rawGroupName, `Model group ${groupIndex + 1}`),
        buckets: [],
      };
      grouped.set(groupKey, entry);
    }
    const bucketIndex = entry.buckets.length;
    const bucketName = sanitizeQuotaDisplayLabel(rawBucketName, `Quota bucket ${bucketIndex + 1}`);
    const window = inferWindowKind(bucketName);
    const pool = inferQuotaPool(rawGroupName, rawBucketName);
    entry.buckets.push({
      id: makeServerQuotaBucketId(pool, entry.groupIndex, bucketIndex, window),
      name: bucketName,
      window,
      remainingPercent: clampPercent(Number(percentMatch[1])),
      resetTime: normalizeIsoTimestamp(resetRaw),
    });
  }
  return [...grouped.values()].map(({ displayName, buckets }) => ({ name: displayName, buckets }));
}

function recordTotalTokens(record: UsageRecord): number {
  return (
    record.totals.uncachedInputTokens +
    record.totals.cachedInputTokens +
    record.totals.cacheCreationTokens +
    record.totals.outputTokens
  );
}

function aggregateWindow(
  records: ReadonlyArray<UsageRecord>,
  windowHours: number,
  sinceMs: number,
  untilMs: number,
): AntigravityLocalWindowUsage {
  let uncachedInputTokens = 0;
  let cachedInputTokens = 0;
  let cacheCreationTokens = 0;
  let outputTokens = 0;
  let reasoningTokens = 0;
  let calls = 0;
  const sessions = new Set<string>();
  const byModel = new Map<string, { totalTokens: number; calls: number }>();

  for (const record of records) {
    if (record.timestampMs < sinceMs || record.timestampMs > untilMs) continue;
    uncachedInputTokens += record.totals.uncachedInputTokens;
    cachedInputTokens += record.totals.cachedInputTokens;
    cacheCreationTokens += record.totals.cacheCreationTokens;
    outputTokens += record.totals.outputTokens;
    reasoningTokens += record.totals.reasoningTokens;
    calls += 1;
    if (record.sessionId.length > 0) sessions.add(record.sessionId);
    const tokens = recordTotalTokens(record);
    const modelName = record.model.trim() || "antigravity-unknown";
    const existing = byModel.get(modelName);
    if (existing) {
      existing.totalTokens += tokens;
      existing.calls += 1;
    } else {
      byModel.set(modelName, { totalTokens: tokens, calls: 1 });
    }
  }

  const models: AntigravityLocalWindowModelUsage[] = [...byModel.entries()]
    .map(([model, stats]) => ({
      model,
      totalTokens: stats.totalTokens,
      calls: stats.calls,
    }))
    .sort(
      (left, right) =>
        right.totalTokens - left.totalTokens || left.model.localeCompare(right.model),
    );

  return {
    windowHours,
    since: DateTime.formatIso(DateTime.makeUnsafe(sinceMs)),
    until: DateTime.formatIso(DateTime.makeUnsafe(untilMs)),
    totals: {
      uncachedInputTokens,
      cachedInputTokens,
      cacheCreationTokens,
      outputTokens,
      reasoningTokens,
    },
    totalTokens: uncachedInputTokens + cachedInputTokens + cacheCreationTokens + outputTokens,
    calls,
    sessions: sessions.size,
    models,
  };
}

export function aggregateAntigravityRollingWindows(
  records: Iterable<UsageRecord>,
  nowMs: number,
): {
  readonly rolling5h: AntigravityLocalWindowUsage;
  readonly rolling7d: AntigravityLocalWindowUsage;
} {
  const deduped = new Map<string, UsageRecord>();
  const unkeyed: UsageRecord[] = [];
  for (const record of records) {
    if (record.dedupeKey === null) {
      unkeyed.push(record);
      continue;
    }
    const existing = deduped.get(record.dedupeKey);
    if (existing === undefined) {
      deduped.set(record.dedupeKey, record);
    } else {
      deduped.set(record.dedupeKey, {
        ...existing,
        timestampMs: Math.min(existing.timestampMs, record.timestampMs),
        totals: {
          uncachedInputTokens: Math.max(
            existing.totals.uncachedInputTokens,
            record.totals.uncachedInputTokens,
          ),
          cachedInputTokens: Math.max(
            existing.totals.cachedInputTokens,
            record.totals.cachedInputTokens,
          ),
          cacheCreationTokens: Math.max(
            existing.totals.cacheCreationTokens,
            record.totals.cacheCreationTokens,
          ),
          outputTokens: Math.max(existing.totals.outputTokens, record.totals.outputTokens),
          reasoningTokens: Math.max(existing.totals.reasoningTokens, record.totals.reasoningTokens),
        },
      });
    }
  }
  const uniqueRecords = [...deduped.values(), ...unkeyed];
  return {
    rolling5h: aggregateWindow(uniqueRecords, 5, Math.max(0, nowMs - FIVE_HOURS_MS), nowMs),
    rolling7d: aggregateWindow(uniqueRecords, 168, Math.max(0, nowMs - SEVEN_DAYS_MS), nowMs),
  };
}

export interface AntigravityQuotaServiceShape {
  readonly getStatus: (
    input: AntigravityUsageStatusInput,
  ) => Effect.Effect<AntigravityUsageStatus, UsageReadError>;
  readonly checkOfficialQuota: (
    input: AntigravityOfficialQuotaCheckInput,
  ) => Effect.Effect<AntigravityOfficialQuotaSnapshot>;
}

export class AntigravityQuotaService extends Context.Service<
  AntigravityQuotaService,
  AntigravityQuotaServiceShape
>()("t3/usage/AntigravityQuotaService") {}

type ResolvedAntigravityInstance =
  | {
      readonly kind: "found";
      readonly instanceId: ProviderInstanceId;
      readonly settings: AntigravitySettings | undefined;
      readonly environment: NodeJS.ProcessEnv;
      readonly usageAccessAllowed: boolean;
    }
  | {
      readonly kind: "not_found";
      readonly instanceId: ProviderInstanceId;
      readonly reason: string;
    }
  | {
      readonly kind: "disabled";
      readonly instanceId: ProviderInstanceId;
      readonly reason: string;
    }
  | {
      readonly kind: "none_enabled";
      readonly reason: string;
    };

const make = Effect.gen(function* () {
  const usage = yield* AntigravityUsage.AntigravityUsage;
  const installation = yield* AntigravityInstallation.AntigravityInstallation;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const cooldownStore = yield* AntigravityCooldown.AntigravityCooldownStore;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const hostEnvironment = yield* HostProcess.Environment;

  const quotaStateRef = yield* Ref.make<{
    readonly generations: ReadonlyMap<ProviderInstanceId, number>;
    readonly lastManualQuota: ReadonlyMap<ProviderInstanceId, AntigravityOfficialQuotaSnapshot>;
  }>({
    generations: new Map(),
    lastManualQuota: new Map(),
  });
  type InflightManualCheck = {
    readonly generation: number;
    readonly deferred: Deferred.Deferred<AntigravityOfficialQuotaSnapshot>;
    fiber: Fiber.Fiber<AntigravityOfficialQuotaSnapshot, never> | null;
  };
  const inflightManualCheckByInstanceRef = yield* Ref.make<
    ReadonlyMap<ProviderInstanceId, InflightManualCheck>
  >(new Map());
  const lastKnownAllowedRef = yield* Ref.make<ReadonlySet<ProviderInstanceId>>(new Set());
  const lastSeenRevocationByInstanceRef = yield* Ref.make<ReadonlyMap<ProviderInstanceId, number>>(
    new Map(),
  );
  const lastSeenGlobalRevocationRef = yield* Ref.make(0);

  const makeUsageAccessRequiredSnapshot = (
    checkedAt: string,
  ): AntigravityOfficialQuotaSnapshot => ({
    status: "unavailable",
    checkedAt,
    mode: "interactive-terminal",
    executablePath: null,
    version: null,
    description: null,
    groups: [],
    rawOutput: null,
    errorMessage:
      "Allow usage access for this Antigravity instance before checking official quota.",
    interactiveCommand: null,
  });

  const allowedAntigravityInstanceIds = (
    settings: ServerSettingsValue,
  ): Set<ProviderInstanceId> => {
    const allowed = new Set<ProviderInstanceId>();
    for (const [id, instance] of Object.entries(settings.providerInstances)) {
      if (
        instance.driver === DRIVER &&
        resolveProviderInstanceEnabled(instance) &&
        instance.usageAccess === "allowed"
      ) {
        allowed.add(ProviderInstanceId.make(id));
      }
    }
    return allowed;
  };

  const revokeInstances = Effect.fn("AntigravityQuotaService.revokeInstances")(function* (
    instanceIds: ReadonlyArray<ProviderInstanceId>,
  ) {
    if (instanceIds.length === 0) return;
    const revokedSet = new Set(instanceIds);
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const unavailable = makeUsageAccessRequiredSnapshot(checkedAt);
    yield* Effect.uninterruptible(
      Effect.gen(function* () {
        yield* Ref.update(quotaStateRef, (previous) => {
          const generations = new Map(previous.generations);
          const lastManualQuota = new Map(previous.lastManualQuota);
          for (const id of revokedSet) {
            generations.set(id, (generations.get(id) ?? 0) + 1);
            lastManualQuota.delete(id);
          }
          return { generations, lastManualQuota };
        });
        const cancelled = yield* Ref.modify(inflightManualCheckByInstanceRef, (previous) => {
          const removed: Array<InflightManualCheck> = [];
          let next: Map<ProviderInstanceId, InflightManualCheck> | undefined;
          for (const id of revokedSet) {
            const entry = previous.get(id);
            if (entry === undefined) continue;
            next ??= new Map(previous);
            next.delete(id);
            removed.push(entry);
          }
          return [removed, next ?? previous] as const;
        });
        for (const entry of cancelled) {
          if (entry.fiber !== null) {
            yield* Fiber.interrupt(entry.fiber).pipe(Effect.ignore, Effect.forkDetach);
          }
          yield* Deferred.succeed(entry.deferred, unavailable);
        }
      }),
    );
  });

  const syncSettingsAuthorization = Effect.fn("AntigravityQuotaService.syncSettingsAuthorization")(
    function* (settings: ServerSettingsValue) {
      const nextAllowed = allowedAntigravityInstanceIds(settings);
      const [previousAllowed, quotaState, inflight, globalRevGen, prevGlobalRevGen] =
        yield* Effect.all([
          Ref.getAndSet(lastKnownAllowedRef, nextAllowed),
          Ref.get(quotaStateRef),
          Ref.get(inflightManualCheckByInstanceRef),
          readRevocationGeneration,
          Ref.get(lastSeenGlobalRevocationRef),
        ]);
      const revoked = new Set<ProviderInstanceId>();
      for (const id of previousAllowed) {
        if (!nextAllowed.has(id)) revoked.add(id);
      }
      for (const id of quotaState.lastManualQuota.keys()) {
        if (!nextAllowed.has(id)) revoked.add(id);
      }
      for (const id of inflight.keys()) {
        if (!nextAllowed.has(id)) revoked.add(id);
      }
      if (settingsService.getUsageAccessRevocationGeneration !== undefined) {
        const candidateIds = new Set<ProviderInstanceId>([
          ...previousAllowed,
          ...nextAllowed,
          ...quotaState.lastManualQuota.keys(),
          ...inflight.keys(),
        ]);
        const prevSeenByInstance = yield* Ref.get(lastSeenRevocationByInstanceRef);
        const nextSeenByInstance = new Map(prevSeenByInstance);
        for (const id of candidateIds) {
          const current = yield* settingsService.getUsageAccessRevocationGeneration(id);
          const seen = prevSeenByInstance.get(id) ?? 0;
          if (current !== seen) {
            nextSeenByInstance.set(id, current);
            if (current > seen) revoked.add(id);
          }
        }
        yield* Ref.set(lastSeenRevocationByInstanceRef, nextSeenByInstance);
      } else if (globalRevGen > prevGlobalRevGen) {
        for (const id of quotaState.lastManualQuota.keys()) revoked.add(id);
        for (const id of inflight.keys()) revoked.add(id);
      }
      if (globalRevGen !== prevGlobalRevGen) {
        yield* Ref.set(lastSeenGlobalRevocationRef, globalRevGen);
      }
      if (revoked.size > 0) {
        yield* revokeInstances([...revoked]);
      }
      return nextAllowed;
    },
  );

  if (settingsService.subscribeChanges !== undefined) {
    const changes = yield* settingsService.subscribeChanges;
    yield* Stream.runForEach(changes, (nextSettings) =>
      syncSettingsAuthorization(nextSettings).pipe(Effect.asVoid),
    ).pipe(Effect.ignoreCause, Effect.forkScoped);
  }

  const readRevocationGeneration = settingsService.usageAccessRevocationGeneration
    ? settingsService.usageAccessRevocationGeneration
    : Effect.succeed(0);

  const effectiveGenerationFor = (
    generations: ReadonlyMap<ProviderInstanceId, number>,
    instanceId: ProviderInstanceId,
    revocationGeneration: number,
  ) => (generations.get(instanceId) ?? 0) + revocationGeneration;
  const readSettings = settingsService.getSettings.pipe(
    Effect.tap((settings) => syncSettingsAuthorization(settings)),
    Effect.catchCause(
      (cause) =>
        new UsageReadError({
          reason: "scanFailed",
          detail: "Server settings could not be read.",
          cause: Cause.squash(cause),
        }),
    ),
  );

  const resolveTargetInstance = Effect.fn("AntigravityQuotaService.resolveTargetInstance")(
    function* (
      settings: ServerSettingsValue,
      requestedInstanceId?: ProviderInstanceId,
    ): Effect.fn.Return<ResolvedAntigravityInstance> {
      const configuredAntigravity = Object.entries(settings.providerInstances)
        .filter(([, instance]) => instance.driver === DRIVER)
        .map(([id, instance]) => [ProviderInstanceId.make(id), instance] as const);

      if (requestedInstanceId !== undefined) {
        const configured = settings.providerInstances[requestedInstanceId];
        if (configured !== undefined) {
          if (configured.driver !== DRIVER) {
            return {
              kind: "not_found",
              instanceId: requestedInstanceId,
              reason: "The requested provider instance is not an Antigravity instance.",
            };
          }
          if (configured.enabled === false) {
            return {
              kind: "disabled",
              instanceId: requestedInstanceId,
              reason: "This Antigravity instance is disabled.",
            };
          }
          const decoded = Option.getOrUndefined(decodeAntigravitySettings(configured.config ?? {}));
          const environment = yield* mergeProviderInstanceEnvironment(
            configured.environment,
            hostEnvironment,
          );
          return {
            kind: "found",
            instanceId: requestedInstanceId,
            settings: decoded,
            environment,
            usageAccessAllowed: configured.usageAccess === "allowed",
          };
        }
        if (requestedInstanceId === DEFAULT_INSTANCE_ID && configuredAntigravity.length === 0) {
          return {
            kind: "found",
            instanceId: DEFAULT_INSTANCE_ID,
            settings: undefined,
            environment: hostEnvironment,
            usageAccessAllowed: false,
          };
        }
        return {
          kind: "not_found",
          instanceId: requestedInstanceId,
          reason: "The requested Antigravity instance was not found.",
        };
      }

      if (configuredAntigravity.length === 0) {
        return {
          kind: "found",
          instanceId: DEFAULT_INSTANCE_ID,
          settings: undefined,
          environment: hostEnvironment,
          usageAccessAllowed: false,
        };
      }

      const preferred =
        configuredAntigravity.find(
          ([id, instance]) => id === DEFAULT_INSTANCE_ID && instance.enabled !== false,
        ) ?? configuredAntigravity.find(([, instance]) => instance.enabled !== false);
      if (preferred === undefined) {
        return {
          kind: "none_enabled",
          reason: "No enabled Antigravity instance is configured.",
        };
      }
      const [instanceId, matched] = preferred;
      const decoded = Option.getOrUndefined(decodeAntigravitySettings(matched.config ?? {}));
      const environment = yield* mergeProviderInstanceEnvironment(
        matched.environment,
        hostEnvironment,
      );
      return {
        kind: "found",
        instanceId,
        settings: decoded,
        environment,
        usageAccessAllowed: matched.usageAccess === "allowed",
      };
    },
  );

  // Only enabled Antigravity instances with explicit usageAccess === "allowed" are scanned.
  const resolveAntigravityUsageInstances = Effect.fn(
    "AntigravityQuotaService.resolveUsageInstances",
  )(function* (settings: ServerSettingsValue, filterInstanceId?: ProviderInstanceId) {
    const configuredAntigravity = Object.entries(settings.providerInstances).filter(
      ([, instance]) => instance.driver === DRIVER,
    );
    const allowedEntries = configuredAntigravity.filter(
      ([id, instance]) =>
        (filterInstanceId === undefined || id === filterInstanceId) &&
        resolveProviderInstanceEnabled(instance) &&
        instance.usageAccess === "allowed",
    );
    const instances = yield* Effect.forEach(
      allowedEntries,
      Effect.fnUntraced(function* ([id, instance]) {
        const config = Option.getOrUndefined(decodeAntigravitySettings(instance.config ?? {}));
        const environment = yield* mergeProviderInstanceEnvironment(
          instance.environment,
          hostEnvironment,
        );
        return {
          instanceId: ProviderInstanceId.make(id),
          config,
          environment,
          configured: true,
        } satisfies ProviderUsageInstance<AntigravitySettings>;
      }),
    );
    return instances;
  });

  const resolveManualCapability = Effect.fn("AntigravityQuotaService.resolveManualCapability")(
    function* (
      target: ResolvedAntigravityInstance,
    ): Effect.fn.Return<AntigravityManualCheckCapability> {
      if (target.kind !== "found") {
        return {
          available: false,
          mode: "interactive-terminal",
          executablePath: null,
          version: null,
          interactiveCommand: null,
          reason: target.reason,
        };
      }
      if (target.settings?.authMethod === "gemini-api-key") {
        return {
          available: false,
          mode: "interactive-terminal",
          executablePath: null,
          version: null,
          interactiveCommand: null,
          reason:
            "Gemini API key authentication does not have subscription quota windows; inspect usage in Google AI Studio.",
        };
      }
      if (!target.usageAccessAllowed) {
        return {
          available: false,
          mode: "interactive-terminal",
          executablePath: null,
          version: null,
          interactiveCommand: null,
          reason: "Allow usage access for this Antigravity instance to check official quota.",
        };
      }
      const resolved = yield* installation
        .resolve(target.settings?.binaryPath, target.environment)
        .pipe(Effect.option);
      if (Option.isNone(resolved)) {
        return {
          available: false,
          mode: "interactive-terminal",
          executablePath: null,
          version: null,
          interactiveCommand: formatInteractiveUsageCommand(null),
          reason: "Antigravity CLI executable could not be found.",
        };
      }
      const executable = resolved.value;
      return {
        available: true,
        mode: "cli-print-usage",
        executablePath: executable.executablePath,
        version: executable.version,
        interactiveCommand: formatInteractiveUsageCommand(executable.executablePath),
        reason: null,
      };
    },
  );

  const getStatus: AntigravityQuotaServiceShape["getStatus"] = Effect.fn(
    "AntigravityQuotaService.getStatus",
  )(function* (input) {
    const nowMs = yield* Clock.currentTimeMillis;

    // Re-run the full status pipeline if usageAccess is revoked or toggled during scan or capability checks.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const settings = yield* readSettings;
      const startGenerations = (yield* Ref.get(quotaStateRef)).generations;
      const startRevocationGeneration = yield* readRevocationGeneration;
      const target = yield* resolveTargetInstance(settings, input.instanceId);
      const instances =
        input.instanceId !== undefined && target.kind !== "found"
          ? []
          : yield* resolveAntigravityUsageInstances(settings, input.instanceId);

      const scans =
        instances.length === 0
          ? []
          : yield* usage.scan({
              instances,
              windowStartMs: Math.max(0, nowMs - SEVEN_DAYS_MS),
              deferCacheCommit: true,
            });
      const [cooldown, manualCheck] = yield* Effect.all([
        target.kind === "found" ? cooldownStore.current(target.instanceId) : Effect.succeed(null),
        resolveManualCapability(target),
      ]);

      // Final post-async verification: check live settings & revocation generation, then read quotaStateRef.
      const finalSettings = yield* readSettings;
      const finalRevocationGeneration = yield* readRevocationGeneration;
      const finalQuotaState = yield* Ref.get(quotaStateRef);
      const finalAllowed = allowedAntigravityInstanceIds(finalSettings);
      const finalTarget = yield* resolveTargetInstance(finalSettings, input.instanceId);
      const targetChanged =
        finalTarget.kind !== target.kind ||
        (finalTarget.kind === "found" &&
          target.kind === "found" &&
          (finalTarget.instanceId !== target.instanceId ||
            finalTarget.usageAccessAllowed !== target.usageAccessAllowed ||
            finalTarget.settings?.authMethod !== target.settings?.authMethod));
      const stale =
        finalRevocationGeneration !== startRevocationGeneration ||
        targetChanged ||
        instances.some(
          ({ instanceId }) =>
            !finalAllowed.has(instanceId) ||
            (finalQuotaState.generations.get(instanceId) ?? 0) !==
              (startGenerations.get(instanceId) ?? 0),
        ) ||
        (target.kind === "found" &&
          (finalQuotaState.generations.get(target.instanceId) ?? 0) !==
            (startGenerations.get(target.instanceId) ?? 0));
      if (stale) continue;

      for (const scan of scans) {
        scan.commitCache?.();
      }
      const allRecords = scans.flatMap((scan) =>
        scan.files === null ? [] : scan.files.flatMap((file) => file.records),
      );
      const { rolling5h, rolling7d } = aggregateAntigravityRollingWindows(allRecords, nowMs);
      const canExposeManualQuota =
        finalTarget.kind === "found" &&
        finalTarget.settings?.authMethod !== "gemini-api-key" &&
        finalTarget.usageAccessAllowed;
      const lastManualQuota = canExposeManualQuota
        ? (finalQuotaState.lastManualQuota.get(finalTarget.instanceId) ?? null)
        : null;
      const thresholds: AntigravityLocalUsageThresholds =
        finalSettings.antigravityLocalUsageThresholds;

      return {
        source: "local-estimate",
        computedAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
        rolling5h,
        rolling7d,
        cooldown,
        lastManualQuota,
        manualCheck,
        thresholds,
      } satisfies AntigravityUsageStatus;
    }

    // Fallback when settings toggle continuously: never return stale records or commit staged cache.
    const fallbackSettings = yield* readSettings;
    const fallbackTarget = yield* resolveTargetInstance(fallbackSettings, input.instanceId);
    const { rolling5h, rolling7d } = aggregateAntigravityRollingWindows([], nowMs);
    const fallbackManualCheck: AntigravityManualCheckCapability =
      fallbackTarget.kind !== "found"
        ? {
            available: false,
            mode: "interactive-terminal",
            executablePath: null,
            version: null,
            interactiveCommand: null,
            reason: fallbackTarget.reason,
          }
        : !fallbackTarget.usageAccessAllowed
          ? {
              available: false,
              mode: "interactive-terminal",
              executablePath: null,
              version: null,
              interactiveCommand: null,
              reason: "Allow usage access for this Antigravity instance to check official quota.",
            }
          : yield* resolveManualCapability(fallbackTarget);
    return {
      source: "local-estimate",
      computedAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
      rolling5h,
      rolling7d,
      cooldown: null,
      lastManualQuota: null,
      manualCheck: fallbackManualCheck,
      thresholds: fallbackSettings.antigravityLocalUsageThresholds,
    } satisfies AntigravityUsageStatus;
  });

  const isAuthorizedAtGeneration = Effect.fn("AntigravityQuotaService.isAuthorizedAtGeneration")(
    function* (instanceId: ProviderInstanceId, expectedGeneration: number) {
      const liveSettingsResult = yield* settingsService.getSettings.pipe(Effect.result);
      if (liveSettingsResult._tag === "Failure") return false;
      const liveAllowed = yield* syncSettingsAuthorization(liveSettingsResult.success);
      if (!liveAllowed.has(instanceId)) return false;
      const [quotaState, revocationGeneration] = yield* Effect.all([
        Ref.get(quotaStateRef),
        readRevocationGeneration,
      ]);
      const currentGeneration = effectiveGenerationFor(
        quotaState.generations,
        instanceId,
        revocationGeneration,
      );
      return currentGeneration === expectedGeneration;
    },
  );

  const runOfficialQuotaCheck = Effect.fn("AntigravityQuotaService.runOfficialQuotaCheck")(
    function* (
      target: Extract<ResolvedAntigravityInstance, { readonly kind: "found" }>,
      checkedAt: string,
      expectedGeneration: number,
    ): Effect.fn.Return<AntigravityOfficialQuotaSnapshot> {
      const platform = yield* HostProcess.Platform;
      const startedAtMs = DateTime.toEpochMillis(yield* DateTime.now);
      const logCheckFailure = Effect.fnUntraced(function* (fields: {
        readonly reason: string;
        readonly category?: string;
        readonly exitCode: number | null;
      }) {
        const elapsedMs = Math.max(0, DateTime.toEpochMillis(yield* DateTime.now) - startedAtMs);
        yield* Effect.logWarning("Antigravity official quota check failed", {
          reason: fields.reason,
          ...(fields.category === undefined ? {} : { category: fields.category }),
          exitCode: fields.exitCode,
          platform,
          elapsedMs,
        });
      });

      const resolved = yield* installation
        .resolve(target.settings?.binaryPath, target.environment)
        .pipe(Effect.result);
      if (resolved._tag === "Failure") {
        return {
          status: "unavailable",
          checkedAt,
          mode: "interactive-terminal",
          executablePath: null,
          version: null,
          description: null,
          groups: [],
          rawOutput: null,
          errorMessage:
            "Antigravity CLI executable could not be found. Install Antigravity CLI or check the configured binary path, then try again.",
          interactiveCommand: formatInteractiveUsageCommand(null),
        };
      }

      const executable = resolved.success;
      const interactiveCommand = formatInteractiveUsageCommand(executable.executablePath);
      const cliEnv = buildAntigravityManualCheckEnvironment(target.environment);

      const cwdResult = yield* fileSystem
        .makeTempDirectory({
          prefix: "t3-agy-usage-check-",
        })
        .pipe(Effect.result);
      if (cwdResult._tag === "Failure") {
        yield* logCheckFailure({
          reason: "temp_dir_create_failed",
          category: extractSafeErrorCategory(cwdResult.failure),
          exitCode: null,
        });
        return {
          status: "failed",
          checkedAt,
          mode: "interactive-terminal",
          executablePath: executable.executablePath,
          version: executable.version,
          description: null,
          groups: [],
          rawOutput: null,
          errorMessage:
            "Could not run Antigravity CLI `/usage`. Run the interactive command in a terminal to inspect details.",
          interactiveCommand,
        };
      }
      const cwd = cwdResult.success;

      if (!(yield* isAuthorizedAtGeneration(target.instanceId, expectedGeneration))) {
        return makeUsageAccessRequiredSnapshot(checkedAt);
      }

      const execution = yield* Effect.scoped(
        Effect.gen(function* () {
          const child = yield* spawner.spawn(
            // Official non-LLM slash command query; never pass `--agent`.
            // forceKillAfter ensures POSIX process-group SIGKILL escalation alongside Windows taskkill /T /F.
            ChildProcess.make(
              executable.executablePath,
              ["-p", "/usage", "--output-format", "json", "--print-timeout", "15s"],
              {
                cwd,
                env: cliEnv,
                extendEnv: false,
                shell: false,
                stdin: "ignore",
                forceKillAfter: "2 seconds",
              },
            ),
          );

          const authRequiredSignal = yield* Deferred.make<void>();
          let stderrPreview = "";
          let stdoutPreview = "";
          const stdoutDecoder = new TextDecoder("utf-8");
          const stderrFiber = yield* child.stderr.pipe(
            Stream.decodeText(),
            Stream.runForEach((chunk) =>
              Effect.suspend(() => {
                if (stderrPreview.length < MAX_RAW_OUTPUT_BYTES) {
                  stderrPreview += chunk.slice(0, MAX_RAW_OUTPUT_BYTES - stderrPreview.length);
                }
                if (
                  !stderrPreview.trimStart().startsWith("{") &&
                  STREAMING_AUTH_PROMPT_PATTERN.test(stderrPreview)
                ) {
                  return Deferred.succeed(authRequiredSignal, undefined).pipe(Effect.asVoid);
                }
                return Effect.void;
              }),
            ),
            Effect.ignore,
            Effect.forkScoped,
          );

          const observedStdout = child.stdout.pipe(
            Stream.tap((chunk) =>
              Effect.suspend(() => {
                if (stdoutPreview.length < MAX_RAW_OUTPUT_BYTES) {
                  const text = stdoutDecoder.decode(chunk, { stream: true });
                  stdoutPreview += text.slice(0, MAX_RAW_OUTPUT_BYTES - stdoutPreview.length);
                }
                // Only early-abort non-JSON interactive stdout prompts; JSON payloads are inspected
                // structurally on exit so benign text inside a SUCCESS quota body never false-positives.
                if (
                  !stdoutPreview.trimStart().startsWith("{") &&
                  STREAMING_AUTH_PROMPT_PATTERN.test(stdoutPreview)
                ) {
                  return Deferred.succeed(authRequiredSignal, undefined).pipe(Effect.asVoid);
                }
                return Effect.void;
              }),
            ),
          );

          const completed = Effect.all(
            [
              collectUint8StreamText({ stream: observedStdout, maxBytes: MAX_RAW_OUTPUT_BYTES }),
              child.exitCode,
            ],
            { concurrency: "unbounded" },
          ).pipe(
            Effect.map(([stdout, exitCode]) => ({
              kind: "exited" as const,
              stdout: stdout.text,
              stdoutTruncated: stdout.truncated,
              exitCode: Number(exitCode),
            })),
          );

          const authRequired = Deferred.await(authRequiredSignal).pipe(
            Effect.as({ kind: "auth_required" as const }),
          );

          const outcome = yield* Effect.raceFirst(completed, authRequired).pipe(
            Effect.timeoutOption(MANUAL_CHECK_TIMEOUT_MS),
          );

          if (Option.isNone(outcome)) {
            yield* child.kill({ forceKillAfter: "2 seconds" }).pipe(Effect.ignore);
            return { kind: "timeout" as const };
          }
          if (outcome.value.kind === "auth_required") {
            yield* child.kill({ forceKillAfter: "2 seconds" }).pipe(Effect.ignore);
            return outcome.value;
          }
          yield* Fiber.await(stderrFiber).pipe(Effect.timeoutOption(250), Effect.ignore);
          if (isAuthRequiredOutput(outcome.value.stdout, stderrPreview)) {
            return { kind: "auth_required" as const };
          }
          return outcome.value;
        }),
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.succeed({
            kind: "error" as const,
            category: extractSafeErrorCategory(Cause.squash(cause)),
          }),
        ),
        Effect.ensuring(removeTempDirectoryBestEffort(fileSystem, cwd)),
      );

      if (execution.kind === "auth_required") {
        return {
          status: "auth_required",
          checkedAt,
          mode: "interactive-terminal",
          executablePath: executable.executablePath,
          version: executable.version,
          description: null,
          groups: [],
          rawOutput: null,
          errorMessage:
            'Antigravity CLI sign-in is required before `-p "/usage"` can read official quota. Run the interactive command in a terminal to sign in, then try again.',
          interactiveCommand,
        };
      }

      if (execution.kind === "timeout") {
        yield* logCheckFailure({ reason: "timeout", exitCode: null });
        return {
          status: "failed",
          checkedAt,
          mode: "interactive-terminal",
          executablePath: executable.executablePath,
          version: executable.version,
          description: null,
          groups: [],
          rawOutput: null,
          errorMessage: `Antigravity CLI did not return \`/usage\` within ${MANUAL_CHECK_TIMEOUT_MS / 1000} seconds. Run the interactive command in a terminal to inspect details.`,
          interactiveCommand,
        };
      }

      if (execution.kind === "error") {
        yield* logCheckFailure({
          reason: "cli_execution_error",
          category: execution.category,
          exitCode: null,
        });
        return {
          status: "failed",
          checkedAt,
          mode: "interactive-terminal",
          executablePath: executable.executablePath,
          version: executable.version,
          description: null,
          groups: [],
          rawOutput: null,
          errorMessage:
            "Could not run Antigravity CLI `/usage`. Run the interactive command in a terminal to inspect details.",
          interactiveCommand,
        };
      }

      if (execution.exitCode === 2) {
        return {
          status: "unsupported",
          checkedAt,
          mode: "interactive-terminal",
          executablePath: executable.executablePath,
          version: executable.version,
          description: null,
          groups: [],
          rawOutput: null,
          errorMessage:
            "This Antigravity authentication mode does not expose subscription quota windows.",
          interactiveCommand,
        };
      }

      if (execution.exitCode !== 0) {
        yield* logCheckFailure({ reason: "nonzero_exit", exitCode: execution.exitCode });
        return {
          status: "failed",
          checkedAt,
          mode: "interactive-terminal",
          executablePath: executable.executablePath,
          version: executable.version,
          description: null,
          groups: [],
          rawOutput: null,
          errorMessage: `Antigravity CLI \`/usage\` exited with code ${execution.exitCode}. Run the interactive command in a terminal to inspect details.`,
          interactiveCommand,
        };
      }

      if (execution.stdoutTruncated) {
        yield* logCheckFailure({ reason: "output_truncated", exitCode: execution.exitCode });
        return {
          status: "failed",
          checkedAt,
          mode: "interactive-terminal",
          executablePath: executable.executablePath,
          version: executable.version,
          description: null,
          groups: [],
          rawOutput: null,
          errorMessage:
            "Antigravity CLI `/usage` output exceeded the capture limit. Run the interactive command in a terminal to inspect details.",
          interactiveCommand,
        };
      }

      const parsed = parseAntigravityOfficialQuotaOutput(execution.stdout);
      if (parsed.hasErrorEnvelope || parsed.groups.length === 0) {
        yield* logCheckFailure({
          reason: parsed.hasErrorEnvelope ? "error_envelope" : "unreadable_output",
          exitCode: execution.exitCode,
        });
        return {
          status: "failed",
          checkedAt,
          mode: "interactive-terminal",
          executablePath: executable.executablePath,
          version: executable.version,
          description: null,
          groups: [],
          rawOutput: null,
          errorMessage:
            "Antigravity CLI did not return readable quota windows. Run the interactive command in a terminal to inspect details.",
          interactiveCommand,
        };
      }

      const snapshot: AntigravityOfficialQuotaSnapshot = {
        status: "ok",
        checkedAt,
        mode: "cli-print-usage",
        executablePath: executable.executablePath,
        version: executable.version,
        description: parsed.description,
        groups: parsed.groups,
        rawOutput: formatVerifiedQuotaGroupsTsv(parsed.groups),
        errorMessage: null,
        interactiveCommand,
      };
      return yield* Effect.uninterruptible(
        Effect.gen(function* () {
          if (!(yield* isAuthorizedAtGeneration(target.instanceId, expectedGeneration))) {
            return makeUsageAccessRequiredSnapshot(checkedAt);
          }
          const revocationGeneration = yield* readRevocationGeneration;
          const committed = yield* Ref.modify(quotaStateRef, (previous) => {
            if (
              effectiveGenerationFor(
                previous.generations,
                target.instanceId,
                revocationGeneration,
              ) !== expectedGeneration
            ) {
              return [false, previous] as const;
            }
            const lastManualQuota = new Map(previous.lastManualQuota);
            lastManualQuota.set(target.instanceId, snapshot);
            return [true, { ...previous, lastManualQuota }] as const;
          });
          return committed ? snapshot : makeUsageAccessRequiredSnapshot(checkedAt);
        }),
      );
    },
  );

  // Per-instance single-flight deduplication: concurrent clicks on the same validated instance share one CLI run.
  const checkOfficialQuota: AntigravityQuotaServiceShape["checkOfficialQuota"] = Effect.fn(
    "AntigravityQuotaService.checkOfficialQuota",
  )(function* (input) {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const settingsResult = yield* settingsService.getSettings.pipe(Effect.result);
    if (settingsResult._tag === "Failure") {
      return {
        status: "failed",
        checkedAt,
        mode: "interactive-terminal",
        executablePath: null,
        version: null,
        description: null,
        groups: [],
        rawOutput: null,
        errorMessage: "Server settings could not be read.",
        interactiveCommand: null,
      };
    }
    yield* syncSettingsAuthorization(settingsResult.success);

    const target = yield* resolveTargetInstance(settingsResult.success, input.instanceId);
    if (target.kind !== "found") {
      return {
        status: "unavailable",
        checkedAt,
        mode: "interactive-terminal",
        executablePath: null,
        version: null,
        description: null,
        groups: [],
        rawOutput: null,
        errorMessage: target.reason,
        interactiveCommand: null,
      };
    }

    if (target.settings?.authMethod === "gemini-api-key") {
      return {
        status: "unsupported",
        checkedAt,
        mode: "interactive-terminal",
        executablePath: null,
        version: null,
        description: null,
        groups: [],
        rawOutput: null,
        errorMessage:
          "Gemini API key mode has no subscription quota windows. Check usage in Google AI Studio.",
        interactiveCommand: null,
      };
    }

    if (!target.usageAccessAllowed) {
      return makeUsageAccessRequiredSnapshot(checkedAt);
    }

    const [quotaStateAtStart, revocationGenerationAtStart] = yield* Effect.all([
      Ref.get(quotaStateRef),
      readRevocationGeneration,
    ]);
    const expectedGeneration = effectiveGenerationFor(
      quotaStateAtStart.generations,
      target.instanceId,
      revocationGenerationAtStart,
    );

    const claimed = yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const fresh = Deferred.makeUnsafe<AntigravityOfficialQuotaSnapshot>();
        const entry: InflightManualCheck = {
          generation: expectedGeneration,
          deferred: fresh,
          fiber: null,
        };
        const claim = yield* Ref.modify(inflightManualCheckByInstanceRef, (previous) => {
          const existing = previous.get(target.instanceId);
          if (existing !== undefined && existing.generation === expectedGeneration) {
            return [{ leader: false as boolean, deferred: existing.deferred }, previous] as const;
          }
          const next = new Map(previous);
          next.set(target.instanceId, entry);
          return [{ leader: true as boolean, deferred: fresh }, next] as const;
        });
        if (claim.leader) {
          const fiber = yield* runOfficialQuotaCheck(target, checkedAt, expectedGeneration).pipe(
            Effect.onExit((exit) =>
              Ref.update(inflightManualCheckByInstanceRef, (previous) => {
                if (previous.get(target.instanceId) !== entry) return previous;
                const next = new Map(previous);
                next.delete(target.instanceId);
                return next;
              }).pipe(
                Effect.andThen(
                  exit._tag === "Success"
                    ? Deferred.succeed(fresh, exit.value)
                    : Deferred.succeed(fresh, makeUsageAccessRequiredSnapshot(checkedAt)),
                ),
              ),
            ),
            Effect.forkDetach,
          );
          entry.fiber = fiber;
          // If revocation happened while forking, interrupt immediately.
          const stillRegistered = (yield* Ref.get(inflightManualCheckByInstanceRef)).get(
            target.instanceId,
          );
          if (stillRegistered !== entry) {
            yield* Fiber.interrupt(fiber).pipe(Effect.ignore, Effect.forkDetach);
          }
        }
        return claim;
      }),
    );
    const snapshot = yield* Deferred.await(claimed.deferred);
    if (!(yield* isAuthorizedAtGeneration(target.instanceId, expectedGeneration))) {
      return makeUsageAccessRequiredSnapshot(checkedAt);
    }
    return snapshot;
  });

  return AntigravityQuotaService.of({
    getStatus,
    checkOfficialQuota,
  });
});

export const layer = Layer.effect(AntigravityQuotaService, make);
