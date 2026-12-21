import {
  MessageId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import { classifyActiveContextRun, type ActiveContextRun } from "./ThreadLighten.ts";

type ActiveContextEvent = Extract<
  OrchestrationV2DomainEvent,
  { type: "run.created" | "run.updated" | "message.updated" | "turn-item.updated" }
>;

export const changesActiveContext = (
  event: OrchestrationV2DomainEvent,
): event is ActiveContextEvent =>
  event.type === "run.created" ||
  event.type === "run.updated" ||
  event.type === "message.updated" ||
  event.type === "turn-item.updated";

interface ContextState {
  readonly boundary: number;
  readonly count: number;
  readonly previous: Omit<ContextState, "previous"> | null;
}

interface RunRow {
  readonly thread_id: string;
  readonly run_id: string;
  readonly ordinal: number;
  readonly status: ActiveContextRun["status"];
  readonly fresh: number | null;
  readonly user_message_id: string;
  readonly started_at: string | null;
  readonly continuation: string | null;
  readonly scheduled: number;
  readonly count: number;
}

interface ItemLocation {
  readonly threadId: ThreadId;
  readonly runId: RunId | null;
  readonly scheduledMessageId: MessageId | null;
}

const encodeThreadIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(ThreadId)));
const encodeMessageIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(MessageId)));
const COLD_CONTEXT_CACHE_LIMIT = 4096;

function classifyRunRow(row: RunRow) {
  const userMessageId = MessageId.make(row.user_message_id);
  return classifyActiveContextRun(
    {
      id: RunId.make(row.run_id),
      ordinal: row.ordinal,
      status: row.status,
      freshContext: row.fresh === 1,
      userMessageId,
      startedAt: row.started_at === null ? null : DateTime.makeUnsafe(row.started_at),
      ...(row.continuation === null
        ? {}
        : { restartContinuationOfRunId: RunId.make(row.continuation) }),
    },
    row.scheduled === 1 ? new Set([userMessageId]) : new Set(),
  );
}

export function makeActiveContextProjection(sql: SqlClient.SqlClient, generation: string) {
  // This is disposable projection data. Re-derive it on startup, including after an older
  // binary, a rebuild or offline maintenance has written the same database.
  const path = "$._activeContext";
  const projected = (threadPayload: Statement.Fragment, field: string) => sql`CASE
    WHEN json_extract(${threadPayload}, ${path + ".generation"}) = ${generation}
    THEN json_extract(${threadPayload}, ${path + field})
  END`;
  const projectedCount = (threadPayload: Statement.Fragment) => projected(threadPayload, ".count");
  const revision = (threadPayload: Statement.Fragment) =>
    sql`json_extract(${threadPayload}, ${path + ".revision"})`;
  const seed = (payload: Statement.Fragment, eventId: string) =>
    sql`json_set(${payload}, ${path}, json_object('revision', ${eventId}))`;
  const keepState = (payload: Statement.Fragment, previous: Statement.Fragment) => sql`CASE
    WHEN json_type(${previous}, ${path}) = 'object'
    THEN json_set(${payload}, ${path}, json_extract(${previous}, ${path}))
    ELSE ${payload}
  END`;
  const coldStates = new Map<
    ThreadId,
    { readonly revision: string | null; readonly state: ContextState }
  >();
  const cachedState = (threadId: ThreadId, stamp: string | null) => {
    const cached = coldStates.get(threadId);
    return cached?.revision === stamp ? cached.state : undefined;
  };
  const getState = (threadId: ThreadId) =>
    sql<{
      readonly boundary: number | null;
      readonly count: number | null;
      readonly previous_boundary: number | null;
      readonly previous_count: number | null;
      readonly revision: string | null;
    }>`
      SELECT ${projected(sql`payload_json`, ".boundary")} AS boundary,
        ${projectedCount(sql`payload_json`)} AS count,
        ${projected(sql`payload_json`, ".previousBoundary")} AS previous_boundary,
        ${projected(sql`payload_json`, ".previousCount")} AS previous_count,
        ${revision(sql`payload_json`)} AS revision
      FROM orchestration_v2_projection_threads
      WHERE thread_id = ${threadId}
    `.pipe(
      Effect.map(([row]): ContextState | undefined => {
        if (row === undefined) return undefined;
        if (row.boundary === null || row.count === null) return cachedState(threadId, row.revision);
        return {
          boundary: row.boundary,
          count: row.count,
          previous:
            row.previous_boundary === null || row.previous_count === null
              ? null
              : { boundary: row.previous_boundary, count: row.previous_count },
        };
      }),
    );

  const save = (threadId: ThreadId, state: ContextState, eventId: string) => sql`
    UPDATE orchestration_v2_projection_threads
    SET payload_json = json_set(payload_json, ${path}, json_object(
      'generation', ${generation}, 'revision', ${eventId},
      'boundary', ${state.boundary}, 'count', ${state.count},
      'previousBoundary', ${state.previous?.boundary ?? null},
      'previousCount', ${state.previous?.count ?? null}
    ))
    WHERE thread_id = ${threadId}
  `;

  const userMessageItems = (threadId: Statement.Fragment, messageId: Statement.Fragment) => sql`
    FROM orchestration_v2_projection_turn_items msg_item
      INDEXED BY orchestration_v2_projection_turn_items_message_ordinal_idx
    WHERE msg_item.thread_id = ${threadId}
      AND msg_item.type IN ('user_message', 'assistant_message')
      AND json_valid(msg_item.payload_json)
      AND json_extract(msg_item.payload_json, '$.messageId') = ${messageId}
      AND msg_item.type = 'user_message'
  `;
  const hasScheduledMessage = (threadId: Statement.Fragment, messageId: Statement.Fragment) => sql`(
    EXISTS (
      SELECT 1 FROM orchestration_v2_projection_messages msg
      WHERE msg.message_id = ${messageId}
        AND msg.thread_id = ${threadId}
        AND json_extract(msg.payload_json, '$.scheduledTaskId') IS NOT NULL
    ) OR EXISTS (
      SELECT 1 ${userMessageItems(threadId, messageId)}
        AND json_extract(msg_item.payload_json, '$.scheduledTaskId') IS NOT NULL
    )
  )`;

  const lookupScheduledMessageIds = Effect.fnUntraced(function* (
    threadId: ThreadId,
    messageIds: ReadonlyArray<MessageId>,
  ) {
    if (messageIds.length === 0) return new Set<MessageId>();
    const rows = yield* sql<{ readonly message_id: string }>`
      SELECT requested.value AS message_id
      FROM json_each(${encodeMessageIds(messageIds)}) requested
      WHERE ${hasScheduledMessage(sql`${threadId}`, sql`requested.value`)}
    `;
    return new Set(rows.map((row) => MessageId.make(row.message_id)));
  });

  const runRows = (where: Statement.Fragment) => sql<RunRow>`
    SELECT run.thread_id, run.run_id, run.ordinal, run.status,
      json_extract(run.payload_json, '$.freshContext') AS fresh,
      json_extract(run.payload_json, '$.userMessageId') AS user_message_id,
      json_extract(run.payload_json, '$.startedAt') AS started_at,
      json_extract(run.payload_json, '$.restartContinuationOfRunId') AS continuation,
      CASE WHEN json_extract(run.payload_json, '$.freshContext') = 1 THEN
        ${hasScheduledMessage(sql`run.thread_id`, sql`json_extract(run.payload_json, '$.userMessageId')`)}
      ELSE 0 END AS scheduled,
      COALESCE(counts.item_count, 0) AS count
    FROM orchestration_v2_projection_runs run
    LEFT JOIN orchestration_v2_projection_turn_item_counts counts
      ON counts.thread_id = run.thread_id AND counts.run_key = run.run_id
    WHERE ${where}
  `;

  const compute = Effect.fnUntraced(function* (threadIds: ReadonlyArray<ThreadId>) {
    const states = new Map<
      ThreadId,
      {
        boundary: number;
        count: number;
        previous: { boundary: number; count: number } | null;
      }
    >();
    if (threadIds.length === 0) return states;
    const selectedThreads = sql`(SELECT value FROM json_each(${encodeThreadIds(threadIds)}))`;
    for (const id of threadIds) states.set(id, { boundary: 0, count: 0, previous: null });
    const runs = (yield* runRows(sql`run.thread_id IN ${selectedThreads}`)).map((row) => ({
      threadId: ThreadId.make(row.thread_id),
      ordinal: row.ordinal,
      count: row.count,
      ...classifyRunRow(row),
    }));
    for (const run of runs) {
      const state = states.get(run.threadId);
      if (state === undefined || !run.startsContext) continue;
      if (run.ordinal > state.boundary) {
        state.previous = { boundary: state.boundary, count: 0 };
        state.boundary = run.ordinal;
      } else if (state.previous !== null && run.ordinal > state.previous.boundary) {
        state.previous.boundary = run.ordinal;
      }
    }
    const runless = yield* sql<{ readonly thread_id: string; readonly count: number }>`
      SELECT thread_id, item_count AS count FROM orchestration_v2_projection_turn_item_counts
      WHERE thread_id IN ${selectedThreads} AND run_key = ''
    `;
    for (const row of runless) {
      const state = states.get(ThreadId.make(row.thread_id));
      if (state?.boundary === 0) state.count = row.count;
      if (state?.previous?.boundary === 0) state.previous.count = row.count;
    }
    for (const run of runs) {
      const state = states.get(run.threadId);
      if (state === undefined || !run.counts) continue;
      if (run.ordinal >= state.boundary) state.count += run.count;
      if (state.previous !== null && run.ordinal >= state.previous.boundary)
        state.previous.count += run.count;
    }
    return states;
  });

  const resolveCounts = Effect.fnUntraced(function* (
    rows: ReadonlyArray<{ threadId: ThreadId; count: number | null; revision: string | null }>,
    cacheCold: boolean,
  ) {
    const counts = new Map<ThreadId, number>();
    const cold = new Map<ThreadId, string | null>();
    for (const row of rows) {
      const count =
        row.count ?? (cacheCold ? cachedState(row.threadId, row.revision)?.count : undefined);
      if (count === undefined) cold.set(row.threadId, row.revision);
      else counts.set(row.threadId, count);
    }
    for (const [threadId, state] of yield* compute([...cold.keys()])) {
      counts.set(threadId, state.count);
      if (cacheCold) {
        coldStates.set(threadId, { revision: cold.get(threadId) ?? null, state });
        const oldest = coldStates.keys().next();
        if (coldStates.size > COLD_CONTEXT_CACHE_LIMIT && !oldest.done)
          coldStates.delete(oldest.value);
      }
    }
    return counts;
  });

  const refresh = Effect.fnUntraced(function* (threadId: ThreadId, eventId: string) {
    const states = yield* compute([threadId]);
    yield* save(threadId, states.get(threadId)!, eventId);
  });

  const getRun = (runId: RunId) =>
    runRows(sql`run.run_id = ${runId}`).pipe(Effect.map((rows) => rows[0]));
  const getPromptRunIds = (threadId: ThreadId, messageId: MessageId) =>
    sql<{ readonly run_id: string }>`
      SELECT run_id FROM orchestration_v2_projection_messages
      WHERE message_id = ${messageId} AND thread_id = ${threadId} AND run_id IS NOT NULL
      UNION
      SELECT msg_item.run_id ${userMessageItems(sql`${threadId}`, sql`${messageId}`)}
        AND msg_item.run_id IS NOT NULL
    `.pipe(Effect.map((rows) => rows.map((row) => RunId.make(row.run_id))));
  const getRecordLocation = (
    type: "message.updated" | "turn-item.updated",
    id: MessageId | TurnItemId,
  ) =>
    sql<{
      readonly thread_id: string;
      readonly run_id: string | null;
      readonly scheduled_message_id: string | null;
    }>`${
      type === "message.updated"
        ? sql`SELECT thread_id, run_id, CASE
          WHEN json_extract(payload_json, '$.scheduledTaskId') IS NOT NULL THEN message_id
          END AS scheduled_message_id
        FROM orchestration_v2_projection_messages WHERE message_id = ${id}`
        : sql`SELECT thread_id, run_id, CASE
          WHEN type = 'user_message' AND json_extract(payload_json, '$.scheduledTaskId') IS NOT NULL
          THEN json_extract(payload_json, '$.messageId') END AS scheduled_message_id
        FROM orchestration_v2_projection_turn_items WHERE turn_item_id = ${id}`
    }`.pipe(
      Effect.map(([row]): ItemLocation | undefined =>
        row === undefined
          ? undefined
          : {
              threadId: ThreadId.make(row.thread_id),
              runId: row.run_id === null ? null : RunId.make(row.run_id),
              scheduledMessageId:
                row.scheduled_message_id === null ? null : MessageId.make(row.scheduled_message_id),
            },
      ),
    );

  const adjust = Effect.fnUntraced(function* (
    threadId: ThreadId,
    beforeRows: ReadonlyArray<RunRow>,
    afterRows: ReadonlyArray<RunRow>,
    runlessDelta: number,
    eventId: string,
  ) {
    const classify = (rows: ReadonlyArray<RunRow>) =>
      rows.map((row) => ({ ...row, ...classifyRunRow(row) }));
    const before = classify(beforeRows);
    const after = classify(afterRows);
    const starts = after.filter(
      (run) =>
        run.startsContext &&
        !before.some((old) => old.startsContext && old.ordinal === run.ordinal),
    );
    const ends = before.filter(
      (run) =>
        run.startsContext &&
        !after.some((next) => next.startsContext && next.ordinal === run.ordinal),
    );
    const sum = (runs: typeof before, boundary: number) =>
      runs.reduce(
        (count, run) => count + (run.counts && run.ordinal >= boundary ? run.count : 0),
        0,
      );
    const delta = (boundary: number) =>
      sum(after, boundary) - sum(before, boundary) + (boundary === 0 ? runlessDelta : 0);
    if (
      starts.length === 0 &&
      ends.length === 0 &&
      runlessDelta === 0 &&
      [...before, ...after].every((run) => delta(run.ordinal) === 0)
    )
      return;

    const state = yield* getState(threadId);
    if (state === undefined) return yield* refresh(threadId, eventId);
    const endsCurrent = ends.some((run) => run.ordinal === state.boundary);
    const newBoundary = starts.reduce((ordinal, run) => Math.max(ordinal, run.ordinal), 0);
    const previous = state.previous;
    const previousStillValid =
      previous !== null &&
      newBoundary <= previous.boundary &&
      !ends.some((run) => run.ordinal === previous.boundary);
    if (newBoundary > state.boundary) {
      const [later] = yield* sql`
        SELECT 1 FROM orchestration_v2_projection_runs
        WHERE thread_id = ${threadId} AND ordinal > ${newBoundary}
        LIMIT 1
      `;
      if (later !== undefined || endsCurrent || starts.length > 1)
        return yield* refresh(threadId, eventId);
      // Keep the old context so a scheduled marker arriving after this run can restore it.
      yield* save(
        threadId,
        {
          boundary: newBoundary,
          count: sum(after, newBoundary),
          previous: { boundary: state.boundary, count: state.count + delta(state.boundary) },
        },
        eventId,
      );
    } else if (endsCurrent) {
      if (!previousStillValid) return yield* refresh(threadId, eventId);
      yield* save(
        threadId,
        {
          ...previous,
          count: previous.count + delta(previous.boundary),
          previous: null,
        },
        eventId,
      );
    } else {
      const count = state.count + delta(state.boundary);
      const nextPrevious = previousStillValid
        ? { boundary: previous.boundary, count: previous.count + delta(previous.boundary) }
        : null;
      yield* save(threadId, { boundary: state.boundary, count, previous: nextPrevious }, eventId);
    }
  });

  const apply = <E, R>(event: ActiveContextEvent, write: Effect.Effect<void, E, R>) => {
    const update = Effect.gen(function* () {
      const threadId = event.payload.threadId;
      if (event.type === "run.created" || event.type === "run.updated") {
        const before = yield* getRun(event.payload.id);
        yield* write;
        const after = yield* getRun(event.payload.id);
        if (before !== undefined && before.thread_id !== threadId) {
          yield* adjust(ThreadId.make(before.thread_id), [before], [], 0, event.id);
        }
        yield* adjust(
          threadId,
          before?.thread_id === threadId ? [before] : [],
          after === undefined ? [] : [after],
          0,
          event.id,
        );
        return;
      }

      const item = event.type === "turn-item.updated";
      const before = yield* getRecordLocation(event.type, event.payload.id);
      const after = {
        threadId,
        runId: event.payload.runId,
        scheduledMessageId:
          event.type === "message.updated"
            ? event.payload.scheduledTaskId === undefined
              ? null
              : event.payload.id
            : event.payload.type === "user_message" && event.payload.scheduledTaskId !== undefined
              ? event.payload.messageId
              : null,
      };
      const moved = item && (before?.threadId !== threadId || before.runId !== after.runId);
      const markerChanged =
        (before?.scheduledMessageId ?? null) !== after.scheduledMessageId ||
        (after.scheduledMessageId !== null && before?.threadId !== threadId);
      if (!moved && !markerChanged) return yield* write;

      const locations = before === undefined ? [after] : [before, after];
      const runIds = new Set(locations.flatMap(({ runId }) => (runId === null ? [] : [runId])));
      const changedMarkers = new Map<ThreadId, Set<MessageId>>();
      if (markerChanged) {
        for (const location of locations) {
          const { scheduledMessageId, threadId } = location;
          if (scheduledMessageId === null) continue;
          const ids = changedMarkers.get(threadId) ?? new Set<MessageId>();
          ids.add(scheduledMessageId);
          changedMarkers.set(threadId, ids);
        }
      }
      for (const [threadId, ids] of changedMarkers) {
        for (const messageId of ids) {
          for (const runId of yield* getPromptRunIds(threadId, messageId)) runIds.add(runId);
        }
      }
      const readRuns = Effect.forEach(runIds, getRun).pipe(
        Effect.map((runs) => runs.filter((row) => row !== undefined)),
      );
      const beforeRuns = yield* readRuns;
      const unlinkedMarkers = new Map<ThreadId, Set<MessageId>>();
      for (const [threadId, ids] of changedMarkers) {
        const unlinked = [...ids].filter(
          (messageId) =>
            !beforeRuns.some(
              (run) => run.thread_id === threadId && run.user_message_id === messageId,
            ),
        );
        if (unlinked.length > 0) unlinkedMarkers.set(threadId, new Set(unlinked));
      }
      const oldMarkers = yield* Effect.forEach(unlinkedMarkers, ([id, ids]) =>
        lookupScheduledMessageIds(id, [...ids]).pipe(
          Effect.map((markers) => [id, markers] as const),
        ),
      );
      yield* write;
      const afterRuns = yield* readRuns;
      const previousMarkers = new Map(oldMarkers);
      for (const affected of new Set(locations.map((location) => location.threadId))) {
        const unlinked = unlinkedMarkers.get(affected);
        if (unlinked !== undefined) {
          const newMarkers = yield* lookupScheduledMessageIds(affected, [...unlinked]);
          if (
            [...unlinked].some(
              (id) => newMarkers.has(id) !== previousMarkers.get(affected)?.has(id),
            )
          ) {
            yield* refresh(affected, event.id);
            continue;
          }
        }
        const runlessDelta = item
          ? Number(after.threadId === affected && after.runId === null) -
            Number(before?.threadId === affected && before.runId === null)
          : 0;
        yield* adjust(
          affected,
          beforeRuns.filter((run) => run.thread_id === affected),
          afterRuns.filter((run) => run.thread_id === affected),
          runlessDelta,
          event.id,
        );
      }
    });
    return Effect.withFiber((fiber) =>
      Context.getOrUndefined(fiber.context, sql.transactionService) === undefined
        ? sql.withTransaction(update)
        : update,
    );
  };

  return {
    apply,
    lookupScheduledMessageIds,
    resolveCounts,
    keepState,
    projectedCount,
    revision,
    seed,
  };
}
