// @effect-diagnostics nodeBuiltinImport:off -- node:sqlite and lstat read the native session log.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import type { OrchestrationV2ProviderFailure } from "@t3tools/contracts";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as EffectAcpSchema from "effect-acp/compat";

import { antigravityPlannerStepHasToolCalls } from "./AntigravityChildWork.ts";
import { antigravityManagedPath, antigravityProfileRoot } from "./AntigravityProfilePaths.ts";
import { withAntigravitySqliteReadOnly } from "./AntigravitySqliteRead.ts";

// CORTEX_STEP_TYPE_ERROR_MESSAGE in the native trajectory.
const ERROR_STEP_TYPE = 17;
// CORTEX_STEP_TYPE_PLANNER_RESPONSE: the model answered within this turn.
const PLANNER_RESPONSE_STEP_TYPE = 15;
const USER_INPUT_STEP_TYPE = 14;
// CORTEX_STEP_STATUS_DONE in the native trajectory.
const DONE_STEP_STATUS = 3;
// The harness error text leads the payload; a Go stack trace follows it.
const MAX_ERROR_PAYLOAD_BYTES = 16_384;
// Match AntigravityChildWork's per-step cap when inspecting a planner response for tool calls.
const MAX_PLANNER_PAYLOAD_BYTES = 1024 * 1024;
// The Go harness's rendering of a Google API error, as the agent's api_errors.py reads it.
// Status is a gRPC code, or an HTTP status line such as "502 Bad Gateway". A message
// stops at the next error, so each start scans its own span and the match stays linear.
const API_ERROR =
  /Error (\d{3}), Message: ((?:(?!, Status: |Error \d{3}, Message: ).)+), Status: ([A-Z_]+|\d{3}[^,\n]*)/s;
// Antigravity 1.5 with a Google account writes "STATUS (code NNN): message".
const STATUS_ERROR = /(?<![A-Z_])([A-Z_]+) \(code (\d{3})\): (\P{Cc}+)/u;
const QUOTA_EXHAUSTED = /\breason:QUOTA_EXHAUSTED\b/;
// Claude rejects a saved thinking block without a valid signature. It sits in the native
// history, so every later prompt to that session fails the same way.
const INVALID_THINKING_SIGNATURE =
  /\bmessages\.\d+\.content\.\d+(?:\.thinking\.signature: Field required|: Invalid `signature` in `thinking` block)/;
const RESET_TIMESTAMP = /\bquotaResetTimeStamp:([^\s\]]+)/;
const RESET_DELAY = /\bquotaResetDelay:((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?=[\s\]])/;
// google.rpc.RetryInfo, which plain rate limits carry instead of a quota reset.
const RETRY_DELAY = /\bretryDelay:((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?=[\s\]])/;
const GO_DURATION_PART = /(\d+(?:\.\d+)?)(ns|us|µs|μs|ms|h|m|s)/g;
const GO_DURATION_UNIT_MS: Record<string, number> = {
  ns: 1e-6,
  us: 1e-3,
  µs: 1e-3,
  μs: 1e-3,
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
};
const NATIVE_SESSION_ID = /^[\w-]+$/;

interface LastStep {
  readonly index: number;
  readonly type: number;
  readonly status: number | null;
  readonly payload: Uint8Array | null;
  readonly reachedModel: boolean;
  readonly plannerFinal: boolean;
}

class AntigravitySessionLogError extends Schema.TaggedError<AntigravitySessionLogError>()(
  "AntigravitySessionLogError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not read the Antigravity session log.";
  }
}

const sessionLogError = (cause: unknown) => new AntigravitySessionLogError({ cause });

const isSameFile = (left: NodeFS.Stats, right: NodeFS.Stats) =>
  left.isFile() && right.isFile() && left.dev === right.dev && left.ino === right.ino;

const readSteps = <A>(
  file: string,
  identity: NodeFS.Stats,
  read: (database: NodeSqlite.DatabaseSync) => A,
  options?: { readonly onAfterMainCopy?: () => void },
) =>
  Effect.try({
    try: () => {
      if (!isSameFile(identity, NodeFS.lstatSync(file))) {
        throw new Error("The Antigravity session log was replaced before reading.");
      }
      const result = withAntigravitySqliteReadOnly(
        file,
        (database) => {
          const hasSteps =
            database
              .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps'")
              .get() !== undefined;
          return hasSteps ? read(database) : undefined;
        },
        options,
      );
      if (!isSameFile(identity, NodeFS.lstatSync(file))) {
        throw new Error("The Antigravity session log was replaced while reading.");
      }
      return result;
    },
    catch: sessionLogError,
  });

const lastStepIndex = (database: NodeSqlite.DatabaseSync) => {
  const index = database.prepare("SELECT max(idx) AS idx FROM steps").get()?.idx;
  return typeof index === "number" ? index : -1;
};

const lastStepAfter =
  (index: number) =>
  (database: NodeSqlite.DatabaseSync): LastStep | undefined => {
    const columns = new Set(
      database
        .prepare("SELECT name FROM pragma_table_info('steps')")
        .all()
        .flatMap((column) => (typeof column.name === "string" ? [column.name] : [])),
    );
    const hasStatus = columns.has("status");
    const hasFormat = columns.has("step_format");
    const row = database
      .prepare(
        `SELECT idx, step_type AS type, ${hasStatus ? "status" : "NULL"} AS status,
           ${hasFormat ? "step_format" : "NULL"} AS format,
           substr(step_payload, 1, ?) AS payload
         FROM steps WHERE idx > ? ORDER BY idx DESC LIMIT 1`,
      )
      .get(MAX_ERROR_PAYLOAD_BYTES, index);
    if (typeof row?.idx !== "number" || typeof row.type !== "number") return undefined;
    const status = typeof row.status === "number" ? row.status : null;
    // A DONE planner step with tool calls still expects tool execution, not turn completion.
    // Without `step_format`, we cannot prove protobuf encoding or zero tool calls, so fail closed.
    let plannerFinal = false;
    if (
      row.type === PLANNER_RESPONSE_STEP_TYPE &&
      status === DONE_STEP_STATUS &&
      hasFormat &&
      row.format === 0
    ) {
      const full = database
        .prepare(
          "SELECT step_payload AS payload FROM steps WHERE idx = ? AND length(step_payload) <= ?",
        )
        .get(row.idx, MAX_PLANNER_PAYLOAD_BYTES);
      plannerFinal =
        full?.payload instanceof Uint8Array &&
        antigravityPlannerStepHasToolCalls(full.payload) === false;
    }
    const reachedModel =
      database
        .prepare("SELECT 1 FROM steps WHERE idx > ? AND step_type = ? LIMIT 1")
        .get(index, PLANNER_RESPONSE_STEP_TYPE) !== undefined;
    return {
      index: row.idx,
      type: row.type,
      status,
      payload: row.payload instanceof Uint8Array ? row.payload : null,
      reachedModel,
      plannerFinal,
    };
  };

function resetAtFrom(text: string, now: DateTime.Utc | undefined): string | undefined {
  // makeProviderFailure drops a timestamp that does not parse, so fall back to the delay.
  const timestamp = RESET_TIMESTAMP.exec(text)?.[1];
  if (timestamp !== undefined && Option.isSome(DateTime.make(timestamp))) return timestamp;
  const delay = RESET_DELAY.exec(text)?.[1] ?? RETRY_DELAY.exec(text)?.[1];
  if (delay === undefined || now === undefined) return undefined;
  let delayMs = 0;
  for (const [, amount, unit] of delay.matchAll(GO_DURATION_PART)) {
    delayMs += Number(amount) * (GO_DURATION_UNIT_MS[unit!] ?? 0);
  }
  return delayMs > 0 ? DateTime.formatIso(DateTime.add(now, { milliseconds: delayMs })) : undefined;
}

// Reorders STATUS_ERROR's groups to API_ERROR's: HTTP status, message, status name.
function statusError(text: string) {
  const match = STATUS_ERROR.exec(text);
  return match === null ? null : ([match[0], match[2], match[3], match[1]] as const);
}

function isPromptAuthFailure(step: LastStep | undefined): boolean {
  if (step?.type !== ERROR_STEP_TYPE || step.payload === null) return false;
  const text = new TextDecoder().decode(step.payload);
  const apiError = API_ERROR.exec(text) ?? statusError(text);
  return (
    apiError?.[1] === "401" ||
    apiError?.[3] === "UNAUTHENTICATED" ||
    /Post "https:\/\/oauth2\.googleapis\.com\/token": context canceled/.test(text)
  );
}

const EXPLICIT_RATE_LIMIT_CONTEXT =
  /\b(?:RESOURCE_EXHAUSTED|RATE_LIMIT_EXCEEDED|too many requests|rate[- ]limit(?:ed|ing)?|quota[- ]?exceeded)\b|\b(?:http(?:\/[0-9.]+)?|status(?:\s*code)?|error(?:\s*code)?|code)\s*[:=#]?\s*429\b|\b429\s+too\s+many\s+requests\b/i;

/**
 * Extracts passive 429 / quota-exhausted cooldown details from an upstream Antigravity error text
 * without issuing any probe or network request.
 */
export function extractAntigravityRateLimitCooldown(
  text: string,
  now: DateTime.Utc | undefined,
):
  | {
      readonly resetAt: string | null;
      readonly code: string | null;
      readonly message: string;
    }
  | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  const apiError = API_ERROR.exec(trimmed) ?? statusError(trimmed);
  if (QUOTA_EXHAUSTED.test(trimmed)) {
    return {
      resetAt: resetAtFrom(trimmed, now) ?? null,
      code: apiError?.[3] ?? "QUOTA_EXHAUSTED",
      message: apiError?.[2]?.trim() || "You have reached your Antigravity quota for this period.",
    };
  }
  if (apiError !== null) {
    const [, httpStatus, message, status] = apiError;
    if (httpStatus === "429" || status === "RESOURCE_EXHAUSTED") {
      return {
        resetAt: resetAtFrom(trimmed, now) ?? null,
        code: status ?? "RESOURCE_EXHAUSTED",
        message: message!.trim(),
      };
    }
  }
  if (EXPLICIT_RATE_LIMIT_CONTEXT.test(trimmed)) {
    return {
      resetAt: resetAtFrom(trimmed, now) ?? null,
      code: /\bRATE_LIMIT_EXCEEDED\b/i.test(trimmed) ? "RATE_LIMIT_EXCEEDED" : "RESOURCE_EXHAUSTED",
      message: trimmed.slice(0, 500),
    };
  }
  return undefined;
}

function attachErrorStepIndex<T extends object>(
  outcome: T,
  stepIndex: number | undefined,
): T & { readonly errorStepIndex?: number } {
  if (stepIndex === undefined) return outcome;
  Object.defineProperty(outcome, "errorStepIndex", {
    value: stepIndex,
    enumerable: false,
    configurable: true,
  });
  return outcome;
}

function turnFailure(
  stopReason: EffectAcpSchema.StopReason,
  step: LastStep | undefined,
  now: DateTime.Utc | undefined,
):
  | {
      readonly failure: OrchestrationV2ProviderFailure;
      readonly threadDisposition: "reusable" | "broken";
      readonly resumeWith?: string;
      readonly errorStepIndex?: number;
    }
  | undefined {
  const errorStepIndex = step?.type === ERROR_STEP_TYPE ? step.index : undefined;
  const errorText =
    errorStepIndex !== undefined
      ? new TextDecoder().decode(step?.payload ?? new Uint8Array())
      : undefined;
  // The agent maps only the SDK's QUOTA_EXHAUSTED stop reason to `refusal`.
  if (errorText === undefined && stopReason !== "refusal") return undefined;
  const text = errorText ?? "";
  const apiError = API_ERROR.exec(text) ?? statusError(text);
  const reusable = (failure: OrchestrationV2ProviderFailure) =>
    attachErrorStepIndex({ failure, threadDisposition: "reusable" as const }, errorStepIndex);
  if (stopReason === "refusal" || QUOTA_EXHAUSTED.test(text)) {
    return reusable(
      makeProviderFailure({
        class: "usage_limit",
        message: "You have reached your Antigravity quota for this period.",
        code: apiError?.[3] ?? "QUOTA_EXHAUSTED",
        retryable: true,
        resetAt: resetAtFrom(text, now) ?? null,
      }),
    );
  }
  if (INVALID_THINKING_SIGNATURE.test(text)) {
    return attachErrorStepIndex(
      {
        failure: makeProviderFailure({
          class: "provider_error",
          message:
            "Antigravity's saved conversation can no longer be sent to the model. The next message starts a fresh Antigravity session with this thread's context.",
          code: "INVALID_THINKING_SIGNATURE",
          retryable: true,
        }),
        threadDisposition: "broken" as const,
      },
      errorStepIndex,
    );
  }
  if (apiError === null) {
    return reusable(
      makeProviderFailure({
        class: "provider_error",
        message: "Antigravity stopped this turn because of an error.",
      }),
    );
  }
  const [, httpStatus, message, status] = apiError;
  const rateLimited = httpStatus === "429" || status === "RESOURCE_EXHAUSTED";
  // A 404 before the model answered is an unknown or unentitled model; after, a transient edge error.
  const transientNotFound = httpStatus === "404" && step?.reachedModel === true;
  const failure = makeProviderFailure({
    class: rateLimited ? "usage_limit" : "provider_error",
    message: message!.trim(),
    code: status ?? null,
    retryable: rateLimited || transientNotFound || Number(httpStatus) >= 500,
    resetAt: resetAtFrom(text, now) ?? null,
  });
  return transientNotFound
    ? attachErrorStepIndex(
        { failure, threadDisposition: "reusable" as const, resumeWith: "continue" },
        errorStepIndex,
      )
    : reusable(failure);
}

const conversationSegments = ["antigravity-acp", "conversations"];

/**
 * Antigravity reports an upstream API failure as a chat message and `end_turn`. Its
 * session log ends that turn with an error step, so the check reads only steps the
 * current prompt added, read-only, from this session's own unlinked database. Without
 * that evidence a typed `refusal` still fails the turn.
 */
export const watchAntigravityPromptOutcome = Effect.fn("AntigravityTurnOutcome.watch")(function* (
  profileDirectory: string,
  sessionId: string,
  watchOptions?: { readonly onAfterMainCopy?: () => void },
) {
  const typedOnly = (result: EffectAcpSchema.PromptResponse) =>
    DateTime.now.pipe(Effect.map((now) => turnFailure(result.stopReason, undefined, now)));
  if (!NATIVE_SESSION_ID.test(sessionId)) return typedOnly;
  const segments = [...conversationSegments, `${sessionId}.db`];
  const before = yield* Effect.tryPromise({
    try: async () => {
      const root = await antigravityProfileRoot(profileDirectory);
      if (root === undefined) return undefined;
      if ((await antigravityManagedPath(root, conversationSegments, "directory")) === undefined) {
        return undefined;
      }
      const database = await antigravityManagedPath(root, segments, "file");
      // A path that exists but fails the proof is a link or other foreign entry.
      if (database === undefined) {
        const present = await NodeFSP.lstat(NodePath.join(root, ...segments)).then(
          () => true,
          () => false,
        );
        return present ? undefined : { root, database: undefined };
      }
      return { root, database };
    },
    catch: sessionLogError,
  }).pipe(Effect.orElseSucceed(() => undefined));
  if (before === undefined) {
    yield* Effect.logWarning("The Antigravity session log is not this session's own file.");
    return typedOnly;
  }
  const baselineIndex =
    before.database === undefined
      ? undefined
      : yield* readSteps(before.database.path, before.database.info, lastStepIndex).pipe(
          Effect.orElseSucceed(() => null),
        );
  if (baselineIndex === null) {
    yield* Effect.logWarning("Could not read the Antigravity session log before the prompt.");
    return typedOnly;
  }
  const startIndex = baselineIndex ?? -1;
  let emptySnapshot: { readonly authErrorIndex: number; readonly lastIndex: number } | undefined;
  return Effect.fn("AntigravityTurnOutcome.check")(function* (
    result: EffectAcpSchema.PromptResponse,
    options?: { readonly retired?: boolean; readonly inspectEmptyCompletion?: boolean },
  ) {
    // The same file as before the prompt, or one this prompt created, still unlinked.
    const after = yield* Effect.tryPromise({
      try: () => antigravityManagedPath(before.root, segments, "file"),
      catch: sessionLogError,
    }).pipe(Effect.orElseSucceed(() => undefined));
    const readableFile =
      after !== undefined &&
      (before.database === undefined || isSameFile(before.database.info, after.info));
    const snapshot = readableFile
      ? yield* readSteps(
          after.path,
          after.info,
          (database) => {
            const step = lastStepAfter(startIndex)(database);
            if (options?.inspectEmptyCompletion !== true) return { step };
            const authErrorIndex =
              step !== undefined && isPromptAuthFailure(step) ? step.index : -1;
            const lastIndex = lastStepIndex(database);
            const onlyInputOrAuthFailure =
              lastIndex >= startIndex &&
              database
                .prepare(
                  "SELECT 1 FROM steps WHERE idx > ? AND (step_type IS NULL OR (step_type != ? AND idx != ?)) LIMIT 1",
                )
                .get(startIndex, USER_INPUT_STEP_TYPE, authErrorIndex) === undefined;
            return { step, onlyInputOrAuthFailure, authErrorIndex, lastIndex };
          },
          watchOptions,
        ).pipe(
          Effect.tapError(() =>
            Effect.logWarning("Could not read the Antigravity session log after the prompt."),
          ),
          Effect.orElseSucceed(() => undefined),
        )
      : undefined;
    const step = snapshot?.step;
    const retired = options?.retired === true;
    // A retired prompt's check runs long after the error, so a relative delay has no anchor.
    const now = retired ? undefined : yield* DateTime.now;
    const failure = turnFailure(result.stopReason, step, now);
    if (snapshot?.lastIndex !== undefined) {
      const { authErrorIndex, lastIndex } = snapshot;
      const newAuthFailure =
        emptySnapshot !== undefined && emptySnapshot.authErrorIndex !== authErrorIndex;
      if (
        failure !== undefined &&
        (authErrorIndex === -1 ||
          newAuthFailure ||
          failure.failure.class === "usage_limit" ||
          failure.threadDisposition === "broken")
      )
        return failure;
      if (
        !snapshot.onlyInputOrAuthFailure ||
        (emptySnapshot !== undefined && emptySnapshot.lastIndex !== lastIndex)
      )
        return "activity" as const;
      if (baselineIndex === undefined) return failure;
      emptySnapshot = { authErrorIndex, lastIndex };
      return "empty" as const;
    }
    // The reply finished but session/prompt never answered.
    const finished = retired && failure === undefined && step?.plannerFinal === true;
    return finished ? ("completed" as const) : failure;
  });
});
