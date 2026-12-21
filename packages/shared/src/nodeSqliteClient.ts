// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeUtil from "node:util";
import * as NodeWorkerThreads from "node:worker_threads";

import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import { identity } from "effect/Function";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Scheduler from "effect/Scheduler";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Context from "effect/Context";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as Client from "effect/sql/SqlClient";
import type { Borrower, Connection } from "effect/sql/SqlConnection";
import { SqlError, classifySqliteError } from "effect/sql/SqlError";
import * as Statement from "effect/sql/Statement";

import * as HostProcess from "./HostProcess.ts";
import { isNetworkPath } from "./path.ts";

const ATTR_DB_SYSTEM_NAME = "db.system.name";

export interface SqliteClientConfig {
  readonly filename: string;
  readonly readonly?: boolean | undefined;
  readonly spanAttributes?: Record<string, unknown> | undefined;
  /** Ignored for in-memory databases, which cannot share a second connection. */
  readonly readerWorker?: boolean | undefined;
  /** Runs the writer and WAL checkpoints off the event loop. Ignored for in-memory databases. */
  readonly writerWorker?: boolean | undefined;
  /** Starts the background checkpoint worker paused until `resumeCheckpoints` is called. */
  readonly checkpointPaused?: boolean | undefined;
  /** Opt in for databases whose maintenance is coordinated by this client. */
  readonly memoryMap?: boolean | undefined;
}

const MMAP_BYTES = 256 * 1024 * 1024;
const realpath = NodeUtil.promisify(NodeFS.realpath.native);
const execFile = NodeUtil.promisify(NodeChildProcess.execFile);
const localLinuxFilesystems = new Set([
  0xef53, 0x58465342, 0x9123683e, 0x2fc12fc1, 0x01021994, 0xf2f52010, 0x794c7630,
]); // ext2/3/4, XFS, Btrfs, ZFS, tmpfs, F2FS, OverlayFS

const canMapDatabase = async (
  filename: string,
  platform: NodeJS.Platform,
  systemRoot: string | undefined,
): Promise<boolean> => {
  if (
    filename === "" ||
    filename === ":memory:" ||
    filename.startsWith("file:") ||
    isNetworkPath(filename)
  ) {
    return false;
  }
  try {
    const target = await realpath(filename).catch(async (cause: unknown) => {
      if (!Predicate.hasProperty(cause, "code") || cause.code !== "ENOENT") throw cause;
      // A dangling symlink does not prove that the future file will live on the parent volume.
      const entry = await NodeFSP.lstat(filename).catch((cause: unknown) => {
        if (!Predicate.hasProperty(cause, "code") || cause.code !== "ENOENT") throw cause;
        return undefined;
      });
      if (entry !== undefined) throw cause;
      return realpath(NodePath.dirname(filename));
    });
    if (isNetworkPath(target)) return false;
    const options = { timeout: 1500, windowsHide: true, maxBuffer: 4096 };
    if (platform === "win32") {
      const drive = /^[a-z]:\\/i.exec(target)?.[0];
      if (drive === undefined) return false;
      const powershell = NodePath.join(
        systemRoot ?? "C:\\Windows",
        "System32",
        "WindowsPowerShell",
        "v1.0",
        "powershell.exe",
      );
      const { stdout } = await execFile(
        powershell,
        [
          "-NoLogo",
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `[int][System.IO.DriveInfo]::new('${drive}').DriveType`,
        ],
        options,
      );
      return stdout.trim() === "3"; // DriveType.Fixed; mapped network drives report Network.
    }
    if (platform === "linux") {
      return localLinuxFilesystems.has((await NodeFSP.statfs(target)).type >>> 0);
    }
    if (platform === "darwin" || platform === "freebsd") {
      const { stdout } = await execFile("/bin/df", ["-Pl", target], options);
      return stdout.trim().split("\n").length > 1;
    }
  } catch {
    // Mapping is optional, including when the filesystem cannot be identified.
  }
  return false;
};

// SqlClient masks transaction acquisition, so readOnly carries the caller's interruption policy.
const ReadOnly = Context.Reference<typeof Effect.interruptible | undefined>(
  "@t3tools/shared/nodeSqliteClient/ReadOnly",
  { defaultValue: () => undefined },
);

/** Wrap the whole transaction; existing write transactions retain the writer, and writes on the reader fail as readonly. */
export const readOnly = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.uninterruptibleMask((restore) =>
    restore(Effect.provideService(effect, ReadOnly, restore)),
  );

const ReadOnlyTransaction = Context.Reference<Client.TransactionConnection.Service | undefined>(
  "@t3tools/shared/nodeSqliteClient/ReadOnlyTransaction",
  { defaultValue: () => undefined },
);

export const isReadOnlyTransaction = (sql: Client.SqlClient, context: Context.Context<never>) => {
  const transaction = Context.getOrUndefined(context, sql.transactionService);
  return transaction !== undefined && transaction === Context.get(context, ReadOnlyTransaction);
};

/** Marks a read-only body even on writer fallback, but never promotes an enclosing writer. */
export const withReadOnlyTransaction = <A, E, R>(
  sql: Client.SqlClient,
  effect: Effect.Effect<A, E, R>,
) =>
  Effect.withFiber((fiber) => {
    const canMark =
      Context.getOrUndefined(fiber.context, sql.transactionService) === undefined ||
      isReadOnlyTransaction(sql, fiber.context);
    const body = canMark
      ? Effect.withFiber((fiber) =>
          Effect.provideService(
            effect,
            ReadOnlyTransaction,
            Context.getOrUndefined(fiber.context, sql.transactionService),
          ),
        )
      : effect;
    return readOnly(sql.withTransaction(body));
  });

const ExecuteReadBatch = Symbol("node:sqlite.executeReadBatch");
const WithoutMemoryMapping = Symbol("node:sqlite.withoutMemoryMapping");
const ResumeCheckpoints = Symbol("node:sqlite.resumeCheckpoints");

interface MappingClient extends Client.SqlClient {
  readonly [WithoutMemoryMapping]?: <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | SqlError, R>;
  readonly [ResumeCheckpoints]?: Effect.Effect<void>;
}

/** On Windows, run maintenance outside a transaction with all pooled mappings paused. */
export const withoutMemoryMapping = <A, E, R>(
  sql: Client.SqlClient,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | SqlError, R> =>
  (sql as MappingClient)[WithoutMemoryMapping]?.(effect) ?? effect;

/** Resumes background WAL checkpoints for a client started with `checkpointPaused`. */
export const resumeCheckpoints = (sql: Client.SqlClient): Effect.Effect<void> =>
  (sql as MappingClient)[ResumeCheckpoints] ?? Effect.void;

type BatchStatements = ReadonlyArray<Statement.Statement<object> | undefined>;
type BatchRows<Queries extends BatchStatements> = {
  readonly [K in keyof Queries]: ReadonlyArray<
    NonNullable<Queries[K]> extends Statement.Statement<infer Row> ? Row : never
  >;
};

interface ReaderConnection extends Connection {
  readonly [ExecuteReadBatch]?: (
    queries: ReadonlyArray<WorkerQuery | undefined>,
  ) => Effect.Effect<ReadonlyArray<ReadonlyArray<object>>, SqlError>;
}

/** Execute independent reads within the current snapshot, or open one if necessary. */
export const readBatch = <const Queries extends BatchStatements>(
  sql: Client.SqlClient,
  queries: Queries,
): Effect.Effect<BatchRows<Queries>, SqlError> => {
  const run = Effect.fn("Sqlite.readBatch")(function* () {
    const transaction = yield* Effect.serviceOption(sql.transactionService);
    const transformer = yield* Statement.CurrentTransformer;
    if (Option.isSome(transaction) && transformer === undefined) {
      const connection: ReaderConnection = yield* Client.activeTransactionConnection(
        transaction.value,
      );
      const execute = connection[ExecuteReadBatch];
      if (execute !== undefined) {
        return (yield* execute(
          queries.map((query) => {
            if (query === undefined) return undefined;
            const [sql, params] = query.compile();
            return { sql, params, cached: !hasLargeBinding(params) };
          }),
        )) as BatchRows<Queries>;
      }
    }
    return (yield* Effect.forEach(
      queries,
      (query) => query ?? Effect.succeed([]),
    )) as BatchRows<Queries>;
  });
  return Effect.withFiber((fiber) =>
    Context.getOrUndefined(fiber.context, sql.transactionService) === undefined
      ? readOnly(sql.withTransaction(run()))
      : run(),
  );
};

interface Acquired {
  readonly connection: "writer" | "reader";
  readonly lockWaitMs: number;
}

interface ConnectionOwner {
  readonly fiberId: number;
  readonly name: string;
  readonly traceId?: string;
  readonly spanId?: string;
}

const connectionOwner = (fiber: Fiber.Fiber<unknown, unknown>): ConnectionOwner => {
  const current = Context.getOrUndefined(fiber.context, Tracer.ParentSpan);
  if (current?._tag !== "Span") return { fiberId: fiber.id, name: "untraced" };
  let span: Tracer.Span = current;
  while (span.name === "sqlite" || span.name === "sql.transaction") {
    const parent: Tracer.AnySpan | undefined = Option.getOrUndefined(span.parent);
    if (parent?._tag !== "Span") break;
    span = parent;
  }
  return { fiberId: fiber.id, name: span.name, traceId: span.traceId, spanId: span.spanId };
};

const annotateAcquired = (
  fiber: Fiber.Fiber<unknown, unknown>,
  acquired: Acquired | undefined,
  ownerAtWaitStart?: ConnectionOwner,
) => {
  const span = Context.getOrUndefined(fiber.context, Tracer.ParentSpan);
  if (span?._tag !== "Span" || acquired === undefined) return;
  span.attribute("db.connection", acquired.connection);
  span.attribute("db.lock_wait_ms", acquired.lockWaitMs);
  if (ownerAtWaitStart !== undefined) {
    span.attribute("db.lock_owner_at_start.fiber_id", ownerAtWaitStart.fiberId);
    span.attribute("db.lock_owner_at_start.name", ownerAtWaitStart.name);
    if (ownerAtWaitStart.traceId !== undefined) {
      span.attribute("db.lock_owner_at_start.trace_id", ownerAtWaitStart.traceId);
    }
    if (ownerAtWaitStart.spanId !== undefined) {
      span.attribute("db.lock_owner_at_start.span_id", ownerAtWaitStart.spanId);
    }
  }
};

const TransactionAcquire = Context.Reference<
  | {
      acquired?: Acquired;
      ownerAtWaitStart: ConnectionOwner | undefined;
      restore: typeof Effect.interruptible | undefined;
    }
  | undefined
>("@t3tools/shared/nodeSqliteClient/TransactionAcquire", { defaultValue: () => undefined });

export class UnsupportedNodeSqliteVersionError extends Schema.TaggedError<UnsupportedNodeSqliteVersionError>()(
  "UnsupportedNodeSqliteVersionError",
  {
    nodeVersion: Schema.String,
    requirement: Schema.String,
  },
) {
  override get message(): string {
    return `Node.js ${this.nodeVersion} is missing required node:sqlite APIs. Upgrade to ${this.requirement}.`;
  }
}

export class UnsupportedNodeSqliteOperationError extends Schema.TaggedError<UnsupportedNodeSqliteOperationError>()(
  "UnsupportedNodeSqliteOperationError",
  {},
) {
  override get message(): string {
    return "Node SQLite does not support executeStream.";
  }
}

const checkNodeSqliteCompat = Effect.fn("checkNodeSqliteCompat")(function () {
  const parts = process.versions.node.split(".").map(Number);
  const major = parts[0] ?? 0;
  const minor = parts[1] ?? 0;
  const supported = (major === 22 && minor >= 16) || (major === 23 && minor >= 11) || major >= 24;

  if (!supported) {
    return Effect.die(
      new UnsupportedNodeSqliteVersionError({
        nodeVersion: process.versions.node,
        requirement: "Node.js >=22.16, >=23.11, or >=24",
      }),
    );
  }
  return Effect.void;
});

// node:sqlite supplies errcode; classifySqliteError expects errno.
const classifyError = (cause: unknown, message: string, operation: string) => {
  if (
    Predicate.hasProperty(cause, "errcode") &&
    typeof cause.errcode === "number" &&
    !Predicate.hasProperty(cause, "errno")
  ) {
    Object.assign(cause, { errno: cause.errcode });
  }
  return classifySqliteError(cause, { message, operation });
};

// SQLite retains text/blob bindings until rebind or finalization; node:sqlite cannot clear them.
const LARGE_BINDING_SIZE = 64 * 1024;

const isBlob = (value: unknown): value is ArrayBufferView | ArrayBufferLike =>
  ArrayBuffer.isView(value) || NodeUtil.types.isAnyArrayBuffer(value);

const bindingSize = (value: unknown): number => {
  if (typeof value === "string") {
    return value.length;
  }
  return isBlob(value) ? value.byteLength : 0;
};

const hasLargeBinding = (params: ReadonlyArray<unknown>): boolean => {
  try {
    let size = 0;
    for (const param of params) {
      if (
        (typeof param === "object" || typeof param === "function") &&
        param !== null &&
        !isBlob(param)
      ) {
        // Named parameters may be callable objects; read data properties only to avoid invoking getters twice.
        for (const property of Object.values(Object.getOwnPropertyDescriptors(param))) {
          if (!property.enumerable) continue;
          if (!("value" in property)) return true;
          size += bindingSize(property.value);
        }
      } else {
        size += bindingSize(param);
      }
    }
    return size > LARGE_BINDING_SIZE;
  } catch {
    return true;
  }
};

// A reader refuses a database outside WAL mode with this code; retrying cannot change that.
const NOT_WAL = "ERR_SQLITE_NOT_WAL";

// incremental_vacuum yields one zero-column row per freed page. run() stops at the first.
// Only drain small batches: zero and overflowing counts can vacuum the entire free list.
const incrementalVacuum = /^\s*PRAGMA\s+incremental_vacuum\s*\(\s*[1-9]\d{0,3}\s*\)/i;

// Inline worker source also runs in bundles and single-executable builds without module files.
const workerSource = `
const { parentPort, workerData } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
const describe = (error) => ({
  message: String(error && error.message ? error.message : error),
  code: error && error.code,
  errcode: error && error.errcode,
  errstr: error && error.errstr,
});
let db;
try {
  // A read-only open cannot be undone by SQL, unlike PRAGMA query_only.
  const next = new DatabaseSync(workerData.filename, {
    readOnly: workerData.readOnly,
    allowExtension: workerData.allowExtension,
  });
  db = next;
  next.exec("PRAGMA busy_timeout = 5000;");
  if (workerData.requireWal) {
    next.exec("PRAGMA temp_store = MEMORY; PRAGMA cache_size = -16384;");
  }
  if (workerData.mmapBytes > 0) {
    try { next.exec("PRAGMA mmap_size = " + workerData.mmapBytes); } catch {}
  }
  // Reads the header, so a file that is not a database fails here rather than on first use.
  const mode = String(next.prepare("PRAGMA journal_mode").get().journal_mode).toLowerCase();
  // Without WAL a reader's shared lock blocks the writer's commits, so refuse.
  if (workerData.requireWal && mode !== "wal") {
    throw Object.assign(new Error("database uses journal_mode " + mode + ", not wal"), { code: ${JSON.stringify(NOT_WAL)} });
  }
  parentPort.postMessage({ type: "ready" });
} catch (error) {
  try { db?.close(); } catch {}
  db = undefined;
  parentPort.postMessage({ type: "unavailable", ...describe(error) });
  parentPort.close();
}
const statements = new Map();
const prepare = (sql, cached) => {
  if (!cached) return db.prepare(sql);
  let statement = statements.get(sql);
  if (statement === undefined) {
    statement = db.prepare(sql);
    if (statements.size >= workerData.prepareCacheSize) statements.delete(statements.keys().next().value);
  } else {
    statements.delete(sql);
  }
  statements.set(sql, statement);
  return statement;
};
parentPort.on("message", (request) => {
  if (request.type === "close") {
    // Closing lets SQLite checkpoint and remove the WAL, which terminating would skip.
    try {
      if (db !== undefined) db.close();
    } catch {}
    parentPort.close();
    return;
  }
  const { id, batch, values, raw, safeIntegers, received, savepoints } = request;
  let operation = "open";
  let sql;
  let iterator;
  try {
    if (db === undefined) throw new Error("database connection is unavailable");
    operation = "execute";
    for (const savepoint of savepoints) db.exec(savepoint);
    let rows = [];
    let bytes = 0;
    let pendingBatch = false;
    const append = (row, index) => {
        let rowBytes = 0;
        for (const key in row) {
          const value = row[key];
          rowBytes += typeof value === "string" ? value.length * 2
            : ArrayBuffer.isView(value) ? value.byteLength : 8;
        }
        if (rows.length > 0 && (rows.length >= 16384 || bytes + rowBytes > 8 * 1024 * 1024)) {
          // Build the next batch during receipt, but allow only one unacknowledged message.
          if (pendingBatch) Atomics.wait(received, 0, 0);
          Atomics.store(received, 0, 0);
          parentPort.postMessage({ id, rows, more: true });
          rows = [];
          bytes = 0;
          pendingBatch = true;
        }
        rows.push(batch === undefined ? row : [index, row]);
        bytes += rowBytes;
    };
    const queries = batch ?? [request];
    for (let index = 0; index < queries.length; index++) {
      const query = queries[index];
      if (query === undefined) continue;
      sql = query.sql;
      operation = "prepare";
      const statement = prepare(sql, query.cached);
      operation = "execute";
      statement.setReadBigInts(safeIntegers);
      if (statement.columns().length > 0 || (!raw && ${incrementalVacuum}.test(sql))) {
        statement.setReturnArrays(values ?? false);
        iterator = statement.iterate(...query.params);
        for (const row of iterator) append(row, index);
        iterator = undefined;
      } else {
        // A discarded result is read as BigInt: see the same line in the in-process client.
        if (!raw) statement.setReadBigInts(true);
        const result = statement.run(...query.params);
        if (raw) rows = result;
      }
    }
    if (pendingBatch) Atomics.wait(received, 0, 0);
    parentPort.postMessage({ id, rows });
  } catch (error) {
    // A step that throws leaves its statement active; an active write blocks every later COMMIT.
    try {
      iterator?.return();
    } catch {}
    // A failed iterator can report its previous SQLite error when the statement is reused.
    statements.delete(sql);
    parentPort.postMessage({ id, error: { operation, ...describe(error) } });
  }
});
`;

interface WorkerQuery {
  readonly sql: string;
  readonly params: ReadonlyArray<unknown>;
  readonly cached: boolean;
}

type WorkerRequest =
  | (WorkerQuery & {
      readonly values: boolean;
      readonly raw: boolean;
    })
  | { readonly batch: ReadonlyArray<WorkerQuery | undefined> };

interface WorkerFailure {
  readonly message: string;
  readonly code?: unknown;
  readonly errcode?: unknown;
  readonly errstr?: unknown;
}

type WorkerStartup =
  | { readonly type: "ready" }
  | ({ readonly type: "unavailable" } & WorkerFailure);

type WorkerReply =
  | { readonly id: number; readonly rows: ReadonlyArray<any>; readonly more?: boolean }
  | {
      readonly id: number;
      readonly error: WorkerFailure & { readonly operation: "open" | "prepare" | "execute" };
    };

const workerFailureMessages = {
  open: "Failed to open database",
  prepare: "Failed to prepare statement",
  execute: "Failed to execute statement",
} as const;

const failed = (cause: unknown, message: string, operation: string) =>
  new SqlError({ reason: classifyError(cause, message, operation) });

const failedWith = (
  { message, code, errcode, errstr }: WorkerFailure,
  operation: keyof typeof workerFailureMessages,
) =>
  failed(
    Object.assign(new Error(message), { code, errcode, errstr }),
    workerFailureMessages[operation],
    operation,
  );

// Read-transaction cleanup succeeds after worker exit because it can no longer change anything.
const endsReadTransaction = (sql: string) => /^\s*ROLLBACK\b|^\s*COMMIT\b/i.test(sql);

// WAL readers run concurrently; one worker serialized every read behind the slowest transaction.
const READER_POOL_SIZE = 4;
const READER_STARTUP_TIMEOUT = Duration.seconds(10);
const READER_RETRY_DELAY = Duration.seconds(1);
const READER_RETRY_MAX_DELAY = Duration.minutes(1);

// Bind transactions to one worker; fail after its exit instead of resuming outside the transaction on a replacement.
const makeWorkerConnection = Effect.fnUntraced(function* (options: {
  readonly filename: string;
  readonly role: "reader" | "writer";
  readonly readOnly: boolean;
  readonly mmapBytes: () => number;
  readonly onReply?: () => void;
}) {
  const label = options.role === "reader" ? "Database reader" : "Database writer";
  const readOnly = options.readOnly;
  let current:
    | {
        readonly worker: NodeWorkerThreads.Worker;
        readonly connection: Connection;
        readonly started: Promise<WorkerStartup>;
        readonly isReady: () => boolean;
      }
    | undefined;
  let nextRequestId = 0;
  // Materialize nested savepoints with the next statement; empty jobs need no worker round trip.
  const pendingSavepoints: string[] = [];
  // A replacement writer would lose the pragmas callers set on it, such as foreign_keys.
  let writerStopped: string | undefined;

  const start = () => {
    const worker = new NodeWorkerThreads.Worker(workerSource, {
      eval: true,
      workerData: {
        filename: options.filename,
        readOnly,
        requireWal: options.role === "reader",
        mmapBytes: options.mmapBytes(),
        allowExtension: false,
        prepareCacheSize: 200,
      },
    });
    let announce: (startup: WorkerStartup) => void = () => {};
    const started = new Promise<WorkerStartup>((resolve) => {
      announce = resolve;
    });
    let stoppedMessage: string | undefined;
    let ready = false;
    const pending = new Map<
      number,
      {
        readonly endsTransaction: boolean;
        readonly received: Int32Array;
        readonly rows: Array<unknown>;
        readonly resume: (reply: WorkerReply) => void;
      }
    >();
    const stop = (message: string) => {
      stoppedMessage = message;
      if (options.role === "writer") writerStopped = message;
      announce({ type: "unavailable", message });
      if (current?.worker === worker) current = undefined;
      for (const [id, request] of pending) {
        request.resume(
          request.endsTransaction
            ? { id, rows: [] }
            : { id, error: { operation: "execute", message } },
        );
      }
      pending.clear();
    };
    worker.on("message", (reply: WorkerReply | WorkerStartup) => {
      if ("type" in reply) {
        ready = reply.type === "ready";
        announce(reply);
        if (pending.size === 0) worker.unref();
        return;
      }
      const request = pending.get(reply.id);
      if (request === undefined) return;
      if ("rows" in reply && reply.more) {
        for (const row of reply.rows) request.rows.push(row);
        Atomics.store(request.received, 0, 1);
        Atomics.notify(request.received, 0);
        return;
      }
      pending.delete(reply.id);
      if (pending.size === 0) worker.unref();
      options.onReply?.();
      if ("rows" in reply && request.rows.length > 0) {
        for (const row of reply.rows) request.rows.push(row);
        request.resume({ id: reply.id, rows: request.rows });
      } else {
        request.resume(reply);
      }
    });
    worker.on("error", (cause) => stop(`${label} failed: ${cause.message}`));
    worker.on("exit", (code) => stop(`${label} exited with code ${code}`));

    const request = (input: WorkerRequest) =>
      Effect.withFiber<ReadonlyArray<any>, SqlError>((fiber) => {
        // A COMMIT that never reached a writer must fail; only its ROLLBACK is moot.
        const endsTransaction =
          "sql" in input &&
          (readOnly ? endsReadTransaction(input.sql) : /^\s*ROLLBACK\b/i.test(input.sql));
        if (stoppedMessage !== undefined) {
          return endsTransaction
            ? Effect.succeed([])
            : Effect.fail(failedWith({ message: stoppedMessage }, "execute"));
        }
        const safeIntegers = Boolean(Context.get(fiber.context, Client.SafeIntegers));
        const reply = Effect.callback<ReadonlyArray<any>, SqlError>((resume) => {
          const id = nextRequestId++;
          const received = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
          pending.set(id, {
            endsTransaction,
            received,
            rows: [],
            resume: (reply) =>
              resume(
                "rows" in reply
                  ? Effect.succeed(reply.rows)
                  : Effect.fail(failedWith(reply.error, reply.error.operation)),
              ),
          });
          if (pending.size === 1) worker.ref();
          const message = {
            id,
            safeIntegers,
            ...("batch" in input
              ? input
              : { ...input, cached: input.cached && !hasLargeBinding(input.params) }),
            received,
            savepoints: [...pendingSavepoints],
          };
          try {
            // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers do not accept a target origin.
            worker.postMessage(message);
          } catch (cause) {
            pending.delete(id);
            if (pending.size === 0) worker.unref();
            resume(Effect.fail(failed(cause, workerFailureMessages.execute, "execute")));
            return;
          }
          // An unsent savepoint must stay queued, or its rollback would target an older sibling's.
          pendingSavepoints.length = 0;
        });
        // A posted write runs to the end, as it did on the event loop; the caller and its lock
        // must not move on while the worker is still applying it. Reads stay cancellable.
        return options.role === "writer" ? Effect.uninterruptible(reply) : reply;
      });

    const connection = identity<ReaderConnection>({
      ...(options.role === "reader"
        ? {
            [ExecuteReadBatch]: (batch: ReadonlyArray<WorkerQuery | undefined>) =>
              request({ batch }).pipe(
                Effect.map((rows) => {
                  const results = batch.map((): object[] => []);
                  for (const [index, row] of rows as ReadonlyArray<readonly [number, object]>) {
                    results[index]!.push(row);
                  }
                  return results;
                }),
              ),
          }
        : {}),
      execute(sql, params, rowTransform) {
        const effect = request({ sql, params, cached: true, values: false, raw: false });
        return rowTransform ? Effect.map(effect, rowTransform) : effect;
      },
      executeRaw(sql, params) {
        return request({ sql, params, cached: true, values: false, raw: true });
      },
      executeValues(sql, params) {
        return request({ sql, params, cached: true, values: true, raw: false });
      },
      executeValuesUnprepared(sql, params) {
        return request({ sql, params: params ?? [], cached: false, values: true, raw: false });
      },
      executeUnprepared(sql, params, rowTransform) {
        // Read snapshots need deferred BEGIN; readonly connections reject IMMEDIATE and EXCLUSIVE.
        const statement = readOnly && /^\s*BEGIN\b/i.test(sql) ? "BEGIN" : sql;
        const effect = Effect.suspend(() => {
          if (!readOnly && /^SAVEPOINT effect_sql_\d+$/.test(statement)) {
            pendingSavepoints.push(statement);
            return Effect.succeed([]);
          }
          const rollback = /^ROLLBACK TO SAVEPOINT (effect_sql_\d+)$/.exec(statement);
          if (rollback !== null) {
            const pending = pendingSavepoints.lastIndexOf(`SAVEPOINT ${rollback[1]}`);
            if (pending !== -1) {
              pendingSavepoints.splice(pending);
              return Effect.succeed([]);
            }
          }
          if (statement === "COMMIT" || statement === "ROLLBACK") pendingSavepoints.length = 0;
          return request({
            sql: statement,
            params: params ?? [],
            cached: false,
            values: false,
            raw: false,
          });
        });
        return rowTransform ? Effect.map(effect, rowTransform) : effect;
      },
      executeStream(_sql, _params) {
        return Stream.die(new UnsupportedNodeSqliteOperationError());
      },
    });
    current = { worker, connection, started, isReady: () => ready };
    return current;
  };

  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      const open = current;
      if (open === undefined) return;
      if (options.role === "writer" || open.isReady()) {
        await new Promise<void>((resolve) => {
          open.worker.once("exit", () => resolve());
          open.worker.ref();
          // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers do not accept a target origin.
          open.worker.postMessage({ type: "close" });
        });
      }
      await open.worker.terminate();
    }),
  );

  const retire = (worker: NodeWorkerThreads.Worker) => {
    if (current?.worker === worker) current = undefined;
    void worker.terminate();
  };

  const acquire = Effect.suspend((): Effect.Effect<Connection, SqlError> => {
    if (current === undefined && writerStopped !== undefined) {
      return Effect.fail(failedWith({ message: writerStopped }, "execute"));
    }
    let entry: NonNullable<typeof current>;
    try {
      entry = current ?? start();
    } catch (cause) {
      return Effect.fail(failed(cause, workerFailureMessages.open, "open"));
    }
    const started = Effect.promise(() => entry.started);
    return Effect.flatMap(
      Effect.withFiber((fiber) => {
        const restore = Context.get(fiber.context, ReadOnly) ?? identity;
        // Readers fall back to the writer; the writer has no fallback, so a slow disk only delays it.
        return restore(
          options.role === "reader"
            ? Effect.timeoutOption(started, READER_STARTUP_TIMEOUT)
            : Effect.asSome(started),
        );
      }),
      (startup): Effect.Effect<Connection, SqlError> => {
        const outcome = Option.getOrUndefined(startup);
        if (outcome?.type === "ready") {
          // A late ready event must not hand out a worker retired by another acquire timeout.
          return current === entry
            ? Effect.succeed(entry.connection)
            : Effect.fail(failedWith({ message: `${label} stopped while starting` }, "open"));
        }
        retire(entry.worker);
        return Effect.fail(
          failedWith(
            outcome ?? {
              message: `${label} did not open the database within ${Duration.toMillis(READER_STARTUP_TIMEOUT)} ms`,
            },
            "open",
          ),
        );
      },
    );
  });
  return { acquire, opened: () => current?.connection };
});

const startFailure = (error: SqlError) => {
  const cause = error.reason.cause;
  return {
    reason: cause instanceof Error ? cause.message : error.message,
    permanent: Predicate.hasProperty(cause, "code") && cause.code === NOT_WAL,
  };
};

// A reader that cannot start turns off the whole pool, so routing never picks a dead slot, until
// one background retry starts it again.
const makeReader = Effect.fnUntraced(function* (
  filename: string,
  pool: { unavailable: boolean },
  mmapBytes: () => number,
) {
  const { acquire, opened } = yield* makeWorkerConnection({
    filename,
    role: "reader",
    readOnly: true,
    mmapBytes,
  });
  const scope = yield* Effect.scope;
  const context = yield* Effect.context<never>();

  const recover = (delay: Duration.Duration): Effect.Effect<void> =>
    Effect.sleep(delay).pipe(
      Effect.andThen(acquire),
      Effect.matchEffect({
        onSuccess: () =>
          Effect.suspend(() => {
            pool.unavailable = false;
            return Effect.logInfo(
              "SQLite reader worker available again; reads use the reader workers",
            );
          }),
        onFailure: (error) => {
          const { reason, permanent } = startFailure(error);
          return permanent
            ? Effect.logInfo(
                "SQLite reader worker retries stopped permanently; reads use the writer",
                { reason },
              )
            : recover(Duration.min(Duration.times(delay, 2), READER_RETRY_MAX_DELAY));
        },
      }),
    );

  const acquireReader = Effect.suspend((): Effect.Effect<Connection | undefined> =>
    pool.unavailable
      ? Effect.undefined
      : acquire.pipe(
          Effect.map((connection) => (pool.unavailable ? undefined : connection)),
          Effect.catch((error) => {
            if (pool.unavailable) return Effect.undefined;
            pool.unavailable = true;
            const { reason, permanent } = startFailure(error);
            // Pool state belongs to the client: never log or retry with the failed read's services.
            return Effect.logWarning("SQLite reader worker unavailable; reads use the writer", {
              reason,
            }).pipe(
              Effect.andThen(
                permanent ? Effect.void : Effect.forkIn(recover(READER_RETRY_DELAY), scope),
              ),
              Effect.updateContext((_: Context.Context<never>) => context),
              Effect.as(undefined),
            );
          }),
        ),
  );
  return { acquire: acquireReader, opened };
});

// A checkpoint copies WAL pages into the database and syncs it. On the writer's thread every
// write would wait for that sync, so a second connection checkpoints beside the writes.
const CHECKPOINT_FRAMES = 1000;
const CHECKPOINT_IDLE_MS = 100;
// If checkpoints fall behind constant writes, the writer checkpoints itself, delaying writes only.
const WRITER_BACKSTOP_FRAMES = 10_000;

const checkpointWorkerSource = `
const { parentPort, workerData } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
let db;
let frames;
let passive;
let idle;
const check = (force) => {
  if (db === undefined) {
    db = new DatabaseSync(workerData.filename);
    db.exec("PRAGMA busy_timeout = 5000;");
    // macOS requires F_FULLFSYNC to flush the drive cache.
    db.exec("PRAGMA checkpoint_fullfsync = ON;");
    frames = db.prepare("PRAGMA wal_checkpoint(NOOP)");
    passive = db.prepare("PRAGMA wal_checkpoint(PASSIVE)");
  }
  const before = frames.get();
  let state = before;
  if (state.log - state.checkpointed >= workerData.frames || (force && state.log > state.checkpointed)) {
    passive.get();
    state = frames.get();
  }
  // The WAL restarts only once every frame is checkpointed, so catch up when writes pause.
  // A reader pinning the WAL stops progress; the next write retries instead of a timer loop.
  const progressed = !force || state.checkpointed > before.checkpointed;
  if (state.log > state.checkpointed && progressed) {
    idle = setTimeout(() => run(true), workerData.idleMs);
  }
  parentPort.postMessage({ type: "checked", busy: state.busy, log: state.log, checkpointed: state.checkpointed });
};
const run = (force) => {
  clearTimeout(idle);
  try {
    check(force);
  } catch (error) {
    parentPort.postMessage({ type: "failed", message: String(error && error.message ? error.message : error) });
  }
};
parentPort.on("message", (command) => {
  if (command === "pause") {
    clearTimeout(idle);
    parentPort.postMessage({ type: "paused" });
  } else if (command === "close") {
    clearTimeout(idle);
    try { db?.close(); } catch {}
    parentPort.close();
  } else {
    run(false);
  }
});
`;

const sqliteVersion = () => {
  const db = new NodeSqlite.DatabaseSync(":memory:");
  try {
    return String(db.prepare("SELECT sqlite_version() AS version").get()?.version);
  } finally {
    db.close();
  }
};

const startCheckpointWorker = Effect.fnUntraced(function* (
  filename: string,
  onCaughtUp: () => void,
  initialPaused = false,
) {
  const warn = (reason: string) =>
    Effect.logWarning("SQLite checkpoint worker unavailable; the writer checkpoints its own WAL", {
      reason,
    });
  const version = sqliteVersion();
  const [major = 0, minor = 0] = version.split(".").map(Number);
  // Older SQLite treats NOOP as PASSIVE, so counting frames would checkpoint on every write.
  if (major < 3 || (major === 3 && minor < 51)) {
    yield* warn(`SQLite ${version} has no NOOP checkpoint`);
    return undefined;
  }
  const started = Result.try(
    () =>
      new NodeWorkerThreads.Worker(checkpointWorkerSource, {
        eval: true,
        workerData: { filename, frames: CHECKPOINT_FRAMES, idleMs: CHECKPOINT_IDLE_MS },
      }),
  );
  if (Result.isFailure(started)) {
    yield* warn(String(started.failure));
    return undefined;
  }
  const worker = started.success;
  worker.unref();
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  let stopped = false;
  let paused = initialPaused;
  let resolvePause: (() => void) | undefined;
  const stop = (reason: string) => {
    if (stopped) return;
    stopped = true;
    resolvePause?.();
    void worker.terminate();
    runFork(warn(reason));
  };
  worker.on(
    "message",
    (message: {
      readonly type?: unknown;
      readonly message?: unknown;
      readonly busy?: unknown;
      readonly log?: unknown;
      readonly checkpointed?: unknown;
    }) => {
      if (message?.type === "failed") stop(String(message.message));
      if (message?.type === "paused") {
        resolvePause?.();
        resolvePause = undefined;
        worker.unref();
      }
      if (
        !paused &&
        !stopped &&
        message?.type === "checked" &&
        message.busy === 0 &&
        typeof message.log === "number" &&
        message.log >= 0 &&
        message.checkpointed === message.log
      ) {
        onCaughtUp();
      }
    },
  );
  worker.on("error", (cause) => stop(cause.message));
  worker.on("exit", (code) => stop(`exited with code ${code}`));
  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      if (!stopped) {
        stopped = true;
        await new Promise<void>((resolve) => {
          worker.once("exit", () => resolve());
          worker.ref();
          // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers do not accept a target origin.
          worker.postMessage("close");
        });
      }
      await worker.terminate();
    }),
  );
  let scheduled = false;
  const notify = () => {
    if (stopped || paused || scheduled) return;
    scheduled = true;
    // One check per event-loop turn is enough, however many statements finished in it.
    setImmediate(() => {
      scheduled = false;
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers do not accept a target origin.
      if (!stopped && !paused) worker.postMessage(0);
    });
  };
  return {
    notify,
    pause: Effect.promise(() => {
      if (stopped) return Promise.resolve();
      paused = true;
      return new Promise<void>((resolve) => {
        resolvePause = resolve;
        worker.ref();
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers do not accept a target origin.
        worker.postMessage("pause");
      });
    }),
    resume: Effect.sync(() => {
      if (!paused) return;
      paused = false;
      notify();
    }),
  };
});

const make = Effect.fn("makeWithDatabase")(function* (
  options: SqliteClientConfig,
): Effect.fn.Return<Client.SqlClient, SqlError, Scope.Scope | Reactivity.Reactivity> {
  yield* checkNodeSqliteCompat();

  const compiler = Statement.makeCompilerSqlite();
  const isFileDatabase = options.filename !== ":memory:" && options.filename !== "";
  const platform = yield* HostProcess.Platform;
  const { SystemRoot } = yield* HostProcess.Environment;
  const mapDatabase =
    options.memoryMap === true &&
    (yield* Effect.promise(() => canMapDatabase(options.filename, platform, SystemRoot)));
  let mappingBytes = mapDatabase ? MMAP_BYTES : 0;
  const mmapBytes = () => mappingBytes;

  const makeConnection = Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const db = yield* Effect.try({
      try: () =>
        new NodeSqlite.DatabaseSync(options.filename, {
          readOnly: options.readonly ?? false,
          allowExtension: false,
        }),
      catch: (cause) =>
        new SqlError({
          reason: classifyError(cause, "Failed to open database", "open"),
        }),
    });
    yield* Scope.addFinalizer(
      scope,
      Effect.try({
        try: () => db.close(),
        catch: (cause) =>
          new SqlError({
            reason: classifyError(cause, "Failed to close database", "close"),
          }),
      }).pipe(Effect.orDie),
    );
    if (mapDatabase) {
      yield* Effect.try({
        try: () => db.exec(`PRAGMA mmap_size = ${MMAP_BYTES}`),
        catch: (cause) => failed(cause, "Failed to enable sqlite mmap", "execute"),
      }).pipe(Effect.ignore);
    }
    const statementReaderCache = new WeakMap<NodeSqlite.StatementSync, boolean>();
    const hasRows = (statement: NodeSqlite.StatementSync): boolean => {
      const cached = statementReaderCache.get(statement);
      if (cached !== undefined) {
        return cached;
      }
      const value = statement.columns().length > 0;
      statementReaderCache.set(statement, value);
      return value;
    };

    const prepare = (sql: string) =>
      Effect.try({
        try: () => db.prepare(sql),
        catch: (cause) =>
          new SqlError({
            reason: classifyError(cause, "Failed to prepare statement", "prepare"),
          }),
      });

    const prepareCache = yield* Cache.makeWith(prepare, {
      capacity: 200,
      // A transient prepare failure must not outlive the lock or missing schema.
      timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.minutes(10) : Duration.zero),
    });

    const statementFor = (sql: string, params: ReadonlyArray<unknown>) =>
      hasLargeBinding(params) ? prepare(sql) : Cache.get(prepareCache, sql);

    const runStatement = (
      statement: NodeSqlite.StatementSync,
      sql: string,
      params: ReadonlyArray<unknown>,
      mode: "rows" | "raw" | "values" = "rows",
    ) =>
      Effect.withFiber<ReadonlyArray<any>, SqlError>((fiber) => {
        let arrays = false;
        let result: Exit.Exit<ReadonlyArray<unknown>, SqlError>;
        try {
          statement.setReadBigInts(Boolean(Context.get(fiber.context, Client.SafeIntegers)));
          if (hasRows(statement) || (mode !== "raw" && incrementalVacuum.test(sql))) {
            arrays = mode === "values";
            if (arrays) statement.setReturnArrays(true);
            result = Exit.succeed(statement.all(...(params as any)));
          } else {
            // `run` reports the connection's last insert rowid even for BEGIN. One above 2^53
            // throws on conversion after the statement already took effect, so a discarded
            // result is read as BigInt.
            if (mode !== "raw") statement.setReadBigInts(true);
            const value = statement.run(...(params as any));
            result = Exit.succeed(
              mode === "raw" ? (value as unknown as ReadonlyArray<unknown>) : [],
            );
          }
        } catch (cause) {
          result = Exit.fail(
            new SqlError({
              reason: classifyError(cause, "Failed to execute statement", "execute"),
            }),
          );
        }
        if (arrays) {
          try {
            statement.setReturnArrays(false);
          } catch (cause) {
            return Exit.die(
              new SqlError({
                reason: classifyError(
                  cause,
                  "Failed to reset statement result mode",
                  "resetResultMode",
                ),
              }),
            );
          }
        }
        return result;
      });

    const run = (sql: string, params: ReadonlyArray<unknown>, raw = false) =>
      Effect.flatMap(statementFor(sql, params), (statement) =>
        runStatement(statement, sql, params, raw ? "raw" : "rows"),
      );
    const runValues = (sql: string, params: ReadonlyArray<unknown>) =>
      Effect.flatMap(statementFor(sql, params), (statement) =>
        runStatement(statement, sql, params, "values"),
      );

    return identity<Connection>({
      execute(sql, params, rowTransform) {
        return rowTransform ? Effect.map(run(sql, params), rowTransform) : run(sql, params);
      },
      executeRaw(sql, params) {
        return run(sql, params, true);
      },
      executeValues(sql, params) {
        return runValues(sql, params);
      },
      executeValuesUnprepared(sql, params) {
        return Effect.flatMap(prepare(sql), (statement) =>
          runStatement(statement, sql, params ?? [], "values"),
        );
      },
      executeUnprepared(sql, params, rowTransform) {
        const effect = prepare(sql).pipe(
          Effect.flatMap((statement) => runStatement(statement, sql, params ?? [])),
        );
        return rowTransform ? Effect.map(effect, rowTransform) : effect;
      },
      executeStream(_sql, _params) {
        return Stream.die(new UnsupportedNodeSqliteOperationError());
      },
    });
  });

  const semaphore = yield* Semaphore.make(1);
  const writerWorker = options.writerWorker === true && isFileDatabase;
  let checkpoint: Effect.Success<ReturnType<typeof startCheckpointWorker>>;
  let onCheckpointCaughtUp: (() => void) | undefined;
  const writerConnection: Effect.Effect<Connection, SqlError> = writerWorker
    ? (yield* makeWorkerConnection({
        filename: options.filename,
        role: "writer",
        readOnly: options.readonly ?? false,
        mmapBytes,
        onReply: () => checkpoint?.notify(),
      })).acquire
    : Effect.succeed(yield* makeConnection);
  // Opening now fails the layer for a file that is not a database, not its first query.
  const opened = yield* writerConnection;
  // Started after the writer, so it stops first and the writer's close can checkpoint.
  if (writerWorker && options.readonly !== true) {
    checkpoint = yield* startCheckpointWorker(
      options.filename,
      () => onCheckpointCaughtUp?.(),
      options.checkpointPaused === true,
    );
    if (checkpoint !== undefined) {
      yield* opened.executeUnprepared(
        `PRAGMA wal_autocheckpoint = ${WRITER_BACKSTOP_FRAMES}`,
        [],
        undefined,
      );
    }
  }
  const readerPool = { unavailable: false };
  const readers =
    options.readerWorker && isFileDatabase
      ? yield* Effect.forEach(Array.from({ length: READER_POOL_SIZE }), () =>
          Effect.map(
            Effect.all([makeReader(options.filename, readerPool, mmapBytes), Semaphore.make(1)]),
            ([reader, lock]) => ({
              ...reader,
              lock,
              claimed: false,
            }),
          ),
        )
      : [];
  // One permit per slot, so a queued read waits for any reader, not one it picked while all were busy.
  const admissionPermits = Math.max(1, readers.length);
  const readerAdmission = yield* Semaphore.make(admissionPermits);
  // Queue new reads behind a pending mapping switch so short reads cannot starve take(admissionPermits).
  let mappingSwitchWaiters = 0;
  let mappingSwitchOpen: Deferred.Deferred<void> | undefined;
  const waitForMappingSwitch = (restore: typeof Effect.interruptible): Effect.Effect<void> =>
    Effect.suspend(() =>
      mappingSwitchOpen === undefined
        ? Effect.void
        : Effect.andThen(restore(Deferred.await(mappingSwitchOpen)), waitForMappingSwitch(restore)),
    );

  interface Target {
    readonly name: Acquired["connection"];
    readonly lock: Semaphore.Semaphore;
    readonly connection: Connection;
  }
  const writer = Effect.map(writerConnection, (connection): Target => ({
    name: "writer",
    lock: semaphore,
    connection,
  }));
  let activeWriter: ConnectionOwner | undefined;
  // Callers must run route uninterruptibly and pass `claimed` a finalizer that runs `release` once.
  // Waits use the caller's `restore`, not readOnly's, which may have been captured outside a mask.
  const route = (
    claimed: (release: Effect.Effect<void>) => Effect.Effect<void>,
    restore: typeof Effect.interruptible,
  ) =>
    Effect.withFiber((fiber): Effect.Effect<Target, SqlError> => {
      if (readers.length === 0 || readerPool.unavailable || !Context.get(fiber.context, ReadOnly)) {
        return writer;
      }
      const claim = Effect.andThen(
        waitForMappingSwitch(restore),
        Effect.andThen(
          restore(readerAdmission.take(1)),
          Effect.suspend(() => {
            // Holding a permit leaves a slot idle; the lowest wins, so idle slots never start a worker.
            const reader = readers.find((slot) => !slot.claimed)!;
            reader.claimed = true;
            const release = Effect.andThen(
              Effect.sync(() => {
                reader.claimed = false;
              }),
              readerAdmission.release(1),
            );
            return Effect.as(claimed(release), reader);
          }),
        ),
      );
      return Effect.flatMap(
        // A scheduler yield after taking the permit must not precede its release finalizer.
        Effect.provideService(claim, Scheduler.PreventSchedulerYield, true),
        (reader) =>
          Effect.flatMap(
            Effect.provideService(reader.acquire, ReadOnly, restore),
            (readerConnection) =>
              readerConnection === undefined
                ? writer
                : Effect.succeed<Target>({
                    name: "reader",
                    lock: reader.lock,
                    connection: readerConnection,
                  }),
          ),
      );
    });

  const acquired = (
    target: { readonly name: Acquired["connection"] },
    clock: Clock.Clock,
    start: bigint,
  ): Acquired => ({
    connection: target.name,
    lockWaitMs: Number((clock.monotonicTimeNanosUnsafe() - start) / 1000n) / 1000,
  });

  const borrower: Borrower = (use) =>
    Effect.uninterruptibleMask((restore) => {
      let release: Effect.Effect<void> = Effect.void;
      const claimed = (next: Effect.Effect<void>) =>
        Effect.sync(() => {
          release = next;
        });
      // Started before routing, so lock wait includes waiting for reader admission.
      return Effect.withFiber((fiber) => {
        const start = fiber.getRef(Clock.Clock).monotonicTimeNanosUnsafe();
        return Effect.flatMap(route(claimed, restore), (target) =>
          restore(borrowTarget(target, use, start)),
        );
      }).pipe(Effect.ensuring(Effect.suspend(() => release)));
    });
  const borrowTarget = <A, E, R>(
    target: Target,
    use: (connection: Connection) => Effect.Effect<A, E, R>,
    start: bigint,
  ): Effect.Effect<A, E, R> =>
    Effect.withFiber((fiber) => {
      const clock = fiber.getRef(Clock.Clock);
      const ownerAtWaitStart = target.name === "writer" ? activeWriter : undefined;
      const owner = target.name === "writer" ? connectionOwner(fiber) : undefined;
      const useConnection = Effect.suspend(() => {
        if (target.name === "writer") activeWriter = owner;
        if (
          fiber.getRef(References.TracerEnabled) &&
          fiber.getRef(Statement.SpanPropagationEnabled)
        ) {
          annotateAcquired(fiber, acquired(target, clock, start), ownerAtWaitStart);
        }
        return use(target.connection);
      });
      const useOwnedConnection =
        target.name === "writer"
          ? Effect.onExit(useConnection, () =>
              Effect.sync(() => {
                if (activeWriter === owner) activeWriter = undefined;
              }),
            )
          : useConnection;
      return target.lock.withPermits(1)(useOwnedConnection);
    });
  const claimedUntilScopeCloses = (release: Effect.Effect<void>) =>
    Effect.withFiber((fiber) =>
      Scope.addFinalizer(Context.getUnsafe(fiber.context, Scope.Scope), release),
    );
  // Started before routing, so lock wait includes waiting for reader admission.
  const transactionAcquirer = Effect.uninterruptibleMask((maskRestore) =>
    Effect.withFiber((fiber) => {
      const start = fiber.getRef(Clock.Clock).monotonicTimeNanosUnsafe();
      const pending = fiber.getRef(TransactionAcquire);
      const restore = pending?.restore ?? maskRestore;
      return Effect.flatMap(route(claimedUntilScopeCloses, restore), (target) => {
        const scope = Context.getUnsafe(fiber.context, Scope.Scope);
        const clock = fiber.getRef(Clock.Clock);
        const ownerAtWaitStart = target.name === "writer" ? activeWriter : undefined;
        const owner = target.name === "writer" ? connectionOwner(fiber) : undefined;
        const acquire = Effect.tap(restore(target.lock.take(1)), () => {
          if (target.name === "writer") activeWriter = owner;
          if (pending !== undefined) {
            pending.acquired = acquired(target, clock, start);
            pending.ownerAtWaitStart = ownerAtWaitStart;
          }
          return Scope.addFinalizer(
            scope,
            Effect.sync(() => {
              if (target.name === "writer" && activeWriter === owner) activeWriter = undefined;
            }).pipe(Effect.andThen(target.lock.release(1))),
          );
        });
        return Effect.as(
          // A scheduler yield after taking the permit must not precede its release finalizer.
          Effect.provideService(acquire, Scheduler.PreventSchedulerYield, true),
          target.connection,
        );
      });
    }),
  );

  const client = yield* Client.make({
    driver: "node:sqlite",
    acquirer: transactionAcquirer,
    borrower,
    compiler,
    transactionAcquirer,
    // BEGIN IMMEDIATE avoids read-then-write SQLITE_BUSY_SNAPSHOT, which busy_timeout cannot resolve.
    beginTransaction: options.readonly === true ? "BEGIN" : "BEGIN IMMEDIATE",
    spanAttributes: [
      ...(options.spanAttributes ? Object.entries(options.spanAttributes) : []),
      [ATTR_DB_SYSTEM_NAME, "sqlite"],
    ],
  });
  const withTransaction = client.withTransaction;
  const withMappingLock = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.uninterruptibleMask((restore) =>
      Effect.suspend(() => {
        mappingSwitchWaiters += 1;
        mappingSwitchOpen ??= Deferred.makeUnsafe<void>();
        return restore(readerAdmission.withPermits(admissionPermits)(effect)).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              mappingSwitchWaiters -= 1;
              if (mappingSwitchWaiters === 0 && mappingSwitchOpen !== undefined) {
                const gate = mappingSwitchOpen;
                mappingSwitchOpen = undefined;
                Deferred.doneUnsafe(gate, Exit.void);
              }
            }),
          ),
        );
      }),
    );
  // Serialize maintenance leases without holding readerAdmission across the body.
  const mappingLeaseLock = yield* Semaphore.make(1);
  let pendingMappingRestore: symbol | undefined;
  const setMappings = Effect.fnUntraced(function* (bytes: number) {
    mappingBytes = bytes;
    const pragma = `PRAGMA mmap_size = ${bytes}`;
    yield* client.unsafe(pragma);
    yield* Effect.forEach(
      readers,
      ({ opened }) => {
        const connection = opened();
        return connection === undefined
          ? Effect.void
          : connection.executeUnprepared(pragma, [], undefined);
      },
      { discard: true, concurrency: "unbounded" },
    );
  });
  const enableMappings = setMappings(MMAP_BYTES).pipe(
    Effect.tap(() =>
      Effect.sync(() => {
        pendingMappingRestore = undefined;
      }),
    ),
  );
  const restoreMappings = Effect.gen(function* () {
    pendingMappingRestore = Symbol();
    const [state] = yield* client<{
      readonly busy: number;
      readonly log: number;
      readonly checkpointed: number;
    }>`PRAGMA wal_checkpoint(PASSIVE)`;
    // An outside reader may pin the WAL. Keep mappings off so the next checkpoint can truncate.
    if (state !== undefined && state.busy === 0 && state.checkpointed >= state.log) {
      yield* enableMappings;
    }
  }).pipe(Effect.ignore);
  if (platform === "win32" && mapDatabase && checkpoint !== undefined) {
    const runRestore = yield* FiberSet.makeRuntime<never, void, never>();
    let scheduled: symbol | undefined;
    onCheckpointCaughtUp = () => {
      const pending = pendingMappingRestore;
      if (pending === undefined || pending === scheduled) return;
      scheduled = pending;
      runRestore(
        withMappingLock(
          Effect.suspend(() =>
            // A newer maintenance lease may have run while this acknowledgement waited for readers.
            pendingMappingRestore === pending ? enableMappings.pipe(Effect.ignore) : Effect.void,
          ).pipe(Effect.uninterruptible, Effect.provideService(ReadOnly, undefined)),
        ).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (scheduled === pending) scheduled = undefined;
            }),
          ),
        ),
      );
    };
  }
  return Object.assign(client, {
    [ResumeCheckpoints]: checkpoint?.resume ?? Effect.void,
    [WithoutMemoryMapping]: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      platform !== "win32" || !mapDatabase
        ? effect
        : mappingLeaseLock.withPermits(1)(
            Effect.suspend(() => {
              let entered = false;
              return Effect.uninterruptibleMask((restore) =>
                restore(
                  withMappingLock(
                    Effect.uninterruptible(
                      Effect.sync(() => {
                        entered = true;
                        pendingMappingRestore = undefined;
                      }).pipe(
                        Effect.andThen(checkpoint?.pause ?? Effect.void),
                        Effect.andThen(setMappings(0)),
                      ),
                    ),
                  ),
                ).pipe(
                  Effect.andThen(restore(effect)),
                  Effect.ensuring(
                    Effect.suspend(() =>
                      entered
                        ? withMappingLock(restoreMappings).pipe(
                            Effect.ensuring(checkpoint?.resume ?? Effect.void),
                          )
                        : Effect.void,
                    ),
                  ),
                ),
              ).pipe(Effect.provideService(ReadOnly, undefined));
            }),
          ),
    withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.uninterruptibleMask((restore) => {
        // SqlClient masks setup; acquisition must preserve the caller's interruptibility.
        const pending: {
          acquired?: Acquired;
          ownerAtWaitStart: ConnectionOwner | undefined;
          restore: typeof Effect.interruptible | undefined;
        } = {
          ownerAtWaitStart: undefined,
          restore,
        };
        const body = Effect.withFiber<A, E, R>((fiber) => {
          annotateAcquired(fiber, pending.acquired, pending.ownerAtWaitStart);
          pending.restore = undefined;
          return effect;
        });
        return restore(
          withTransaction(body).pipe(Effect.provideService(TransactionAcquire, pending)),
        );
      }),
  });
});

export const layer = (config: SqliteClientConfig): Layer.Layer<Client.SqlClient, SqlError> =>
  Layer.effect(Client.SqlClient, make(config)).pipe(Layer.provide(Reactivity.layer));
