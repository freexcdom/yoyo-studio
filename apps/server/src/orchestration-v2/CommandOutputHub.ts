import {
  isOrchestrationV2WorkActive,
  OrchestrationV2CommandOutputError,
  type OrchestrationV2CommandOutputFrame,
  type OrchestrationV2SubscribeCommandOutputInput,
  type OrchestrationV2TurnItem,
  type ThreadId,
} from "@t3tools/contracts";
import {
  appendTerminalOutput,
  EMPTY_TERMINAL_OUTPUT,
  type TerminalOutputState,
  terminalOutputResumeText,
} from "@t3tools/shared/terminalOutput";
import { commandItemOutput, commandOutputTail } from "@t3tools/shared/commandOutput";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

/** Output bypasses orchestration events; expanded rows receive tails, coalesced appends, then persisted output. */

/** Fastest a subscriber receives frames while output flows. */
const COMMAND_OUTPUT_FRAME_INTERVAL_MS = 100;
/** After a subscriber falls behind and is sent the whole tail, it waits this long. */
const COMMAND_OUTPUT_REPLACE_INTERVAL_MS = 500;
/** Raw text a subscriber may accumulate before it is sent the tail instead. */
const COMMAND_OUTPUT_MAX_APPEND_CHARS = 16 * 1024;
/** Evict the least recently written command beyond this limit. */
const MAX_LIVE_COMMANDS = 64;
/** Retain finished tails for settlements that omit output. */
const MAX_FINISHED_COMMANDS = 16;
/** Bound per-thread last-output timestamps kept for silence detection. */
const MAX_TRACKED_ACTIVITY_THREADS = 256;
/** Coalesce activity notifications under high-throughput command streams. */
const COMMAND_OUTPUT_ACTIVITY_COALESCE_MS = 1_000;

interface Subscriber {
  pendingAppend: string;
  needsReplace: boolean;
  /** `needsReplace` was caused by the subscriber falling behind. */
  overflowed: boolean;
  readonly wake: Queue.Queue<void>;
}

export type CommandOutputTarget = OrchestrationV2SubscribeCommandOutputInput;

export type CommandOutputActivityListener = (
  threadId: ThreadId,
  atMs: number,
) => Effect.Effect<void>;

export interface CommandOutputHubShape {
  readonly append: (input: CommandOutputTarget & { readonly chunk: string }) => Effect.Effect<void>;
  /** Retains the tail briefly for settlements without output; otherwise rows use persisted output. */
  readonly finish: (input: CommandOutputTarget) => Effect.Effect<void>;
  readonly subscribe: (
    input: CommandOutputTarget,
  ) => Stream.Stream<OrchestrationV2CommandOutputFrame, OrchestrationV2CommandOutputError>;
  /** Last epoch millis when a non-empty command output chunk arrived for `threadId`, or `null`. */
  readonly lastOutputAt: (threadId: ThreadId) => Effect.Effect<number | null>;
  /** Registers a throttled listener fired when non-empty command output arrives; returns unsubscribe. */
  readonly onActivity: (listener: CommandOutputActivityListener) => Effect.Effect<() => void>;
}

export class CommandOutputHub extends Context.Service<CommandOutputHub, CommandOutputHubShape>()(
  "t3/orchestration-v2/CommandOutputHub",
) {}

const isCommandOutputError = Schema.is(OrchestrationV2CommandOutputError);

function commandKey(target: CommandOutputTarget): string {
  return `${target.threadId}\u0000${target.itemId}`;
}

function setBounded<K, V>(
  map: Map<K, V>,
  key: K,
  value: V,
  max: number,
  onEvict?: (key: K) => void,
): void {
  map.delete(key);
  map.set(key, value);
  if (map.size <= max) return;
  const oldest = map.keys().next().value!;
  map.delete(oldest);
  onEvict?.(oldest);
}

export const make = Effect.gen(function* () {
  const eventSink = yield* EventSink.EventSinkV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const tails = new Map<string, TerminalOutputState>();
  const finished = new Map<string, TerminalOutputState>();
  const subscribers = new Map<string, Set<Subscriber>>();
  const lastOutputAtByThreadId = new Map<ThreadId, number>();
  const lastNotifiedAtByThreadId = new Map<ThreadId, number>();
  const activityListeners = new Set<CommandOutputActivityListener>();

  const wakeAll = (key: string, chunk: string) =>
    Effect.forEach(
      subscribers.get(key) ?? [],
      (subscriber) => {
        if (!subscriber.needsReplace) {
          subscriber.pendingAppend += chunk;
          if (subscriber.pendingAppend.length > COMMAND_OUTPUT_MAX_APPEND_CHARS) {
            subscriber.needsReplace = true;
            subscriber.overflowed = true;
            subscriber.pendingAppend = "";
          }
        }
        return Queue.offer(subscriber.wake, undefined);
      },
      { discard: true },
    );

  const append: CommandOutputHubShape["append"] = Effect.fn("CommandOutputHub.append")(function* ({
    chunk,
    ...target
  }: CommandOutputTarget & { readonly chunk: string }) {
    if (chunk.length === 0) return;
    const now = yield* Clock.currentTimeMillis;
    setBounded(lastOutputAtByThreadId, target.threadId, now, MAX_TRACKED_ACTIVITY_THREADS);
    const key = commandKey(target);
    const tail = appendTerminalOutput(tails.get(key) ?? EMPTY_TERMINAL_OUTPUT, chunk);
    setBounded(tails, key, tail, MAX_LIVE_COMMANDS, (oldest) => {
      // Eviction invalidates viewers' state; resync on their next frame.
      for (const subscriber of subscribers.get(oldest) ?? []) {
        subscriber.needsReplace = true;
        subscriber.pendingAppend = "";
      }
    });
    yield* wakeAll(key, chunk);
    if (activityListeners.size === 0) return;
    const lastNotified = lastNotifiedAtByThreadId.get(target.threadId);
    if (
      lastNotified !== undefined &&
      now >= lastNotified &&
      now - lastNotified < COMMAND_OUTPUT_ACTIVITY_COALESCE_MS
    ) {
      return;
    }
    setBounded(lastNotifiedAtByThreadId, target.threadId, now, MAX_TRACKED_ACTIVITY_THREADS);
    for (const listener of activityListeners) {
      yield* listener(target.threadId, now).pipe(Effect.ignoreCause);
    }
  });

  const lastOutputAt: CommandOutputHubShape["lastOutputAt"] = (threadId) =>
    Effect.sync(() => lastOutputAtByThreadId.get(threadId) ?? null);

  const onActivity: CommandOutputHubShape["onActivity"] = (listener) =>
    Effect.sync(() => {
      activityListeners.add(listener);
      return () => {
        activityListeners.delete(listener);
      };
    });

  const finish: CommandOutputHubShape["finish"] = (target) =>
    Effect.sync(() => {
      const key = commandKey(target);
      const tail = tails.get(key);
      if (tail === undefined) return;
      tails.delete(key);
      setBounded(finished, key, tail, MAX_FINISHED_COMMANDS);
    });

  const subscribe: CommandOutputHubShape["subscribe"] = (target) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const key = commandKey(target);
        const wake = yield* Queue.sliding<void>(1);
        const subscriber: Subscriber = {
          pendingAppend: "",
          needsReplace: true,
          overflowed: false,
          wake,
        };
        // Subscribe before reading to avoid losing intervening chunks.
        const keySubscribers = subscribers.get(key) ?? new Set<Subscriber>();
        keySubscribers.add(subscriber);
        subscribers.set(key, keySubscribers);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            keySubscribers.delete(subscriber);
            if (keySubscribers.size === 0 && subscribers.get(key) === keySubscribers) {
              subscribers.delete(key);
            }
          }),
        );

        // Persisted items provide settlement and final output; snapshot-only providers (ACP, Pi) also stream here.
        let snapshotItem:
          | Extract<OrchestrationV2TurnItem, { type: "command_execution" }>
          | undefined;
        let lost: Cause.Cause<unknown> | undefined;
        let settled: Extract<OrchestrationV2TurnItem, { type: "command_execution" }> | undefined;
        const observe = (item: OrchestrationV2TurnItem | undefined) =>
          Effect.suspend(() => {
            if (item === undefined || item.type !== "command_execution") return Effect.void;
            if (!isOrchestrationV2WorkActive(item.status)) {
              settled = item;
            } else if (
              item.output !== undefined &&
              (item.output !== snapshotItem?.output ||
                item.storedOutput?.tail?.text !== snapshotItem?.storedOutput?.tail?.text ||
                item.storedOutput?.tail?.truncated !== snapshotItem?.storedOutput?.tail?.truncated)
            ) {
              snapshotItem = item;
            } else {
              return Effect.void;
            }
            subscriber.needsReplace = true;
            return Queue.offer(wake, undefined);
          });
        const fromSequence = yield* eventSink.latestSequence({ threadId: target.threadId });
        yield* eventSink
          .stream({
            threadId: target.threadId,
            afterSequence: fromSequence,
            eventType: "turn-item.updated",
          })
          .pipe(
            Stream.runForEach((stored) =>
              stored.event.type === "turn-item.updated" && stored.event.payload.id === target.itemId
                ? observe(stored.event.payload)
                : Effect.void,
            ),
            // A lost event stream cannot settle the row; end with an error.
            Effect.catchCause((cause) =>
              Effect.sync(() => {
                lost = cause;
              }).pipe(Effect.andThen(Queue.offer(wake, undefined))),
            ),
            Effect.forkScoped,
          );
        const item = yield* projections.getTurnItem(target);
        // Non-command rows would hold output subscriptions open forever.
        if (item === null || item.type !== "command_execution") {
          return yield* new OrchestrationV2CommandOutputError({
            threadId: target.threadId,
            message: "No such command.",
          });
        }
        yield* observe(item);
        yield* Queue.offer(wake, undefined);

        let lastFrameAt: number | undefined;
        let throttle = COMMAND_OUTPUT_FRAME_INTERVAL_MS;
        const nextFrame = Effect.gen(function* (): Effect.fn.Return<
          OrchestrationV2CommandOutputFrame,
          OrchestrationV2CommandOutputError
        > {
          yield* Queue.take(wake);
          if (lost !== undefined) {
            return yield* new OrchestrationV2CommandOutputError({
              threadId: target.threadId,
              message: "Lost the thread's event stream.",
              cause: Cause.squash(lost),
            });
          }
          const now = yield* Clock.currentTimeMillis;
          if (lastFrameAt !== undefined && now - lastFrameAt < throttle) {
            yield* Effect.sleep(throttle - (now - lastFrameAt));
          }
          lastFrameAt = yield* Clock.currentTimeMillis;
          throttle = COMMAND_OUTPUT_FRAME_INTERVAL_MS;
          const tail = tails.get(key) ?? finished.get(key);
          if (settled !== undefined) {
            if (settled.output === undefined && tail !== undefined) {
              return {
                kind: "replace",
                text: tail.text,
                truncated: tail.truncated,
                running: false,
              };
            }
            return {
              kind: "replace",
              ...(settled.storedOutput?.tail ?? commandOutputTail(commandItemOutput(settled))),
              running: false,
            };
          }
          if (subscriber.needsReplace || tail === undefined) {
            if (subscriber.overflowed) throttle = COMMAND_OUTPUT_REPLACE_INTERVAL_MS;
            subscriber.needsReplace = false;
            subscriber.overflowed = false;
            subscriber.pendingAppend = "";
            if (tail === undefined) {
              return {
                kind: "replace",
                ...(snapshotItem?.storedOutput?.tail ?? commandOutputTail(snapshotItem?.output)),
                running: true,
              };
            }
            // Include terminal state so clients interpret later appends identically.
            return {
              kind: "replace",
              text: terminalOutputResumeText(tail),
              truncated: tail.truncated,
              running: true,
            };
          }
          const text = subscriber.pendingAppend;
          subscriber.pendingAppend = "";
          return { kind: "append", text, truncated: tail.truncated, running: true };
        });
        return Stream.fromEffectRepeat(nextFrame).pipe(
          Stream.filter((frame) => frame.kind !== "append" || frame.text.length > 0),
          Stream.takeUntil((frame) => !frame.running),
        );
      }).pipe(
        Effect.mapError((cause) =>
          isCommandOutputError(cause)
            ? cause
            : new OrchestrationV2CommandOutputError({
                threadId: target.threadId,
                message: "Failed to read command output.",
                cause,
              }),
        ),
      ),
    );

  return CommandOutputHub.of({ append, finish, subscribe, lastOutputAt, onActivity });
});

export const layer: Layer.Layer<
  CommandOutputHub,
  never,
  EventSink.EventSinkV2 | ProjectionStore.ProjectionStoreV2
> = Layer.effect(CommandOutputHub, make);
