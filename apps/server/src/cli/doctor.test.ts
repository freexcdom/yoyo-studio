// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { assert, it } from "@effect/vitest";
import type * as Cause from "effect/Cause";
import * as Console from "effect/Console";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Terminal from "effect/Terminal";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as TestConsole from "effect/testing/TestConsole";

import * as BootService from "../cloud/bootService.ts";
import { runDoctor } from "./doctor.ts";
import * as DatabaseMaintenanceModule from "../persistence/DatabaseMaintenance.ts";
import { DatabaseMaintenance } from "../persistence/DatabaseMaintenance.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import { acquireServerOwnership } from "../serverOwnership.ts";
import { makePersistedServerRuntimeState } from "../serverRuntimeState.ts";

// An empty home, so no boot service unit installed on this machine is read.
const layerHost = Layer.mergeAll(
  ProcessRunner.layer,
  Layer.effect(
    HostProcess.HomeDirectory,
    Effect.gen(function* () {
      return yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    }),
  ),
  Layer.succeed(HostProcess.Environment, {}),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

it.effect(
  "--fix locks the home while the service is paused, names a server that holds it, keeps the V1 database, and --dry-run changes nothing",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-doctor-" });
      const serverRuntimeStatePath = path.join(stateDir, "server-runtime.json");
      const calls: string[] = [];
      const services =
        yield* Effect.context<Effect.Services<ReturnType<typeof acquireServerOwnership>>>();
      // Stands in for a server launched for the same home, for example over SSH.
      const startServer = Effect.scoped(acquireServerOwnership(serverRuntimeStatePath)).pipe(
        Effect.result,
        Effect.map((result) =>
          calls.push(result._tag === "Success" ? "server started" : result.failure._tag),
        ),
        Effect.provide(services),
      );
      const doctor = (dryRun: boolean) =>
        runDoctor(
          { dbPath: path.join(stateDir, "statev2.sqlite"), serverRuntimeStatePath },
          { fix: true, dryRun, interactive: false },
        ).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.mock(BootService.BootService)({
                withStopped: (operation) =>
                  Effect.sync(() => calls.push("pause")).pipe(
                    Effect.andThen(operation),
                    Effect.ensuring(Effect.sync(() => calls.push("resume"))),
                  ),
              }),
              Layer.succeed(DatabaseMaintenance, {
                inspect: () =>
                  Effect.succeed({
                    databaseBytes: 2000,
                    reclaimableBytes: 1000,
                    incrementalVacuumEnabled: false,
                    legacyDatabaseBytes: 4000,
                    legacyOnlyRecords: { projects: 0, threads: 0 },
                  }),
                compact: () =>
                  startServer.pipe(
                    Effect.map(() => {
                      calls.push("compact");
                      return {
                        beforeBytes: 2000,
                        afterBytes: 1000,
                        deletedEventCount: 1,
                        deletedReceiptCount: 0,
                      };
                    }),
                  ),
                removeLegacyDatabase: () => Effect.sync(() => calls.push("remove legacy")),
              }),
            ),
          ),
        );
      yield* doctor(true);
      assert.deepEqual(calls, []);
      yield* doctor(false);
      yield* startServer;
      assert.deepEqual(calls, [
        "pause",
        "ServerAlreadyRunningError",
        "compact",
        "resume",
        "server started",
      ]);

      calls.length = 0;
      const state = yield* makePersistedServerRuntimeState({
        config: { host: undefined, devUrl: undefined },
        port: 3773,
      });
      const refused = yield* Effect.scoped(
        acquireServerOwnership(serverRuntimeStatePath).pipe(
          Effect.tap((owner) => owner.publish(state)),
          Effect.andThen(doctor(false)),
        ),
      ).pipe(Effect.flip);
      assert.equal(
        refused.message,
        `Stop T3 Code server process ${state.pid}, which the background service did not start, before repairing the database.`,
      );
      assert.deepEqual(calls, ["pause", "resume"]);
    }).pipe(Effect.provide(layerHost)),
);

it.effect("reports sizes just under the next unit in that unit", () =>
  Effect.gen(function* () {
    yield* runDoctor(
      { dbPath: "/test/statev2.sqlite", serverRuntimeStatePath: "/test/server-runtime.json" },
      { fix: false, dryRun: true },
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(BootService.BootService)({}),
          Layer.mock(DatabaseMaintenance)({
            inspect: () =>
              Effect.succeed({
                databaseBytes: 1024 ** 3 - 4096,
                reclaimableBytes: 1024 ** 2 - 512,
                incrementalVacuumEnabled: true,
                legacyDatabaseBytes: null,
                legacyOnlyRecords: null,
              }),
          }),
        ),
      ),
    );
    const [summary] = yield* TestConsole.logLines;
    assert.strictEqual(summary, "Database: 1.00 GiB, 1.0 MiB reclaimable.");
  }).pipe(Effect.provide(Layer.merge(layerHost, TestConsole.layer))),
);

it.effect("warns how long reclaiming can take and reports each step with its elapsed time", () =>
  Effect.gen(function* () {
    const output: string[] = [];
    const steps = [
      ["prune-events", "65 seconds"],
      ["vacuum", "701 seconds"],
      ["rebuild-search", "1 second"],
      ["checkpoint", "1 second"],
    ] as const;
    const stateDir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    const path = yield* Path.Path;
    yield* runDoctor(
      {
        dbPath: path.join(stateDir, "statev2.sqlite"),
        serverRuntimeStatePath: path.join(stateDir, "server-runtime.json"),
      },
      { fix: true, dryRun: false, interactive: false },
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(BootService.BootService)({
            withStopped: (operation) =>
              Effect.sync(() => output.push("<pause>")).pipe(
                Effect.andThen(operation),
                Effect.ensuring(Effect.sync(() => output.push("<resume>"))),
              ),
          }),
          Layer.succeed(DatabaseMaintenance, {
            inspect: () =>
              Effect.succeed({
                databaseBytes: 12.8 * 1024 ** 3,
                reclaimableBytes: 0,
                incrementalVacuumEnabled: false,
                legacyDatabaseBytes: null,
                legacyOnlyRecords: null,
              }),
            compact: (_databasePath, onStep) =>
              Effect.gen(function* () {
                for (const [step, duration] of steps) {
                  if (onStep) yield* onStep(step);
                  yield* TestClock.adjust(duration);
                }
                return {
                  beforeBytes: 12.8 * 1024 ** 3,
                  afterBytes: 12.8 * 1024 ** 3,
                  deletedEventCount: 0,
                  deletedReceiptCount: 0,
                };
              }),
            removeLegacyDatabase: () => Effect.void,
          }),
        ),
      ),
      Effect.provideService(Console.Console, {
        ...globalThis.console,
        log: (...args: ReadonlyArray<unknown>) => {
          output.push(...args.join(" ").split("\n"));
        },
      }),
    );

    const paused = output.indexOf("<pause>");
    const resumed = output.indexOf("<resume>");
    assert.isAbove(paused, -1, "the repair must run with the service paused");
    const beforePause = output.slice(0, paused).join("\n");
    const description = beforePause.slice(beforePause.indexOf("Reclaim database space"));
    assert.include(description, "12.80 GiB", "the repair must state the database size up front");
    assert.match(description, /hour/, "the repair must warn it can take over an hour");
    const progress = output
      .slice(paused + 1, resumed)
      .filter((line) => line.trim() !== "" && !line.trim().startsWith("Done"))
      .map((line) => /\[(\d+:\d{2})\]/.exec(line)?.[1] ?? `unprefixed: ${line}`);
    assert.deepEqual(
      progress,
      ["0:00", "1:05", "12:46", "12:47"],
      "each compaction step must print one line with the elapsed time as it starts",
    );
  }).pipe(Effect.provide(layerHost)),
);

it.effect(
  "inspect and runDoctor detect owned leftover staged legacy databases and clean them up",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-doctor-leftover-" });
      const dbPath = path.join(stateDir, "statev2.sqlite");
      const legacyPath = path.join(stateDir, "state.sqlite");
      const serverRuntimeStatePath = path.join(stateDir, "server-runtime.json");
      yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(dbPath)));
      yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(legacyPath)));

      // Produce a real leftover owned staging directory via a read-only handle pin.
      let stagedPath: string | undefined;
      let stageDir: string | undefined;
      let pinnedReader: NodeSqlite.DatabaseSync | undefined;
      const pinFail = yield* Effect.flatMap(DatabaseMaintenance, (s) =>
        s.removeLegacyDatabase(dbPath),
      ).pipe(
        Effect.provide(Layer.fresh(DatabaseMaintenanceModule.layer)),
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          rename: (from, to) =>
            Effect.gen(function* () {
              if (from === legacyPath) {
                stagedPath = to;
                stageDir = path.dirname(to);
              }
              yield* fs.rename(from, to);
            }),
          remove: (target, options) =>
            Effect.gen(function* () {
              if (
                pinnedReader === undefined &&
                stagedPath !== undefined &&
                (target === stagedPath || target === stageDir)
              ) {
                pinnedReader = new NodeSqlite.DatabaseSync(stagedPath, { readOnly: true });
                pinnedReader.exec("SELECT 1 FROM sqlite_master LIMIT 1;");
              }
              yield* fs.remove(target, options);
            }),
        }),
        Effect.flip,
      );
      pinnedReader?.close();
      assert.equal(pinFail._tag, "LegacyDatabaseRemoveError");
      assert.isTrue(yield* fs.exists(stagedPath!));

      // inspect() must report the owned leftover staged legacy database across original, uppercase, and junction paths.
      const junctionDir = path.join(path.dirname(stateDir), `${path.basename(stateDir)}-alias`);
      NodeFS.symlinkSync(
        stateDir,
        junctionDir,
        HostProcess.Platform.defaultValue() === "win32" ? "junction" : "dir",
      );
      try {
        const inspectWith = (candidate: string) =>
          Effect.flatMap(DatabaseMaintenance, (s) => s.inspect(candidate)).pipe(
            Effect.provide(Layer.fresh(DatabaseMaintenanceModule.layer)),
            Effect.provideService(HostProcess.Platform, "win32"),
          );
        const inspected = yield* inspectWith(dbPath);
        assert.isNotNull(inspected.legacyDatabaseBytes);
        assert.isAbove(inspected.legacyDatabaseBytes ?? 0, 0);
        assert.deepEqual(inspected.legacyOnlyRecords, { projects: 0, threads: 0 });

        for (const aliasDb of [dbPath.toUpperCase(), path.join(junctionDir, "statev2.sqlite")]) {
          const dryOutput: string[] = [];
          yield* runDoctor(
            { dbPath: aliasDb, serverRuntimeStatePath },
            { fix: false, dryRun: true, interactive: false },
          ).pipe(
            Effect.provide(
              Layer.mergeAll(
                Layer.mock(BootService.BootService)({}),
                Layer.fresh(DatabaseMaintenanceModule.layer),
              ),
            ),
            Effect.provideService(HostProcess.Platform, "win32"),
            Effect.provideService(Console.Console, {
              ...globalThis.console,
              log: (...args: ReadonlyArray<unknown>) => {
                dryOutput.push(...args.join(" ").split("\n"));
              },
            }),
          );
          const dryJoined = dryOutput.join("\n");
          assert.notInclude(dryJoined, "Nothing to repair.");
          assert.include(dryJoined, "Delete the database from before 0.1.0");
        }
      } finally {
        NodeFS.rmSync(junctionDir, { force: true });
      }

      // runDoctor(interactive=true, fix=false) must present the legacy cleanup and execute it when chosen.
      const output: string[] = [];
      const terminal = Terminal.make({
        columns: Effect.succeed(80),
        rows: Effect.succeed(24),
        size: Queue.unbounded<Terminal.Size, Cause.Done>(),
        readInput: Effect.gen(function* () {
          const input = yield* Queue.unbounded<Terminal.UserInput, Cause.Done>();
          yield* Queue.offer(input, {
            input: Option.some(" "),
            key: { name: "space", ctrl: false, meta: false, shift: false },
          });
          yield* Queue.offer(input, {
            input: Option.some("\r"),
            key: { name: "return", ctrl: false, meta: false, shift: false },
          });
          return input;
        }),
        readLine: Effect.succeed(""),
        display: () => Effect.void,
      });

      yield* runDoctor(
        { dbPath, serverRuntimeStatePath },
        { fix: false, dryRun: false, interactive: true },
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(BootService.BootService)({}),
            Layer.fresh(DatabaseMaintenanceModule.layer),
          ),
        ),
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(Terminal.Terminal, terminal),
        Effect.provideService(Console.Console, {
          ...globalThis.console,
          log: (...args: ReadonlyArray<unknown>) => {
            output.push(...args.join(" ").split("\n"));
          },
        }),
      );

      const joined = output.join("\n");
      assert.notInclude(joined, "Nothing to repair.");
      assert.include(joined, "Delete the database from before 0.1.0");
      assert.include(joined, "Deleted the database from before 0.1.0.");
      assert.isFalse(yield* fs.exists(stageDir!));
    }).pipe(Effect.provide(layerHost)),
);

it.effect(
  "second runDoctor reports Nothing to repair and preserves a newly created DB at retired recoveryPath",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-doctor-no-misid-" });
      const dbPath = path.join(stateDir, "statev2.sqlite");
      const legacyPath = path.join(stateDir, "state.sqlite");
      const serverRuntimeStatePath = path.join(stateDir, "server-runtime.json");
      yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(dbPath)));
      yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(legacyPath)));

      let recoveryPath: string | undefined;
      let oldStageDir: string | undefined;
      let pinnedReader: NodeSqlite.DatabaseSync | undefined;
      const pinFail = yield* Effect.flatMap(DatabaseMaintenance, (s) =>
        s.removeLegacyDatabase(dbPath),
      ).pipe(
        Effect.provide(Layer.fresh(DatabaseMaintenanceModule.layer)),
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          rename: (from, to) =>
            Effect.gen(function* () {
              if (from === legacyPath) {
                recoveryPath = to;
                oldStageDir = path.dirname(to);
              }
              yield* fs.rename(from, to);
            }),
          remove: (target, options) =>
            Effect.gen(function* () {
              if (
                pinnedReader === undefined &&
                recoveryPath !== undefined &&
                (target === recoveryPath || target === oldStageDir)
              ) {
                pinnedReader = new NodeSqlite.DatabaseSync(recoveryPath, { readOnly: true });
                pinnedReader.exec("SELECT 1 FROM sqlite_master LIMIT 1;");
              }
              yield* fs.remove(target, options);
            }),
        }),
        Effect.flip,
      );
      pinnedReader?.close();
      assert.equal(pinFail._tag, "LegacyDatabaseRemoveError");

      let reStagedPath: string | undefined;
      let recreated = false;
      const firstRetry = yield* Effect.flatMap(DatabaseMaintenance, (s) =>
        s.removeLegacyDatabase(dbPath),
      ).pipe(
        Effect.provide(Layer.fresh(DatabaseMaintenanceModule.layer)),
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          rename: (from, to) =>
            Effect.gen(function* () {
              if (from === recoveryPath) reStagedPath = to;
              yield* fs.rename(from, to);
            }),
          exists: (target) =>
            Effect.gen(function* () {
              if (
                reStagedPath !== undefined &&
                !(yield* fs.exists(`${recoveryPath!}.remove-lock`)) &&
                target === recoveryPath &&
                !recreated
              ) {
                recreated = true;
                yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(recoveryPath!)));
              }
              return yield* fs.exists(target);
            }),
        }),
        Effect.flip,
      );
      assert.isTrue(recreated);
      assert.equal(firstRetry._tag, "DatabaseInUseError");
      const recreatedBytes = yield* fs.readFile(recoveryPath!);

      const output: string[] = [];
      const terminal = Terminal.make({
        columns: Effect.succeed(80),
        rows: Effect.succeed(24),
        size: Queue.unbounded<Terminal.Size, Cause.Done>(),
        readInput: Effect.gen(function* () {
          const input = yield* Queue.unbounded<Terminal.UserInput, Cause.Done>();
          yield* Queue.offer(input, {
            input: Option.some(" "),
            key: { name: "space", ctrl: false, meta: false, shift: false },
          });
          yield* Queue.offer(input, {
            input: Option.some("\r"),
            key: { name: "return", ctrl: false, meta: false, shift: false },
          });
          return input;
        }),
        readLine: Effect.succeed(""),
        display: () => Effect.void,
      });
      yield* runDoctor(
        { dbPath, serverRuntimeStatePath },
        { fix: false, dryRun: false, interactive: true },
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(BootService.BootService)({}),
            Layer.fresh(DatabaseMaintenanceModule.layer),
          ),
        ),
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(Terminal.Terminal, terminal),
        Effect.provideService(Console.Console, {
          ...globalThis.console,
          log: (...args: ReadonlyArray<unknown>) => {
            output.push(...args.join(" ").split("\n"));
          },
        }),
      );
      const joined = output.join("\n");
      assert.include(joined, "Nothing to repair.");
      assert.notInclude(joined, "Delete the database from before 0.1.0");
      assert.deepEqual(yield* fs.readFile(recoveryPath!), recreatedBytes);
    }).pipe(Effect.provide(layerHost)),
);

it.effect(
  "interactive runDoctor refuses to delete a brand-new state.sqlite created after doctor B cleans the original while waiting on the menu",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-doctor-menu-race-" });
      const dbPath = path.join(stateDir, "statev2.sqlite");
      const legacyPath = path.join(stateDir, "state.sqlite");
      const serverRuntimeStatePath = path.join(stateDir, "server-runtime.json");

      for (const file of [dbPath, legacyPath]) {
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
            VALUES ('shared', 'old-workspace', '/tmp/old', '[]', '2026-01-01', '2026-01-01')`;
        }).pipe(Effect.provide(Sqlite.layerFromPath(file)));
      }

      // 1. Start doctor A interactively and pause while waiting on the repair menu.
      const menuWaiting = yield* Deferred.make<void>();
      const resumeMenu = yield* Deferred.make<void>();
      const outputA: string[] = [];
      const terminalA = Terminal.make({
        columns: Effect.succeed(80),
        rows: Effect.succeed(24),
        size: Queue.unbounded<Terminal.Size, Cause.Done>(),
        readInput: Effect.gen(function* () {
          yield* Deferred.succeed(menuWaiting, undefined);
          yield* Deferred.await(resumeMenu);
          const input = yield* Queue.unbounded<Terminal.UserInput, Cause.Done>();
          yield* Queue.offer(input, {
            input: Option.some(" "),
            key: { name: "space", ctrl: false, meta: false, shift: false },
          });
          yield* Queue.offer(input, {
            input: Option.some("\r"),
            key: { name: "return", ctrl: false, meta: false, shift: false },
          });
          return input;
        }),
        readLine: Effect.succeed(""),
        display: () => Effect.void,
      });

      const doctorAFiber = yield* runDoctor(
        { dbPath, serverRuntimeStatePath },
        { fix: false, dryRun: false, interactive: true },
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(BootService.BootService)({}),
            Layer.fresh(DatabaseMaintenanceModule.layer),
          ),
        ),
        Effect.provideService(Terminal.Terminal, terminalA),
        Effect.provideService(Console.Console, {
          ...globalThis.console,
          log: (...args: ReadonlyArray<unknown>) => {
            outputA.push(...args.join(" ").split("\n"));
          },
        }),
        Effect.result,
        Effect.forkChild,
      );
      yield* Deferred.await(menuWaiting);
      assert.include(outputA.join("\n"), "Delete the database from before 0.1.0");

      // 2. While doctor A waits on the menu, independent doctor B deletes the original state.sqlite.
      const terminalB = Terminal.make({
        columns: Effect.succeed(80),
        rows: Effect.succeed(24),
        size: Queue.unbounded<Terminal.Size, Cause.Done>(),
        readInput: Effect.gen(function* () {
          const input = yield* Queue.unbounded<Terminal.UserInput, Cause.Done>();
          yield* Queue.offer(input, {
            input: Option.some(" "),
            key: { name: "space", ctrl: false, meta: false, shift: false },
          });
          yield* Queue.offer(input, {
            input: Option.some("\r"),
            key: { name: "return", ctrl: false, meta: false, shift: false },
          });
          return input;
        }),
        readLine: Effect.succeed(""),
        display: () => Effect.void,
      });
      yield* runDoctor(
        { dbPath, serverRuntimeStatePath },
        { fix: false, dryRun: false, interactive: true },
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(BootService.BootService)({}),
            Layer.fresh(DatabaseMaintenanceModule.layer),
          ),
        ),
        Effect.provideService(Terminal.Terminal, terminalB),
        Effect.provideService(Console.Console, {
          ...globalThis.console,
          log: () => {},
        }),
      );
      assert.isFalse(yield* fs.exists(legacyPath));

      // 3. Process C creates a brand-new 111 DB at state.sqlite (new inode) with same V2 ID ('shared' -> 'new-workspace') + extra_data.
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
          VALUES ('shared', 'new-workspace', '/tmp/new', '[]', '2026-02-01', '2026-02-01')`;
        yield* sql`CREATE TABLE extra_data (val TEXT)`;
        yield* sql`INSERT INTO extra_data VALUES ('keep-extra')`;
      }).pipe(Effect.provide(Sqlite.layerFromPath(legacyPath)));
      const statBefore = NodeFS.statSync(legacyPath, { bigint: true });
      const bytesBefore = yield* fs.readFile(legacyPath);

      // 4. User confirms in doctor A; it must refuse with DatabaseInUseError and leave Process C's new DB untouched.
      yield* Deferred.succeed(resumeMenu, undefined);
      const doctorAResult = yield* Fiber.join(doctorAFiber);
      assert.equal(doctorAResult._tag, "Failure");
      if (doctorAResult._tag === "Failure") {
        assert.equal(doctorAResult.failure._tag, "DatabaseInUseError");
      }
      assert.isTrue(
        yield* fs.exists(legacyPath),
        "doctor A must not delete Process C's newly created state.sqlite",
      );
      const statAfter = NodeFS.statSync(legacyPath, { bigint: true });
      assert.equal(statAfter.dev, statBefore.dev);
      assert.equal(statAfter.ino, statBefore.ino);
      assert.deepEqual(yield* fs.readFile(legacyPath), bytesBefore);
      const rows = yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const projects = yield* sql<{ readonly title: string }>`
          SELECT title FROM projection_projects WHERE project_id = 'shared'
        `;
        const extra = yield* sql<{ readonly val: string }>`SELECT val FROM extra_data`;
        return { projects, extra };
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: legacyPath, readonly: true })));
      assert.deepEqual(rows, {
        projects: [{ title: "new-workspace" }],
        extra: [{ val: "keep-extra" }],
      });
    }).pipe(Effect.provide(layerHost)),
);
