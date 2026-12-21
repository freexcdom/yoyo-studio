import { isPendingRoomMessage } from "./storage";
import type { StoredRoomsState } from "./storage";

type ExecutionOwner = { readonly roomId: string; readonly userMessageId: string };

export function isRoomExecutionSettled(state: StoredRoomsState, owner: ExecutionOwner): boolean {
  if (!state.rooms.some(({ id }) => id === owner.roomId)) return true;
  const message = state.messages[owner.roomId]?.find(({ id }) => id === owner.userMessageId);
  return message?.kind === "user" && !isPendingRoomMessage(message);
}

const REPLAY_WINDOW_MS = 5 * 60_000;
const RECENT_COMMAND_LIMIT = 1_024;

export function createRoomDispatchBookkeeping(now = Date.now, recentLimit = RECENT_COMMAND_LIMIT) {
  const inFlight = new Map<string, ExecutionOwner>();
  const recent = new Map<string, number>();

  const retire = (commandId: string) => {
    if (!inFlight.delete(commandId)) return;
    recent.set(commandId, now() + REPLAY_WINDOW_MS);
    if (recent.size > recentLimit) {
      const oldest = recent.keys().next();
      if (!oldest.done) recent.delete(oldest.value);
    }
  };

  return {
    has(commandId: string) {
      if (inFlight.has(commandId)) return true;
      const expiresAt = recent.get(commandId);
      if (expiresAt === undefined) return false;
      if (expiresAt > now()) return true;
      recent.delete(commandId);
      return false;
    },
    begin(commandId: string, owner: ExecutionOwner) {
      recent.delete(commandId);
      inFlight.set(commandId, owner);
    },
    retire,
    settle(state: StoredRoomsState) {
      for (const [commandId, owner] of inFlight) {
        if (isRoomExecutionSettled(state, owner)) retire(commandId);
      }
    },
    cancel(userMessageId: string) {
      for (const [commandId, owner] of inFlight) {
        if (owner.userMessageId === userMessageId) retire(commandId);
      }
    },
    retireAll() {
      for (const commandId of inFlight.keys()) retire(commandId);
    },
  };
}

export function createRoomCommitTracker() {
  const pending = new Map<string, { count: number; generation: number }>();
  return {
    begin(userMessageId: string) {
      const entry = pending.get(userMessageId) ?? { count: 0, generation: 0 };
      entry.count++;
      pending.set(userMessageId, entry);
      const generation = entry.generation;
      return () => {
        if (--entry.count === 0) pending.delete(userMessageId);
        return entry.generation !== generation;
      };
    },
    cancel(userMessageId: string) {
      const entry = pending.get(userMessageId);
      if (entry) entry.generation++;
    },
    cancelAll() {
      for (const entry of pending.values()) entry.generation++;
    },
  };
}
