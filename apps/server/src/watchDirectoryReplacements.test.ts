import * as NodeServices from "@effect/platform-node/NodeServices";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import { watchDirectoryPath } from "./watchDirectoryReplacements.ts";

const parentWatches = vi.hoisted(
  () => new Map<string, ((event: string, filename: string | null) => void) | undefined>(),
);

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const watch = (...args: Parameters<typeof actual.watch>) => {
    const [path, listener] = args;
    if (typeof path !== "string" || !parentWatches.has(path)) return actual.watch(...args);
    parentWatches.set(path, listener as (event: string, filename: string | null) => void);
    return { on: () => undefined, close: () => undefined };
  };
  return { ...actual, watch };
});

it.effect("remounts on directory identity changes and parent events without a filename", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-directory-replacement-" });
    const entry = path.join(parent, "home");
    const mounts = yield* Queue.unbounded<void>();
    yield* Effect.acquireRelease(
      Effect.sync(() => parentWatches.set(parent, undefined)),
      () => Effect.sync(() => parentWatches.delete(parent)),
    );
    yield* watchDirectoryPath(
      entry,
      Stream.fromEffect(Queue.offer(mounts, undefined)).pipe(
        Stream.drain,
        Stream.concat(Stream.never),
      ),
      Effect.succeed(false),
    ).pipe(Stream.runDrain, Effect.forkScoped);
    yield* Queue.take(mounts);
    const notify = parentWatches.get(parent);
    assert.isDefined(notify);

    yield* fs.makeDirectory(entry, { mode: 0o700 });
    notify("rename", "unrelated");
    yield* TestClock.adjust("1 millis");
    assert.equal(yield* Queue.size(mounts), 0);
    notify("rename", "home");
    yield* Queue.take(mounts);

    yield* fs.writeFileString(path.join(entry, "models_cache.json"), "{}");
    notify("change", "home");
    yield* TestClock.adjust("1 millis");
    assert.equal(yield* Queue.size(mounts), 0);

    yield* fs.chmod(entry, 0o700);
    notify("rename", "home");
    yield* TestClock.adjust("1 millis");
    assert.equal(yield* Queue.size(mounts), 0);

    notify("change", null);
    yield* Queue.take(mounts);

    yield* fs.rename(entry, path.join(parent, "previous"));
    yield* fs.makeDirectory(entry);
    notify("change", "home");
    yield* Queue.take(mounts);

    yield* fs.rename(entry, path.join(parent, "removed"));
    notify("rename", "home");
    yield* Queue.take(mounts);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.skipIf(!symlinksSupported)(
  "backs off stopped watches for an unchanged linked directory",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const base = yield* fs.makeTempDirectoryScoped();
      const entry = path.join(base, "linked");
      const first = path.join(base, "first", "themes");
      const second = path.join(base, "second", "themes");
      yield* fs.makeDirectory(first, { recursive: true });
      yield* fs.makeDirectory(second, { recursive: true });
      yield* fs.symlink(first, entry);
      const firstIdentity = yield* fs.stat(first);
      const secondIdentity = yield* fs.stat(second);
      let identity = firstIdentity;
      const events = yield* Queue.unbounded<"probe" | "refresh">();

      // An ended child emits a final refresh, as it does when registration fails.
      yield* watchDirectoryPath(entry, Stream.succeed(undefined), Effect.succeed(false)).pipe(
        Stream.runForEach(() => Queue.offer(events, "refresh")),
        Effect.provideService(
          FileSystem.FileSystem,
          FileSystem.FileSystem.of({
            ...fs,
            stat: (file) =>
              file === entry
                ? Queue.offer(events, "probe").pipe(Effect.map(() => identity))
                : fs.stat(file),
          }),
        ),
        Effect.forkScoped,
      );
      assert.deepEqual(
        yield* Queue.takeN(events, 10),
        // Each acquire stats too: the first, a retry after 1 tick, then after 2 more.
        [
          "probe",
          "probe",
          "refresh",
          "probe",
          "probe",
          "refresh",
          "probe",
          "probe",
          "probe",
          "refresh",
        ],
      );

      identity = secondIdentity;
      assert.deepEqual(yield* Queue.takeN(events, 3), ["probe", "probe", "refresh"]);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.skipIf(!symlinksSupported)(
  "rebuilds when a probe sees a tree other than the one the watches were acquired on",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const base = yield* fs.makeTempDirectoryScoped();
      const entry = path.join(base, "linked");
      const first = path.join(base, "first");
      const second = path.join(base, "second");
      yield* fs.makeDirectory(first);
      yield* fs.makeDirectory(second);
      yield* fs.symlink(first, entry);
      const a = yield* fs.stat(first);
      const b = yield* fs.stat(second);
      // Probe A, acquire A, probe B, swap back and acquire A, then B returns for the next probe.
      const identities = [a, a, b, a, b, b];
      const refreshes = yield* Queue.unbounded<void>();

      yield* watchDirectoryPath(
        entry,
        Stream.concat(Stream.succeed(undefined), Stream.never),
        Effect.succeed(false),
      ).pipe(
        Stream.runForEach(() => Queue.offer(refreshes, undefined)),
        Effect.provideService(
          FileSystem.FileSystem,
          FileSystem.FileSystem.of({
            ...fs,
            stat: (file) =>
              file === entry ? Effect.sync(() => identities.shift() ?? b) : fs.stat(file),
          }),
        ),
        Effect.forkScoped,
      );
      yield* Queue.takeN(refreshes, 3);
      assert.deepEqual(identities, []);
    }).pipe(Effect.provide(NodeServices.layer)),
);
