import { describe, expect, it, vi } from "vite-plus/test";
import {
  createRoomPelicanCueStore,
  restingPosesForRoom,
  turnItemPelicanCue,
} from "./useRoomPelicanCues";

type RoomSignals = Parameters<ReturnType<typeof createRoomPelicanCueStore>["update"]>[1];
type Member = NonNullable<ReturnType<RoomSignals["members"]["get"]>>;
type Item = Member["items"][number];
type CueItem = Parameters<typeof turnItemPelicanCue>[0];

function item(cue: Item["cue"], ordinal: number): Item {
  return { id: `item-${ordinal}`, ordinal, cue };
}

function member(overrides: Partial<Member> = {}): Member {
  return {
    live: true,
    generation: 1,
    phase: "running",
    items: [],
    latestOrdinal: -1,
    ...overrides,
  };
}

function room(
  members: [string, Member][],
  extra: Partial<Omit<RoomSignals, "members">> = {},
): RoomSignals {
  return { members: new Map(members), deliveries: new Map(), runningSteps: new Map(), ...extra };
}

function scheduler() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const store = createRoomPelicanCueStore();
  return {
    store,
    [Symbol.dispose]() {
      store.reset();
      vi.useRealTimers();
    },
  };
}

describe("pelican behavior mapping", () => {
  it.each<[Partial<CueItem> & Pick<CueItem, "type">, ReturnType<typeof turnItemPelicanCue>]>([
    [{ type: "file_search" }, "file_search"],
    [{ type: "web_search" }, "web_search"],
    [{ type: "dynamic_tool", toolSurface: "browser" }, "web_search"],
    [{ type: "file_change" }, "file_change"],
    [{ type: "command_execution", exitCode: 0 }, "command_execution"],
    [{ type: "command_execution", exitCode: 9 }, "error"],
    [{ type: "command_execution", outputIndicatesFailure: true, toolSurface: "browser" }, "error"],
    [{ type: "reasoning" }, "reasoning"],
    [{ type: "proposed_plan" }, "reasoning"],
    [{ type: "todo_list" }, "reasoning"],
    [{ type: "subagent" }, "subagent"],
    [{ type: "subagent", status: "completed" }, null],
    [{ type: "compaction" }, "compaction"],
    [{ type: "assistant_message", streaming: true }, "streaming"],
    [{ type: "assistant_message", streaming: false }, null],
    [{ type: "error" }, "error"],
  ])("maps %j to %s", (turnItem, cue) => {
    expect(turnItemPelicanCue({ status: "running", ...turnItem })).toBe(cue);
  });

  it("keeps pending, failed, busy and offline members visible through static poses", () => {
    const signals = room([
      ["approval", member({ phase: "approval" })],
      ["input", member({ phase: "input" })],
      ["offline", member({ phase: "offline" })],
      ["archived", member({ phase: "archived" })],
      ["busy", member({ items: [item("compaction", 1)] })],
      ["error", member({ phase: "idle", items: [item("error", 2)] })],
    ]);
    expect([...restingPosesForRoom(signals)]).toEqual([
      ["approval", "approval"],
      ["input", "input"],
      ["offline", "offline"],
      ["archived", "offline"],
      ["busy", "compaction"],
      ["error", "error"],
    ]);
  });
});

describe("room pelican cue scheduling", () => {
  it("preempts tools with P1, then P0, without retaining overlapping rigs", () => {
    using test = scheduler();
    const { store } = test;
    const a = member();
    const b = member();
    const webSearch = member({ items: [item("web_search", 1)], latestOrdinal: 1 });
    const queued = new Map([["command", { memberKey: "b", status: "queued" as const }]]);
    const running = new Map([["command", { memberKey: "b", status: "running" as const }]]);
    store.update(
      "room",
      room(
        [
          ["a", a],
          ["b", b],
        ],
        { deliveries: queued },
      ),
      false,
    );
    store.update(
      "room",
      room(
        [
          ["a", webSearch],
          ["b", b],
        ],
        { deliveries: queued },
      ),
      false,
    );
    expect(store.getSnapshot()).toMatchObject({ memberKey: "a", cue: "web_search" });
    const firstNonce = store.getSnapshot()!.nonce;

    store.update(
      "room",
      room(
        [
          ["a", webSearch],
          ["b", b],
        ],
        { deliveries: running },
      ),
      false,
    );
    expect(store.getSnapshot()).toMatchObject({ memberKey: "b", cue: "relay" });
    const approval = room([
      ["a", member({ ...webSearch, phase: "approval" })],
      ["b", b],
    ]);
    store.update("room", approval, false);
    expect(store.getSnapshot()).toMatchObject({ memberKey: "a", cue: "approval" });
    store.finish(firstNonce);
    expect(store.getSnapshot()?.cue).toBe("approval");
    store.finish(store.getSnapshot()!.nonce);
    expect(store.getSnapshot()).toBeNull();
    expect(restingPosesForRoom(approval).get("a")).toBe("approval");
  });

  it("merges P2 switches within 700 ms even if the first rig already ended", () => {
    using test = scheduler();
    const { store } = test;
    const search = item("file_search", 1);
    const write = item("file_change", 2);
    const run = item("command_execution", 3);
    store.update("room", room([["a", member()]]), false);
    store.update("room", room([["a", member({ items: [search], latestOrdinal: 1 })]]), false);
    store.finish(store.getSnapshot()!.nonce);
    vi.advanceTimersByTime(699);
    store.update(
      "room",
      room([["a", member({ items: [write, search], latestOrdinal: 2 })]]),
      false,
    );
    expect(store.getSnapshot()).toBeNull();
    vi.advanceTimersByTime(700);
    store.update(
      "room",
      room([["a", member({ items: [run, write, search], latestOrdinal: 3 })]]),
      false,
    );
    expect(store.getSnapshot()?.cue).toBe("command_execution");
  });

  it("baselines initial, newly added, switched, backfilled and reconnected members", () => {
    using test = scheduler();
    const { store } = test;
    const stream = item("streaming", 8);
    const error = item("error", 2);
    const history = member({ items: [stream], latestOrdinal: 8 });
    const backfilled = member({ ...history, items: [stream, error] });
    const waiting = member({ ...backfilled, phase: "input" });
    store.update("first", room([["a", history]]), false);
    store.update(
      "first",
      room([
        ["a", backfilled],
        ["b", waiting],
      ]),
      false,
    );
    expect(store.getSnapshot()).toBeNull();

    store.interact("first", "a", "winner");
    expect(store.getSnapshot()?.cue).toBe("winner");
    store.update("second", room([["a", waiting]]), false);
    expect(store.getSnapshot()).toBeNull();

    const failed = new Map([["delivery", { memberKey: "a", status: "failed" as const }]]);
    const reconnecting = room([["a", member({ ...waiting, live: false })]], { deliveries: failed });
    store.update("second", reconnecting, false);
    const nextStream = item("streaming", 10);
    const reconnected = member({
      ...waiting,
      generation: 2,
      items: [nextStream, stream, error],
      latestOrdinal: 10,
    });
    store.update("second", room([["a", reconnected]], { deliveries: failed }), false);
    expect(store.getSnapshot()).toBeNull();

    const nextError = item("error", 11);
    const warmReconnect = member({
      ...reconnected,
      generation: 3,
      items: [nextError, ...reconnected.items],
      latestOrdinal: 11,
    });
    store.update("second", room([["a", warmReconnect]]), false);
    expect(store.getSnapshot()).toBeNull();
    store.update("second", room([["a", member({ ...warmReconnect, phase: "approval" })]]), false);
    expect(store.getSnapshot()?.cue).toBe("approval");
  });

  it("plays only the first streaming update, a new relay step, and a delivery failure", () => {
    using test = scheduler();
    const { store } = test;
    const base = room([["a", member({ items: [item(null, 1)], latestOrdinal: 1 })]]);
    const speaking = room([["a", member({ items: [item("streaming", 1)], latestOrdinal: 1 })]]);
    store.update("room", base, false);
    store.update("room", speaking, false);
    expect(store.getSnapshot()?.cue).toBe("streaming");
    store.finish(store.getSnapshot()!.nonce);
    vi.advanceTimersByTime(700);
    store.update("room", speaking, false);
    expect(store.getSnapshot()).toBeNull();

    const relay = { ...speaking, runningSteps: new Map([["prompt:1", "a"]]) };
    store.update("room", relay, false);
    expect(store.getSnapshot()?.cue).toBe("relay");
    store.update(
      "room",
      { ...relay, deliveries: new Map([["command", { memberKey: "a", status: "failed" }]]) },
      false,
    );
    expect(store.getSnapshot()?.cue).toBe("error");
    vi.runAllTimers();
    expect(store.getSnapshot()).toBeNull();
  });

  it("uses an input cue for a new question and never queues motion while reduced motion is set", () => {
    using test = scheduler();
    const { store } = test;
    const idle = room([["a", member({ phase: "idle" })]]);
    const input = room([["a", member({ phase: "input" })]]);
    store.update("room", idle, false);
    store.update("room", input, false);
    expect(store.getSnapshot()?.cue).toBe("input");
    store.update("room", idle, true);
    store.update("room", input, true);
    expect(store.getSnapshot()).toBeNull();
    store.update("room", input, false);
    expect(store.getSnapshot()).toBeNull();
  });

  it("escalates rapid pokes through poke1, poke3, and poke5 and targets the interacted surface", () => {
    using test = scheduler();
    const { store } = test;
    store.poke("room", "a", "desk");
    expect(store.getSnapshot()).toMatchObject({ memberKey: "a", cue: "poke1", surface: "desk" });
    store.poke("room", "a", "desk");
    expect(store.getSnapshot()?.cue).toBe("poke1");
    store.poke("room", "a", "desk");
    expect(store.getSnapshot()?.cue).toBe("poke3");
    store.poke("room", "a", "desk");
    expect(store.getSnapshot()?.cue).toBe("poke1");
    store.poke("room", "a", "desk");
    expect(store.getSnapshot()?.cue).toBe("poke5");

    vi.advanceTimersByTime(5000);
    store.poke("room", "a", "timeline");
    expect(store.getSnapshot()).toMatchObject({
      memberKey: "a",
      cue: "poke1",
      surface: "timeline",
    });

    store.interact("room", "b", "relay", "desk");
    expect(store.getSnapshot()).toMatchObject({ memberKey: "b", cue: "relay", surface: "desk" });
  });
});
