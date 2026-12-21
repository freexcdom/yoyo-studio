// @effect-diagnostics nodeBuiltinImport:off -- node:crypto, node:fs, node:os, and node:sqlite test zero-write external SQLite reads.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as EffectAcpSchema from "effect-acp/compat";
import type { OrchestrationV2ProviderFailure } from "@t3tools/contracts";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";

import { watchAntigravityPromptOutcome } from "./AntigravityTurnOutcome.ts";

const USER_INPUT = 14;
const PLANNER_RESPONSE = 15;
const TOOL = 8;
const ERROR_MESSAGE = 17;

// Error-step payloads trimmed from Antigravity 1.4.5 against a local Gemini endpoint.
const errorPayload = (error: string) =>
  Buffer.concat([
    Buffer.from([0x0a, 0x24]),
    Buffer.from(
      `Agent execution terminated due to error.\u0012agent executor error: ${error}: ${error}\n(1) attached stack trace\n  -- stack trace:`,
    ),
  ]);
// An unparsable reset timestamp must not hide the reset delay, nor a retry delay outrank it.
const QUOTA_ERROR = errorPayload(
  "Error 429, Message: Quota exhausted for test model., Status: RESOURCE_EXHAUSTED, Details: [map[@type:type.googleapis.com/google.rpc.RetryInfo retryDelay:42s] map[@type:type.googleapis.com/google.rpc.ErrorInfo domain:googleapis.com metadata:map[quotaResetDelay:3600s quotaResetTimeStamp:soon] reason:QUOTA_EXHAUSTED]]",
);
const RATE_LIMIT_ERROR = errorPayload(
  "Error 429, Message: Resource has been exhausted (e.g. check quota)., Status: RESOURCE_EXHAUSTED, Details: [map[@type:type.googleapis.com/google.rpc.ErrorInfo domain:cloudcode-pa.googleapis.com reason:RATE_LIMIT_EXCEEDED] map[@type:type.googleapis.com/google.rpc.RetryInfo retryDelay:42s]]",
);
const RETIRED_QUOTA_ERROR = errorPayload(
  "Error 429, Message: Quota exhausted for test model., Status: RESOURCE_EXHAUSTED, Details: [map[@type:type.googleapis.com/google.rpc.ErrorInfo domain:googleapis.com metadata:map[quotaResetDelay:3600s quotaResetTimeStamp:2026-11-09T01:05:00Z] reason:QUOTA_EXHAUSTED]]",
);
const INVALID_ARGUMENT_ERROR = errorPayload(
  "Error 400, Message: Request contains an invalid argument., Status: INVALID_ARGUMENT, Details: []",
);
// The harness renders a gateway failure with its HTTP status line in place of a gRPC status.
const BAD_GATEWAY_ERROR = Buffer.concat([
  errorPayload(
    "Error 502, Message: Bad Gateway: Failed to connect to backend API, Status: 502 Bad Gateway, Details: []",
  ),
  Buffer.from("\nThe model is currently unreachable."),
]);
// Vertex Claude rejects a resumed history whose saved thinking block lost its signature.
const MISSING_SIGNATURE_ERROR = errorPayload(
  'Error 400, Message: {"type":"error","error":{"type":"invalid_request_error","message":"messages.1.content.0.thinking.signature: Field required"},"request_id":"req_vrtx_test"}, Status: INVALID_ARGUMENT, Details: []',
);
const INVALID_SIGNATURE_ERROR = errorPayload(
  'Error 400, Message: {"type":"error","error":{"type":"invalid_request_error","message":"messages.3.content.0: Invalid `signature` in `thinking` block"}}, Status: INVALID_ARGUMENT, Details: []',
);
const NOT_FOUND_ERROR = errorPayload(
  "Error 404, Message: Requested entity was not found., Status: NOT_FOUND, Details: []",
);
// Antigravity 1.5 with a Google account writes "STATUS (code NNN): message", then the HTTP body.
const STATUS_NOT_FOUND_ERROR = Buffer.concat([
  Buffer.from([0x12, 0x37]),
  Buffer.from(
    'NOT_FOUND (code 404): Requested entity was not found.\u001a\u0080\u0001HTTP 404 Not Found\n\n{"error":{"code":404,"message":"Requested entity was not found.","status":"NOT_FOUND"}}',
  ),
]);
// The model's reply quoting the agent's quota notice is an ordinary planner response.
const QUOTED_NOTICE = Buffer.from(
  "Usage Limit Reached\n\nYou have reached your current quota for this period. Your limit will reset in 1 hour.",
);
const reusable = (failure: OrchestrationV2ProviderFailure) =>
  ({ failure, threadDisposition: "reusable" }) as const;

const failureOf = <T extends object>(
  outcome: T | "completed" | "empty" | "activity" | undefined,
): T | undefined => (typeof outcome === "object" ? outcome : undefined);

describe("watchAntigravityPromptOutcome", () => {
  const openTrajectory = Effect.fn("openTrajectory")(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const profileDirectory = yield* fs.makeTempDirectoryScoped();
    const sessionId = "e6aba774-5472-4277-b6ee-27b2e05570a7";
    const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
    yield* fs.makeDirectory(conversations, { recursive: true });
    const file = path.join(conversations, `${sessionId}.db`);
    const append = (index: number, type: number, payload = Buffer.from("fixture")) => {
      const db = new NodeSqlite.DatabaseSync(file);
      try {
        db.exec(
          "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)",
        );
        db.prepare("INSERT INTO steps VALUES (?, ?, ?)").run(index, type, payload);
      } finally {
        db.close();
      }
    };
    const watch = watchAntigravityPromptOutcome(profileDirectory, sessionId).pipe(
      Effect.map(
        (check) => () => check({ stopReason: "end_turn" }, { inspectEmptyCompletion: true }),
      ),
    );
    return { append, file, watch };
  });

  it.effect("requires a readable original SQLite identity to prove an empty turn", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const trajectory = yield* openTrajectory();
      const missing = yield* trajectory.watch;
      assert.isUndefined(yield* missing());
      trajectory.append(0, USER_INPUT);
      assert.isUndefined(yield* missing());

      const original = yield* trajectory.watch;
      assert.equal(yield* original(), "empty");
      yield* fs.rename(trajectory.file, `${trajectory.file}.original`);
      trajectory.append(1, PLANNER_RESPONSE);
      assert.isUndefined(yield* original());

      yield* fs.writeFileString(trajectory.file, "not a database");
      const corrupt = yield* trajectory.watch;
      yield* fs.rename(trajectory.file, `${trajectory.file}.corrupt`);
      trajectory.append(1, PLANNER_RESPONSE);
      assert.isUndefined(yield* corrupt());
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    { name: "planner response", type: PLANNER_RESPONSE, payload: Buffer.from("Late reply") },
    { name: "tool", type: TOOL, payload: Buffer.from("Late tool") },
    { name: "user input", type: USER_INPUT, payload: Buffer.from("New prompt") },
    {
      name: "quota exhaustion",
      type: ERROR_MESSAGE,
      payload: QUOTA_ERROR,
      failureClass: "usage_limit",
    },
    {
      name: "invalid signature",
      type: ERROR_MESSAGE,
      payload: INVALID_SIGNATURE_ERROR,
      failureClass: "provider_error",
    },
    {
      name: "new authentication error",
      type: ERROR_MESSAGE,
      payload: errorPayload("UNAUTHENTICATED (code 401): token expired"),
      failureClass: "provider_error",
    },
  ])("reports a late $name against the same baseline", ({ type, payload, failureClass }) =>
    Effect.gen(function* () {
      const trajectory = yield* openTrajectory();
      trajectory.append(0, USER_INPUT);
      const check = yield* trajectory.watch;
      assert.equal(yield* check(), "empty");
      assert.equal(yield* check(), "empty");
      trajectory.append(1, type, payload);
      const outcome = yield* check();
      if (failureClass === undefined) {
        assert.equal(outcome, "activity");
      } else {
        const failure = failureOf(outcome);
        assert.equal(failure?.failure.class, failureClass);
        assert.equal(failure?.errorStepIndex, 1);
        assert.equal(
          failure?.threadDisposition,
          payload === INVALID_SIGNATURE_ERROR ? "broken" : "reusable",
        );
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("fails only turns whose own steps end in an upstream error", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profileDirectory = yield* fs.makeTempDirectoryScoped();
      const sessionId = "e6aba774-5472-4277-b6ee-27b2e05570a7";
      const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
      yield* fs.makeDirectory(conversations, { recursive: true });
      let nextIndex = 0;
      const appendSteps = (steps: ReadonlyArray<readonly [number, Uint8Array]>) => {
        const database = new NodeSqlite.DatabaseSync(path.join(conversations, `${sessionId}.db`));
        try {
          database.exec(
            "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)",
          );
          const insert = database.prepare("INSERT INTO steps VALUES (?, ?, ?)");
          for (const [type, payload] of steps) insert.run(nextIndex++, type, payload);
        } finally {
          database.close();
        }
      };
      const turn = (
        steps: ReadonlyArray<readonly [number, Uint8Array]>,
        result: EffectAcpSchema.PromptResponse = { stopReason: "end_turn" },
        options?: Parameters<Effect.Success<ReturnType<typeof watchAntigravityPromptOutcome>>>[1],
      ) =>
        Effect.gen(function* () {
          const check = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
          appendSteps(steps);
          return yield* check(result, options);
        });
      const input = Buffer.from("Run the fixture.");
      const reply = Buffer.from("FIXTURE_OK");

      // The first prompt creates the session log.
      assert.isUndefined(
        yield* turn([
          [USER_INPUT, input],
          [PLANNER_RESPONSE, reply],
        ]),
      );
      const inspect = { inspectEmptyCompletion: true };
      assert.equal(yield* turn([], undefined, inspect), "empty");
      assert.equal(
        yield* turn(
          [
            [USER_INPUT, input],
            [ERROR_MESSAGE, errorPayload("UNAUTHENTICATED (code 401): token expired")],
          ],
          undefined,
          inspect,
        ),
        "empty",
      );
      assert.equal(
        yield* turn(
          [
            [PLANNER_RESPONSE, reply],
            [ERROR_MESSAGE, errorPayload("UNAUTHENTICATED (code 401): token expired")],
          ],
          undefined,
          inspect,
        ),
        "activity",
      );
      assert.equal(yield* turn([[TOOL, reply]], undefined, inspect), "activity");
      assert.deepEqual(
        yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, QUOTA_ERROR],
        ]),
        reusable({
          class: "usage_limit",
          message: "You have reached your Antigravity quota for this period.",
          code: "RESOURCE_EXHAUSTED",
          retryable: true,
          resetAt: "1970-01-01T01:00:00.000Z",
        }),
      );
      // The earlier error step is outside this turn.
      assert.isUndefined(
        yield* turn(
          [
            [USER_INPUT, input],
            [PLANNER_RESPONSE, QUOTED_NOTICE],
          ],
          {
            stopReason: "end_turn",
            usage: { inputTokens: 42, outputTokens: 3, totalTokens: 54 },
          },
        ),
      );
      assert.deepEqual(
        yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, RATE_LIMIT_ERROR],
        ]),
        reusable({
          class: "usage_limit",
          message: "Resource has been exhausted (e.g. check quota).",
          code: "RESOURCE_EXHAUSTED",
          retryable: true,
          resetAt: "1970-01-01T00:00:42.000Z",
        }),
      );
      assert.deepEqual(
        yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, INVALID_ARGUMENT_ERROR],
        ]),
        reusable({
          class: "provider_error",
          message: "Request contains an invalid argument.",
          code: "INVALID_ARGUMENT",
          retryable: false,
        }),
      );
      assert.deepInclude(
        failureOf(
          yield* turn([
            [USER_INPUT, input],
            [ERROR_MESSAGE, BAD_GATEWAY_ERROR],
          ]),
        )?.failure,
        {
          class: "provider_error",
          message: "Bad Gateway: Failed to connect to backend API",
          retryable: true,
        },
      );
      // A prompt the watchdog retired keeps an absolute reset time but drops a relative one.
      assert.deepEqual(
        failureOf(
          yield* turn(
            [
              [USER_INPUT, input],
              [ERROR_MESSAGE, RATE_LIMIT_ERROR],
            ],
            undefined,
            { retired: true },
          ),
        )?.failure.resetAt,
        undefined,
      );
      assert.equal(
        failureOf(
          yield* turn(
            [
              [USER_INPUT, input],
              [ERROR_MESSAGE, RETIRED_QUOTA_ERROR],
            ],
            undefined,
            { retired: true },
          ),
        )?.failure.resetAt,
        "2026-11-09T01:05:00.000Z",
      );
      // A 404 after the turn already reached the model is a transient edge error, not a bad model.
      for (const error of [NOT_FOUND_ERROR, STATUS_NOT_FOUND_ERROR]) {
        assert.deepEqual(
          yield* turn([
            [USER_INPUT, input],
            [PLANNER_RESPONSE, reply],
            [TOOL, reply],
            [ERROR_MESSAGE, error],
          ]),
          {
            ...reusable({
              class: "provider_error",
              message: "Requested entity was not found.",
              code: "NOT_FOUND",
              retryable: true,
            }),
            resumeWith: "continue",
          },
        );
      }
      // A 404 before the model answered is an unknown or unentitled model.
      assert.equal(
        failureOf(
          yield* turn([
            [USER_INPUT, input],
            [ERROR_MESSAGE, STATUS_NOT_FOUND_ERROR],
          ]),
        )?.failure.retryable,
        false,
      );
      // A saved thinking block without a valid signature fails every later prompt.
      for (const error of [MISSING_SIGNATURE_ERROR, INVALID_SIGNATURE_ERROR]) {
        const outcome = failureOf(
          yield* turn([
            [USER_INPUT, input],
            [ERROR_MESSAGE, error],
          ]),
        );
        assert.equal(outcome?.failure.code, "INVALID_THINKING_SIGNATURE");
        assert.equal(outcome?.threadDisposition, "broken");
      }
      // A completed tool keeps its usage, and the turn still fails.
      assert.equal(
        failureOf(
          yield* turn(
            [
              [USER_INPUT, input],
              [PLANNER_RESPONSE, reply],
              [TOOL, reply],
              [ERROR_MESSAGE, QUOTA_ERROR],
            ],
            {
              stopReason: "end_turn",
              usage: { inputTokens: 40, outputTokens: 5, totalTokens: 45 },
            },
          ),
        )?.failure.class,
        "usage_limit",
      );
      assert.isUndefined(
        yield* turn([
          [USER_INPUT, input],
          [PLANNER_RESPONSE, reply],
        ]),
      );
      // The agent maps the SDK's QUOTA_EXHAUSTED stop reason to `refusal`.
      assert.deepEqual(
        yield* turn([], { stopReason: "refusal" }),
        reusable({
          class: "usage_limit",
          message: "You have reached your Antigravity quota for this period.",
          code: "QUOTA_EXHAUSTED",
          retryable: true,
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reads only this session's own unlinked log, and keeps a typed refusal", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profileDirectory = yield* fs.makeTempDirectoryScoped();
      const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
      yield* fs.makeDirectory(conversations, { recursive: true });
      const own = "e6aba774-5472-4277-b6ee-27b2e05570a7";
      const peer = "0d9c2b4e-1111-4222-8333-944455556666";
      const append = (sessionId: string, type: number, payload: Uint8Array) => {
        const database = new NodeSqlite.DatabaseSync(path.join(conversations, `${sessionId}.db`));
        try {
          database.exec(
            "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)",
          );
          database
            .prepare("INSERT INTO steps (step_type, step_payload) VALUES (?, ?)")
            .run(type, payload);
        } finally {
          database.close();
        }
      };

      // own.db links to a peer session; the peer's new error step is not this turn's.
      if (symlinksSupported) {
        append(peer, USER_INPUT, Buffer.from("peer"));
        yield* fs.symlink(
          path.join(conversations, `${peer}.db`),
          path.join(conversations, `${own}.db`),
        );
        const linked = yield* watchAntigravityPromptOutcome(profileDirectory, own);
        append(peer, ERROR_MESSAGE, QUOTA_ERROR);
        assert.isUndefined(yield* linked({ stopReason: "end_turn" }));
        assert.equal(
          failureOf(yield* linked({ stopReason: "refusal" }))?.failure.class,
          "usage_limit",
        );
        yield* fs.remove(path.join(conversations, `${own}.db`));
      }

      // An unreadable log gives no evidence, but the agent's typed refusal still fails the turn.
      yield* fs.writeFileString(path.join(conversations, `${own}.db`), "not a database");
      const corrupt = yield* watchAntigravityPromptOutcome(profileDirectory, own);
      assert.isUndefined(yield* corrupt({ stopReason: "end_turn" }));
      assert.deepEqual(
        yield* corrupt({ stopReason: "refusal" }),
        reusable({
          class: "usage_limit",
          message: "You have reached your Antigravity quota for this period.",
          code: "QUOTA_EXHAUSTED",
          retryable: true,
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "marks a retired prompt completed only for a final DONE planner response without tool calls",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profileDirectory = yield* fs.makeTempDirectoryScoped();
        const sessionId = "b8c4a0d2-3d17-42b0-9a14-0e7d6c5b4a32";
        const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
        yield* fs.makeDirectory(conversations, { recursive: true });
        const varint = (value: number) => {
          const bytes: number[] = [];
          let remaining = value;
          do {
            let byte = remaining & 0x7f;
            remaining >>>= 7;
            if (remaining > 0) byte |= 0x80;
            bytes.push(byte);
          } while (remaining > 0);
          return Buffer.from(bytes);
        };
        const protoField = (field: number, body: Uint8Array) =>
          Buffer.concat([varint((field << 3) | 2), varint(body.length), body]);
        const finalPlannerPayload = protoField(20, protoField(1, Buffer.from("All done.")));
        const toolCallPlannerPayload = protoField(
          20,
          Buffer.concat([
            protoField(1, Buffer.from("Running command.")),
            protoField(7, protoField(1, Buffer.from("call_1"))),
          ]),
        );
        let nextIndex = 0;
        const runRetired = (steps: ReadonlyArray<readonly [number, number, number, Uint8Array]>) =>
          Effect.gen(function* () {
            const check = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
            const database = new NodeSqlite.DatabaseSync(
              path.join(conversations, `${sessionId}.db`),
            );
            try {
              database.exec(
                "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
              );
              const insert = database.prepare("INSERT INTO steps VALUES (?, ?, ?, ?, ?)");
              for (const [type, status, format, payload] of steps) {
                insert.run(nextIndex++, type, status, format, payload);
              }
            } finally {
              database.close();
            }
            return yield* check({ stopReason: "end_turn" }, { retired: true });
          });

        assert.equal(
          yield* runRetired([
            [USER_INPUT, 3, 0, Buffer.from("Continue")],
            [PLANNER_RESPONSE, 3, 0, finalPlannerPayload],
          ]),
          "completed",
        );
        assert.isUndefined(
          yield* runRetired([
            [USER_INPUT, 3, 0, Buffer.from("Run command")],
            [PLANNER_RESPONSE, 3, 0, toolCallPlannerPayload],
          ]),
          "a DONE planner response that issued tool calls has not finished the turn",
        );
        assert.isUndefined(
          yield* runRetired([
            [USER_INPUT, 3, 0, Buffer.from("Still thinking")],
            [PLANNER_RESPONSE, 2, 0, finalPlannerPayload],
          ]),
        );

        // P1 #2: missing `step_format` column cannot prove protobuf encoding or zero tool calls; fail closed.
        const noFormatSessionId = "c9d5b1e3-4e28-43c1-8b25-1f8e7d6c5b43";
        const noFormatDbPath = path.join(conversations, `${noFormatSessionId}.db`);
        const noFormatCheck = yield* watchAntigravityPromptOutcome(
          profileDirectory,
          noFormatSessionId,
        );
        const noFormatDb = new NodeSqlite.DatabaseSync(noFormatDbPath);
        try {
          noFormatDb.exec(
            "CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)",
          );
          const insert = noFormatDb.prepare("INSERT INTO steps VALUES (?, ?, ?, ?)");
          insert.run(0, USER_INPUT, 3, Buffer.from("Run command"));
          insert.run(1, PLANNER_RESPONSE, 3, toolCallPlannerPayload);
        } finally {
          noFormatDb.close();
        }
        assert.isUndefined(
          yield* noFormatCheck({ stopReason: "end_turn" }, { retired: true }),
          "missing step_format column must fail closed even when status is DONE",
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "reads external WAL databases without creating or mutating -wal/-shm in the source directory",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profileDirectory = yield* fs.makeTempDirectoryScoped();
        const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
        yield* fs.makeDirectory(conversations, { recursive: true });
        const varint = (value: number) => {
          const bytes: number[] = [];
          let remaining = value;
          do {
            let byte = remaining & 0x7f;
            remaining >>>= 7;
            if (remaining > 0) byte |= 0x80;
            bytes.push(byte);
          } while (remaining > 0);
          return Buffer.from(bytes);
        };
        const protoField = (field: number, body: Uint8Array) =>
          Buffer.concat([varint((field << 3) | 2), varint(body.length), body]);
        const finalPlannerPayload = protoField(20, protoField(1, Buffer.from("WAL reply.")));
        const sha256 = (filePath: string) =>
          NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(filePath)).digest("hex");

        // 1. Clean WAL DB (no -wal/-shm): read must not create -wal or -shm.
        const cleanId = "11111111-1111-4111-8111-111111111111";
        const cleanDbPath = path.join(conversations, `${cleanId}.db`);
        const cleanDb = new NodeSqlite.DatabaseSync(cleanDbPath);
        try {
          cleanDb.exec(
            "PRAGMA journal_mode = WAL; CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
          );
          cleanDb
            .prepare("INSERT INTO steps VALUES (?, ?, ?, ?, ?)")
            .run(0, USER_INPUT, 3, 0, Buffer.from("Initial"));
        } finally {
          cleanDb.close();
        }
        assert.isFalse(NodeFS.existsSync(`${cleanDbPath}-wal`));
        assert.isFalse(NodeFS.existsSync(`${cleanDbPath}-shm`));
        const cleanCheck = yield* watchAntigravityPromptOutcome(profileDirectory, cleanId);
        assert.isUndefined(yield* cleanCheck({ stopReason: "end_turn" }, { retired: true }));
        assert.isFalse(
          NodeFS.existsSync(`${cleanDbPath}-wal`),
          "reading a clean WAL DB must not create -wal",
        );
        assert.isFalse(
          NodeFS.existsSync(`${cleanDbPath}-shm`),
          "reading a clean WAL DB must not create -shm",
        );

        // 2. Active WAL + -shm: source -shm SHA-256 must stay untouched while reading latest WAL frame.
        const activeId = "22222222-2222-4222-8222-222222222222";
        const activeDbPath = path.join(conversations, `${activeId}.db`);
        const activeWriter = new NodeSqlite.DatabaseSync(activeDbPath);
        const activeReaderHold = new NodeSqlite.DatabaseSync(activeDbPath);
        try {
          activeWriter.exec(
            "PRAGMA journal_mode = WAL; CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
          );
          activeWriter
            .prepare("INSERT INTO steps VALUES (?, ?, ?, ?, ?)")
            .run(0, USER_INPUT, 3, 0, Buffer.from("Prompt 1"));
          const activeCheck = yield* watchAntigravityPromptOutcome(profileDirectory, activeId);
          activeWriter
            .prepare("INSERT INTO steps VALUES (?, ?, ?, ?, ?)")
            .run(1, PLANNER_RESPONSE, 3, 0, finalPlannerPayload);
          assert.isTrue(NodeFS.existsSync(`${activeDbPath}-wal`));
          assert.isAbove(NodeFS.statSync(`${activeDbPath}-wal`).size, 0);
          assert.isTrue(NodeFS.existsSync(`${activeDbPath}-shm`));
          const shmBefore = sha256(`${activeDbPath}-shm`);
          const walBefore = sha256(`${activeDbPath}-wal`);
          assert.equal(
            yield* activeCheck({ stopReason: "end_turn" }, { retired: true }),
            "completed",
          );
          assert.equal(
            sha256(`${activeDbPath}-shm`),
            shmBefore,
            "reading an active WAL DB must not modify the source -shm",
          );
          assert.equal(
            sha256(`${activeDbPath}-wal`),
            walBefore,
            "reading an active WAL DB must not modify the source -wal",
          );

          // 3. Orphan non-empty -wal without -shm: read must see WAL step and must not create -shm.
          const orphanId = "33333333-3333-4333-8333-333333333333";
          const orphanDbPath = path.join(conversations, `${orphanId}.db`);
          NodeFS.copyFileSync(activeDbPath, orphanDbPath);
          NodeFS.copyFileSync(`${activeDbPath}-wal`, `${orphanDbPath}-wal`);
          assert.isFalse(NodeFS.existsSync(`${orphanDbPath}-shm`));
          const orphanCheck = yield* watchAntigravityPromptOutcome(profileDirectory, orphanId);
          // Starting index is 1, so insert no new step; verify baseline read works without creating -shm.
          assert.isUndefined(yield* orphanCheck({ stopReason: "end_turn" }, { retired: true }));
          assert.isFalse(
            NodeFS.existsSync(`${orphanDbPath}-shm`),
            "reading an orphan WAL DB must not create -shm in source directory",
          );
        } finally {
          activeReaderHold.close();
          activeWriter.close();
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "fails closed when an active rollback -journal holds uncommitted cache-spilled pages",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profileDirectory = yield* fs.makeTempDirectoryScoped();
        const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
        yield* fs.makeDirectory(conversations, { recursive: true });
        const varint = (value: number) => {
          const bytes: number[] = [];
          let remaining = value;
          do {
            let byte = remaining & 0x7f;
            remaining >>>= 7;
            if (remaining > 0) byte |= 0x80;
            bytes.push(byte);
          } while (remaining > 0);
          return Buffer.from(bytes);
        };
        const protoField = (field: number, body: Uint8Array) =>
          Buffer.concat([varint((field << 3) | 2), varint(body.length), body]);
        const finalPlannerPayload = protoField(20, protoField(1, Buffer.from("Spilled reply.")));

        const sessionId = "44444444-4444-4444-8444-444444444444";
        const dbPath = path.join(conversations, `${sessionId}.db`);
        const writer = new NodeSqlite.DatabaseSync(dbPath);
        try {
          writer.exec(
            "PRAGMA page_size = 1024; PRAGMA journal_mode = DELETE; PRAGMA cache_size = 4; PRAGMA cache_spill = ON;",
          );
          writer.exec(
            "CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
          );
          const check = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);

          // Begin an uncommitted exclusive transaction and spill dirty pages to the main DB file.
          writer.exec("BEGIN EXCLUSIVE");
          const insert = writer.prepare("INSERT INTO steps VALUES (?, ?, ?, ?, ?)");
          const filler = Buffer.alloc(900, 0x61);
          for (let index = 0; index < 201; index += 1) {
            insert.run(index, USER_INPUT, 3, 0, filler);
          }
          insert.run(201, PLANNER_RESPONSE, 3, 0, finalPlannerPayload);

          assert.isTrue(
            NodeFS.existsSync(`${dbPath}-journal`),
            "uncommitted cache spill must create a rollback -journal",
          );
          assert.isAbove(NodeFS.statSync(`${dbPath}-journal`).size, 0);
          const entriesBeforeProbe = NodeFS.readdirSync(conversations).toSorted();

          // Must fail closed instead of treating uncommitted spilled DONE planner as completed.
          assert.isUndefined(
            yield* check({ stopReason: "end_turn" }, { retired: true }),
            "active rollback -journal must prevent reading uncommitted spilled pages as completed",
          );
          assert.deepEqual(
            NodeFS.readdirSync(conversations).toSorted(),
            entriesBeforeProbe,
            "probing under active -journal must not create any sidecar files",
          );

          // Roll back and confirm the database truly has 0 steps.
          writer.exec("ROLLBACK");
          const countAfterRollback = writer.prepare("SELECT count(*) AS count FROM steps").get();
          assert.equal(countAfterRollback?.count, 0);

          // Now commit a real final planner step and verify the probe observes completion.
          writer.exec("BEGIN EXCLUSIVE");
          insert.run(0, USER_INPUT, 3, 0, Buffer.from("Committed prompt"));
          insert.run(1, PLANNER_RESPONSE, 3, 0, finalPlannerPayload);
          writer.exec("COMMIT");
          assert.equal(yield* check({ stopReason: "end_turn" }, { retired: true }), "completed");
        } finally {
          writer.close();
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "rejects a torn WAL snapshot when an external wal_checkpoint(TRUNCATE) runs between copying db and db-wal",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profileDirectory = yield* fs.makeTempDirectoryScoped();
        const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
        yield* fs.makeDirectory(conversations, { recursive: true });
        const varint = (value: number) => {
          const bytes: number[] = [];
          let remaining = value;
          do {
            let byte = remaining & 0x7f;
            remaining >>>= 7;
            if (remaining > 0) byte |= 0x80;
            bytes.push(byte);
          } while (remaining > 0);
          return Buffer.from(bytes);
        };
        const protoField = (field: number, body: Uint8Array) =>
          Buffer.concat([varint((field << 3) | 2), varint(body.length), body]);
        const finalPlannerPayload = protoField(
          20,
          protoField(1, Buffer.from("Intermediate done.")),
        );
        const toolCallPlannerPayload = protoField(
          20,
          Buffer.concat([
            protoField(1, Buffer.from("Running tool.")),
            protoField(7, protoField(1, Buffer.from("call_1"))),
          ]),
        );

        const sessionId = "55555555-5555-4555-8555-555555555555";
        const dbPath = path.join(conversations, `${sessionId}.db`);
        const writer = new NodeSqlite.DatabaseSync(dbPath);
        const checkpointer = new NodeSqlite.DatabaseSync(dbPath);
        const tempDirsBefore = new Set(
          NodeFS.readdirSync(NodeOS.tmpdir()).filter((name) =>
            name.startsWith("t3-agy-sqlite-ro-"),
          ),
        );
        try {
          writer.exec(
            "PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
          );
          const insert = writer.prepare("INSERT INTO steps VALUES (?, ?, ?, ?, ?)");
          insert.run(0, USER_INPUT, 3, 0, Buffer.from("Start"));
          writer.exec("PRAGMA wal_checkpoint(TRUNCATE)");

          let checkpointed = false;
          const check = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId, {
            onAfterMainCopy: () => {
              if (!checkpointed) {
                checkpointed = true;
                // Simulate external agy flushing idx=2 into main DB and truncating -wal mid-copy.
                checkpointer.exec("PRAGMA wal_checkpoint(TRUNCATE)");
              }
            },
          });

          // idx=1 (tool-free DONE) flushed to main DB; idx=2 (tool-calling planner) lives only in -wal.
          insert.run(1, PLANNER_RESPONSE, 3, 0, finalPlannerPayload);
          writer.exec("PRAGMA wal_checkpoint(TRUNCATE)");
          insert.run(2, PLANNER_RESPONSE, 3, 0, toolCallPlannerPayload);
          assert.isAbove(NodeFS.statSync(`${dbPath}-wal`).size, 0);

          const outcome = yield* check({ stopReason: "end_turn" }, { retired: true });
          assert.isTrue(checkpointed, "hook must fire between main DB copy and WAL copy");
          assert.isUndefined(
            outcome,
            "torn WAL snapshot after mid-copy checkpoint must never be mistaken for completed",
          );
        } finally {
          checkpointer.close();
          writer.close();
        }
        const leakedTempDirs = NodeFS.readdirSync(NodeOS.tmpdir()).filter(
          (name) => name.startsWith("t3-agy-sqlite-ro-") && !tempDirsBefore.has(name),
        );
        assert.deepEqual(leakedTempDirs, [], "no temporary WAL snapshot directory may leak");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  // regression: Round 4 P2 #3 a corrupted orphan WAL (flipped header checksum or flipped frame data)
  // must fail closed (undefined) instead of letting SQLite silently ignore the WAL and read stale
  // main-DB idx=1 DONE as completed.
  it.effect(
    "fails closed when a non-empty orphan WAL has a corrupted header checksum or corrupted frame data",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profileDirectory = yield* fs.makeTempDirectoryScoped();
        const stagingDir = yield* fs.makeTempDirectoryScoped();
        const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
        yield* fs.makeDirectory(conversations, { recursive: true });

        const varint = (value: number) => {
          const bytes: number[] = [];
          let remaining = value;
          do {
            let byte = remaining & 0x7f;
            remaining >>>= 7;
            if (remaining > 0) byte |= 0x80;
            bytes.push(byte);
          } while (remaining > 0);
          return Buffer.from(bytes);
        };
        const protoField = (field: number, body: Uint8Array) =>
          Buffer.concat([varint((field << 3) | 2), varint(body.length), body]);
        const finalPlannerPayload = protoField(
          20,
          protoField(1, Buffer.from("Intermediate done.")),
        );
        const toolCallPlannerPayload = protoField(
          20,
          Buffer.concat([
            protoField(1, Buffer.from("Running tool.")),
            protoField(7, protoField(1, Buffer.from("call_1"))),
          ]),
        );
        const sha256 = (filePath: string) =>
          NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(filePath)).digest("hex");

        const sessionId = "66666666-6666-4666-8666-666666666666";
        const stageDb = path.join(stagingDir, `${sessionId}.db`);
        const stageWal = `${stageDb}-wal`;
        const writer = new NodeSqlite.DatabaseSync(stageDb);
        let mainBytes: Buffer;
        let validWalBytes: Buffer;
        try {
          writer.exec(
            "PRAGMA page_size = 1024; PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
          );
          const insert = writer.prepare("INSERT INTO steps VALUES (?, ?, ?, ?, ?)");
          insert.run(0, USER_INPUT, 3, 0, Buffer.from("Start"));
          insert.run(1, PLANNER_RESPONSE, 3, 0, finalPlannerPayload);
          writer.exec("PRAGMA wal_checkpoint(TRUNCATE)");
          // Commit idx=2 (tool-calling planner) into WAL only, keeping idx=1 DONE in main DB.
          insert.run(2, PLANNER_RESPONSE, 3, 0, toolCallPlannerPayload);
          mainBytes = NodeFS.readFileSync(stageDb);
          validWalBytes = NodeFS.readFileSync(stageWal);
        } finally {
          writer.close();
        }
        assert.isAbove(validWalBytes.byteLength, 64);

        const targetDb = path.join(conversations, `${sessionId}.db`);
        const targetWal = `${targetDb}-wal`;
        // Seed only idx=0 in a baseline snapshot to initialize watcher baseline=0, then place
        // orphan main (idx=1 DONE) + orphan WAL (idx=2 with tool call) without -shm.
        const initDb = new NodeSqlite.DatabaseSync(targetDb);
        try {
          initDb.exec(
            "PRAGMA page_size = 1024; CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
          );
          initDb
            .prepare("INSERT INTO steps VALUES (?, ?, ?, ?, ?)")
            .run(0, USER_INPUT, 3, 0, Buffer.from("Start"));
        } finally {
          initDb.close();
        }
        const check = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);

        const tempDirsBefore = new Set(
          NodeFS.readdirSync(NodeOS.tmpdir()).filter((name) =>
            name.startsWith("t3-agy-sqlite-ro-"),
          ),
        );

        const assertOrphanWalRejected = (label: string, walData: Buffer) =>
          Effect.gen(function* () {
            NodeFS.writeFileSync(targetDb, mainBytes);
            NodeFS.writeFileSync(targetWal, walData);
            const dbHashBefore = sha256(targetDb);
            const walHashBefore = sha256(targetWal);
            const outcome = yield* check({ stopReason: "end_turn" }, { retired: true });
            assert.isUndefined(outcome, label);
            assert.equal(sha256(targetDb), dbHashBefore, `${label}: source db must be untouched`);
            assert.equal(
              sha256(targetWal),
              walHashBefore,
              `${label}: source wal must be untouched`,
            );
            assert.isFalse(
              NodeFS.existsSync(`${targetDb}-shm`),
              `${label}: must not create -shm in source dir`,
            );
          });

        // 1. Intact orphan WAL containing idx=2 tool call -> undefined.
        yield* assertOrphanWalRejected("intact orphan WAL with tool-calling idx=2", validWalBytes);

        // 2. Corrupted WAL header checksum (flip byte 24) -> must fail closed, never read stale idx=1 DONE.
        const badHeaderWal = Buffer.from(validWalBytes);
        badHeaderWal[24] = badHeaderWal[24]! ^ 0xff;
        yield* assertOrphanWalRejected("corrupted WAL header checksum (byte 24)", badHeaderWal);

        // 3. Corrupted WAL frame data (flip byte 60) -> must fail closed, never read stale idx=1 DONE.
        const badFrameWal = Buffer.from(validWalBytes);
        badFrameWal[60] = badFrameWal[60]! ^ 0xff;
        yield* assertOrphanWalRejected("corrupted WAL frame data (byte 60)", badFrameWal);

        // 4. Round 5 P2 #3: corrupted frame 0 salt1 (byte 40) or salt2 (byte 44) -> fail closed.
        const badSalt1Wal = Buffer.from(validWalBytes);
        badSalt1Wal[40] = badSalt1Wal[40]! ^ 0xff;
        yield* assertOrphanWalRejected("corrupted WAL frame 0 salt1 (byte 40)", badSalt1Wal);

        const badSalt2Wal = Buffer.from(validWalBytes);
        badSalt2Wal[44] = badSalt2Wal[44]! ^ 0xff;
        yield* assertOrphanWalRejected("corrupted WAL frame 0 salt2 (byte 44)", badSalt2Wal);

        // 5. Round 5 P2 #3: 3+ frame WAL with middle frame salt corrupted ([true, false, true]) -> fail closed.
        const multiStageDir = yield* fs.makeTempDirectoryScoped();
        const multiStageDb = path.join(multiStageDir, `${sessionId}.db`);
        const multiWriter = new NodeSqlite.DatabaseSync(multiStageDb);
        let multiMainBytes: Buffer;
        let multiWalBytes: Buffer;
        try {
          multiWriter.exec(
            "PRAGMA page_size = 1024; PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
          );
          const insert = multiWriter.prepare("INSERT INTO steps VALUES (?, ?, ?, ?, ?)");
          insert.run(0, USER_INPUT, 3, 0, Buffer.from("Start"));
          insert.run(1, PLANNER_RESPONSE, 3, 0, finalPlannerPayload);
          multiWriter.exec("PRAGMA wal_checkpoint(TRUNCATE)");
          // Write 3 separate commits into the WAL (at least 3 frames, 1048 bytes per frame).
          insert.run(2, USER_INPUT, 3, 0, Buffer.from("Middle 1"));
          insert.run(3, USER_INPUT, 3, 0, Buffer.from("Middle 2"));
          insert.run(4, PLANNER_RESPONSE, 3, 0, toolCallPlannerPayload);
          multiMainBytes = NodeFS.readFileSync(multiStageDb);
          multiWalBytes = NodeFS.readFileSync(`${multiStageDb}-wal`);
        } finally {
          multiWriter.close();
        }
        const frameSize = 24 + 1024;
        const frameCount = (multiWalBytes.byteLength - 32) / frameSize;
        assert.isAtLeast(frameCount, 3);
        const middleFrameOffset = 32 + frameSize;
        // Corrupt both salt1 and salt2 of frame 1 so frame match pattern is [true, false, true...].
        const badMiddleSaltWal = Buffer.from(multiWalBytes);
        badMiddleSaltWal[middleFrameOffset + 8] = badMiddleSaltWal[middleFrameOffset + 8]! ^ 0xff;
        badMiddleSaltWal[middleFrameOffset + 12] = badMiddleSaltWal[middleFrameOffset + 12]! ^ 0xff;
        NodeFS.writeFileSync(targetDb, multiMainBytes);
        NodeFS.writeFileSync(targetWal, badMiddleSaltWal);
        const multiDbHashBefore = sha256(targetDb);
        const multiWalHashBefore = sha256(targetWal);
        assert.isUndefined(
          yield* check({ stopReason: "end_turn" }, { retired: true }),
          "middle frame salt corruption ([true, false, true]) must fail closed",
        );
        assert.equal(sha256(targetDb), multiDbHashBefore);
        assert.equal(sha256(targetWal), multiWalHashBefore);
        assert.isFalse(NodeFS.existsSync(`${targetDb}-shm`));

        // 6. Control: legitimate PRAGMA wal_checkpoint(RESTART) leaving old-generation tail frames
        // behind a valid current-generation DONE commit must still complete cleanly.
        const restartStageDir = yield* fs.makeTempDirectoryScoped();
        const restartStageDb = path.join(restartStageDir, `${sessionId}.db`);
        const restartWriter = new NodeSqlite.DatabaseSync(restartStageDb);
        let restartMainBytes: Buffer;
        let restartWalBytes: Buffer;
        try {
          restartWriter.exec(
            "PRAGMA page_size = 1024; PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
          );
          const insert = restartWriter.prepare("INSERT INTO steps VALUES (?, ?, ?, ?, ?)");
          insert.run(0, USER_INPUT, 3, 0, Buffer.from("Start"));
          // Generate 3 frames in generation 0, then RESTART (does NOT truncate WAL) and write 1 DONE frame.
          insert.run(1, USER_INPUT, 3, 0, Buffer.from("Gen0 step A"));
          insert.run(2, USER_INPUT, 3, 0, Buffer.from("Gen0 step B"));
          insert.run(3, USER_INPUT, 3, 0, Buffer.from("Gen0 step C"));
          restartWriter.exec("PRAGMA wal_checkpoint(RESTART)");
          insert.run(4, PLANNER_RESPONSE, 3, 0, finalPlannerPayload);
          restartMainBytes = NodeFS.readFileSync(restartStageDb);
          restartWalBytes = NodeFS.readFileSync(`${restartStageDb}-wal`);
        } finally {
          restartWriter.close();
        }
        assert.isAtLeast((restartWalBytes.byteLength - 32) / frameSize, 2);
        NodeFS.writeFileSync(targetDb, restartMainBytes);
        NodeFS.writeFileSync(targetWal, restartWalBytes);
        const restartDbHashBefore = sha256(targetDb);
        const restartWalHashBefore = sha256(targetWal);
        assert.equal(
          yield* check({ stopReason: "end_turn" }, { retired: true }),
          "completed",
          "legitimate RESTART WAL with old-generation tail frames must still read completed",
        );
        assert.equal(sha256(targetDb), restartDbHashBefore);
        assert.equal(sha256(targetWal), restartWalHashBefore);
        assert.isFalse(NodeFS.existsSync(`${targetDb}-shm`));

        const leakedTempDirs = NodeFS.readdirSync(NodeOS.tmpdir()).filter(
          (name) => name.startsWith("t3-agy-sqlite-ro-") && !tempDirsBefore.has(name),
        );
        assert.deepEqual(leakedTempDirs, [], "no temporary WAL snapshot directory may leak");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  // regression: Round 9 P2 exposes exact SQLite row.idx on native step_type=17 failures so
  // repeated probes of the same error step can deduplicate cooldown writes while newer error
  // steps at higher idx still report.
  it.effect(
    "attaches exact errorStepIndex for native step_type=17 failures and omits it for typed-only refusal",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profileDirectory = yield* fs.makeTempDirectoryScoped();
        const sessionId = "9f78a5d6-6d0b-4f88-90b5-c6b310fe9901";
        const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
        yield* fs.makeDirectory(conversations, { recursive: true });
        const databasePath = path.join(conversations, `${sessionId}.db`);

        const check = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);

        // Typed-only refusal without a native error step carries no errorStepIndex.
        const refusalOutcome = failureOf(yield* check({ stopReason: "refusal" }));
        assert.equal(refusalOutcome?.failure.class, "usage_limit");
        assert.isUndefined(refusalOutcome?.errorStepIndex);

        // Native step_type=17 at idx=4 carries exact errorStepIndex=4, and a later step at idx=7
        // carries errorStepIndex=7 without breaking enumerable deepEqual shape.
        const db = new NodeSqlite.DatabaseSync(databasePath);
        try {
          db.exec(
            "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)",
          );
          db.prepare("INSERT INTO steps VALUES (?, ?, ?)").run(4, ERROR_MESSAGE, QUOTA_ERROR);
        } finally {
          db.close();
        }
        const firstOutcome = failureOf(yield* check({ stopReason: "end_turn" }, { retired: true }));
        assert.equal(firstOutcome?.failure.class, "usage_limit");
        assert.equal(firstOutcome?.errorStepIndex, 4);

        const db2 = new NodeSqlite.DatabaseSync(databasePath);
        try {
          db2.prepare("INSERT INTO steps VALUES (?, ?, ?)").run(7, ERROR_MESSAGE, RATE_LIMIT_ERROR);
        } finally {
          db2.close();
        }
        const secondOutcome = failureOf(
          yield* check({ stopReason: "end_turn" }, { retired: true }),
        );
        assert.equal(secondOutcome?.failure.class, "usage_limit");
        assert.equal(secondOutcome?.errorStepIndex, 7);
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
