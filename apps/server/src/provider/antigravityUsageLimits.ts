// @effect-diagnostics nodeBuiltinImport:off -- SHA-256 fingerprinting of the source token requires node:crypto.
import * as NodeCrypto from "node:crypto";

import {
  ProviderDriverKind,
  type AntigravitySettings,
  type ServerProviderUsageLimits,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { compareSemverVersions } from "@t3tools/shared/semver";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import { sortUsageWindows } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import {
  clampPercent,
  makeUnavailableUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";

import {
  antigravityUsageEnvironment,
  resolveAntigravityCaBundle,
} from "./antigravityAuthSupport.ts";
import type { AntigravityInstallationError } from "./AntigravityInstallation.ts";

/** The first release with `agy usage`. */
const ANTIGRAVITY_USAGE_MIN_VERSION = "1.5.22";

const UPDATE_MESSAGE = `Update Antigravity to ${ANTIGRAVITY_USAGE_MIN_VERSION} or newer to see limits.`;
const SIGN_IN_MESSAGE = "Sign in with Google to see Antigravity limits.";
const FAILED_MESSAGE = "Could not read Antigravity limits. Refresh provider status to retry.";

const UsageBucket = Schema.Struct({
  id: Schema.String,
  name: Schema.optional(Schema.String),
  window: Schema.optional(Schema.String),
  remaining_fraction: Schema.optional(Schema.Number),
  reset_time: Schema.optional(Schema.String),
});

const UsageOutput = Schema.Struct({
  status: Schema.String,
  command: Schema.Struct({
    name: Schema.Literal("usage"),
    data: Schema.Struct({
      groups: Schema.Array(
        Schema.Struct({
          name: Schema.optional(Schema.String),
          buckets: Schema.optional(Schema.Array(UsageBucket)),
        }),
      ),
    }),
  }),
});
const decodeUsageOutput = Schema.decodeUnknownOption(Schema.fromJsonString(UsageOutput));

type AntigravityUsagePool = "gemini" | "3p";
type AntigravityUsageWindowKey = "5h" | "weekly";

const POOL_LABELS: Record<AntigravityUsagePool, string> = {
  gemini: "Gemini Models",
  "3p": "Claude and GPT models",
};

const WINDOWS: Record<
  AntigravityUsageWindowKey,
  {
    readonly kind: ServerProviderUsageWindow["kind"];
    readonly label: string;
    readonly mins: number;
  }
> = {
  "5h": { kind: "session", label: "5-hour", mins: 5 * 60 },
  weekly: { kind: "weekly", label: "Weekly", mins: 7 * 24 * 60 },
};

function classifyUsagePoolText(text: string): AntigravityUsagePool | null {
  const hasGemini = /(?:^|[^a-z0-9])gemini(?:$|[^a-z0-9])/i.test(text);
  const hasThirdParty =
    /(?:^|[^a-z0-9])(?:3p|third[- ]?party|claude|gpt|openai|anthropic)(?:$|[^a-z0-9])/i.test(text);
  if (hasGemini && hasThirdParty) return null;
  if (hasGemini) return "gemini";
  if (hasThirdParty) return "3p";
  return null;
}

function inferUsagePool(
  rawGroupName: string | undefined,
  rawBucketName: string | undefined,
  rawBucketId: string,
): AntigravityUsagePool | null {
  const bucketId = rawBucketId.trim();
  if (bucketId) {
    if (/^(?:gemini|1p)(?:[-_:]|$)/i.test(bucketId)) return "gemini";
    if (/^(?:3p|third[-_]?party|claude|gpt|openai|anthropic)(?:[-_:]|$)/i.test(bucketId)) {
      return "3p";
    }
  }
  const fromBucketName = rawBucketName ? classifyUsagePoolText(rawBucketName) : null;
  if (fromBucketName !== null) return fromBucketName;
  return rawGroupName ? classifyUsagePoolText(rawGroupName) : null;
}

function normalizeUsageWindowKey(
  rawWindow: string | undefined,
  rawBucketName: string | undefined,
  rawBucketId: string,
): AntigravityUsageWindowKey | null {
  const normalized = rawWindow?.trim().toLowerCase();
  if (normalized === "5h" || normalized === "5-hour" || normalized === "five_hour") return "5h";
  if (normalized === "weekly" || normalized === "7d" || normalized === "week") return "weekly";
  const hint = `${rawBucketId} ${rawBucketName ?? ""}`.toLowerCase();
  if (/(?:^|[^a-z0-9])(?:5h|5[- ]?hour|five[- ]?hour)(?:$|[^a-z0-9])/.test(hint)) return "5h";
  if (/(?:^|[^a-z0-9])(?:weekly|7d|week)(?:$|[^a-z0-9])/.test(hint)) return "weekly";
  return null;
}

/** Maps `agy usage --json` output into strictly whitelisted server-reconstructed windows. */
function antigravityUsageOutputToLimits(
  stdout: string,
  checkedAt: string,
): ServerProviderUsageLimits {
  const decoded = decodeUsageOutput(stdout.trim());
  if (Option.isNone(decoded) || decoded.value.status !== "SUCCESS") {
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: "probeFailed",
      message: FAILED_MESSAGE,
    });
  }
  const windows: ServerProviderUsageWindow[] = [];
  const seenWindowIds = new Set<string>();
  for (const group of decoded.value.command.data.groups) {
    for (const bucket of group.buckets ?? []) {
      const fraction = bucket.remaining_fraction;
      if (fraction === undefined || !Number.isFinite(fraction)) continue;
      const pool = inferUsagePool(group.name, bucket.name, bucket.id);
      const windowKey = normalizeUsageWindowKey(bucket.window, bucket.name, bucket.id);
      if (pool === null || windowKey === null) continue;
      const windowId = `${pool}-${windowKey}`;
      if (seenWindowIds.has(windowId)) continue;
      seenWindowIds.add(windowId);
      const window = WINDOWS[windowKey];
      const reset = DateTime.make(bucket.reset_time ?? "");
      // An untouched bucket reports the Unix epoch (or Go zero time): its window has not started.
      const resetsAt =
        Option.isSome(reset) && DateTime.toEpochMillis(reset.value) > 0
          ? DateTime.formatIso(reset.value)
          : undefined;
      windows.push({
        id: windowId,
        kind: window.kind,
        label: `${POOL_LABELS[pool]} · ${window.label}`,
        usedPercent: clampPercent((1 - fraction) * 100),
        ...(resetsAt ? { resetsAt } : {}),
        windowDurationMins: window.mins,
      });
    }
  }
  return windows.length > 0
    ? { checkedAt, windows: sortUsageWindows(ProviderDriverKind.make("antigravity"), windows) }
    : makeUnavailableUsageLimits({
        checkedAt,
        reason: "probeFailed",
        message: "Antigravity did not return usable quota information.",
      });
}

const CLEAR_RETRY_ATTEMPTS = 4;
const CLEAR_RETRY_DELAY = "25 millis";

// Process-wide fallback invalidation set keyed by normalized usageTokenPath for when both
// credential removal and on-disk `.invalidated` persistence fail (e.g. EBUSY / ENOSPC).
const invalidatedUsageTokenPaths = new Set<string>();

function sha256Hex(bytes: Uint8Array): string {
  return NodeCrypto.createHash("sha256").update(bytes).digest("hex");
}

function isTransientRemoveError(error: PlatformError.PlatformError): boolean {
  if (error.reason._tag === "Busy" || error.reason._tag === "PermissionDenied") {
    return true;
  }
  const code = (error.reason.cause as NodeJS.ErrnoException | undefined)?.code;
  return code === "EBUSY" || code === "EPERM" || code === "EACCES";
}

export const makeAntigravityUsageProbe = Effect.fn("makeAntigravityUsageProbe")(function* (input: {
  readonly profileDirectory: string;
  readonly authMethod: AntigravitySettings["authMethod"];
  readonly environment: NodeJS.ProcessEnv;
  /** The executable sessions use, held for the duration of the read. */
  readonly executable: Effect.Effect<
    { readonly executablePath: string; readonly version: string | null },
    AntigravityInstallationError,
    Scope.Scope
  >;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const caBundlePath = yield* resolveAntigravityCaBundle(platform, input.environment);
  const tokenPath = path.join(input.profileDirectory, "antigravity-acp", "antigravity-oauth-token");
  const usageHome = path.join(input.profileDirectory, "usage-home");
  const usageTokenPath = path.join(
    usageHome,
    ".gemini",
    "antigravity-cli",
    "antigravity-oauth-token",
  );
  const usageTokenSourceHashPath = `${usageTokenPath}.source-sha256`;
  const usageTokenInvalidatedPath = `${usageTokenPath}.invalidated`;
  const usageTokenKey =
    platform === "win32"
      ? path.resolve(usageTokenPath).toLowerCase()
      : path.resolve(usageTokenPath);
  const lock = yield* Semaphore.make(1);

  const removeUsageFile = Effect.fn("removeUsageFile")(function* (filePath: string) {
    let lastError: PlatformError.PlatformError | undefined;
    for (let attempt = 0; attempt <= CLEAR_RETRY_ATTEMPTS; attempt += 1) {
      const outcome = yield* Effect.result(fs.remove(filePath, { force: true }));
      if (Result.isSuccess(outcome)) return true;
      lastError = outcome.failure;
      if (!isTransientRemoveError(lastError) || attempt === CLEAR_RETRY_ATTEMPTS) break;
      yield* Effect.sleep(CLEAR_RETRY_DELAY);
    }
    if (lastError !== undefined) {
      yield* Effect.logWarning("Failed to clear Antigravity usage credential file.", {
        file: path.basename(filePath),
        reason: lastError.reason._tag,
      });
    }
    return false;
  });

  const writePrivateFileAtomically = Effect.fn("writePrivateFileAtomically")(function* (
    filePath: string,
    data: Uint8Array,
  ) {
    // Keep the temp basename shorter than the target so Windows MAX_PATH stays below the target length.
    const tempPath = path.join(
      path.dirname(filePath),
      `.tmp-${NodeCrypto.randomBytes(6).toString("hex")}`,
    );
    yield* Effect.addFinalizer(() => fs.remove(tempPath, { force: true }).pipe(Effect.ignore));
    yield* fs.writeFile(tempPath, data, { flag: "wx", mode: 0o600 });
    if (platform !== "win32") {
      yield* fs.chmod(tempPath, 0o600);
    }
    yield* fs.rename(tempPath, filePath);
  }, Effect.scoped);

  const writeInvalidationMarker = Effect.gen(function* () {
    const outcome = yield* Effect.result(
      Effect.gen(function* () {
        yield* fs.makeDirectory(path.dirname(usageTokenInvalidatedPath), {
          recursive: true,
          mode: 0o700,
        });
        yield* writePrivateFileAtomically(usageTokenInvalidatedPath, new Uint8Array([49]));
      }),
    );
    if (Result.isFailure(outcome)) {
      yield* Effect.logWarning("Failed to write Antigravity usage invalidation marker.", {
        file: path.basename(usageTokenInvalidatedPath),
        reason: outcome.failure.reason._tag,
      });
    }
  });

  const clearUsageToken = Effect.gen(function* () {
    // Remove the source fingerprint first so a persistently locked token file can never be reused as a cache hit.
    const hashRemoved = yield* removeUsageFile(usageTokenSourceHashPath);
    const tokenRemoved = yield* removeUsageFile(usageTokenPath);
    if (!hashRemoved || !tokenRemoved) {
      invalidatedUsageTokenPaths.add(usageTokenKey);
      yield* writeInvalidationMarker;
      return;
    }
    const clearedInvalidated = yield* removeUsageFile(usageTokenInvalidatedPath);
    if (clearedInvalidated) {
      invalidatedUsageTokenPaths.delete(usageTokenKey);
    }
  });

  const readSourceToken = () =>
    fs.readFile(tokenPath).pipe(
      Effect.asSome,
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(Option.none<Uint8Array>()),
      ),
    );

  const isSymlink = (filePath: string) =>
    Effect.exit(fs.readLink(filePath)).pipe(Effect.map(Exit.isSuccess));

  const hasReusableUsageToken = Effect.fn("hasReusableUsageToken")(function* (sourceHash: string) {
    if (
      invalidatedUsageTokenPaths.has(usageTokenKey) ||
      (yield* isSymlink(usageTokenInvalidatedPath)) ||
      (yield* fs.exists(usageTokenInvalidatedPath))
    ) {
      return false;
    }
    if (yield* isSymlink(usageTokenPath)) return false;
    if (yield* isSymlink(usageTokenSourceHashPath)) return false;
    const tokenStat = yield* fs.stat(usageTokenPath).pipe(Effect.option);
    if (Option.isNone(tokenStat) || tokenStat.value.type !== "File" || tokenStat.value.size <= 0n) {
      return false;
    }
    const storedHash = yield* fs.readFileString(usageTokenSourceHashPath).pipe(Effect.option);
    return Option.isSome(storedHash) && storedHash.value === sourceHash;
  });

  const writeUsageToken = Effect.fn("writeUsageToken")(function* (
    sourceBytes: Uint8Array,
    sourceHash: string,
  ) {
    yield* fs.makeDirectory(path.dirname(usageTokenPath), { recursive: true, mode: 0o700 });
    // Clear the previous source fingerprint first so a crash mid-sync never leaves a valid hash with stale token bytes.
    yield* fs.remove(usageTokenSourceHashPath, { force: true });
    yield* writePrivateFileAtomically(usageTokenPath, sourceBytes);
    yield* writePrivateFileAtomically(
      usageTokenSourceHashPath,
      new TextEncoder().encode(sourceHash),
    );
    const clearedInvalidated = yield* removeUsageFile(usageTokenInvalidatedPath);
    if (clearedInvalidated) {
      invalidatedUsageTokenPaths.delete(usageTokenKey);
    }
  });

  const syncUsageTokenIfNeeded = Effect.fn("syncUsageTokenIfNeeded")(function* (
    sourceBytes: Uint8Array,
  ) {
    const sourceHash = sha256Hex(sourceBytes);
    if (yield* hasReusableUsageToken(sourceHash)) return true;
    yield* writeUsageToken(sourceBytes, sourceHash);
    return false;
  });

  const runUsageCommand = (executablePath: string) =>
    Effect.scoped(
      Effect.gen(function* () {
        const env = antigravityUsageEnvironment(input.environment, usageHome, caBundlePath);
        const resolved = yield* resolveSpawnCommand(executablePath, ["usage", "--json"], {
          env,
        });
        const child = yield* spawner.spawn(
          ChildProcess.make(resolved.command, resolved.args, {
            cwd: usageHome,
            env,
            extendEnv: false,
            shell: resolved.shell,
            stdin: "ignore",
            forceKillAfter: "2 seconds",
          }),
        );
        return yield* Effect.all(
          [
            collectUint8StreamText({ stream: child.stdout, maxBytes: 256 * 1024 }),
            collectUint8StreamText({ stream: child.stderr, maxBytes: 16 * 1024 }),
            child.exitCode,
          ],
          { concurrency: "unbounded" },
        );
      }),
    );

  const read = Effect.gen(function* () {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    // API-key and Agent Platform sign-ins have no account quota.
    if (input.authMethod !== "oauth-personal" && input.authMethod !== "oauth-business") {
      yield* clearUsageToken;
      return makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
    }
    if (!(yield* fs.exists(tokenPath))) {
      yield* clearUsageToken;
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: SIGN_IN_MESSAGE,
      });
    }
    const executable = yield* input.executable;
    // Re-read after awaiting executable resolution so account switches or sign-out while waiting take effect.
    const sourceBytes = yield* readSourceToken();
    if (Option.isNone(sourceBytes)) {
      yield* clearUsageToken;
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: SIGN_IN_MESSAGE,
      });
    }
    if (
      executable.version !== null &&
      compareSemverVersions(executable.version, ANTIGRAVITY_USAGE_MIN_VERSION) < 0
    ) {
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: UPDATE_MESSAGE,
      });
    }
    let reusedCachedToken = yield* syncUsageTokenIfNeeded(sourceBytes.value);
    let [stdout, stderr, exitCode] = yield* runUsageCommand(executable.executablePath);
    if (Number(exitCode) !== 0 && /please sign in/i.test(stderr.text)) {
      if (reusedCachedToken) {
        yield* clearUsageToken;
        const freshSourceBytes = yield* readSourceToken();
        if (Option.isNone(freshSourceBytes)) {
          return makeUnavailableUsageLimits({
            checkedAt,
            reason: "unsupported",
            message: SIGN_IN_MESSAGE,
          });
        }
        yield* writeUsageToken(freshSourceBytes.value, sha256Hex(freshSourceBytes.value));
        reusedCachedToken = false;
        [stdout, stderr, exitCode] = yield* runUsageCommand(executable.executablePath);
      }
      if (Number(exitCode) !== 0 && /please sign in/i.test(stderr.text)) {
        yield* clearUsageToken;
        return makeUnavailableUsageLimits({
          checkedAt,
          reason: "unsupported",
          message: SIGN_IN_MESSAGE,
        });
      }
    }
    if (Number(exitCode) === 0) return antigravityUsageOutputToLimits(stdout.text, checkedAt);
    // An unversioned custom or PATH executable has no known version until it rejects the subcommand.
    if (/unexpected argument "usage"/.test(stderr.text)) {
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: UPDATE_MESSAGE,
      });
    }
    return yield* Effect.logWarning("Antigravity usage read failed.", {
      exitCode: Number(exitCode),
    }).pipe(
      Effect.as(
        makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed", message: FAILED_MESSAGE }),
      ),
    );
  });

  return {
    probe: lock
      .withPermits(1)(read.pipe(Effect.scoped))
      .pipe(
        Effect.timeout("30 seconds"),
        Effect.catch(() =>
          Effect.map(DateTime.now, (now) =>
            makeUnavailableUsageLimits({
              checkedAt: DateTime.formatIso(now),
              reason: "probeFailed",
              message: FAILED_MESSAGE,
            }),
          ),
        ),
      ),
    // Sign-out removes the copied credential and source fingerprint with the instance's own.
    clear: lock.withPermits(1)(clearUsageToken),
  };
});
