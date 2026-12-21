import * as NodeServices from "@effect/platform-node/NodeServices";
import { it, assert } from "@effect/vitest";
import {
  EMPTY_WORKSPACE_ORG_SNAPSHOT,
  EnvironmentId,
  ThreadId,
  WORKSPACE_ORG_COMPLETED_MESSAGE_LIMIT,
  WORKSPACE_ORG_MAX_PAYLOAD_BYTES,
  WORKSPACE_ORG_MAX_TOMBSTONES,
  type WorkspaceDepartment,
  type WorkspaceOrgSnapshot,
  type WorkspaceRoom,
  type WorkspaceRoomMessage,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as ServerConfig from "./config.ts";
import * as WorkspaceOrganization from "./workspaceOrganization.ts";

const envId = EnvironmentId.make("env-test");
const threadA = ThreadId.make("thread-a");
const threadB = ThreadId.make("thread-b");

const makeRoom = (id: string, overrides?: Partial<WorkspaceRoom>): WorkspaceRoom => ({
  id,
  name: `Room ${id}`,
  description: "Test room",
  members: [
    {
      key: `env-test:thread-a`,
      ref: { environmentId: envId, threadId: threadA },
      alias: "worker-a",
      fallbackTitle: "Worker A",
      accent: "blue",
      charter: "Server engineering",
      joinedAt: "2026-04-01T00:00:00.000Z",
    },
  ],
  defaultOwnerKey: "env-test:thread-a",
  departmentId: null,
  createdAt: "2026-04-01T00:00:00.000Z",
  updatedAt: "2026-04-01T00:00:00.000Z",
  ...overrides,
});

const makeDepartment = (
  id: string,
  overrides?: Partial<WorkspaceDepartment>,
): WorkspaceDepartment => ({
  id,
  projectKey: "env-test:proj-1",
  name: `Dept ${id}`,
  icon: "code",
  color: "emerald",
  roomId: null,
  threadKeys: [],
  collapsed: false,
  createdAt: "2026-04-01T00:00:00.000Z",
  updatedAt: "2026-04-01T00:00:00.000Z",
  ...overrides,
});

const makeAssistantMessage = (
  id: string,
  createdAt: string,
  overrides?: Partial<Extract<WorkspaceRoomMessage, { readonly kind: "assistant" }>>,
): WorkspaceRoomMessage => ({
  id,
  kind: "assistant",
  memberKey: "env-test:thread-a",
  ref: { environmentId: envId, threadId: threadA },
  alias: "worker-a",
  runId: "run-1",
  sourceItemId: `item-${id}`,
  fromStandaloneThread: false,
  text: `Message ${id}`,
  streaming: false,
  createdAt,
  ...overrides,
});

const makeUserMessage = (
  id: string,
  createdAt: string,
  overrides?: Partial<Extract<WorkspaceRoomMessage, { readonly kind: "user" }>>,
): WorkspaceRoomMessage => ({
  id,
  kind: "user",
  text: `Prompt ${id}`,
  createdAt,
  targetMemberKeys: ["env-test:thread-a"],
  broadcastAll: false,
  routedToDefaultOwner: true,
  deliveries: [
    {
      memberKey: "env-test:thread-a",
      ref: { environmentId: envId, threadId: threadA },
      alias: "worker-a",
      commandId: `cmd-${id}`,
      messageId: `pmsg-${id}`,
      status: "completed",
      updatedAt: createdAt,
    },
  ],
  ...overrides,
});

const basePlatformLayer = NodeServices.layer;

const toJson = (value: unknown): string => JSON.stringify(value);

const makeServiceLayer = (baseDir: string) => {
  const configLayer = ServerConfig.layerTest(process.cwd(), baseDir).pipe(
    Layer.provide(basePlatformLayer),
  );
  return WorkspaceOrganization.layer.pipe(
    Layer.provideMerge(configLayer),
    Layer.provideMerge(basePlatformLayer),
  );
};

const departmentMembership = (snapshot: WorkspaceOrgSnapshot, threadKey: string) => ({
  revision: snapshot.revision,
  owners: snapshot.departments
    .filter(({ threadKeys }) => threadKeys.includes(threadKey))
    .map(({ id }) => id),
});

it.effect(
  "persists atomically to stateDir/group-chat-workspace.json and recovers across restarts",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-org-restart-" });

      const written = yield* Effect.gen(function* () {
        const service = yield* WorkspaceOrganization.WorkspaceOrganizationService;
        const config = yield* ServerConfig.ServerConfig;
        assert.equal(config.workspaceOrganizationPath.endsWith("group-chat-workspace.json"), true);

        const initial = yield* service.getSnapshot();
        assert.equal(initial.revision, 0);
        assert.deepEqual(initial.rooms, []);

        yield* service.upsertRoom({
          room: makeRoom("room-1", { departmentId: "dept-1" }),
          messages: [makeUserMessage("u-1", "2026-04-01T00:01:00.000Z")],
          lastReadAt: "2026-04-01T00:02:00.000Z",
          setActive: true,
        });
        return yield* service.upsertDepartment({
          department: makeDepartment("dept-1", { roomId: "room-1" }),
        });
      }).pipe(Effect.provide(makeServiceLayer(baseDir)));

      assert.equal(written.revision, 2);

      // Boot a brand-new service instance pointing at the same temp stateDir.
      const recovered = yield* Effect.gen(function* () {
        const service = yield* WorkspaceOrganization.WorkspaceOrganizationService;
        return yield* service.getSnapshot();
      }).pipe(Effect.provide(makeServiceLayer(baseDir)));

      assert.deepEqual(recovered, written);
    }).pipe(Effect.provide(basePlatformLayer), Effect.scoped),
);

it.effect("defers disk reads and shares initialization across concurrent first access", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-org-lazy-" });
    const persisted = yield* Effect.flatMap(
      WorkspaceOrganization.WorkspaceOrganizationService,
      (service) => service.upsertRoom({ room: makeRoom("persisted") }),
    ).pipe(Effect.provide(makeServiceLayer(baseDir)));
    const readStarted = yield* Deferred.make<void>();
    const releaseRead = yield* Deferred.make<void>();
    let accessing = false;
    let reads = 0;
    const platform = Layer.mergeAll(
      NodeServices.layer,
      Layer.succeed(FileSystem.FileSystem, {
        ...fs,
        readFileString: (path) =>
          path.endsWith("group-chat-workspace.json")
            ? Effect.gen(function* () {
                assert.isTrue(accessing, "read workspace file before first service access");
                reads++;
                yield* Deferred.succeed(readStarted, undefined);
                yield* Deferred.await(releaseRead);
                return yield* fs.readFileString(path);
              })
            : fs.readFileString(path),
      }),
    );
    const serviceLayer = WorkspaceOrganization.layer.pipe(
      Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir).pipe(Layer.provide(platform))),
      Layer.provide(platform),
    );
    yield* Effect.gen(function* () {
      const service = yield* WorkspaceOrganization.WorkspaceOrganizationService;
      assert.equal(reads, 0);
      accessing = true;
      const first = yield* service.getSnapshot().pipe(Effect.forkScoped);
      yield* Deferred.await(readStarted);
      yield* Fiber.interrupt(first).pipe(Effect.forkScoped);
      const snapshot = yield* service.subscribe().pipe(Stream.runHead, Effect.forkScoped);
      const insert = yield* service
        .upsertRoom({ room: makeRoom("second") })
        .pipe(Effect.forkScoped);
      yield* Deferred.succeed(releaseRead, undefined);
      const updated = yield* Fiber.join(insert);
      assert.equal(updated.revision, persisted.revision + 1);
      assert.deepEqual(
        updated.rooms.map((room) => room.id),
        ["persisted", "second"],
      );
      assert.deepEqual(yield* service.getSnapshot(), updated);
      yield* Fiber.join(snapshot);
      assert.equal(reads, 1);
    }).pipe(Effect.provide(serviceLayer));
  }).pipe(Effect.provide(basePlatformLayer), Effect.scoped),
);

it.effect("checks all department versions and commits a move in one revision", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-org-department-move-" });
    const serviceLayer = makeServiceLayer(baseDir);
    const moved = yield* Effect.gen(function* () {
      const service = yield* WorkspaceOrganization.WorkspaceOrganizationService;
      const config = yield* ServerConfig.ServerConfig;
      const threadKey = `${envId}:${threadA}`;
      const source = makeDepartment("source", { threadKeys: [threadKey] });
      const target = makeDepartment("target");
      yield* service.upsertDepartment({ department: source, expectedRevision: 0 });
      const before = yield* service.upsertDepartment({ department: target });
      const original = yield* fs.readFileString(config.workspaceOrganizationPath);
      const updatedAt = "2026-04-01T00:00:01.000Z";
      const remove = {
        department: { ...source, threadKeys: [], updatedAt },
        expectedDepartmentUpdatedAt: source.updatedAt,
      };
      const add = {
        department: { ...target, threadKeys: [threadKey], updatedAt },
        expectedDepartmentUpdatedAt: target.updatedAt,
      };
      const conflict = yield* service
        .upsertDepartments({
          expectedRevision: before.revision,
          updates: [remove, { ...add, expectedDepartmentUpdatedAt: updatedAt }],
        })
        .pipe(Effect.flip);
      assert.equal(conflict.code, "conflict");
      const duplicate = yield* service
        .upsertDepartments({ expectedRevision: before.revision, updates: [remove, remove] })
        .pipe(Effect.flip);
      assert.equal(duplicate.code, "validation");
      const duplicateMembership = yield* service
        .upsertDepartments({ expectedRevision: before.revision, updates: [add] })
        .pipe(Effect.flip);
      assert.equal(duplicateMembership.code, "conflict");
      assert.deepEqual(yield* service.getSnapshot(), before);
      assert.equal(yield* fs.readFileString(config.workspaceOrganizationPath), original);

      const committed = yield* service.upsertDepartments({
        expectedRevision: before.revision,
        updates: [remove, add],
      });
      assert.equal(committed.revision, before.revision + 1);
      assert.deepEqual(committed.departments, [remove.department, add.department]);
      return committed;
    }).pipe(Effect.provide(serviceLayer));
    const reloaded = yield* Effect.flatMap(
      WorkspaceOrganization.WorkspaceOrganizationService,
      (service) => service.getSnapshot(),
    ).pipe(Effect.provide(serviceLayer));
    assert.deepEqual(reloaded, moved);
  }).pipe(Effect.provide(basePlatformLayer), Effect.scoped),
);

it.effect("allows only one competing department move from the same revision and millisecond", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-org-move-race-" });
    const pauseRename = yield* Ref.make(false);
    const leftWriting = yield* Deferred.make<void>();
    const releaseLeft = yield* Deferred.make<void>();
    const rightStarted = yield* Deferred.make<void>();
    const platform = Layer.mergeAll(
      basePlatformLayer,
      Layer.succeed(FileSystem.FileSystem, {
        ...fs,
        rename: (from, to) =>
          Effect.gen(function* () {
            if (
              to.endsWith("group-chat-workspace.json") &&
              (yield* Ref.getAndSet(pauseRename, false))
            ) {
              yield* Deferred.succeed(leftWriting, undefined);
              yield* Deferred.await(releaseLeft);
            }
            return yield* fs.rename(from, to);
          }),
      }),
    );
    const serviceLayer = WorkspaceOrganization.layer.pipe(
      Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir).pipe(Layer.provide(platform))),
      Layer.provide(platform),
    );
    const threadKey = `${envId}:${threadA}`;
    const { left, right, memory } = yield* Effect.gen(function* () {
      const service = yield* WorkspaceOrganization.WorkspaceOrganizationService;
      const origin = makeDepartment("origin", { threadKeys: [threadKey] });
      const leftDept = makeDepartment("left");
      const rightDept = makeDepartment("right");
      yield* service.upsertDepartment({ department: origin, expectedRevision: 0 });
      yield* service.upsertDepartment({ department: leftDept });
      const before = yield* service.upsertDepartment({ department: rightDept });
      assert.equal(before.revision, 3);
      const move = (destination: WorkspaceDepartment) => ({
        expectedRevision: before.revision,
        updates: [
          {
            department: { ...origin, threadKeys: [] },
            expectedDepartmentUpdatedAt: origin.updatedAt,
          },
          {
            department: { ...destination, threadKeys: [threadKey] },
            expectedDepartmentUpdatedAt: destination.updatedAt,
          },
        ],
      });

      yield* Ref.set(pauseRename, true);
      const left = yield* service
        .upsertDepartments(move(leftDept))
        .pipe(Effect.result, Effect.forkScoped);
      yield* Deferred.await(leftWriting);
      const right = yield* Deferred.succeed(rightStarted, undefined).pipe(
        Effect.andThen(service.upsertDepartments(move(rightDept))),
        Effect.result,
        Effect.forkScoped,
      );
      yield* Deferred.await(rightStarted);
      yield* Deferred.succeed(releaseLeft, undefined);
      return {
        left: yield* Fiber.join(left),
        right: yield* Fiber.join(right),
        memory: yield* service.getSnapshot(),
      };
    }).pipe(Effect.provide(serviceLayer));
    const disk = yield* Effect.flatMap(
      WorkspaceOrganization.WorkspaceOrganizationService,
      (service) => service.getSnapshot(),
    ).pipe(Effect.provide(makeServiceLayer(baseDir)));
    const owners = (snapshot: typeof memory) =>
      snapshot.departments
        .filter(({ threadKeys }) => threadKeys.includes(threadKey))
        .map(({ id }) => id);
    assert.deepEqual(
      {
        left: left._tag,
        right: right._tag === "Failure" ? right.failure.code : right._tag,
        memory: { revision: memory.revision, owners: owners(memory) },
        disk: { revision: disk.revision, owners: owners(disk) },
      },
      {
        left: "Success",
        right: "conflict",
        memory: { revision: 4, owners: ["left"] },
        disk: { revision: 4, owners: ["left"] },
      },
    );
    if (right._tag === "Failure") {
      assert.include(right.failure.message, "revision conflict (expected 3, actual 4)");
    }
  }).pipe(Effect.provide(basePlatformLayer), Effect.scoped),
);

it.effect.each(["rename", "collapse"] as const)(
  "rejects a late same-millisecond legacy %s after a department move",
  (operation) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-org-legacy-move-" });
      const serviceLayer = makeServiceLayer(baseDir);
      const threadKey = `${envId}:${threadA}`;
      const origin = makeDepartment("origin", { threadKeys: [threadKey] });
      const target = makeDepartment("target");
      const { moved, legacy, memory } = yield* Effect.gen(function* () {
        const service = yield* WorkspaceOrganization.WorkspaceOrganizationService;
        yield* service.upsertDepartment({ department: origin, expectedRevision: 0 });
        const before = yield* service.upsertDepartment({ department: target });
        assert.equal(before.revision, 2);
        const legacyEdit = {
          department:
            operation === "rename"
              ? { ...origin, name: "Renamed origin" }
              : { ...origin, collapsed: true },
          expectedDepartmentUpdatedAt: origin.updatedAt,
        };
        const moved = yield* service.upsertDepartments({
          expectedRevision: before.revision,
          updates: [
            {
              department: { ...origin, threadKeys: [] },
              expectedDepartmentUpdatedAt: origin.updatedAt,
            },
            {
              department: { ...target, threadKeys: [threadKey] },
              expectedDepartmentUpdatedAt: target.updatedAt,
            },
          ],
        });
        const legacy = yield* Effect.result(service.upsertDepartment(legacyEdit));
        return { moved, legacy, memory: yield* service.getSnapshot() };
      }).pipe(Effect.provide(serviceLayer));
      const disk = yield* Effect.flatMap(
        WorkspaceOrganization.WorkspaceOrganizationService,
        (service) => service.getSnapshot(),
      ).pipe(Effect.provide(makeServiceLayer(baseDir)));
      const summarize = (snapshot: typeof memory) => ({
        revision: snapshot.revision,
        owners: snapshot.departments
          .filter(({ threadKeys }) => threadKeys.includes(threadKey))
          .map(({ id }) => id),
      });
      assert.deepEqual(
        {
          legacy: legacy._tag === "Failure" ? legacy.failure.code : legacy._tag,
          memory: summarize(memory),
          disk: summarize(disk),
        },
        {
          legacy: "conflict",
          memory: { revision: 3, owners: ["target"] },
          disk: { revision: 3, owners: ["target"] },
        },
      );
      assert.deepEqual(memory, moved);
      assert.deepEqual(disk, moved);
      if (legacy._tag === "Failure")
        assert.include(legacy.failure.message, "requires expectedRevision");
    }).pipe(Effect.provide(basePlatformLayer), Effect.scoped),
);

it.effect("rejects a legacy fold that would clear a newly moved department member", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-org-legacy-fold-" });
    const threadKey = `${envId}:${threadA}`;
    const origin = makeDepartment("origin", { threadKeys: [threadKey] });
    const target = makeDepartment("target");
    const { moved, fold, memory } = yield* Effect.gen(function* () {
      const service = yield* WorkspaceOrganization.WorkspaceOrganizationService;
      yield* service.upsertDepartment({ department: origin, expectedRevision: 0 });
      const before = yield* service.upsertDepartment({ department: target });
      assert.equal(before.revision, 2);
      const moved = yield* service.upsertDepartments({
        expectedRevision: before.revision,
        updates: [
          {
            department: { ...origin, threadKeys: [] },
            expectedDepartmentUpdatedAt: origin.updatedAt,
          },
          {
            department: { ...target, threadKeys: [threadKey] },
            expectedDepartmentUpdatedAt: target.updatedAt,
          },
        ],
      });
      const fold = yield* Effect.result(
        service.upsertDepartment({
          department: { ...target, collapsed: true },
          expectedDepartmentUpdatedAt: target.updatedAt,
        }),
      );
      return { moved, fold, memory: yield* service.getSnapshot() };
    }).pipe(Effect.provide(makeServiceLayer(baseDir)));
    const disk = yield* Effect.flatMap(
      WorkspaceOrganization.WorkspaceOrganizationService,
      (service) => service.getSnapshot(),
    ).pipe(Effect.provide(makeServiceLayer(baseDir)));
    assert.deepEqual(
      {
        fold: fold._tag === "Failure" ? fold.failure.code : fold._tag,
        memory: departmentMembership(memory, threadKey),
        disk: departmentMembership(disk, threadKey),
      },
      {
        fold: "conflict",
        memory: { revision: 3, owners: ["target"] },
        disk: { revision: 3, owners: ["target"] },
      },
    );
    assert.deepEqual(memory, moved);
    assert.deepEqual(disk, moved);
  }).pipe(Effect.provide(basePlatformLayer), Effect.scoped),
);

it.effect("rejects both writes in a legacy target-first two-step department move", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-org-legacy-two-step-" });
    const threadKey = `${envId}:${threadA}`;
    const target = makeDepartment("target");
    const origin = makeDepartment("origin", { threadKeys: [threadKey] });
    const { before, add, remove, memory } = yield* Effect.gen(function* () {
      const service = yield* WorkspaceOrganization.WorkspaceOrganizationService;
      const empty = yield* service.upsertDepartment({ department: target });
      const before = yield* service.upsertDepartment({
        department: origin,
        expectedRevision: empty.revision,
      });
      assert.equal(before.revision, 2);
      assert.deepEqual(
        before.departments.map(({ id }) => id),
        ["target", "origin"],
      );
      const add = yield* Effect.result(
        service.upsertDepartment({
          department: { ...target, threadKeys: [threadKey], updatedAt: "2026-04-01T00:00:01.000Z" },
          expectedDepartmentUpdatedAt: target.updatedAt,
        }),
      );
      const remove = yield* Effect.result(
        service.upsertDepartment({
          department: { ...origin, threadKeys: [], updatedAt: "2026-04-01T00:00:02.000Z" },
          expectedDepartmentUpdatedAt: origin.updatedAt,
        }),
      );
      return { before, add, remove, memory: yield* service.getSnapshot() };
    }).pipe(Effect.provide(makeServiceLayer(baseDir)));
    const disk = yield* Effect.flatMap(
      WorkspaceOrganization.WorkspaceOrganizationService,
      (service) => service.getSnapshot(),
    ).pipe(Effect.provide(makeServiceLayer(baseDir)));
    assert.deepEqual(
      {
        add: add._tag === "Failure" ? add.failure.code : add._tag,
        remove: remove._tag === "Failure" ? remove.failure.code : remove._tag,
        memory: departmentMembership(memory, threadKey),
        disk: departmentMembership(disk, threadKey),
      },
      {
        add: "conflict",
        remove: "conflict",
        memory: { revision: 2, owners: ["origin"] },
        disk: { revision: 2, owners: ["origin"] },
      },
    );
    assert.deepEqual(memory, before);
    assert.deepEqual(disk, before);
  }).pipe(Effect.provide(basePlatformLayer), Effect.scoped),
);

it.effect(
  "allows legacy metadata edits and empty creates alongside versioned membership changes",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-org-legacy-projects-" });
      yield* Effect.gen(function* () {
        const service = yield* WorkspaceOrganization.WorkspaceOrganizationService;
        const threadKey = `${envId}:${threadA}`;
        const empty = makeDepartment("empty");
        const emptySnapshot = yield* service.upsertDepartment({ department: empty });
        const first = makeDepartment("first", { threadKeys: [threadKey] });
        const unversionedCreate = yield* service
          .upsertDepartment({ department: first })
          .pipe(Effect.flip);
        assert.equal(unversionedCreate.code, "conflict");
        assert.deepEqual(yield* service.getSnapshot(), emptySnapshot);
        const firstSnapshot = yield* service.upsertDepartment({
          department: first,
          expectedRevision: emptySnapshot.revision,
        });
        const other = makeDepartment("other", {
          projectKey: "env-test:proj-2",
          threadKeys: [threadKey],
        });
        yield* service.upsertDepartment({
          department: other,
          expectedDepartmentUpdatedAt: null,
          expectedRevision: firstSnapshot.revision,
        });
        const edited = { ...first, name: "First renamed", collapsed: true };
        const snapshot = yield* service.upsertDepartment({
          department: edited,
          expectedDepartmentUpdatedAt: first.updatedAt,
        });
        assert.equal(snapshot.revision, 4);
        assert.deepEqual(snapshot.departments, [empty, edited, other]);

        const reparent = yield* service
          .upsertDepartment({
            department: { ...edited, projectKey: "env-test:proj-3" },
            expectedDepartmentUpdatedAt: edited.updatedAt,
          })
          .pipe(Effect.flip);
        assert.equal(reparent.code, "conflict");

        const cleared = yield* service.upsertDepartment({
          department: { ...edited, threadKeys: [] },
          expectedDepartmentUpdatedAt: edited.updatedAt,
          expectedRevision: snapshot.revision,
        });
        assert.deepEqual(departmentMembership(cleared, threadKey), {
          revision: 5,
          owners: ["other"],
        });
      }).pipe(Effect.provide(makeServiceLayer(baseDir)));
    }).pipe(Effect.provide(basePlatformLayer), Effect.scoped),
);

it.effect("serializes concurrent writes without losing updates", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-org-concurrent-" });

    const finalSnapshot = yield* Effect.gen(function* () {
      const service = yield* WorkspaceOrganization.WorkspaceOrganizationService;
      yield* Effect.all(
        [
          ...Array.from({ length: 8 }, (_, index) =>
            service.upsertRoom({ room: makeRoom(`room-${index}`) }),
          ),
          ...Array.from({ length: 8 }, (_, index) =>
            service.upsertDepartment({ department: makeDepartment(`dept-${index}`) }),
          ),
        ],
        { concurrency: "unbounded" },
      );
      return yield* service.getSnapshot();
    }).pipe(Effect.provide(makeServiceLayer(baseDir)));

    assert.equal(finalSnapshot.rooms.length, 8);
    assert.equal(finalSnapshot.departments.length, 8);
    assert.equal(finalSnapshot.revision, 16);
  }).pipe(Effect.provide(basePlatformLayer), Effect.scoped),
);

it.effect.each(["read", "write"] as const)(
  "retries a busy initial workspace file after a failing %s without discarding existing rooms",
  (operation) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-org-busy-" });
      const derived = yield* ServerConfig.deriveServerPaths(baseDir, undefined);
      const persisted = yield* Effect.flatMap(
        WorkspaceOrganization.WorkspaceOrganizationService,
        (service) => service.upsertRoom({ room: makeRoom("persisted") }),
      ).pipe(Effect.provide(makeServiceLayer(baseDir)));
      const original = yield* fs.readFileString(derived.workspaceOrganizationPath);
      let reads = 0;
      const platform = Layer.mergeAll(
        NodeServices.layer,
        Layer.succeed(FileSystem.FileSystem, {
          ...fs,
          readFileString: (path) =>
            Effect.suspend(() => {
              if (path !== derived.workspaceOrganizationPath || ++reads !== 1) {
                return fs.readFileString(path);
              }
              return Effect.fail(
                PlatformError.systemError({
                  _tag: "Busy",
                  module: "FileSystem",
                  method: "readFileString",
                  pathOrDescriptor: path,
                }),
              );
            }),
        }),
      );
      const serviceLayer = WorkspaceOrganization.layer.pipe(
        Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir).pipe(Layer.provide(platform))),
        Layer.provide(platform),
      );
      const final = yield* Effect.gen(function* () {
        const service = yield* WorkspaceOrganization.WorkspaceOrganizationService;
        const first =
          operation === "read"
            ? service.getSnapshot()
            : service.upsertRoom({ room: makeRoom("should-not-write") });
        const exit = yield* Effect.exit(first);
        assert.isTrue(Exit.isFailure(exit), "the initial Busy error must reach the caller");
        assert.equal(yield* fs.readFileString(derived.workspaceOrganizationPath), original);
        assert.equal(reads, 1);
        assert.deepEqual(yield* service.getSnapshot(), persisted);
        assert.equal(reads, 2);
        yield* Effect.all(
          [
            service.upsertRoom({ room: makeRoom("new-a") }),
            service.upsertRoom({ room: makeRoom("new-b") }),
          ],
          { concurrency: "unbounded" },
        );
        assert.equal(reads, 2);
        return yield* service.getSnapshot();
      }).pipe(Effect.provide(serviceLayer));
      assert.sameMembers(
        final.rooms.map(({ id }) => id),
        ["persisted", "new-a", "new-b"],
      );
      assert.deepEqual(
        yield* Effect.flatMap(WorkspaceOrganization.WorkspaceOrganizationService, (service) =>
          service.getSnapshot(),
        ).pipe(Effect.provide(makeServiceLayer(baseDir))),
        final,
      );
    }).pipe(Effect.provide(basePlatformLayer), Effect.scoped),
);

it.effect(
  "keeps corrupt JSON or schema-invalid files intact until a valid snapshot can be read",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      for (const [label, content] of [
        ["invalid-json", "{ broken json !!!"],
        ["invalid-schema", JSON.stringify({ revision: "not-a-number", rooms: "bad" })],
      ] as const) {
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: `t3-ws-org-${label}-` });
        const derived = yield* ServerConfig.deriveServerPaths(baseDir, undefined);
        yield* ServerConfig.ensureServerDirectories(derived);
        yield* fs.writeFileString(derived.workspaceOrganizationPath, content);

        yield* Effect.gen(function* () {
          const service = yield* WorkspaceOrganization.WorkspaceOrganizationService;
          assert.isTrue(Exit.isFailure(yield* Effect.exit(service.getSnapshot())));
          assert.isTrue(
            Exit.isFailure(yield* Effect.exit(service.upsertRoom({ room: makeRoom("blocked") }))),
          );
          assert.equal(yield* fs.readFileString(derived.workspaceOrganizationPath), content);
          const repaired = {
            ...EMPTY_WORKSPACE_ORG_SNAPSHOT,
            revision: 3,
            rooms: [makeRoom("repaired")],
          };
          yield* fs.writeFileString(derived.workspaceOrganizationPath, toJson(repaired));
          assert.deepEqual(yield* service.getSnapshot(), repaired);
        }).pipe(Effect.provide(makeServiceLayer(baseDir)));
      }
    }).pipe(Effect.provide(basePlatformLayer), Effect.scoped),
);

it.effect("rejects payloads exceeding 8 MiB without mutating memory, disk, or broadcasting", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-org-limit-" });

    yield* Effect.gen(function* () {
      const service = yield* WorkspaceOrganization.WorkspaceOrganizationService;
      const config = yield* ServerConfig.ServerConfig;

      const baseline = yield* service.upsertRoom({ room: makeRoom("room-small") });
      const fileBefore = yield* fs.readFileString(config.workspaceOrganizationPath);

      const updatesRef = yield* Ref.make<ReadonlyArray<number>>([]);
      const ready = yield* Deferred.make<void>();
      const subscriberFiber = yield* service.subscribe().pipe(
        Stream.tap((snap) =>
          Ref.update(updatesRef, (list) => [...list, snap.revision]).pipe(
            Effect.andThen(Deferred.succeed(ready, undefined)),
          ),
        ),
        Stream.runDrain,
        Effect.forkScoped,
      );
      yield* Deferred.await(ready);

      const oversizedText = "x".repeat(WORKSPACE_ORG_MAX_PAYLOAD_BYTES + 1024);
      const failure = yield* service
        .upsertRoom({
          room: makeRoom("room-small", { description: oversizedText }),
        })
        .pipe(Effect.flip);

      assert.equal(failure._tag, "WorkspaceOrgError");
      assert.equal(failure.code, "limit_exceeded");
      assert.deepEqual(yield* service.getSnapshot(), baseline);
      assert.equal(yield* fs.readFileString(config.workspaceOrganizationPath), fileBefore);

      // Follow up with a valid write so we prove no broadcast came from the rejected write.
      yield* service.upsertDepartment({ department: makeDepartment("dept-after") });
      yield* Effect.yieldNow;
      yield* Fiber.interrupt(subscriberFiber);

      const seenRevisions = yield* Ref.get(updatesRef);
      assert.deepEqual(seenRevisions, [baseline.revision, baseline.revision + 1]);
    }).pipe(Effect.provide(makeServiceLayer(baseDir)));
  }).pipe(Effect.provide(basePlatformLayer), Effect.scoped),
);

it.effect("emits zero broadcasts and keeps memory unchanged when disk persistence fails", () =>
  Effect.gen(function* () {
    const realFs = yield* FileSystem.FileSystem;
    const baseDir = yield* realFs.makeTempDirectoryScoped({ prefix: "t3-ws-org-diskfail-" });
    const failWritesRef = yield* Ref.make(false);

    const flakyFsLayer = Layer.succeed(FileSystem.FileSystem, {
      ...realFs,
      rename: (oldPath: string, newPath: string) =>
        Ref.get(failWritesRef).pipe(
          Effect.flatMap((shouldFail) =>
            shouldFail && newPath.endsWith("group-chat-workspace.json")
              ? Effect.fail(
                  PlatformError.systemError({
                    _tag: "Unknown",
                    module: "FileSystem",
                    method: "rename",
                    pathOrDescriptor: newPath,
                    cause: Object.assign(new Error("Simulated disk full"), { code: "ENOSPC" }),
                  }),
                )
              : realFs.rename(oldPath, newPath),
          ),
        ),
    });

    const flakyPlatformLayer = Layer.mergeAll(NodeServices.layer, flakyFsLayer);
    const serviceLayer = WorkspaceOrganization.layer.pipe(
      Layer.provideMerge(
        ServerConfig.layerTest(process.cwd(), baseDir).pipe(Layer.provide(flakyPlatformLayer)),
      ),
      Layer.provideMerge(flakyPlatformLayer),
    );

    yield* Effect.gen(function* () {
      const service = yield* WorkspaceOrganization.WorkspaceOrganizationService;
      const baseline = yield* service.upsertRoom({ room: makeRoom("room-ok") });

      const updatesRef = yield* Ref.make<ReadonlyArray<number>>([]);
      const ready = yield* Deferred.make<void>();
      const subscriberFiber = yield* service.subscribe().pipe(
        Stream.tap((snap) =>
          Ref.update(updatesRef, (list) => [...list, snap.revision]).pipe(
            Effect.andThen(Deferred.succeed(ready, undefined)),
          ),
        ),
        Stream.runDrain,
        Effect.forkScoped,
      );
      yield* Deferred.await(ready);

      yield* Ref.set(failWritesRef, true);
      const writeError = yield* service
        .upsertRoom({ room: makeRoom("room-fail") })
        .pipe(Effect.flip);
      assert.equal(writeError._tag, "WorkspaceOrgError");
      assert.equal(writeError.code, "storage");
      assert.deepEqual(yield* service.getSnapshot(), baseline);

      // Re-enable disk writes and trigger one valid mutation to confirm subscriber only saw baseline + next valid revision.
      yield* Ref.set(failWritesRef, false);
      yield* service.upsertDepartment({ department: makeDepartment("dept-ok") });
      yield* Effect.yieldNow;
      yield* Fiber.interrupt(subscriberFiber);

      assert.deepEqual(yield* Ref.get(updatesRef), [baseline.revision, baseline.revision + 1]);
    }).pipe(Effect.provide(serviceLayer));
  }).pipe(Effect.provide(basePlatformLayer), Effect.scoped),
);

it.effect("enforces tombstones strictly without silent eviction or tombstoneless deletion", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-org-tombstones-" });

    yield* Effect.gen(function* () {
      const service = yield* WorkspaceOrganization.WorkspaceOrganizationService;

      yield* service.upsertRoom({ room: makeRoom("room-1"), setActive: true });
      yield* service.upsertDepartment({ department: makeDepartment("dept-1") });
      yield* service.deleteRoom({ roomId: "room-1" });
      yield* service.deleteDepartment({ departmentId: "dept-1" });

      const roomResurrect = yield* service
        .upsertRoom({ room: makeRoom("room-1") })
        .pipe(Effect.flip);
      assert.equal(roomResurrect.code, "conflict");

      const deptResurrect = yield* service
        .upsertDepartment({ department: makeDepartment("dept-1") })
        .pipe(Effect.flip);
      assert.equal(deptResurrect.code, "conflict");

      // mergeImport carrying deleted IDs within capacity must never resurrect them.
      const merged = yield* service.mergeImport({
        rooms: [
          makeRoom("room-1", { updatedAt: "2026-05-01T00:00:00.000Z" }),
          makeRoom("room-2", { updatedAt: "2026-04-02T00:00:00.000Z" }),
        ],
        departments: [
          makeDepartment("dept-1", { updatedAt: "2026-05-01T00:00:00.000Z" }),
          makeDepartment("dept-2", { updatedAt: "2026-04-02T00:00:00.000Z" }),
        ],
        deletedRoomIds: Array.from(
          { length: WORKSPACE_ORG_MAX_TOMBSTONES - 1 },
          (_, index) => `old-deleted-${index}`,
        ),
        deletedDepartmentIds: Array.from(
          { length: WORKSPACE_ORG_MAX_TOMBSTONES - 1 },
          (_, index) => `old-dept-${index}`,
        ),
      });

      assert.deepEqual(
        merged.rooms.map((room) => room.id),
        ["room-2"],
      );
      assert.deepEqual(
        merged.departments.map((department) => department.id),
        ["dept-2"],
      );
      assert.equal(merged.deletedRoomIds.length, WORKSPACE_ORG_MAX_TOMBSTONES);
      assert.equal(merged.deletedDepartmentIds.length, WORKSPACE_ORG_MAX_TOMBSTONES);
      assert.equal(merged.deletedRoomIds.includes("room-1"), true);

      // At 2000 tombstones, deleting another room/department or merging extra tombstones must fail
      // with limit_exceeded and leave live rooms, live departments, and existing tombstones intact.
      const deleteRoomOverflow = yield* service.deleteRoom({ roomId: "room-2" }).pipe(Effect.flip);
      assert.equal(deleteRoomOverflow.code, "limit_exceeded");

      const deleteDeptOverflow = yield* service
        .deleteDepartment({ departmentId: "dept-2" })
        .pipe(Effect.flip);
      assert.equal(deleteDeptOverflow.code, "limit_exceeded");

      const mergeRoomOverflow = yield* service
        .mergeImport({ deletedRoomIds: ["room-2"] })
        .pipe(Effect.flip);
      assert.equal(mergeRoomOverflow.code, "limit_exceeded");

      const mergeDeptOverflow = yield* service
        .mergeImport({ deletedDepartmentIds: ["dept-2"] })
        .pipe(Effect.flip);
      assert.equal(mergeDeptOverflow.code, "limit_exceeded");

      const afterRejected = yield* service.getSnapshot();
      assert.deepEqual(afterRejected, merged);
      assert.deepEqual(
        afterRejected.rooms.map((room) => room.id),
        ["room-2"],
      );
      assert.deepEqual(
        afterRejected.departments.map((department) => department.id),
        ["dept-2"],
      );
    }).pipe(Effect.provide(makeServiceLayer(baseDir)));
  }).pipe(Effect.provide(basePlatformLayer), Effect.scoped),
);

it.effect(
  "mergeImport merges deterministically, enforces durable timeline limits, and is strictly idempotent",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-org-merge-" });

      yield* Effect.gen(function* () {
        const service = yield* WorkspaceOrganization.WorkspaceOrganizationService;

        const serverRoom = makeRoom("room-shared", {
          name: "Server Name",
          updatedAt: "2026-04-01T05:00:00.000Z",
        });
        yield* service.upsertRoom({
          room: serverRoom,
          messages: [
            makeAssistantMessage("m-1", "2026-04-01T00:01:00.000Z", { text: "short" }),
            makeUserMessage("u-active", "2026-04-01T00:02:00.000Z", {
              deliveries: [
                {
                  memberKey: "env-test:thread-a",
                  ref: { environmentId: envId, threadId: threadA },
                  alias: "worker-a",
                  commandId: "cmd-active",
                  messageId: "pmsg-active",
                  status: "running",
                  updatedAt: "2026-04-01T00:02:00.000Z",
                },
              ],
            }),
          ],
          lastReadAt: "2026-04-01T04:00:00.000Z",
          setActive: true,
        });

        const manyCompleted = Array.from({ length: 220 }, (_, index) =>
          makeAssistantMessage(
            `comp-${index}`,
            `2026-04-01T01:${String(Math.floor(index / 60)).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}.000Z`,
          ),
        );
        const streamingDraft = makeAssistantMessage("m-streaming", "2026-04-01T06:00:00.000Z", {
          streaming: true,
        });
        const activeReply = makeAssistantMessage("a-active", "2026-04-01T00:02:05.000Z", {
          triggerUserMessageId: "u-active",
        });

        const importPayload = {
          rooms: [
            makeRoom("room-shared", {
              name: "Newer Client Name",
              updatedAt: "2026-04-01T06:00:00.000Z",
            }),
            makeRoom("room-imported", {
              updatedAt: "2026-04-01T03:00:00.000Z",
            }),
          ],
          messages: {
            "room-shared": [
              makeAssistantMessage("m-1", "2026-04-01T00:01:00.000Z", {
                text: "longer merged text",
              }),
              activeReply,
              streamingDraft,
              ...manyCompleted,
            ],
          },
          activeRoomId: "room-imported",
          lastReadAtByRoom: {
            "room-shared": "2026-04-01T03:00:00.000Z",
            "room-imported": "2026-04-01T03:30:00.000Z",
          },
        };

        const afterFirstMerge = yield* service.mergeImport(importPayload);
        // Preserves valid server activeRoomId.
        assert.equal(afterFirstMerge.activeRoomId, "room-shared");
        // Takes newer room updatedAt.
        assert.equal(
          afterFirstMerge.rooms.find((room) => room.id === "room-shared")?.name,
          "Newer Client Name",
        );
        // Keeps max watermark for lastReadAtByRoom.
        assert.equal(afterFirstMerge.lastReadAtByRoom["room-shared"], "2026-04-01T04:00:00.000Z");
        assert.equal(afterFirstMerge.lastReadAtByRoom["room-imported"], "2026-04-01T03:30:00.000Z");

        const timeline = afterFirstMerge.messages["room-shared"] ?? [];
        // Drops streaming draft.
        assert.equal(
          timeline.some((message) => message.id === "m-streaming"),
          false,
        );
        // Preserves active user message + its reply + 200 newest completed messages.
        assert.equal(
          timeline.some((message) => message.id === "u-active"),
          true,
        );
        assert.equal(
          timeline.some((message) => message.id === "a-active"),
          true,
        );
        assert.equal(timeline.length, WORKSPACE_ORG_COMPLETED_MESSAGE_LIMIT + 2);

        // Second identical mergeImport MUST be a strict no-op (no revision bump, no PubSub broadcast).
        const updatesRef = yield* Ref.make<ReadonlyArray<number>>([]);
        const ready = yield* Deferred.make<void>();
        const subscriberFiber = yield* service.subscribe().pipe(
          Stream.tap((snap) =>
            Ref.update(updatesRef, (list) => [...list, snap.revision]).pipe(
              Effect.andThen(Deferred.succeed(ready, undefined)),
            ),
          ),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* Deferred.await(ready);

        const afterSecondMerge = yield* service.mergeImport(importPayload);
        assert.equal(afterSecondMerge.revision, afterFirstMerge.revision);
        assert.deepEqual(afterSecondMerge, afterFirstMerge);

        // Follow up with a real mutation to confirm zero broadcasts from the no-op mergeImport.
        const afterMeta = yield* service.updateRoomMeta({ activeRoomId: "room-imported" });
        yield* Effect.yieldNow;
        yield* Fiber.interrupt(subscriberFiber);
        assert.deepEqual(yield* Ref.get(updatesRef), [
          afterFirstMerge.revision,
          afterMeta.revision,
        ]);
      }).pipe(Effect.provide(makeServiceLayer(baseDir)));
    }).pipe(Effect.provide(basePlatformLayer), Effect.scoped),
);

it.effect(
  "enforces expectedRevision, expectedWorkflowJson, and expectedMemberRefs conflict guards",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-org-conflicts-" });

      yield* Effect.gen(function* () {
        const service = yield* WorkspaceOrganization.WorkspaceOrganizationService;
        const saved = yield* service.upsertRoom({ room: makeRoom("room-1") });

        const revConflict = yield* service
          .upsertRoom({
            room: makeRoom("room-1", { name: "Stale Rev" }),
            expectedRevision: saved.revision + 5,
          })
          .pipe(Effect.flip);
        assert.equal(revConflict.code, "conflict");

        const workflowConflict = yield* service
          .upsertRoom({
            room: makeRoom("room-1", { name: "Stale Workflow" }),
            expectedWorkflowJson: '{"id":"other"}',
          })
          .pipe(Effect.flip);
        assert.equal(workflowConflict.code, "conflict");

        const memberConflict = yield* service
          .upsertRoom({
            room: makeRoom("room-1", { name: "Stale Members" }),
            expectedMemberRefs: ["env-test:thread-b"],
          })
          .pipe(Effect.flip);
        assert.equal(memberConflict.code, "conflict");

        const ok = yield* service.upsertRoom({
          room: makeRoom("room-1", {
            name: "Matching Guards",
            members: [
              ...makeRoom("room-1").members,
              {
                key: "env-test:thread-b",
                ref: { environmentId: envId, threadId: threadB },
                alias: "worker-b",
                fallbackTitle: "Worker B",
                accent: "rose",
                joinedAt: "2026-04-01T00:01:00.000Z",
              },
            ],
          }),
          expectedRevision: saved.revision,
          expectedWorkflowJson: "null",
          expectedMemberRefs: ["env-test:thread-a"],
        });
        assert.equal(ok.revision, saved.revision + 1);
        assert.equal(ok.rooms[0]?.name, "Matching Guards");

        // Also verify updateRoomMeta can explicitly clear activeRoomId to null.
        yield* service.updateRoomMeta({ activeRoomId: "room-1" });
        const cleared = yield* service.updateRoomMeta({ activeRoomId: null });
        assert.equal(cleared.activeRoomId, null);
      }).pipe(Effect.provide(makeServiceLayer(baseDir)));
    }).pipe(Effect.provide(basePlatformLayer), Effect.scoped),
);

it.effect("streams lightweight revision events and coalesces bursts for slow subscribers", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-org-sub-" });

    yield* Effect.gen(function* () {
      const service = yield* WorkspaceOrganization.WorkspaceOrganizationService;
      const firstReceived = yield* Deferred.make<void>();
      const resumeConsumer = yield* Deferred.make<void>();

      const collector = yield* service.subscribe().pipe(
        Stream.mapEffect((event) =>
          Effect.gen(function* () {
            if (event.revision === 0) {
              yield* Deferred.succeed(firstReceived, undefined);
              yield* Deferred.await(resumeConsumer);
            }
            return event;
          }),
        ),
        Stream.take(2),
        Stream.runCollect,
        Effect.forkScoped,
      );

      yield* Deferred.await(firstReceived);

      // Submit 50 writes while the subscriber is paused; sliding(1) must coalesce to the latest revision.
      for (let index = 1; index <= 50; index += 1) {
        yield* service.upsertRoom({
          room: makeRoom("room-burst", {
            name: `Burst ${index}`,
            updatedAt: `2026-04-01T00:00:${String(index).padStart(2, "0")}.000Z`,
          }),
        });
      }

      yield* Deferred.succeed(resumeConsumer, undefined);
      const events = yield* Fiber.join(collector);
      assert.deepEqual(events, [{ revision: 0 }, { revision: 50 }]);
    }).pipe(Effect.provide(makeServiceLayer(baseDir)));
  }).pipe(Effect.provide(basePlatformLayer), Effect.scoped),
);

it.effect(
  "merges concurrent upsertRoom messages without losing messages and enforces entity updatedAt guards",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-org-concurrent-msgs-" });

      yield* Effect.gen(function* () {
        const service = yield* WorkspaceOrganization.WorkspaceOrganizationService;
        const baseRoom = makeRoom("room-collab", { updatedAt: "2026-04-01T00:00:00.000Z" });
        const m0Running = makeUserMessage("m0", "2026-04-01T00:00:10.000Z", {
          deliveries: [
            {
              memberKey: "env-test:thread-a",
              ref: { environmentId: envId, threadId: threadA },
              alias: "worker-a",
              commandId: "cmd-m0",
              messageId: "pmsg-m0",
              status: "running",
              updatedAt: "2026-04-01T00:00:10.000Z",
            },
          ],
        });

        // Create room with expectedRoomUpdatedAt: null; a duplicate create with null must conflict.
        const created = yield* service.upsertRoom({
          room: baseRoom,
          messages: [m0Running],
          expectedRoomUpdatedAt: null,
        });
        assert.equal(created.revision, 1);

        const duplicateCreate = yield* service
          .upsertRoom({
            room: baseRoom,
            expectedRoomUpdatedAt: null,
          })
          .pipe(Effect.flip);
        assert.equal(duplicateCreate.code, "conflict");

        // Stale expectedRoomUpdatedAt conflicts; matching updatedAt succeeds.
        const staleRoomEdit = yield* service
          .upsertRoom({
            room: makeRoom("room-collab", { name: "Stale", updatedAt: "2026-04-01T00:01:00.000Z" }),
            expectedRoomUpdatedAt: "2026-03-31T23:59:59.000Z",
          })
          .pipe(Effect.flip);
        assert.equal(staleRoomEdit.code, "conflict");

        // Department create/update expectedDepartmentUpdatedAt guards.
        const baseDept = makeDepartment("dept-collab", { updatedAt: "2026-04-01T00:00:00.000Z" });
        yield* service.upsertDepartment({
          department: baseDept,
          expectedDepartmentUpdatedAt: null,
        });
        const dupDept = yield* service
          .upsertDepartment({
            department: baseDept,
            expectedDepartmentUpdatedAt: null,
          })
          .pipe(Effect.flip);
        assert.equal(dupDept.code, "conflict");

        const staleDept = yield* service
          .upsertDepartment({
            department: makeDepartment("dept-collab", {
              name: "Stale Dept",
              updatedAt: "2026-04-01T00:02:00.000Z",
            }),
            expectedDepartmentUpdatedAt: "2026-03-31T00:00:00.000Z",
          })
          .pipe(Effect.flip);
        assert.equal(staleDept.code, "conflict");

        const updatedDept = yield* service.upsertDepartment({
          department: makeDepartment("dept-collab", {
            name: "Fresh Dept",
            updatedAt: "2026-04-01T00:02:00.000Z",
          }),
          expectedDepartmentUpdatedAt: "2026-04-01T00:00:00.000Z",
        });
        assert.equal(updatedDept.departments[0]?.name, "Fresh Dept");

        // Two clients start from the same old snapshot [m0Running] and concurrently append M1 and M2.
        const m0Completed = makeUserMessage("m0", "2026-04-01T00:00:10.000Z", {
          deliveries: [
            {
              memberKey: "env-test:thread-a",
              ref: { environmentId: envId, threadId: threadA },
              alias: "worker-a",
              commandId: "cmd-m0",
              messageId: "pmsg-m0",
              status: "completed",
              updatedAt: "2026-04-01T00:00:20.000Z",
            },
          ],
        });
        const m1 = makeUserMessage("m1", "2026-04-01T00:00:30.000Z");
        const m2 = makeUserMessage("m2", "2026-04-01T00:00:40.000Z");

        yield* Effect.all(
          [
            service.upsertRoom({
              room: makeRoom("room-collab", { updatedAt: "2026-04-01T00:00:30.000Z" }),
              messages: [m0Completed, m1],
            }),
            service.upsertRoom({
              room: makeRoom("room-collab", { updatedAt: "2026-04-01T00:00:40.000Z" }),
              messages: [m0Running, m2],
            }),
          ],
          { concurrency: "unbounded" },
        );

        const afterConcurrent = yield* service.getSnapshot();
        const timeline = afterConcurrent.messages["room-collab"] ?? [];
        assert.deepEqual(
          timeline.map((message) => message.id),
          ["m0", "m1", "m2"],
        );
        const mergedM0 = timeline[0];
        assert.equal(mergedM0?.kind, "user");
        if (mergedM0?.kind === "user") {
          assert.equal(mergedM0.deliveries[0]?.status, "completed");
        }
      }).pipe(Effect.provide(makeServiceLayer(baseDir)));
    }).pipe(Effect.provide(basePlatformLayer), Effect.scoped),
);

it.effect(
  "completes in-flight disk commit atomically with memory Ref even if caller fiber is interrupted",
  () =>
    Effect.gen(function* () {
      const realFs = yield* FileSystem.FileSystem;
      const baseDir = yield* realFs.makeTempDirectoryScoped({ prefix: "t3-ws-org-interrupt-" });
      const renameStarted = yield* Deferred.make<void>();
      const allowRenameFinish = yield* Deferred.make<void>();
      const pauseFirstRenameRef = yield* Ref.make(true);

      const gatedFsLayer = Layer.succeed(FileSystem.FileSystem, {
        ...realFs,
        rename: (oldPath: string, newPath: string) =>
          Effect.gen(function* () {
            const shouldPause = yield* Ref.modify(pauseFirstRenameRef, (flag) =>
              flag && newPath.endsWith("group-chat-workspace.json") ? [true, false] : [false, flag],
            );
            if (shouldPause) {
              yield* Deferred.succeed(renameStarted, undefined);
              yield* Deferred.await(allowRenameFinish);
            }
            return yield* realFs.rename(oldPath, newPath);
          }),
      });

      const gatedPlatformLayer = Layer.mergeAll(NodeServices.layer, gatedFsLayer);
      const serviceLayer = WorkspaceOrganization.layer.pipe(
        Layer.provideMerge(
          ServerConfig.layerTest(process.cwd(), baseDir).pipe(Layer.provide(gatedPlatformLayer)),
        ),
        Layer.provideMerge(gatedPlatformLayer),
      );

      yield* Effect.gen(function* () {
        const service = yield* WorkspaceOrganization.WorkspaceOrganizationService;

        const firstWriteFiber = yield* service
          .upsertRoom({ room: makeRoom("room-interrupted") })
          .pipe(Effect.forkScoped);

        yield* Deferred.await(renameStarted);

        // Simulate caller RPC disconnect interrupting the fiber mid-commit.
        const interruptFiber = yield* Fiber.interrupt(firstWriteFiber).pipe(Effect.forkScoped);
        yield* Effect.yieldNow;

        // Release disk rename; uninterruptible commit must finish updating Ref + revision.
        yield* Deferred.succeed(allowRenameFinish, undefined);
        yield* Fiber.join(interruptFiber);

        const afterInterruptedWrite = yield* service.getSnapshot();
        assert.equal(afterInterruptedWrite.revision, 1);
        assert.deepEqual(
          afterInterruptedWrite.rooms.map((room) => room.id),
          ["room-interrupted"],
        );

        // Subsequent write must build on revision 1 and never clobber the committed room.
        const afterNextWrite = yield* service.upsertRoom({ room: makeRoom("room-after") });
        assert.equal(afterNextWrite.revision, 2);
        assert.deepEqual(
          afterNextWrite.rooms.map((room) => room.id),
          ["room-interrupted", "room-after"],
        );
      }).pipe(Effect.provide(serviceLayer));
    }).pipe(Effect.provide(basePlatformLayer), Effect.scoped),
);

it.effect(
  "upsertRoom with messagesOnly preserves authoritative room metadata and enforces conflict guards",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-org-messages-only-" });

      yield* Effect.gen(function* () {
        const service = yield* WorkspaceOrganization.WorkspaceOrganizationService;

        // messagesOnly against a missing room must conflict with zero mutation.
        const missingConflict = yield* service
          .upsertRoom({
            room: makeRoom("room-missing"),
            messages: [makeUserMessage("m0", "2026-04-01T00:00:05.000Z")],
            messagesOnly: true,
          })
          .pipe(Effect.flip);
        assert.equal(missingConflict.code, "conflict");
        assert.equal((yield* service.getSnapshot()).revision, 0);

        const initialRoom = makeRoom("room-meta", {
          name: "Initial Name",
          description: "Initial Desc",
          updatedAt: "2026-04-01T00:00:00.000Z",
        });
        yield* service.upsertRoom({
          room: initialRoom,
          messages: [makeUserMessage("m1", "2026-04-01T00:00:10.000Z")],
          lastReadAt: "2026-04-01T00:00:10.000Z",
        });

        // Client A updates room metadata (name, description, members, workflow, departmentId, updatedAt).
        const clientAWorkflow = {
          id: "wf-a",
          name: "Client A Workflow",
          budgetTier: "balanced" as const,
          escalationPolicy: "hybrid" as const,
          nodes: [
            {
              id: "n-1",
              kind: "handoff" as const,
              label: "Build",
              memberKeys: ["env-test:thread-a", "env-test:thread-b"],
            },
          ],
        };
        const authoritativeRoom = makeRoom("room-meta", {
          name: "Client A Renamed",
          description: "Client A Updated Desc",
          departmentId: "dept-a",
          members: [
            ...initialRoom.members,
            {
              key: "env-test:thread-b",
              ref: { environmentId: envId, threadId: threadB },
              alias: "worker-b",
              fallbackTitle: "Worker B",
              accent: "rose",
              joinedAt: "2026-04-01T00:01:00.000Z",
            },
          ],
          workflow: clientAWorkflow,
          updatedAt: "2026-04-01T00:05:00.000Z",
        });
        const afterClientA = yield* service.upsertRoom({ room: authoritativeRoom });

        // Client B sends stale room metadata with messagesOnly: true + stale expectedWorkflowJson -> conflict, 0 changes.
        const staleWorkflowConflict = yield* service
          .upsertRoom({
            room: initialRoom,
            messages: [makeUserMessage("m-blocked-wf", "2026-04-01T00:06:00.000Z")],
            messagesOnly: true,
            expectedWorkflowJson: "null",
          })
          .pipe(Effect.flip);
        assert.equal(staleWorkflowConflict.code, "conflict");
        assert.deepEqual(yield* service.getSnapshot(), afterClientA);

        // Client B sends stale expectedMemberRefs with messagesOnly: true -> conflict, 0 changes.
        const staleMembersConflict = yield* service
          .upsertRoom({
            room: initialRoom,
            messages: [makeUserMessage("m-blocked-mem", "2026-04-01T00:06:05.000Z")],
            messagesOnly: true,
            expectedMemberRefs: ["env-test:thread-a"],
          })
          .pipe(Effect.flip);
        assert.equal(staleMembersConflict.code, "conflict");
        assert.deepEqual(yield* service.getSnapshot(), afterClientA);

        // Client B sends stale room metadata with messagesOnly: true + new message M2 + newer lastReadAt.
        const afterClientB = yield* service.upsertRoom({
          room: initialRoom,
          messages: [makeUserMessage("m2", "2026-04-01T00:06:10.000Z")],
          lastReadAt: "2026-04-01T00:06:15.000Z",
          setActive: true,
          messagesOnly: true,
        });

        // Client A's authoritative room metadata must be 100% preserved untouched; activeRoomId stays untouched.
        assert.deepEqual(afterClientB.rooms, [authoritativeRoom]);
        assert.equal(afterClientB.activeRoomId, afterClientA.activeRoomId);
        // Client B's M2 merged cleanly alongside M1, and lastReadAt watermark advanced.
        assert.deepEqual(
          (afterClientB.messages["room-meta"] ?? []).map((message) => message.id),
          ["m1", "m2"],
        );
        assert.equal(afterClientB.lastReadAtByRoom["room-meta"], "2026-04-01T00:06:15.000Z");

        // Deleting the room then calling messagesOnly: true must still reject with conflict.
        yield* service.deleteRoom({ roomId: "room-meta" });
        const deletedConflict = yield* service
          .upsertRoom({
            room: initialRoom,
            messages: [makeUserMessage("m3", "2026-04-01T00:07:00.000Z")],
            messagesOnly: true,
          })
          .pipe(Effect.flip);
        assert.equal(deletedConflict.code, "conflict");
      }).pipe(Effect.provide(makeServiceLayer(baseDir)));
    }).pipe(Effect.provide(basePlatformLayer), Effect.scoped),
);

it.effect(
  "enforces expectedMessageState atomically on upsertRoom for both messagesOnly and normal updates",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-org-msg-state-" });

      yield* Effect.gen(function* () {
        const service = yield* WorkspaceOrganization.WorkspaceOrganizationService;
        const room = makeRoom("room-msg-cas", { updatedAt: "2026-04-01T00:00:00.000Z" });
        const m1Running = makeUserMessage("m1", "2026-04-01T00:00:10.000Z", {
          deliveries: [
            {
              memberKey: "env-test:thread-a",
              ref: { environmentId: envId, threadId: threadA },
              alias: "worker-a",
              commandId: "cmd-m1",
              messageId: "pmsg-m1",
              status: "running",
              updatedAt: "2026-04-01T00:00:10.000Z",
            },
          ],
          relay: {
            status: "running",
            currentStepIndex: 0,
            steps: [
              {
                memberKey: "env-test:thread-a",
                alias: "worker-a",
                ref: { environmentId: envId, threadId: threadA },
                instruction: "step 1",
                status: "running",
              },
              {
                memberKey: "env-test:thread-b",
                alias: "worker-b",
                ref: { environmentId: envId, threadId: threadB },
                instruction: "step 2",
                status: "pending",
              },
            ],
          },
        });

        // Create room + message with expectedJson: null succeeds when message doesn't exist yet.
        const created = yield* service.upsertRoom({
          room,
          messages: [m1Running],
          expectedMessageState: { messageId: "m1", expectedJson: null },
        });
        assert.equal(created.revision, 1);

        // expectedJson: null must conflict once m1 already exists.
        const alreadyExistsConflict = yield* service
          .upsertRoom({
            room,
            messages: [m1Running],
            messagesOnly: true,
            expectedMessageState: { messageId: "m1", expectedJson: null },
          })
          .pipe(Effect.flip);
        assert.equal(alreadyExistsConflict.code, "conflict");
        assert.deepEqual(yield* service.getSnapshot(), created);

        // Missing message with non-null expectedJson must conflict.
        const missingMsgConflict = yield* service
          .upsertRoom({
            room,
            messages: [makeUserMessage("m-other", "2026-04-01T00:00:15.000Z")],
            messagesOnly: true,
            expectedMessageState: { messageId: "m-missing", expectedJson: "{}" },
          })
          .pipe(Effect.flip);
        assert.equal(missingMsgConflict.code, "conflict");
        assert.deepEqual(yield* service.getSnapshot(), created);

        const initialM1 = created.messages["room-msg-cas"]?.[0];
        assert.isDefined(initialM1);
        const oldExpectedJson = toJson(initialM1);

        // Client A cancels the relay on m1 using matching expectedJson -> succeeds.
        const m1Cancelled = makeUserMessage("m1", "2026-04-01T00:00:10.000Z", {
          deliveries: [
            {
              memberKey: "env-test:thread-a",
              ref: { environmentId: envId, threadId: threadA },
              alias: "worker-a",
              commandId: "cmd-m1",
              messageId: "pmsg-m1",
              status: "completed",
              updatedAt: "2026-04-01T00:00:20.000Z",
            },
          ],
          relay: {
            status: "cancelled",
            currentStepIndex: 0,
            steps: [
              {
                memberKey: "env-test:thread-a",
                alias: "worker-a",
                ref: { environmentId: envId, threadId: threadA },
                instruction: "step 1",
                status: "completed",
              },
              {
                memberKey: "env-test:thread-b",
                alias: "worker-b",
                ref: { environmentId: envId, threadId: threadB },
                instruction: "step 2",
                status: "cancelled",
              },
            ],
          },
        });
        const afterCancel = yield* service.upsertRoom({
          room,
          messages: [m1Cancelled],
          messagesOnly: true,
          expectedMessageState: { messageId: "m1", expectedJson: oldExpectedJson },
        });
        assert.equal(afterCancel.revision, 2);

        // Client B attempts to advance the relay using stale oldExpectedJson -> conflict, 0 changes!
        const m1StaleAdvance = makeUserMessage("m1", "2026-04-01T00:00:10.000Z", {
          deliveries: [
            {
              memberKey: "env-test:thread-a",
              ref: { environmentId: envId, threadId: threadA },
              alias: "worker-a",
              commandId: "cmd-m1",
              messageId: "pmsg-m1",
              status: "completed",
              updatedAt: "2026-04-01T00:00:15.000Z",
            },
            {
              memberKey: "env-test:thread-b",
              ref: { environmentId: envId, threadId: threadB },
              alias: "worker-b",
              commandId: "cmd-m1-hop2",
              messageId: "pmsg-m1-hop2",
              status: "queued",
              updatedAt: "2026-04-01T00:00:25.000Z",
            },
          ],
          relay: {
            status: "running",
            currentStepIndex: 1,
            steps: [
              {
                memberKey: "env-test:thread-a",
                alias: "worker-a",
                ref: { environmentId: envId, threadId: threadA },
                instruction: "step 1",
                status: "completed",
              },
              {
                memberKey: "env-test:thread-b",
                alias: "worker-b",
                ref: { environmentId: envId, threadId: threadB },
                instruction: "step 2",
                status: "running",
              },
            ],
          },
        });
        const staleAdvanceConflict = yield* service
          .upsertRoom({
            room,
            messages: [m1StaleAdvance],
            messagesOnly: true,
            expectedMessageState: { messageId: "m1", expectedJson: oldExpectedJson },
          })
          .pipe(Effect.flip);
        assert.equal(staleAdvanceConflict.code, "conflict");
        assert.deepEqual(yield* service.getSnapshot(), afterCancel);

        // Matching current expectedJson (even with different object key ordering) succeeds cleanly.
        const cancelledM1 = afterCancel.messages["room-msg-cas"]?.[0];
        assert.isDefined(cancelledM1);
        const reorderedExpectedJson = toJson({
          createdAt: cancelledM1.createdAt,
          id: cancelledM1.id,
          kind: cancelledM1.kind,
          text: cancelledM1.text,
          targetMemberKeys: cancelledM1.kind === "user" ? cancelledM1.targetMemberKeys : [],
          broadcastAll: cancelledM1.kind === "user" ? cancelledM1.broadcastAll : false,
          routedToDefaultOwner:
            cancelledM1.kind === "user" ? cancelledM1.routedToDefaultOwner : false,
          deliveries: cancelledM1.kind === "user" ? cancelledM1.deliveries : [],
          relay: cancelledM1.kind === "user" ? cancelledM1.relay : undefined,
        });
        const afterMatchingUpdate = yield* service.upsertRoom({
          room,
          messages: [
            makeUserMessage("m1", "2026-04-01T00:00:10.000Z", {
              deliveries: [
                {
                  memberKey: "env-test:thread-a",
                  ref: { environmentId: envId, threadId: threadA },
                  alias: "worker-a",
                  commandId: "cmd-m1",
                  messageId: "pmsg-m1",
                  status: "completed",
                  updatedAt: "2026-04-01T00:00:30.000Z",
                },
              ],
              winnerMemberKey: "env-test:thread-a",
            }),
          ],
          messagesOnly: true,
          expectedMessageState: { messageId: "m1", expectedJson: reorderedExpectedJson },
        });
        assert.equal(afterMatchingUpdate.revision, 3);
        const finalM1 = afterMatchingUpdate.messages["room-msg-cas"]?.[0];
        assert.equal(finalM1?.kind, "user");
        if (finalM1?.kind === "user") {
          assert.equal(finalM1.winnerMemberKey, "env-test:thread-a");
        }
      }).pipe(Effect.provide(makeServiceLayer(baseDir)));
    }).pipe(Effect.provide(basePlatformLayer), Effect.scoped),
);

it.effect(
  "prevents incidental upsert merges from regressing cancelled/paused workflows or terminal relays while allowing explicit CAS transitions",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-org-no-regress-" });

      yield* Effect.gen(function* () {
        const service = yield* WorkspaceOrganization.WorkspaceOrganizationService;
        const room = makeRoom("room-wf-guard", { updatedAt: "2026-04-01T00:00:00.000Z" });
        const wfNodes = [
          {
            id: "node-1",
            kind: "handoff" as const,
            label: "Build",
            memberKeys: ["env-test:thread-a"],
          },
        ];
        const sharedDelivery = [
          {
            memberKey: "env-test:thread-a",
            ref: { environmentId: envId, threadId: threadA },
            alias: "worker-a",
            commandId: "cmd-u1",
            messageId: "pmsg-u1",
            status: "running" as const,
            updatedAt: "2026-04-01T00:00:10.000Z",
          },
        ];

        const baseWorkflowRun = {
          workflowId: "wf-1",
          workflowName: "WF",
          escalationPolicy: "hybrid" as const,
          status: "running" as const,
          currentNodeIndex: 0,
          nodes: wfNodes,
          originalPrompt: "Run WF",
          rejectRoundsByNode: {},
          tier1EscalatedNodes: [],
          outputsByNodeId: {},
          escalationBrief: null,
          events: [
            {
              id: "ev-1",
              kind: "handoff" as const,
              detail: "Started",
              at: "2026-04-01T00:00:10.000Z",
            },
          ],
        };

        const u1StaleRunning = makeUserMessage("u1", "2026-04-01T00:00:10.000Z", {
          deliveries: sharedDelivery,
          workflowRun: baseWorkflowRun,
        });

        // Persist u1 in cancelled state (note: delivery.updatedAt is unchanged from u1StaleRunning).
        const u1Cancelled = makeUserMessage("u1", "2026-04-01T00:00:10.000Z", {
          deliveries: sharedDelivery,
          workflowRun: {
            ...baseWorkflowRun,
            status: "cancelled",
          },
        });
        yield* service.upsertRoom({ room, messages: [u1Cancelled] });

        // Another client writes new message u2 while incidentally carrying stale u1 (running, same delivery timestamp).
        const u2 = makeUserMessage("u2", "2026-04-01T00:00:20.000Z");
        const afterCancelWrite = yield* service.upsertRoom({
          room,
          messages: [u1StaleRunning, u2],
          messagesOnly: true,
        });
        const timelineAfterCancel = afterCancelWrite.messages["room-wf-guard"] ?? [];
        assert.deepEqual(
          timelineAfterCancel.map((message) => message.id),
          ["u1", "u2"],
        );
        const persistedU1 = timelineAfterCancel[0];
        assert.equal(persistedU1?.kind, "user");
        if (persistedU1?.kind === "user") {
          assert.equal(persistedU1.workflowRun?.status, "cancelled");
        }

        // Also test paused workflow + terminal relay protection against incidental regression,
        // and verify explicit expectedMessageState allows paused -> running resume.
        const cancelledRelay = {
          status: "cancelled" as const,
          currentStepIndex: 0,
          steps: [
            {
              memberKey: "env-test:thread-a",
              alias: "worker-a",
              ref: { environmentId: envId, threadId: threadA },
              instruction: "s1",
              status: "completed" as const,
            },
            {
              memberKey: "env-test:thread-b",
              alias: "worker-b",
              ref: { environmentId: envId, threadId: threadB },
              instruction: "s2",
              status: "cancelled" as const,
            },
          ],
        };
        const u3Paused = makeUserMessage("u3", "2026-04-01T00:00:30.000Z", {
          deliveries: sharedDelivery,
          workflowRun: {
            ...baseWorkflowRun,
            status: "paused",
            pausedFromStatus: "running",
          },
          relay: cancelledRelay,
        });
        const afterU3Paused = yield* service.upsertRoom({
          room,
          messages: [u3Paused],
          messagesOnly: true,
        });

        const u3StaleRunning = makeUserMessage("u3", "2026-04-01T00:00:30.000Z", {
          deliveries: sharedDelivery,
          workflowRun: baseWorkflowRun,
          relay: {
            status: "running",
            currentStepIndex: 0,
            steps: [
              {
                memberKey: "env-test:thread-a",
                alias: "worker-a",
                ref: { environmentId: envId, threadId: threadA },
                instruction: "s1",
                status: "running",
              },
              {
                memberKey: "env-test:thread-b",
                alias: "worker-b",
                ref: { environmentId: envId, threadId: threadB },
                instruction: "s2",
                status: "pending",
              },
            ],
          },
        });
        const u4 = makeUserMessage("u4", "2026-04-01T00:00:40.000Z");
        const afterIncidentalPaused = yield* service.upsertRoom({
          room,
          messages: [u3StaleRunning, u4],
          messagesOnly: true,
        });
        const u3AfterIncidental = (afterIncidentalPaused.messages["room-wf-guard"] ?? []).find(
          (message) => message.id === "u3",
        );
        assert.equal(u3AfterIncidental?.kind, "user");
        if (u3AfterIncidental?.kind === "user") {
          assert.equal(u3AfterIncidental.workflowRun?.status, "paused");
          assert.equal(u3AfterIncidental.relay?.status, "cancelled");
        }

        // Explicit CAS resume (paused -> running) with exact expectedMessageState MUST succeed.
        const currentU3 = (afterU3Paused.messages["room-wf-guard"] ?? []).find(
          (message) => message.id === "u3",
        );
        assert.isDefined(currentU3);
        const u3Resumed = makeUserMessage("u3", "2026-04-01T00:00:30.000Z", {
          deliveries: sharedDelivery,
          workflowRun: baseWorkflowRun,
          relay: cancelledRelay,
        });
        const afterExplicitResume = yield* service.upsertRoom({
          room,
          messages: [u3Resumed],
          messagesOnly: true,
          expectedMessageState: {
            messageId: "u3",
            expectedJson: toJson(currentU3),
          },
        });
        const u3AfterResume = (afterExplicitResume.messages["room-wf-guard"] ?? []).find(
          (message) => message.id === "u3",
        );
        assert.equal(u3AfterResume?.kind, "user");
        if (u3AfterResume?.kind === "user") {
          assert.equal(u3AfterResume.workflowRun?.status, "running");
        }

        // mergeImport with NEWER delivery timestamps on stale running u1 / paused u5 must never
        // regress persisted cancelled/paused workflows or terminal relays back to running.
        const u5Paused = makeUserMessage("u5", "2026-04-01T00:00:50.000Z", {
          deliveries: sharedDelivery,
          workflowRun: {
            ...baseWorkflowRun,
            status: "paused",
            pausedFromStatus: "running",
          },
          relay: cancelledRelay,
        });
        yield* service.upsertRoom({
          room,
          messages: [u5Paused],
          messagesOnly: true,
        });

        const newerDelivery = [
          {
            ...sharedDelivery[0]!,
            updatedAt: "2026-04-01T01:00:00.000Z",
          },
        ];
        const staleImportU1Running = makeUserMessage("u1", "2026-04-01T00:00:10.000Z", {
          deliveries: newerDelivery,
          workflowRun: baseWorkflowRun,
        });
        const staleImportU5Running = makeUserMessage("u5", "2026-04-01T00:00:50.000Z", {
          deliveries: newerDelivery,
          workflowRun: baseWorkflowRun,
          relay: {
            status: "running",
            currentStepIndex: 0,
            steps: [
              {
                memberKey: "env-test:thread-a",
                alias: "worker-a",
                ref: { environmentId: envId, threadId: threadA },
                instruction: "s1",
                status: "running",
              },
              {
                memberKey: "env-test:thread-b",
                alias: "worker-b",
                ref: { environmentId: envId, threadId: threadB },
                instruction: "s2",
                status: "pending",
              },
            ],
          },
        });

        const afterMergeImport = yield* service.mergeImport({
          rooms: [room],
          messages: {
            "room-wf-guard": [staleImportU1Running, staleImportU5Running],
          },
        });
        const mergedTimeline = afterMergeImport.messages["room-wf-guard"] ?? [];
        const mergedU1 = mergedTimeline.find((message) => message.id === "u1");
        const mergedU5 = mergedTimeline.find((message) => message.id === "u5");
        assert.equal(mergedU1?.kind, "user");
        if (mergedU1?.kind === "user") {
          assert.equal(mergedU1.workflowRun?.status, "cancelled");
        }
        assert.equal(mergedU5?.kind, "user");
        if (mergedU5?.kind === "user") {
          assert.equal(mergedU5.workflowRun?.status, "paused");
          assert.equal(mergedU5.relay?.status, "cancelled");
        }

        // Conversely, mergeImport carrying OLDER paused or failed caches must NEVER overwrite
        // newer server running runs (e.g. after explicit CAS resume or retry).
        const u6ResumedRunning = makeUserMessage("u6", "2026-04-01T00:01:00.000Z", {
          deliveries: [
            {
              ...sharedDelivery[0]!,
              commandId: "cmd-u6",
              messageId: "pmsg-u6",
              updatedAt: "2026-04-01T02:00:00.000Z",
            },
          ],
          workflowRun: {
            ...baseWorkflowRun,
            status: "running",
          },
        });
        const u7RetriedRunning = makeUserMessage("u7", "2026-04-01T00:01:10.000Z", {
          deliveries: [
            {
              ...sharedDelivery[0]!,
              commandId: "cmd-u7",
              messageId: "pmsg-u7",
              updatedAt: "2026-04-01T02:00:00.000Z",
            },
          ],
          workflowRun: {
            ...baseWorkflowRun,
            status: "running",
          },
        });
        yield* service.upsertRoom({
          room,
          messages: [u6ResumedRunning, u7RetriedRunning],
          messagesOnly: true,
        });

        const staleOlderPausedU6 = makeUserMessage("u6", "2026-04-01T00:01:00.000Z", {
          deliveries: [
            {
              ...sharedDelivery[0]!,
              commandId: "cmd-u6",
              messageId: "pmsg-u6",
              updatedAt: "2026-04-01T01:00:00.000Z",
            },
          ],
          workflowRun: {
            ...baseWorkflowRun,
            status: "paused",
            pausedFromStatus: "running",
          },
        });
        const staleOlderFailedU7 = makeUserMessage("u7", "2026-04-01T00:01:10.000Z", {
          deliveries: [
            {
              ...sharedDelivery[0]!,
              commandId: "cmd-u7",
              messageId: "pmsg-u7",
              updatedAt: "2026-04-01T01:00:00.000Z",
            },
          ],
          workflowRun: {
            ...baseWorkflowRun,
            status: "failed",
          },
        });

        const afterStaleCacheImport = yield* service.mergeImport({
          rooms: [room],
          messages: {
            "room-wf-guard": [staleOlderPausedU6, staleOlderFailedU7],
          },
        });
        const finalTimeline = afterStaleCacheImport.messages["room-wf-guard"] ?? [];
        const finalU6 = finalTimeline.find((message) => message.id === "u6");
        const finalU7 = finalTimeline.find((message) => message.id === "u7");
        assert.equal(finalU6?.kind, "user");
        if (finalU6?.kind === "user") {
          assert.equal(finalU6.workflowRun?.status, "running");
        }
        assert.equal(finalU7?.kind, "user");
        if (finalU7?.kind === "user") {
          assert.equal(finalU7.workflowRun?.status, "running");
        }

        // Same-timestamp mergeImport carrying a completed record with MORE completed deliveries
        // and MORE workflow events must never overwrite a persisted cancelled workflow or relay.
        const u8Cancelled = makeUserMessage("u8", "2026-04-01T00:01:20.000Z", {
          deliveries: [
            {
              ...sharedDelivery[0]!,
              commandId: "cmd-u8-a",
              messageId: "pmsg-u8-a",
              status: "running",
              updatedAt: "2026-04-01T03:00:00.000Z",
            },
          ],
          workflowRun: {
            ...baseWorkflowRun,
            status: "cancelled",
          },
          relay: cancelledRelay,
        });
        yield* service.upsertRoom({
          room,
          messages: [u8Cancelled],
          messagesOnly: true,
        });

        const sameTsCompletedU8 = makeUserMessage("u8", "2026-04-01T00:01:20.000Z", {
          deliveries: [
            {
              ...sharedDelivery[0]!,
              commandId: "cmd-u8-a",
              messageId: "pmsg-u8-a",
              status: "completed",
              updatedAt: "2026-04-01T03:00:00.000Z",
            },
            {
              memberKey: "env-test:thread-b",
              ref: { environmentId: envId, threadId: threadB },
              alias: "worker-b",
              commandId: "cmd-u8-b",
              messageId: "pmsg-u8-b",
              status: "completed",
              updatedAt: "2026-04-01T03:00:00.000Z",
            },
          ],
          winnerMemberKey: "env-test:thread-a",
          workflowRun: {
            ...baseWorkflowRun,
            status: "completed",
            events: [
              ...baseWorkflowRun.events,
              {
                id: "ev-2",
                kind: "approved",
                detail: "Done",
                at: "2026-04-01T03:00:00.000Z",
              },
            ],
          },
          relay: {
            status: "completed",
            currentStepIndex: 1,
            steps: [
              {
                memberKey: "env-test:thread-a",
                alias: "worker-a",
                ref: { environmentId: envId, threadId: threadA },
                instruction: "s1",
                status: "completed",
              },
              {
                memberKey: "env-test:thread-b",
                alias: "worker-b",
                ref: { environmentId: envId, threadId: threadB },
                instruction: "s2",
                status: "completed",
              },
            ],
          },
        });

        const afterSameTsCompletedImport = yield* service.mergeImport({
          rooms: [room],
          messages: {
            "room-wf-guard": [sameTsCompletedU8],
          },
        });
        const finalU8 = (afterSameTsCompletedImport.messages["room-wf-guard"] ?? []).find(
          (message) => message.id === "u8",
        );
        assert.equal(finalU8?.kind, "user");
        if (finalU8?.kind === "user") {
          assert.equal(finalU8.workflowRun?.status, "cancelled");
          assert.equal(finalU8.relay?.status, "cancelled");
        }

        // Cancelled delivery (without runId) in a cancelled workflow:
        // 1) Stale pre-cancel queued delivery must never revert cancelled -> queued.
        // 2) Reconciling the real provider runId + completed status + assistant reply MUST preserve
        //    both the reconciled delivery and reply while keeping workflowRun.status === "cancelled".
        const u9CancelledDelivery = makeUserMessage("u9", "2026-04-01T00:01:30.000Z", {
          deliveries: [
            {
              memberKey: "env-test:thread-a",
              ref: { environmentId: envId, threadId: threadA },
              alias: "worker-a",
              commandId: "cmd-u9",
              messageId: "pmsg-u9",
              status: "cancelled",
              updatedAt: "2026-04-01T04:00:00.000Z",
            },
          ],
          workflowRun: {
            ...baseWorkflowRun,
            status: "cancelled",
          },
        });
        yield* service.upsertRoom({
          room,
          messages: [u9CancelledDelivery],
          messagesOnly: true,
        });

        const u9StaleQueued = makeUserMessage("u9", "2026-04-01T00:01:30.000Z", {
          deliveries: [
            {
              memberKey: "env-test:thread-a",
              ref: { environmentId: envId, threadId: threadA },
              alias: "worker-a",
              commandId: "cmd-u9",
              messageId: "pmsg-u9",
              status: "queued",
              updatedAt: "2026-04-01T04:01:00.000Z",
            },
          ],
          workflowRun: {
            ...baseWorkflowRun,
            status: "running",
          },
        });
        const afterStaleQueued = yield* service.upsertRoom({
          room,
          messages: [u9StaleQueued],
          messagesOnly: true,
        });
        const u9AfterQueued = (afterStaleQueued.messages["room-wf-guard"] ?? []).find(
          (message) => message.id === "u9",
        );
        assert.equal(u9AfterQueued?.kind, "user");
        if (u9AfterQueued?.kind === "user") {
          assert.equal(u9AfterQueued.deliveries[0]?.status, "cancelled");
          assert.equal(u9AfterQueued.workflowRun?.status, "cancelled");
        }

        // Another client reconciles cmd-u9 from thread projection with real runId + completed + reply,
        // even if its workflowRun snapshot was still running.
        const u9ReconciledFromProjection = makeUserMessage("u9", "2026-04-01T00:01:30.000Z", {
          deliveries: [
            {
              memberKey: "env-test:thread-a",
              ref: { environmentId: envId, threadId: threadA },
              alias: "worker-a",
              commandId: "cmd-u9",
              messageId: "pmsg-u9",
              status: "completed",
              runId: "run-real-u9",
              completedAt: "2026-04-01T04:02:00.000Z",
              updatedAt: "2026-04-01T04:02:00.000Z",
            },
          ],
          workflowRun: {
            ...baseWorkflowRun,
            status: "running",
          },
        });
        const u9AssistantReply = makeAssistantMessage("a9", "2026-04-01T04:02:01.000Z", {
          runId: "run-real-u9",
          triggerUserMessageId: "u9",
          text: "Reconciled reply after cancel",
        });
        const afterReconcile = yield* service.upsertRoom({
          room,
          messages: [u9ReconciledFromProjection, u9AssistantReply],
          messagesOnly: true,
        });
        const u9Timeline = afterReconcile.messages["room-wf-guard"] ?? [];
        const u9Final = u9Timeline.find((message) => message.id === "u9");
        const a9Final = u9Timeline.find((message) => message.id === "a9");
        assert.equal(u9Final?.kind, "user");
        if (u9Final?.kind === "user") {
          assert.equal(u9Final.deliveries[0]?.runId, "run-real-u9");
          assert.equal(u9Final.deliveries[0]?.status, "completed");
          assert.equal(u9Final.workflowRun?.status, "cancelled");
        }
        assert.equal(a9Final?.kind, "assistant");
        if (a9Final?.kind === "assistant") {
          assert.equal(a9Final.text, "Reconciled reply after cancel");
        }

        // Slow-clock causal reconciliation: cancelling client clock is 10 minutes ahead (04:10:00Z),
        // reconciling client clock is 10 minutes behind (04:00:00Z -> 04:01:00Z -> 04:02:00Z) with
        // real runId; placeholder timestamp must NOT pollute the real projection's updatedAt.
        const u10FastClockCancel = makeUserMessage("u10", "2026-04-01T00:01:40.000Z", {
          deliveries: [
            {
              memberKey: "env-test:thread-a",
              ref: { environmentId: envId, threadId: threadA },
              alias: "worker-a",
              commandId: "cmd-u10",
              messageId: "pmsg-u10",
              status: "cancelled",
              updatedAt: "2026-04-01T04:10:00.000Z",
            },
          ],
          workflowRun: {
            ...baseWorkflowRun,
            status: "cancelled",
          },
        });
        yield* service.upsertRoom({
          room,
          messages: [u10FastClockCancel],
          messagesOnly: true,
        });

        for (const [status, ts] of [
          ["running", "2026-04-01T04:00:00.000Z"],
          ["waiting", "2026-04-01T04:01:00.000Z"],
          ["completed", "2026-04-01T04:02:00.000Z"],
        ] as const) {
          const u10SlowClockReconcile = makeUserMessage("u10", "2026-04-01T00:01:40.000Z", {
            deliveries: [
              {
                memberKey: "env-test:thread-a",
                ref: { environmentId: envId, threadId: threadA },
                alias: "worker-a",
                commandId: "cmd-u10",
                messageId: "pmsg-u10",
                status,
                runId: "run-slow-clock",
                ...(status === "completed" ? { completedAt: ts } : {}),
                updatedAt: ts,
              },
            ],
            workflowRun: {
              ...baseWorkflowRun,
              status: "running",
            },
          });
          const afterSlowClockReconcile = yield* service.upsertRoom({
            room,
            messages: [u10SlowClockReconcile],
            messagesOnly: true,
          });
          const u10Final = (afterSlowClockReconcile.messages["room-wf-guard"] ?? []).find(
            (message) => message.id === "u10",
          );
          assert.equal(u10Final?.kind, "user");
          if (u10Final?.kind === "user") {
            assert.equal(u10Final.deliveries[0]?.runId, "run-slow-clock");
            assert.equal(u10Final.deliveries[0]?.status, status);
            assert.equal(u10Final.deliveries[0]?.updatedAt, ts);
            assert.equal(u10Final.workflowRun?.status, "cancelled");
          }
        }
      }).pipe(Effect.provide(makeServiceLayer(baseDir)));
    }).pipe(Effect.provide(basePlatformLayer), Effect.scoped),
);

it.effect(
  "retains up to 16 unreconciled cancelled deliveries past the 200 completed cap until reconciled",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-org-cancel-bucket-" });

      yield* Effect.gen(function* () {
        const service = yield* WorkspaceOrganization.WorkspaceOrganizationService;
        const room = makeRoom("room-trim", { updatedAt: "2026-04-01T00:00:00.000Z" });

        const uOldQueued = makeUserMessage("u-old", "2026-04-01T00:00:01.000Z", {
          deliveries: [
            {
              memberKey: "env-test:thread-a",
              ref: { environmentId: envId, threadId: threadA },
              alias: "worker-a",
              commandId: "cmd-u-old",
              messageId: "pmsg-u-old",
              status: "queued",
              updatedAt: "2026-04-01T00:00:01.000Z",
            },
          ],
        });
        const completed205 = Array.from({ length: 205 }, (_, index) =>
          makeAssistantMessage(
            `comp-${index}`,
            `2026-04-01T01:${String(Math.floor(index / 60)).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}.000Z`,
          ),
        );

        yield* service.upsertRoom({
          room,
          messages: [uOldQueued, ...completed205],
        });

        // Cancel u-old without runId: it must stay retained past the 200 completed cap.
        const uOldCancelled = makeUserMessage("u-old", "2026-04-01T00:00:01.000Z", {
          deliveries: [
            {
              memberKey: "env-test:thread-a",
              ref: { environmentId: envId, threadId: threadA },
              alias: "worker-a",
              commandId: "cmd-u-old",
              messageId: "pmsg-u-old",
              status: "cancelled",
              updatedAt: "2026-04-01T02:00:00.000Z",
            },
          ],
        });
        const afterCancel = yield* service.upsertRoom({
          room,
          messages: [uOldCancelled],
          messagesOnly: true,
        });
        const timelineAfterCancel = afterCancel.messages["room-trim"] ?? [];
        assert.equal(
          timelineAfterCancel.some((message) => message.id === "u-old"),
          true,
        );
        assert.equal(timelineAfterCancel.length, WORKSPACE_ORG_COMPLETED_MESSAGE_LIMIT + 1);

        // Once reconciled with a real runId + completed, u-old ages out behind the 205 newer completed messages.
        const uOldReconciled = makeUserMessage("u-old", "2026-04-01T00:00:01.000Z", {
          deliveries: [
            {
              memberKey: "env-test:thread-a",
              ref: { environmentId: envId, threadId: threadA },
              alias: "worker-a",
              commandId: "cmd-u-old",
              messageId: "pmsg-u-old",
              status: "completed",
              runId: "run-u-old",
              updatedAt: "2026-04-01T02:01:00.000Z",
            },
          ],
        });
        const afterReconcile = yield* service.upsertRoom({
          room,
          messages: [uOldReconciled],
          messagesOnly: true,
        });
        const timelineAfterReconcile = afterReconcile.messages["room-trim"] ?? [];
        assert.equal(
          timelineAfterReconcile.some((message) => message.id === "u-old"),
          false,
        );
        assert.equal(timelineAfterReconcile.length, WORKSPACE_ORG_COMPLETED_MESSAGE_LIMIT);
      }).pipe(Effect.provide(makeServiceLayer(baseDir)));
    }).pipe(Effect.provide(basePlatformLayer), Effect.scoped),
);

it.effect(
  "allocates the 400-message room budget strictly by priority (active -> unreconciled cancelled -> completed)",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-org-budget-400-" });

      yield* Effect.gen(function* () {
        const service = yield* WorkspaceOrganization.WorkspaceOrganizationService;
        const room = makeRoom("room-budget", { updatedAt: "2026-04-01T00:00:00.000Z" });

        // 1 old unreconciled cancelled + 200 active pending + 200 ordinary completed = 401 total.
        const oldUnreconciled = makeUserMessage("u-old-cancel", "2026-04-01T00:00:01.000Z", {
          deliveries: [
            {
              memberKey: "env-test:thread-a",
              ref: { environmentId: envId, threadId: threadA },
              alias: "worker-a",
              commandId: "cmd-old-cancel",
              messageId: "pmsg-old-cancel",
              status: "cancelled",
              updatedAt: "2026-04-01T00:00:02.000Z",
            },
          ],
        });
        const active200 = Array.from({ length: 200 }, (_, index) =>
          makeUserMessage(
            `active-${index}`,
            `2026-04-01T01:${String(Math.floor(index / 60)).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}.000Z`,
            {
              deliveries: [
                {
                  memberKey: "env-test:thread-a",
                  ref: { environmentId: envId, threadId: threadA },
                  alias: "worker-a",
                  commandId: `cmd-active-${index}`,
                  messageId: `pmsg-active-${index}`,
                  status: "running",
                  updatedAt: "2026-04-01T01:00:00.000Z",
                },
              ],
            },
          ),
        );
        const completed200 = Array.from({ length: 200 }, (_, index) =>
          makeAssistantMessage(
            `comp-${index}`,
            `2026-04-01T02:${String(Math.floor(index / 60)).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}.000Z`,
          ),
        );

        // Seed 200 active + 1 unreconciled cancelled, then add 200 completed (so input stays <= 400 per call).
        yield* service.upsertRoom({
          room,
          messages: [oldUnreconciled, ...active200],
        });
        const after401 = yield* service.upsertRoom({
          room,
          messages: completed200,
          messagesOnly: true,
        });

        const timeline = after401.messages["room-budget"] ?? [];
        assert.equal(timeline.length, 400);
        // All 200 active pending and the old unreconciled cancelled turn must be retained.
        assert.equal(
          timeline.some((message) => message.id === "u-old-cancel"),
          true,
        );
        assert.equal(timeline.filter((message) => message.id.startsWith("active-")).length, 200);
        // Only the oldest ordinary completed message (comp-0) is evicted; comp-1..comp-199 stay.
        assert.equal(
          timeline.some((message) => message.id === "comp-0"),
          false,
        );
        assert.equal(
          timeline.some((message) => message.id === "comp-1"),
          true,
        );
        assert.equal(timeline.filter((message) => message.id.startsWith("comp-")).length, 199);
      }).pipe(Effect.provide(makeServiceLayer(baseDir)));
    }).pipe(Effect.provide(basePlatformLayer), Effect.scoped),
);

it.effect(
  "merges per-commandId provider runId evidence across concurrent clients on both upsertRoom and mergeImport",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-org-per-cmd-merge-" });

      yield* Effect.gen(function* () {
        const service = yield* WorkspaceOrganization.WorkspaceOrganizationService;
        const room = makeRoom("room-multi-cmd", { updatedAt: "2026-04-01T00:00:00.000Z" });
        const cancelledWorkflow = {
          workflowId: "wf-multi",
          workflowName: "Multi Delivery WF",
          escalationPolicy: "hybrid" as const,
          status: "cancelled" as const,
          currentNodeIndex: 0,
          nodes: [
            {
              id: "node-1",
              kind: "race" as const,
              label: "Race",
              memberKeys: ["env-test:thread-a", "env-test:thread-b"],
            },
          ],
          originalPrompt: "Race A and B",
          rejectRoundsByNode: {},
          tier1EscalatedNodes: [],
          outputsByNodeId: {},
          escalationBrief: null,
          events: [
            {
              id: "ev-1",
              kind: "handoff" as const,
              detail: "Started",
              at: "2026-04-01T00:00:10.000Z",
            },
          ],
        };

        const makeClientAMsg = (id: string) =>
          makeUserMessage(id, "2026-04-01T00:00:10.000Z", {
            targetMemberKeys: ["env-test:thread-a", "env-test:thread-b"],
            deliveries: [
              {
                memberKey: "env-test:thread-a",
                ref: { environmentId: envId, threadId: threadA },
                alias: "worker-a",
                commandId: `${id}-cmd-a`,
                messageId: `${id}-pmsg-a`,
                status: "completed",
                runId: `${id}-run-a`,
                completedAt: "2026-04-01T00:01:00.000Z",
                updatedAt: "2026-04-01T00:01:00.000Z",
              },
              {
                memberKey: "env-test:thread-b",
                ref: { environmentId: envId, threadId: threadB },
                alias: "worker-b",
                commandId: `${id}-cmd-b`,
                messageId: `${id}-pmsg-b`,
                status: "cancelled",
                updatedAt: "2026-04-01T00:00:30.000Z",
              },
            ],
            workflowRun: cancelledWorkflow,
          });

        // Client B started from an older snapshot (cmd-a still cancelled without runId)
        // and reconciled cmd-b with a NEWER timestamp.
        const makeClientBMsg = (id: string) =>
          makeUserMessage(id, "2026-04-01T00:00:10.000Z", {
            targetMemberKeys: ["env-test:thread-a", "env-test:thread-b"],
            deliveries: [
              {
                memberKey: "env-test:thread-a",
                ref: { environmentId: envId, threadId: threadA },
                alias: "worker-a",
                commandId: `${id}-cmd-a`,
                messageId: `${id}-pmsg-a`,
                status: "cancelled",
                updatedAt: "2026-04-01T00:00:30.000Z",
              },
              {
                memberKey: "env-test:thread-b",
                ref: { environmentId: envId, threadId: threadB },
                alias: "worker-b",
                commandId: `${id}-cmd-b`,
                messageId: `${id}-pmsg-b`,
                status: "completed",
                runId: `${id}-run-b`,
                completedAt: "2026-04-01T00:02:00.000Z",
                updatedAt: "2026-04-01T00:02:00.000Z",
              },
            ],
            workflowRun: cancelledWorkflow,
          });

        // Path 1: upsertRoom
        yield* service.upsertRoom({
          room,
          messages: [makeClientAMsg("u-upsert"), makeClientAMsg("u-import")],
        });
        const afterUpsert = yield* service.upsertRoom({
          room,
          messages: [makeClientBMsg("u-upsert")],
          messagesOnly: true,
        });
        const mergedUpsert = (afterUpsert.messages["room-multi-cmd"] ?? []).find(
          (message) => message.id === "u-upsert",
        );
        assert.equal(mergedUpsert?.kind, "user");
        if (mergedUpsert?.kind === "user") {
          assert.equal(mergedUpsert.workflowRun?.status, "cancelled");
          assert.deepEqual(
            mergedUpsert.deliveries.map((delivery) => [
              delivery.commandId,
              delivery.runId,
              delivery.status,
            ]),
            [
              ["u-upsert-cmd-a", "u-upsert-run-a", "completed"],
              ["u-upsert-cmd-b", "u-upsert-run-b", "completed"],
            ],
          );
        }

        // Path 2: mergeImport
        const afterMergeImport = yield* service.mergeImport({
          rooms: [room],
          messages: {
            "room-multi-cmd": [makeClientBMsg("u-import")],
          },
        });
        const mergedImport = (afterMergeImport.messages["room-multi-cmd"] ?? []).find(
          (message) => message.id === "u-import",
        );
        assert.equal(mergedImport?.kind, "user");
        if (mergedImport?.kind === "user") {
          assert.equal(mergedImport.workflowRun?.status, "cancelled");
          assert.deepEqual(
            mergedImport.deliveries.map((delivery) => [
              delivery.commandId,
              delivery.runId,
              delivery.status,
            ]),
            [
              ["u-import-cmd-a", "u-import-run-a", "completed"],
              ["u-import-cmd-b", "u-import-run-b", "completed"],
            ],
          );
        }

        // Server-queued projections WITH a real runId must reconcile an unreconciled cancelled
        // placeholder on both upsertRoom and mergeImport, then causally advance queued -> running -> completed
        // while keeping workflowRun.status === "cancelled".
        const makeCancelledPlaceholder = (id: string) =>
          makeUserMessage(id, "2026-04-01T00:05:00.000Z", {
            deliveries: [
              {
                memberKey: "env-test:thread-a",
                ref: { environmentId: envId, threadId: threadA },
                alias: "worker-a",
                commandId: `${id}-cmd`,
                messageId: `${id}-pmsg`,
                status: "cancelled",
                updatedAt: "2026-04-01T00:05:10.000Z",
              },
            ],
            workflowRun: cancelledWorkflow,
          });
        const makeProjectedDelivery = (
          id: string,
          status: "queued" | "running" | "completed",
          updatedAt: string,
        ) =>
          makeUserMessage(id, "2026-04-01T00:05:00.000Z", {
            deliveries: [
              {
                memberKey: "env-test:thread-a",
                ref: { environmentId: envId, threadId: threadA },
                alias: "worker-a",
                commandId: `${id}-cmd`,
                messageId: `${id}-pmsg`,
                status,
                runId: "run-queued-real",
                updatedAt,
              },
            ],
            workflowRun: {
              ...cancelledWorkflow,
              status: "running",
            },
          });

        yield* service.upsertRoom({
          room,
          messages: [
            makeCancelledPlaceholder("u-q-upsert"),
            makeCancelledPlaceholder("u-q-import"),
          ],
          messagesOnly: true,
        });

        // upsertRoom path: cancelled -> queued(runId) -> running(runId) -> completed(runId)
        for (const [status, ts] of [
          ["queued", "2026-04-01T00:05:05.000Z"],
          ["running", "2026-04-01T00:05:06.000Z"],
          ["completed", "2026-04-01T00:05:07.000Z"],
        ] as const) {
          const snap = yield* service.upsertRoom({
            room,
            messages: [makeProjectedDelivery("u-q-upsert", status, ts)],
            messagesOnly: true,
          });
          const msg = (snap.messages["room-multi-cmd"] ?? []).find((m) => m.id === "u-q-upsert");
          assert.equal(msg?.kind, "user");
          if (msg?.kind === "user") {
            assert.equal(msg.deliveries[0]?.runId, "run-queued-real");
            assert.equal(msg.deliveries[0]?.status, status);
            assert.equal(msg.workflowRun?.status, "cancelled");
          }
        }

        // mergeImport path: cancelled -> queued(runId) -> running(runId) -> completed(runId)
        for (const [status, ts] of [
          ["queued", "2026-04-01T00:05:05.000Z"],
          ["running", "2026-04-01T00:05:06.000Z"],
          ["completed", "2026-04-01T00:05:07.000Z"],
        ] as const) {
          const snap = yield* service.mergeImport({
            rooms: [room],
            messages: {
              "room-multi-cmd": [makeProjectedDelivery("u-q-import", status, ts)],
            },
          });
          const msg = (snap.messages["room-multi-cmd"] ?? []).find((m) => m.id === "u-q-import");
          assert.equal(msg?.kind, "user");
          if (msg?.kind === "user") {
            assert.equal(msg.deliveries[0]?.runId, "run-queued-real");
            assert.equal(msg.deliveries[0]?.status, status);
            assert.equal(msg.workflowRun?.status, "cancelled");
          }
        }

        // Retrying a failed workflow step replaces cmd-old with cmd-retry in the same
        // (memberKey, workflowStepTag) slot: late snapshots carrying cmd-old: failed(run-old)
        // must NEVER be re-appended on either upsertRoom or mergeImport.
        const runningWorkflow = {
          ...cancelledWorkflow,
          status: "running" as const,
        };
        const makeRetryMsg = (id: string, withRunId: boolean) =>
          makeUserMessage(id, "2026-04-01T00:06:00.000Z", {
            deliveries: [
              {
                memberKey: "env-test:thread-a",
                ref: { environmentId: envId, threadId: threadA },
                alias: "worker-a",
                commandId: `${id}-cmd-retry`,
                messageId: `${id}-pmsg-retry`,
                attempt: 2,
                workflowStepTag: "wf:0",
                status: withRunId ? "running" : "queued",
                ...(withRunId ? { runId: `${id}-run-retry` } : {}),
                updatedAt: "2026-04-01T00:06:12.000Z",
              },
            ],
            workflowRun: runningWorkflow,
          });
        const makeStaleFailedMsg = (id: string, updatedAt: string) =>
          makeUserMessage(id, "2026-04-01T00:06:00.000Z", {
            deliveries: [
              {
                memberKey: "env-test:thread-a",
                ref: { environmentId: envId, threadId: threadA },
                alias: "worker-a",
                commandId: `${id}-cmd-old`,
                messageId: `${id}-pmsg-old`,
                attempt: 1,
                workflowStepTag: "wf:0",
                status: "failed",
                runId: `${id}-run-old`,
                error: "timed out",
                updatedAt,
              },
            ],
            workflowRun: runningWorkflow,
          });

        // Verify all 3 clock relations (earlier 11s, tied 12s, faster stale clock 13s) across both
        // retry states (queued without runId, running with runId) and both upsertRoom & mergeImport.
        for (const withRunId of [false, true] as const) {
          const suffix = withRunId ? "running" : "queued";
          for (const [clockLabel, staleTs] of [
            ["earlier", "2026-04-01T00:06:11.000Z"],
            ["tied", "2026-04-01T00:06:12.000Z"],
            ["faster", "2026-04-01T00:06:13.000Z"],
          ] as const) {
            const upsertId = `u-retry-upsert-${suffix}-${clockLabel}`;
            const importId = `u-retry-import-${suffix}-${clockLabel}`;
            yield* service.upsertRoom({
              room,
              messages: [makeRetryMsg(upsertId, withRunId), makeRetryMsg(importId, withRunId)],
              messagesOnly: true,
            });

            const afterUpsertStale = yield* service.upsertRoom({
              room,
              messages: [makeStaleFailedMsg(upsertId, staleTs)],
              messagesOnly: true,
            });
            const upsertMsg = (afterUpsertStale.messages["room-multi-cmd"] ?? []).find(
              (m) => m.id === upsertId,
            );
            assert.equal(upsertMsg?.kind, "user");
            if (upsertMsg?.kind === "user") {
              assert.deepEqual(
                upsertMsg.deliveries.map((d) => [d.commandId, d.attempt, d.status, d.runId]),
                [
                  [
                    `${upsertId}-cmd-retry`,
                    2,
                    withRunId ? "running" : "queued",
                    withRunId ? `${upsertId}-run-retry` : undefined,
                  ],
                ],
              );
            }

            const afterImportStale = yield* service.mergeImport({
              rooms: [room],
              messages: {
                "room-multi-cmd": [makeStaleFailedMsg(importId, staleTs)],
              },
            });
            const importMsg = (afterImportStale.messages["room-multi-cmd"] ?? []).find(
              (m) => m.id === importId,
            );
            assert.equal(importMsg?.kind, "user");
            if (importMsg?.kind === "user") {
              assert.deepEqual(
                importMsg.deliveries.map((d) => [d.commandId, d.attempt, d.status, d.runId]),
                [
                  [
                    `${importId}-cmd-retry`,
                    2,
                    withRunId ? "running" : "queued",
                    withRunId ? `${importId}-run-retry` : undefined,
                  ],
                ],
              );
            }
          }
        }

        // Same-commandId retry (reused commandId when initial attempt had no runId):
        // attempt: 2 queued (12s) must NEVER be downgraded by unlinked attempt: 1 failed (11s/12s/13s)
        // on either upsertRoom or mergeImport, while any reconciled real runId projection for
        // the same commandId must be adopted while preserving attempt: 2.
        const makeSameCmdRetry = (id: string) =>
          makeUserMessage(id, "2026-04-01T00:07:00.000Z", {
            deliveries: [
              {
                memberKey: "env-test:thread-a",
                ref: { environmentId: envId, threadId: threadA },
                alias: "worker-a",
                commandId: `${id}-cmd-shared`,
                messageId: `${id}-pmsg-shared`,
                attempt: 2,
                workflowStepTag: "wf:0",
                status: "queued",
                updatedAt: "2026-04-01T00:07:12.000Z",
              },
            ],
            workflowRun: runningWorkflow,
          });
        const makeSameCmdStaleFailed = (id: string, updatedAt: string) =>
          makeUserMessage(id, "2026-04-01T00:07:00.000Z", {
            deliveries: [
              {
                memberKey: "env-test:thread-a",
                ref: { environmentId: envId, threadId: threadA },
                alias: "worker-a",
                commandId: `${id}-cmd-shared`,
                messageId: `${id}-pmsg-shared`,
                attempt: 1,
                workflowStepTag: "wf:0",
                status: "failed",
                error: "transport timeout",
                updatedAt,
              },
            ],
            workflowRun: runningWorkflow,
          });
        const makeSameCmdLateRun = (id: string) =>
          makeUserMessage(id, "2026-04-01T00:07:00.000Z", {
            deliveries: [
              {
                memberKey: "env-test:thread-a",
                ref: { environmentId: envId, threadId: threadA },
                alias: "worker-a",
                commandId: `${id}-cmd-shared`,
                messageId: `${id}-pmsg-shared`,
                attempt: 1,
                workflowStepTag: "wf:0",
                status: "running",
                runId: `${id}-run-late`,
                updatedAt: "2026-04-01T00:07:11.000Z",
              },
            ],
            workflowRun: runningWorkflow,
          });

        for (const [clockLabel, staleTs] of [
          ["earlier", "2026-04-01T00:07:11.000Z"],
          ["tied", "2026-04-01T00:07:12.000Z"],
          ["faster", "2026-04-01T00:07:13.000Z"],
        ] as const) {
          const upsertId = `u-samecmd-upsert-${clockLabel}`;
          const importId = `u-samecmd-import-${clockLabel}`;
          yield* service.upsertRoom({
            room,
            messages: [makeSameCmdRetry(upsertId), makeSameCmdRetry(importId)],
            messagesOnly: true,
          });

          const afterUpsertFail = yield* service.upsertRoom({
            room,
            messages: [makeSameCmdStaleFailed(upsertId, staleTs)],
            messagesOnly: true,
          });
          const upsertFailMsg = (afterUpsertFail.messages["room-multi-cmd"] ?? []).find(
            (m) => m.id === upsertId,
          );
          assert.equal(upsertFailMsg?.kind, "user");
          if (upsertFailMsg?.kind === "user") {
            assert.deepEqual(
              upsertFailMsg.deliveries.map((d) => [d.commandId, d.attempt, d.status, d.runId]),
              [[`${upsertId}-cmd-shared`, 2, "queued", undefined]],
            );
          }

          const afterImportFail = yield* service.mergeImport({
            rooms: [room],
            messages: {
              "room-multi-cmd": [makeSameCmdStaleFailed(importId, staleTs)],
            },
          });
          const importFailMsg = (afterImportFail.messages["room-multi-cmd"] ?? []).find(
            (m) => m.id === importId,
          );
          assert.equal(importFailMsg?.kind, "user");
          if (importFailMsg?.kind === "user") {
            assert.deepEqual(
              importFailMsg.deliveries.map((d) => [d.commandId, d.attempt, d.status, d.runId]),
              [[`${importId}-cmd-shared`, 2, "queued", undefined]],
            );
          }
        }

        // Same-commandId late real runId projection preserves real runId AND attempt: 2.
        const lateUpsertId = "u-samecmd-laterun-upsert";
        const lateImportId = "u-samecmd-laterun-import";
        yield* service.upsertRoom({
          room,
          messages: [makeSameCmdRetry(lateUpsertId), makeSameCmdRetry(lateImportId)],
          messagesOnly: true,
        });
        const afterLateUpsert = yield* service.upsertRoom({
          room,
          messages: [makeSameCmdLateRun(lateUpsertId)],
          messagesOnly: true,
        });
        const lateUpsertMsg = (afterLateUpsert.messages["room-multi-cmd"] ?? []).find(
          (m) => m.id === lateUpsertId,
        );
        assert.equal(lateUpsertMsg?.kind, "user");
        if (lateUpsertMsg?.kind === "user") {
          assert.deepEqual(
            lateUpsertMsg.deliveries.map((d) => [d.commandId, d.attempt, d.status, d.runId]),
            [[`${lateUpsertId}-cmd-shared`, 2, "running", `${lateUpsertId}-run-late`]],
          );
        }

        const afterLateImport = yield* service.mergeImport({
          rooms: [room],
          messages: {
            "room-multi-cmd": [makeSameCmdLateRun(lateImportId)],
          },
        });
        const lateImportMsg = (afterLateImport.messages["room-multi-cmd"] ?? []).find(
          (m) => m.id === lateImportId,
        );
        assert.equal(lateImportMsg?.kind, "user");
        if (lateImportMsg?.kind === "user") {
          assert.deepEqual(
            lateImportMsg.deliveries.map((d) => [d.commandId, d.attempt, d.status, d.runId]),
            [[`${lateImportId}-cmd-shared`, 2, "running", `${lateImportId}-run-late`]],
          );
        }

        // Same commandId + DIFFERENT runId or unlinked attempt: 1 failure must remain isolated
        // and never overwrite attempt: 2 running(run-late), while same runId attempt: 1 terminal
        // updates (completed / failed) advance causally and lock attempt: 2 on both paths.
        const makeSameCmdUpdate = (
          id: string,
          status: "completed" | "failed",
          runId: string | undefined,
          updatedAt: string,
        ) =>
          makeUserMessage(id, "2026-04-01T00:07:00.000Z", {
            deliveries: [
              {
                memberKey: "env-test:thread-a",
                ref: { environmentId: envId, threadId: threadA },
                alias: "worker-a",
                commandId: `${id}-cmd-shared`,
                messageId: `${id}-pmsg-shared`,
                attempt: 1,
                workflowStepTag: "wf:0",
                status,
                ...(runId !== undefined ? { runId } : {}),
                updatedAt,
              },
            ],
            workflowRun: runningWorkflow,
          });

        for (const terminalStatus of ["completed", "failed"] as const) {
          const upsertId = `u-samecmd-term-upsert-${terminalStatus}`;
          const importId = `u-samecmd-term-import-${terminalStatus}`;
          yield* service.upsertRoom({
            room,
            messages: [makeSameCmdRetry(upsertId), makeSameCmdRetry(importId)],
            messagesOnly: true,
          });
          // First reconcile attempt: 1 running(run-late) -> attempt: 2 running(run-late).
          yield* service.upsertRoom({
            room,
            messages: [makeSameCmdLateRun(upsertId)],
            messagesOnly: true,
          });
          yield* service.mergeImport({
            rooms: [room],
            messages: { "room-multi-cmd": [makeSameCmdLateRun(importId)] },
          });

          // Different runId and unlinked failure at attempt: 1 must NOT overwrite attempt: 2 running(run-late).
          for (const badRunId of ["run-other", undefined] as const) {
            const isolatedUpsert = yield* service.upsertRoom({
              room,
              messages: [
                makeSameCmdUpdate(upsertId, "failed", badRunId, "2026-04-01T00:07:30.000Z"),
              ],
              messagesOnly: true,
            });
            const uMsg = (isolatedUpsert.messages["room-multi-cmd"] ?? []).find(
              (m) => m.id === upsertId,
            );
            assert.equal(uMsg?.kind, "user");
            if (uMsg?.kind === "user") {
              assert.deepEqual(
                uMsg.deliveries.map((d) => [d.commandId, d.attempt, d.status, d.runId]),
                [[`${upsertId}-cmd-shared`, 2, "running", `${upsertId}-run-late`]],
              );
            }

            const isolatedImport = yield* service.mergeImport({
              rooms: [room],
              messages: {
                "room-multi-cmd": [
                  makeSameCmdUpdate(importId, "failed", badRunId, "2026-04-01T00:07:30.000Z"),
                ],
              },
            });
            const iMsg = (isolatedImport.messages["room-multi-cmd"] ?? []).find(
              (m) => m.id === importId,
            );
            assert.equal(iMsg?.kind, "user");
            if (iMsg?.kind === "user") {
              assert.deepEqual(
                iMsg.deliveries.map((d) => [d.commandId, d.attempt, d.status, d.runId]),
                [[`${importId}-cmd-shared`, 2, "running", `${importId}-run-late`]],
              );
            }
          }

          // Same runId at attempt: 1 advancing to completed/failed settles cleanly while keeping attempt: 2.
          const settledUpsert = yield* service.upsertRoom({
            room,
            messages: [
              makeSameCmdUpdate(
                upsertId,
                terminalStatus,
                `${upsertId}-run-late`,
                "2026-04-01T00:07:20.000Z",
              ),
            ],
            messagesOnly: true,
          });
          const settledUpsertMsg = (settledUpsert.messages["room-multi-cmd"] ?? []).find(
            (m) => m.id === upsertId,
          );
          assert.equal(settledUpsertMsg?.kind, "user");
          if (settledUpsertMsg?.kind === "user") {
            assert.deepEqual(
              settledUpsertMsg.deliveries.map((d) => [d.commandId, d.attempt, d.status, d.runId]),
              [[`${upsertId}-cmd-shared`, 2, terminalStatus, `${upsertId}-run-late`]],
            );
          }

          const settledImport = yield* service.mergeImport({
            rooms: [room],
            messages: {
              "room-multi-cmd": [
                makeSameCmdUpdate(
                  importId,
                  terminalStatus,
                  `${importId}-run-late`,
                  "2026-04-01T00:07:20.000Z",
                ),
              ],
            },
          });
          const settledImportMsg = (settledImport.messages["room-multi-cmd"] ?? []).find(
            (m) => m.id === importId,
          );
          assert.equal(settledImportMsg?.kind, "user");
          if (settledImportMsg?.kind === "user") {
            assert.deepEqual(
              settledImportMsg.deliveries.map((d) => [d.commandId, d.attempt, d.status, d.runId]),
              [[`${importId}-cmd-shared`, 2, terminalStatus, `${importId}-run-late`]],
            );
          }
        }

        // CRDT commutativity for same-commandId real runId reconciliation:
        // (a) terminal-only: attempt: 2 queued(no runId) + attempt: 1 failed(run-late) -> attempt: 2 failed(run-late)
        // (b) out-of-order terminal-first: failed(run-late) followed by running(run-late) stays attempt: 2 failed(run-late),
        //     matching running(run-late) -> failed(run-late) on both upsertRoom and mergeImport.
        for (const terminalStatus of ["failed", "completed"] as const) {
          const upsertId = `u-samecmd-commute-upsert-${terminalStatus}`;
          const importId = `u-samecmd-commute-import-${terminalStatus}`;
          yield* service.upsertRoom({
            room,
            messages: [makeSameCmdRetry(upsertId), makeSameCmdRetry(importId)],
            messagesOnly: true,
          });

          // (a) Terminal-only real runId arrives directly while attempt: 2 has no runId.
          const afterTermUpsert = yield* service.upsertRoom({
            room,
            messages: [
              makeSameCmdUpdate(
                upsertId,
                terminalStatus,
                `${upsertId}-run-late`,
                "2026-04-01T00:07:20.000Z",
              ),
            ],
            messagesOnly: true,
          });
          const termUpsertMsg = (afterTermUpsert.messages["room-multi-cmd"] ?? []).find(
            (m) => m.id === upsertId,
          );
          assert.equal(termUpsertMsg?.kind, "user");
          if (termUpsertMsg?.kind === "user") {
            assert.deepEqual(
              termUpsertMsg.deliveries.map((d) => [d.commandId, d.attempt, d.status, d.runId]),
              [[`${upsertId}-cmd-shared`, 2, terminalStatus, `${upsertId}-run-late`]],
            );
          }

          const afterTermImport = yield* service.mergeImport({
            rooms: [room],
            messages: {
              "room-multi-cmd": [
                makeSameCmdUpdate(
                  importId,
                  terminalStatus,
                  `${importId}-run-late`,
                  "2026-04-01T00:07:20.000Z",
                ),
              ],
            },
          });
          const termImportMsg = (afterTermImport.messages["room-multi-cmd"] ?? []).find(
            (m) => m.id === importId,
          );
          assert.equal(termImportMsg?.kind, "user");
          if (termImportMsg?.kind === "user") {
            assert.deepEqual(
              termImportMsg.deliveries.map((d) => [d.commandId, d.attempt, d.status, d.runId]),
              [[`${importId}-cmd-shared`, 2, terminalStatus, `${importId}-run-late`]],
            );
          }

          // (b) Late out-of-order running(run-late) after terminal(run-late) must NOT regress.
          const afterLateRunningUpsert = yield* service.upsertRoom({
            room,
            messages: [makeSameCmdLateRun(upsertId)],
            messagesOnly: true,
          });
          const lateRunningUpsertMsg = (
            afterLateRunningUpsert.messages["room-multi-cmd"] ?? []
          ).find((m) => m.id === upsertId);
          assert.equal(lateRunningUpsertMsg?.kind, "user");
          if (lateRunningUpsertMsg?.kind === "user") {
            assert.deepEqual(
              lateRunningUpsertMsg.deliveries.map((d) => [
                d.commandId,
                d.attempt,
                d.status,
                d.runId,
              ]),
              [[`${upsertId}-cmd-shared`, 2, terminalStatus, `${upsertId}-run-late`]],
            );
          }

          const afterLateRunningImport = yield* service.mergeImport({
            rooms: [room],
            messages: {
              "room-multi-cmd": [makeSameCmdLateRun(importId)],
            },
          });
          const lateRunningImportMsg = (
            afterLateRunningImport.messages["room-multi-cmd"] ?? []
          ).find((m) => m.id === importId);
          assert.equal(lateRunningImportMsg?.kind, "user");
          if (lateRunningImportMsg?.kind === "user") {
            assert.deepEqual(
              lateRunningImportMsg.deliveries.map((d) => [
                d.commandId,
                d.attempt,
                d.status,
                d.runId,
              ]),
              [[`${importId}-cmd-shared`, 2, terminalStatus, `${importId}-run-late`]],
            );
          }
        }

        // Unreconciled placeholder updatedAt (20s) must NEVER pollute a real provider projection's
        // updatedAt: running(11s) and waiting(12s) for the same commandId+runId must commute to
        // waiting(12s) in both arrival orders, and a subsequent running(13s) must recover cleanly
        // on both upsertRoom and mergeImport.
        const makeSameCmdHighTsPlaceholder = (id: string) =>
          makeUserMessage(id, "2026-04-01T00:07:00.000Z", {
            deliveries: [
              {
                memberKey: "env-test:thread-a",
                ref: { environmentId: envId, threadId: threadA },
                alias: "worker-a",
                commandId: `${id}-cmd-shared`,
                messageId: `${id}-pmsg-shared`,
                attempt: 2,
                workflowStepTag: "wf:0",
                status: "queued",
                updatedAt: "2026-04-01T00:07:20.000Z",
              },
            ],
            workflowRun: runningWorkflow,
          });
        const makeSameCmdPeerProjection = (
          id: string,
          status: "running" | "waiting",
          updatedAt: string,
        ) =>
          makeUserMessage(id, "2026-04-01T00:07:00.000Z", {
            deliveries: [
              {
                memberKey: "env-test:thread-a",
                ref: { environmentId: envId, threadId: threadA },
                alias: "worker-a",
                commandId: `${id}-cmd-shared`,
                messageId: `${id}-pmsg-shared`,
                attempt: 1,
                workflowStepTag: "wf:0",
                status,
                runId: `${id}-run-peer`,
                updatedAt,
              },
            ],
            workflowRun: runningWorkflow,
          });

        for (const [orderLabel, pair] of [
          [
            "running-then-waiting",
            [
              ["running", "2026-04-01T00:07:11.000Z"],
              ["waiting", "2026-04-01T00:07:12.000Z"],
            ],
          ],
          [
            "waiting-then-running",
            [
              ["waiting", "2026-04-01T00:07:12.000Z"],
              ["running", "2026-04-01T00:07:11.000Z"],
            ],
          ],
        ] as const) {
          const upsertId = `u-peer-upsert-${orderLabel}`;
          const importId = `u-peer-import-${orderLabel}`;
          yield* service.upsertRoom({
            room,
            messages: [
              makeSameCmdHighTsPlaceholder(upsertId),
              makeSameCmdHighTsPlaceholder(importId),
            ],
            messagesOnly: true,
          });

          let latestUpsertSnap = yield* service.upsertRoom({
            room,
            messages: [makeSameCmdPeerProjection(upsertId, pair[0][0], pair[0][1])],
            messagesOnly: true,
          });
          latestUpsertSnap = yield* service.upsertRoom({
            room,
            messages: [makeSameCmdPeerProjection(upsertId, pair[1][0], pair[1][1])],
            messagesOnly: true,
          });
          const peerUpsertMsg = (latestUpsertSnap.messages["room-multi-cmd"] ?? []).find(
            (m) => m.id === upsertId,
          );
          assert.equal(peerUpsertMsg?.kind, "user");
          if (peerUpsertMsg?.kind === "user") {
            assert.deepEqual(
              peerUpsertMsg.deliveries.map((d) => [
                d.commandId,
                d.attempt,
                d.status,
                d.runId,
                d.updatedAt,
              ]),
              [
                [
                  `${upsertId}-cmd-shared`,
                  2,
                  "waiting",
                  `${upsertId}-run-peer`,
                  "2026-04-01T00:07:12.000Z",
                ],
              ],
            );
          }

          let latestImportSnap = yield* service.mergeImport({
            rooms: [room],
            messages: {
              "room-multi-cmd": [makeSameCmdPeerProjection(importId, pair[0][0], pair[0][1])],
            },
          });
          latestImportSnap = yield* service.mergeImport({
            rooms: [room],
            messages: {
              "room-multi-cmd": [makeSameCmdPeerProjection(importId, pair[1][0], pair[1][1])],
            },
          });
          const peerImportMsg = (latestImportSnap.messages["room-multi-cmd"] ?? []).find(
            (m) => m.id === importId,
          );
          assert.equal(peerImportMsg?.kind, "user");
          if (peerImportMsg?.kind === "user") {
            assert.deepEqual(
              peerImportMsg.deliveries.map((d) => [
                d.commandId,
                d.attempt,
                d.status,
                d.runId,
                d.updatedAt,
              ]),
              [
                [
                  `${importId}-cmd-shared`,
                  2,
                  "waiting",
                  `${importId}-run-peer`,
                  "2026-04-01T00:07:12.000Z",
                ],
              ],
            );
          }

          // Subsequent running(13s) recovers cleanly from waiting(12s) on both paths.
          const recoveredUpsert = yield* service.upsertRoom({
            room,
            messages: [makeSameCmdPeerProjection(upsertId, "running", "2026-04-01T00:07:13.000Z")],
            messagesOnly: true,
          });
          const recoveredUpsertMsg = (recoveredUpsert.messages["room-multi-cmd"] ?? []).find(
            (m) => m.id === upsertId,
          );
          assert.equal(recoveredUpsertMsg?.kind, "user");
          if (recoveredUpsertMsg?.kind === "user") {
            assert.deepEqual(
              recoveredUpsertMsg.deliveries.map((d) => [
                d.commandId,
                d.attempt,
                d.status,
                d.runId,
                d.updatedAt,
              ]),
              [
                [
                  `${upsertId}-cmd-shared`,
                  2,
                  "running",
                  `${upsertId}-run-peer`,
                  "2026-04-01T00:07:13.000Z",
                ],
              ],
            );
          }

          const recoveredImport = yield* service.mergeImport({
            rooms: [room],
            messages: {
              "room-multi-cmd": [
                makeSameCmdPeerProjection(importId, "running", "2026-04-01T00:07:13.000Z"),
              ],
            },
          });
          const recoveredImportMsg = (recoveredImport.messages["room-multi-cmd"] ?? []).find(
            (m) => m.id === importId,
          );
          assert.equal(recoveredImportMsg?.kind, "user");
          if (recoveredImportMsg?.kind === "user") {
            assert.deepEqual(
              recoveredImportMsg.deliveries.map((d) => [
                d.commandId,
                d.attempt,
                d.status,
                d.runId,
                d.updatedAt,
              ]),
              [
                [
                  `${importId}-cmd-shared`,
                  2,
                  "running",
                  `${importId}-run-peer`,
                  "2026-04-01T00:07:13.000Z",
                ],
              ],
            );
          }
        }

        // Total-order commutativity & associativity with real runId on queued(20s), running(11s),
        // waiting(12s): loser's higher updatedAt (queued at 20s) must NEVER leak onto the winner.
        // All arrival permutations converge to attempt: 2, waiting(12s) and then recover to
        // attempt: 2, running(13s) across both cross-attempt and same-attempt merges on both paths.
        const makeRealRunDelivery = (
          id: string,
          attempt: number,
          status: "queued" | "running" | "waiting",
          updatedAt: string,
        ) =>
          makeUserMessage(id, "2026-04-01T00:08:00.000Z", {
            deliveries: [
              {
                memberKey: "env-test:thread-a",
                ref: { environmentId: envId, threadId: threadA },
                alias: "worker-a",
                commandId: `${id}-cmd-shared`,
                messageId: `${id}-pmsg-shared`,
                attempt,
                workflowStepTag: "wf:0",
                status,
                runId: `${id}-run-total`,
                updatedAt,
              },
            ],
            workflowRun: runningWorkflow,
          });

        for (const [modeLabel, peerAttempt] of [
          ["cross-attempt", 1],
          ["same-attempt", 2],
        ] as const) {
          const queuedSpec = [2, "queued", "2026-04-01T00:08:20.000Z"] as const;
          const runningSpec = [peerAttempt, "running", "2026-04-01T00:08:11.000Z"] as const;
          const waitingSpec = [peerAttempt, "waiting", "2026-04-01T00:08:12.000Z"] as const;

          for (const [permLabel, sequence] of [
            ["queued-running-waiting", [queuedSpec, runningSpec, waitingSpec]],
            ["queued-waiting-running", [queuedSpec, waitingSpec, runningSpec]],
            ["running-queued-waiting", [runningSpec, queuedSpec, waitingSpec]],
          ] as const) {
            const upsertId = `u-total-upsert-${modeLabel}-${permLabel}`;
            const importId = `u-total-import-${modeLabel}-${permLabel}`;

            yield* service.upsertRoom({
              room,
              messages: [
                makeRealRunDelivery(upsertId, sequence[0][0], sequence[0][1], sequence[0][2]),
                makeRealRunDelivery(importId, sequence[0][0], sequence[0][1], sequence[0][2]),
              ],
              messagesOnly: true,
            });

            let upsertSnap = yield* service.upsertRoom({
              room,
              messages: [
                makeRealRunDelivery(upsertId, sequence[1][0], sequence[1][1], sequence[1][2]),
              ],
              messagesOnly: true,
            });
            upsertSnap = yield* service.upsertRoom({
              room,
              messages: [
                makeRealRunDelivery(upsertId, sequence[2][0], sequence[2][1], sequence[2][2]),
              ],
              messagesOnly: true,
            });
            const uMsg = (upsertSnap.messages["room-multi-cmd"] ?? []).find(
              (m) => m.id === upsertId,
            );
            assert.equal(uMsg?.kind, "user");
            if (uMsg?.kind === "user") {
              assert.deepEqual(
                uMsg.deliveries.map((d) => [
                  d.commandId,
                  d.attempt,
                  d.status,
                  d.runId,
                  d.updatedAt,
                ]),
                [
                  [
                    `${upsertId}-cmd-shared`,
                    2,
                    "waiting",
                    `${upsertId}-run-total`,
                    "2026-04-01T00:08:12.000Z",
                  ],
                ],
              );
            }

            let importSnap = yield* service.mergeImport({
              rooms: [room],
              messages: {
                "room-multi-cmd": [
                  makeRealRunDelivery(importId, sequence[1][0], sequence[1][1], sequence[1][2]),
                ],
              },
            });
            importSnap = yield* service.mergeImport({
              rooms: [room],
              messages: {
                "room-multi-cmd": [
                  makeRealRunDelivery(importId, sequence[2][0], sequence[2][1], sequence[2][2]),
                ],
              },
            });
            const iMsg = (importSnap.messages["room-multi-cmd"] ?? []).find(
              (m) => m.id === importId,
            );
            assert.equal(iMsg?.kind, "user");
            if (iMsg?.kind === "user") {
              assert.deepEqual(
                iMsg.deliveries.map((d) => [
                  d.commandId,
                  d.attempt,
                  d.status,
                  d.runId,
                  d.updatedAt,
                ]),
                [
                  [
                    `${importId}-cmd-shared`,
                    2,
                    "waiting",
                    `${importId}-run-total`,
                    "2026-04-01T00:08:12.000Z",
                  ],
                ],
              );
            }

            // Subsequent running(13s) recovers cleanly from waiting(12s) on both paths.
            const recUpsert = yield* service.upsertRoom({
              room,
              messages: [
                makeRealRunDelivery(upsertId, peerAttempt, "running", "2026-04-01T00:08:13.000Z"),
              ],
              messagesOnly: true,
            });
            const recUMsg = (recUpsert.messages["room-multi-cmd"] ?? []).find(
              (m) => m.id === upsertId,
            );
            assert.equal(recUMsg?.kind, "user");
            if (recUMsg?.kind === "user") {
              assert.deepEqual(
                recUMsg.deliveries.map((d) => [
                  d.commandId,
                  d.attempt,
                  d.status,
                  d.runId,
                  d.updatedAt,
                ]),
                [
                  [
                    `${upsertId}-cmd-shared`,
                    2,
                    "running",
                    `${upsertId}-run-total`,
                    "2026-04-01T00:08:13.000Z",
                  ],
                ],
              );
            }

            const recImport = yield* service.mergeImport({
              rooms: [room],
              messages: {
                "room-multi-cmd": [
                  makeRealRunDelivery(importId, peerAttempt, "running", "2026-04-01T00:08:13.000Z"),
                ],
              },
            });
            const recIMsg = (recImport.messages["room-multi-cmd"] ?? []).find(
              (m) => m.id === importId,
            );
            assert.equal(recIMsg?.kind, "user");
            if (recIMsg?.kind === "user") {
              assert.deepEqual(
                recIMsg.deliveries.map((d) => [
                  d.commandId,
                  d.attempt,
                  d.status,
                  d.runId,
                  d.updatedAt,
                ]),
                [
                  [
                    `${importId}-cmd-shared`,
                    2,
                    "running",
                    `${importId}-run-total`,
                    "2026-04-01T00:08:13.000Z",
                  ],
                ],
              );
            }
          }

          // Same-millisecond tie-break commutativity: running(12.000s) vs waiting(12.000s)
          // deterministically converges to waiting(12.000s) in BOTH arrival orders across both
          // cross-attempt and same-attempt merges on both upsertRoom and mergeImport, then
          // running(12.001s) recovers cleanly to running(12.001s).
          const tieRunning = [2, "running", "2026-04-01T00:08:12.000Z"] as const;
          const tieWaiting = [peerAttempt, "waiting", "2026-04-01T00:08:12.000Z"] as const;
          for (const [tieLabel, tieSeq] of [
            ["running-then-waiting", [tieRunning, tieWaiting]],
            ["waiting-then-running", [tieWaiting, tieRunning]],
          ] as const) {
            const upsertId = `u-tie-upsert-${modeLabel}-${tieLabel}`;
            const importId = `u-tie-import-${modeLabel}-${tieLabel}`;

            yield* service.upsertRoom({
              room,
              messages: [
                makeRealRunDelivery(upsertId, tieSeq[0][0], tieSeq[0][1], tieSeq[0][2]),
                makeRealRunDelivery(importId, tieSeq[0][0], tieSeq[0][1], tieSeq[0][2]),
              ],
              messagesOnly: true,
            });

            const afterTieUpsert = yield* service.upsertRoom({
              room,
              messages: [makeRealRunDelivery(upsertId, tieSeq[1][0], tieSeq[1][1], tieSeq[1][2])],
              messagesOnly: true,
            });
            const tieUMsg = (afterTieUpsert.messages["room-multi-cmd"] ?? []).find(
              (m) => m.id === upsertId,
            );
            assert.equal(tieUMsg?.kind, "user");
            if (tieUMsg?.kind === "user") {
              assert.deepEqual(
                tieUMsg.deliveries.map((d) => [
                  d.commandId,
                  d.attempt,
                  d.status,
                  d.runId,
                  d.updatedAt,
                ]),
                [
                  [
                    `${upsertId}-cmd-shared`,
                    2,
                    "waiting",
                    `${upsertId}-run-total`,
                    "2026-04-01T00:08:12.000Z",
                  ],
                ],
              );
            }

            const afterTieImport = yield* service.mergeImport({
              rooms: [room],
              messages: {
                "room-multi-cmd": [
                  makeRealRunDelivery(importId, tieSeq[1][0], tieSeq[1][1], tieSeq[1][2]),
                ],
              },
            });
            const tieIMsg = (afterTieImport.messages["room-multi-cmd"] ?? []).find(
              (m) => m.id === importId,
            );
            assert.equal(tieIMsg?.kind, "user");
            if (tieIMsg?.kind === "user") {
              assert.deepEqual(
                tieIMsg.deliveries.map((d) => [
                  d.commandId,
                  d.attempt,
                  d.status,
                  d.runId,
                  d.updatedAt,
                ]),
                [
                  [
                    `${importId}-cmd-shared`,
                    2,
                    "waiting",
                    `${importId}-run-total`,
                    "2026-04-01T00:08:12.000Z",
                  ],
                ],
              );
            }

            // Subsequent running(12.001s) recovers cleanly from waiting(12.000s) on both paths.
            const tieRecUpsert = yield* service.upsertRoom({
              room,
              messages: [
                makeRealRunDelivery(upsertId, peerAttempt, "running", "2026-04-01T00:08:12.001Z"),
              ],
              messagesOnly: true,
            });
            const tieRecUMsg = (tieRecUpsert.messages["room-multi-cmd"] ?? []).find(
              (m) => m.id === upsertId,
            );
            assert.equal(tieRecUMsg?.kind, "user");
            if (tieRecUMsg?.kind === "user") {
              assert.deepEqual(
                tieRecUMsg.deliveries.map((d) => [
                  d.commandId,
                  d.attempt,
                  d.status,
                  d.runId,
                  d.updatedAt,
                ]),
                [
                  [
                    `${upsertId}-cmd-shared`,
                    2,
                    "running",
                    `${upsertId}-run-total`,
                    "2026-04-01T00:08:12.001Z",
                  ],
                ],
              );
            }

            const tieRecImport = yield* service.mergeImport({
              rooms: [room],
              messages: {
                "room-multi-cmd": [
                  makeRealRunDelivery(importId, peerAttempt, "running", "2026-04-01T00:08:12.001Z"),
                ],
              },
            });
            const tieRecIMsg = (tieRecImport.messages["room-multi-cmd"] ?? []).find(
              (m) => m.id === importId,
            );
            assert.equal(tieRecIMsg?.kind, "user");
            if (tieRecIMsg?.kind === "user") {
              assert.deepEqual(
                tieRecIMsg.deliveries.map((d) => [
                  d.commandId,
                  d.attempt,
                  d.status,
                  d.runId,
                  d.updatedAt,
                ]),
                [
                  [
                    `${importId}-cmd-shared`,
                    2,
                    "running",
                    `${importId}-run-total`,
                    "2026-04-01T00:08:12.001Z",
                  ],
                ],
              );
            }
          }
        }
      }).pipe(Effect.provide(makeServiceLayer(baseDir)));
    }).pipe(Effect.provide(basePlatformLayer), Effect.scoped),
);
