// @effect-diagnostics nodeBuiltinImport:off -- filesystem fixtures verify symlink guards, Windows rename retry races, and quarantine rollback.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { it as effectIt } from "@effect/vitest";
import {
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ROLE_PROFILE_INJECT_MAX_CHARS,
  ROLE_PROFILE_MAX_BYTES,
  RoleProfileError,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type RoleProfileErrorCode,
  type ServerSettings,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { afterEach, describe, expect } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import * as RoleProfileService from "./RoleProfileService.ts";

const isRoleProfileError = Schema.is(RoleProfileError);
const tempRoots: string[] = [];

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    try {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort temp cleanup.
    }
  }
});

function expectRoleProfileErrorCode<A, E>(
  exit: Exit.Exit<A, E>,
  expectedCode: RoleProfileErrorCode,
): void {
  expect(Exit.isFailure(exit)).toBe(true);
  if (Exit.isFailure(exit)) {
    const error = Cause.squash(exit.cause);
    expect(isRoleProfileError(error)).toBe(true);
    if (isRoleProfileError(error)) {
      expect(error.code).toBe(expectedCode);
    }
  }
}

function makeTempStateDir(): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-role-profile-test-"));
  tempRoots.push(dir);
  return dir;
}

function tryCreateDirectoryLinkSync(
  target: string,
  linkPath: string,
  platform: NodeJS.Platform,
): boolean {
  try {
    NodeFS.symlinkSync(target, linkPath, platform === "win32" ? "junction" : "dir");
    return true;
  } catch {
    return false;
  }
}

function threadRoleDir(stateDir: string, threadId: ThreadId): string {
  const digest = NodeCrypto.createHash("sha256")
    .update(String(threadId), "utf8")
    .digest("hex")
    .slice(0, 32);
  return NodePath.join(stateDir, "roles", digest);
}

interface MockThreadFixture {
  readonly id: ThreadId;
  readonly title?: string;
  archivedAt: DateTime.Utc | null;
  deletedAt: DateTime.Utc | null;
  runs: Array<OrchestrationV2Run>;
  messages: Array<OrchestrationV2ConversationMessage>;
}

function makeCompletedRun(input: {
  readonly threadId: ThreadId;
  readonly runId: string;
  readonly ordinal: number;
  readonly userMessageId: string;
  readonly status?: OrchestrationV2Run["status"];
}): OrchestrationV2Run {
  const now = DateTime.makeUnsafe("2026-12-15T06:00:00.000Z");
  return {
    id: RunId.make(input.runId),
    threadId: input.threadId,
    ordinal: input.ordinal,
    status: input.status ?? "completed",
    userMessageId: MessageId.make(input.userMessageId),
    rootNodeId: "node-1" as OrchestrationV2Run["rootNodeId"],
    activeAttemptId: RunAttemptId.make(`attempt-${input.runId}`),
    providerThreadId: null,
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-6.2-sol",
    },
    interactionMode: "default",
    runtimeMode: "full-access",
    error: null,
    createdAt: now,
    startedAt: now,
    completedAt: (input.status ?? "completed") === "completed" ? now : null,
    updatedAt: now,
  } as unknown as OrchestrationV2Run;
}

function makeMessage(input: {
  readonly threadId: ThreadId;
  readonly id: string;
  readonly runId: string;
  readonly role: "user" | "assistant";
  readonly text: string;
}): OrchestrationV2ConversationMessage {
  const now = DateTime.makeUnsafe("2026-12-15T06:00:00.000Z");
  return {
    id: MessageId.make(input.id),
    threadId: input.threadId,
    runId: RunId.make(input.runId),
    role: input.role,
    text: input.text,
    attachments: [],
    streaming: false,
    createdBy: input.role === "user" ? "user" : "agent",
    creationSource: "client",
    createdAt: now,
    updatedAt: now,
  } as unknown as OrchestrationV2ConversationMessage;
}

function makeHarness(options?: {
  readonly stateDir?: string;
  readonly platform?: NodeJS.Platform;
  readonly settings?: Partial<ServerSettings>;
  readonly threads?: ReadonlyArray<MockThreadFixture>;
  readonly serviceOptions?: RoleProfileService.RoleProfileServiceOptions;
  readonly onGetThreadShell?: (threadId: ThreadId, callIndex: number) => Effect.Effect<void>;
  readonly onGetThreadRecords?: (
    threadId: ThreadId,
    tables: ReadonlyArray<string>,
  ) => Effect.Effect<void>;
}) {
  const stateDir = options?.stateDir ?? makeTempStateDir();
  const threadMap = new Map<string, MockThreadFixture>(
    (options?.threads ?? []).map((thread) => [String(thread.id), thread]),
  );
  let settings: ServerSettings = {
    ...DEFAULT_SERVER_SETTINGS,
    ...options?.settings,
  };
  let shellCalls = 0;

  const projectionLayer = Layer.succeed(ProjectionStore.ProjectionStoreV2, {
    getThreadShell: (threadId: ThreadId) =>
      Effect.gen(function* () {
        shellCalls += 1;
        if (options?.onGetThreadShell) {
          yield* options.onGetThreadShell(threadId, shellCalls);
        }
        const entry = threadMap.get(String(threadId));
        if (!entry) return null;
        return {
          id: entry.id,
          projectId: ProjectId.make("proj-1"),
          title: entry.title ?? "Role Thread",
          archivedAt: entry.archivedAt,
          deletedAt: entry.deletedAt,
        } as never;
      }),
    getThreadRecords: (
      threadId: ThreadId,
      tables: ReadonlyArray<string>,
      query?: {
        readonly messageRunIds?: ReadonlyArray<RunId>;
        readonly messageRoles?: ReadonlyArray<string>;
      },
    ) =>
      Effect.gen(function* () {
        if (options?.onGetThreadRecords) {
          yield* options.onGetThreadRecords(threadId, tables);
        }
        const entry = threadMap.get(String(threadId));
        const runIdSet =
          query?.messageRunIds === undefined
            ? null
            : new Set(query.messageRunIds.map((id) => String(id)));
        const roleSet = query?.messageRoles === undefined ? null : new Set(query.messageRoles);
        const filteredMessages = (entry?.messages ?? []).filter((msg) => {
          if (runIdSet !== null && (msg.runId === null || !runIdSet.has(String(msg.runId)))) {
            return false;
          }
          if (roleSet !== null && !roleSet.has(msg.role)) {
            return false;
          }
          return true;
        });
        return {
          runs: entry?.runs ?? [],
          messages: filteredMessages,
        } as never;
      }),
  } as unknown as ProjectionStore.ProjectionStoreV2["Service"]);

  const settingsLayer = Layer.succeed(ServerSettingsService.ServerSettingsService, {
    getSettings: Effect.sync(() => settings),
    updateSettings: (patch: Partial<ServerSettings>) =>
      Effect.sync(() => {
        settings = { ...settings, ...patch };
        return settings;
      }),
  } as unknown as ServerSettingsService.ServerSettingsService["Service"]);

  const configLayer = Layer.succeed(ServerConfig.ServerConfig, {
    stateDir,
    baseDir: stateDir,
    cwd: stateDir,
  } as unknown as ServerConfig.ServerConfig["Service"]);

  const hostLayer =
    options?.platform !== undefined
      ? Layer.succeed(HostProcess.Platform, options.platform)
      : Layer.empty;

  const projectStoreLayer = Layer.succeed(ProjectStore.ProjectStoreV2, {
    get: (projectId: ProjectId) =>
      Effect.succeedSome({
        projectId,
        title: "Project 1",
        hasCustomTitle: false,
        workspaceRoot: stateDir,
        defaultModelSelection: null,
        defaultThreadEnvMode: null,
        autoPull: false,
        faviconPath: null,
        projectIcon: null,
        scripts: [],
        trackedFolders: [],
        pinnedAt: null,
        archivedAt: null,
        createdAt: "2026-12-15T00:00:00.000Z",
        updatedAt: "2026-12-15T00:00:00.000Z",
        deletedAt: null,
      } as never),
  } as unknown as ProjectStore.ProjectStoreV2["Service"]);

  const serviceLayer = (
    options?.serviceOptions
      ? RoleProfileService.layerWithOptions(options.serviceOptions)
      : RoleProfileService.layer
  ).pipe(
    Layer.provide(
      Layer.mergeAll(projectionLayer, projectStoreLayer, settingsLayer, configLayer, hostLayer),
    ),
  );

  return {
    stateDir,
    serviceLayer,
  };
}

describe("RoleProfileService", () => {
  effectIt.effect(
    "reads empty docs, creates/updates with optimistic lock, and rejects stale expectedHash",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread-role-crud");
        const harness = makeHarness({
          threads: [{ id: threadId, archivedAt: null, deletedAt: null, runs: [], messages: [] }],
        });

        yield* Effect.gen(function* () {
          const service = yield* RoleProfileService.RoleProfileService;
          const initial = yield* service.readProfile({ threadId });
          expect(initial.writable).toBe(true);
          expect(initial.autoDistillEnabled).toBe(false);
          expect(initial.soul.exists).toBe(false);
          expect(initial.soul.contentHash).toBeNull();
          expect(initial.memory.exists).toBe(false);

          const created = yield* service.writeDocument({
            threadId,
            kind: "soul",
            content: "# SOUL\nYou are the release captain.\n",
            expectedHash: null,
          });
          expect(created.document.exists).toBe(true);
          expect(created.document.contentHash).toMatch(/^[a-f0-9]{64}$/);
          expect(created.document.estimatedTokens).toBeGreaterThan(0);

          const staleCreate = yield* Effect.exit(
            service.writeDocument({
              threadId,
              kind: "soul",
              content: "# SOUL\nOverwrite attempt",
              expectedHash: null,
            }),
          );
          expectRoleProfileErrorCode(staleCreate, "conflict");

          const updated = yield* service.writeDocument({
            threadId,
            kind: "soul",
            content: "# SOUL\nUpdated charter.\n",
            expectedHash: created.document.contentHash,
          });
          expect(updated.document.content).toBe("# SOUL\nUpdated charter.\n");
          expect(updated.document.contentHash).not.toBe(created.document.contentHash);

          const staleUpdate = yield* Effect.exit(
            service.writeDocument({
              threadId,
              kind: "soul",
              content: "# SOUL\nStale update",
              expectedHash: created.document.contentHash,
            }),
          );
          expectRoleProfileErrorCode(staleUpdate, "conflict");

          const reread = yield* service.readProfile({ threadId });
          expect(reread.soul.content).toBe("# SOUL\nUpdated charter.\n");
        }).pipe(Effect.provide(harness.serviceLayer));
      }),
  );

  effectIt.effect("enforces ROLE_PROFILE_MAX_BYTES (64 KiB) on write", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread-role-size");
      const harness = makeHarness({
        threads: [{ id: threadId, archivedAt: null, deletedAt: null, runs: [], messages: [] }],
      });

      const exit = yield* Effect.gen(function* () {
        const service = yield* RoleProfileService.RoleProfileService;
        return yield* service.writeDocument({
          threadId,
          kind: "memory",
          content: "x".repeat(ROLE_PROFILE_MAX_BYTES + 1),
          expectedHash: null,
        });
      }).pipe(Effect.provide(harness.serviceLayer), Effect.exit);

      expectRoleProfileErrorCode(exit, "too_large");
    }),
  );

  effectIt.effect(
    "blocks writes and deletes for archived or deleted threads, including lock-race archiving",
    () =>
      Effect.gen(function* () {
        const archivedId = ThreadId.make("thread-archived");
        const deletedId = ThreadId.make("thread-deleted");
        const racingId = ThreadId.make("thread-race-archive");
        const now = DateTime.makeUnsafe("2026-12-15T06:00:00.000Z");

        const raceFixture: MockThreadFixture = {
          id: racingId,
          archivedAt: null,
          deletedAt: null,
          runs: [],
          messages: [],
        };
        let raceCall = 0;

        const harness = makeHarness({
          threads: [
            { id: archivedId, archivedAt: now, deletedAt: null, runs: [], messages: [] },
            { id: deletedId, archivedAt: null, deletedAt: now, runs: [], messages: [] },
            raceFixture,
          ],
          onGetThreadShell: (threadId) =>
            Effect.sync(() => {
              if (threadId === racingId) {
                raceCall += 1;
                if (raceCall === 2) {
                  raceFixture.archivedAt = now;
                }
              }
            }),
        });

        yield* Effect.gen(function* () {
          const service = yield* RoleProfileService.RoleProfileService;

          const archivedRead = yield* service.readProfile({ threadId: archivedId });
          expect(archivedRead.writable).toBe(false);

          const archivedWrite = yield* Effect.exit(
            service.writeDocument({
              threadId: archivedId,
              kind: "soul",
              content: "# SOUL",
              expectedHash: null,
            }),
          );
          expectRoleProfileErrorCode(archivedWrite, "read_only");

          const deletedRead = yield* Effect.exit(service.readProfile({ threadId: deletedId }));
          expectRoleProfileErrorCode(deletedRead, "not_found");

          const raceWrite = yield* Effect.exit(
            service.writeDocument({
              threadId: racingId,
              kind: "soul",
              content: "# SOUL\nShould not persist",
              expectedHash: null,
            }),
          );
          expectRoleProfileErrorCode(raceWrite, "read_only");
        }).pipe(Effect.provide(harness.serviceLayer));

        expect(
          NodeFS.existsSync(NodePath.join(threadRoleDir(harness.stateDir, racingId), "SOUL.md")),
        ).toBe(false);
      }),
  );

  effectIt.effect("rejects symlink/junction escape at roles directory and target file", () =>
    Effect.gen(function* () {
      const hostPlatform = yield* HostProcess.Platform;
      const threadId = ThreadId.make("thread-symlink");
      const stateDir = makeTempStateDir();
      const outsideDir = makeTempStateDir();
      const outsideFile = NodePath.join(outsideDir, "secret.md");
      NodeFS.writeFileSync(outsideFile, "outside-secret", "utf8");

      const rolesDir = NodePath.join(stateDir, "roles");
      const symlinkCreated = tryCreateDirectoryLinkSync(outsideDir, rolesDir, hostPlatform);

      if (symlinkCreated) {
        const harness = makeHarness({
          stateDir,
          threads: [{ id: threadId, archivedAt: null, deletedAt: null, runs: [], messages: [] }],
        });
        const exit = yield* Effect.gen(function* () {
          const service = yield* RoleProfileService.RoleProfileService;
          return yield* service.readProfile({ threadId });
        }).pipe(Effect.provide(harness.serviceLayer), Effect.exit);
        expectRoleProfileErrorCode(exit, "path_escape");
      }
    }),
  );

  effectIt.effect(
    "re-verifies disk hash inside Windows EBUSY rename retries and aborts on external drift",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread-ebusy-race");
        const stateDir = makeTempStateDir();
        const roleDir = threadRoleDir(stateDir, threadId);
        NodeFS.mkdirSync(roleDir, { recursive: true });
        const soulPath = NodePath.join(roleDir, "SOUL.md");
        NodeFS.writeFileSync(soulPath, "v1\n", "utf8");

        let renameCalls = 0;
        const harness = makeHarness({
          stateDir,
          platform: "win32",
          threads: [{ id: threadId, archivedAt: null, deletedAt: null, runs: [], messages: [] }],
          serviceOptions: {
            renameSync: (oldPath, newPath) => {
              renameCalls += 1;
              if (renameCalls === 1) {
                NodeFS.writeFileSync(soulPath, "external-v2\n", "utf8");
                const err = Object.assign(new Error("EBUSY: resource busy"), { code: "EBUSY" });
                throw err;
              }
              NodeFS.renameSync(oldPath, newPath);
            },
          },
        });

        const exit = yield* Effect.gen(function* () {
          const service = yield* RoleProfileService.RoleProfileService;
          const current = yield* service.readProfile({ threadId });
          return yield* service.writeDocument({
            threadId,
            kind: "soul",
            content: "stale-v2\n",
            expectedHash: current.soul.contentHash,
          });
        }).pipe(Effect.provide(harness.serviceLayer), Effect.exit);

        expectRoleProfileErrorCode(exit, "conflict");
        expect(NodeFS.readFileSync(soulPath, "utf8")).toBe("external-v2\n");
        expect(NodeFS.readdirSync(roleDir)).toEqual(["SOUL.md"]);
      }),
  );

  effectIt.effect(
    "quarantines deletions and restores atomically if staged file content hash mismatches",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread-delete-quarantine");
        const stateDir = makeTempStateDir();
        const roleDir = threadRoleDir(stateDir, threadId);
        NodeFS.mkdirSync(roleDir, { recursive: true });
        const memoryPath = NodePath.join(roleDir, "MEMORY.md");
        NodeFS.writeFileSync(memoryPath, "original-memory\n", "utf8");

        let quarantineTampered = false;
        const harness = makeHarness({
          stateDir,
          threads: [{ id: threadId, archivedAt: null, deletedAt: null, runs: [], messages: [] }],
          serviceOptions: {
            renameSync: (oldPath, newPath) => {
              NodeFS.renameSync(oldPath, newPath);
              if (
                !quarantineTampered &&
                NodePath.basename(newPath).startsWith(".t3-role-delete-")
              ) {
                quarantineTampered = true;
                NodeFS.writeFileSync(newPath, "externally-modified-memory\n", "utf8");
              }
            },
          },
        });

        const exit = yield* Effect.gen(function* () {
          const service = yield* RoleProfileService.RoleProfileService;
          const current = yield* service.readProfile({ threadId });
          return yield* service.deleteDocument({
            threadId,
            kind: "memory",
            expectedHash: current.memory.contentHash,
          });
        }).pipe(Effect.provide(harness.serviceLayer), Effect.exit);

        expectRoleProfileErrorCode(exit, "conflict");
        expect(NodeFS.readFileSync(memoryPath, "utf8")).toBe("externally-modified-memory\n");
        expect(NodeFS.readdirSync(roleDir)).toEqual(["MEMORY.md"]);
      }),
  );

  effectIt.effect(
    "distills completed runs idempotently, preserves user top notes, and prunes oldest auto blocks on overflow",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread-distill");
        const fixture: MockThreadFixture = {
          id: threadId,
          archivedAt: null,
          deletedAt: null,
          runs: [
            makeCompletedRun({ threadId, runId: "run-1", ordinal: 1, userMessageId: "msg-u1" }),
            makeCompletedRun({ threadId, runId: "run-2", ordinal: 2, userMessageId: "msg-u2" }),
          ],
          messages: [
            makeMessage({
              threadId,
              id: "msg-u1",
              runId: "run-1",
              role: "user",
              text: "Audit auth token refresh",
            }),
            makeMessage({
              threadId,
              id: "msg-a1",
              runId: "run-1",
              role: "assistant",
              text: "Fixed DPoP token renewal backoff and added regression test.",
            }),
            makeMessage({
              threadId,
              id: "msg-u2",
              runId: "run-2",
              role: "user",
              text: "Check Windows rename behavior",
            }),
            makeMessage({
              threadId,
              id: "msg-a2",
              runId: "run-2",
              role: "assistant",
              text: "Re-verified disk hash before every EBUSY retry.",
            }),
          ],
        };

        const harness = makeHarness({ threads: [fixture] });

        yield* Effect.gen(function* () {
          const service = yield* RoleProfileService.RoleProfileService;

          yield* service.writeDocument({
            threadId,
            kind: "memory",
            content: "# Team Conventions\n- Never commit secrets.\n",
            expectedHash: null,
          });

          const first = yield* service.distillMemory({ threadId });
          expect(first.appended).toBe(true);
          expect(first.distilledRunCount).toBe(2);
          expect(first.document.content).toContain("# Team Conventions");
          expect(first.document.content).toContain("Never commit secrets.");
          expect(first.document.content).toContain("Fixed DPoP token renewal backoff");
          expect(first.document.content).toContain("t3-memory-watermark: run-2 ordinal=2");

          const second = yield* service.distillMemory({ threadId });
          expect(second.appended).toBe(false);
          expect(second.distilledRunCount).toBe(0);
          expect(second.document.contentHash).toBe(first.document.contentHash);

          fixture.runs.push(
            makeCompletedRun({ threadId, runId: "run-3", ordinal: 3, userMessageId: "msg-u3" }),
          );
          fixture.messages.push(
            makeMessage({
              threadId,
              id: "msg-u3",
              runId: "run-3",
              role: "user",
              text: "Ship Wave 45A",
            }),
            makeMessage({
              threadId,
              id: "msg-a3",
              runId: "run-3",
              role: "assistant",
              text: "Added persistent SOUL.md and MEMORY.md with fresh-session injection.",
            }),
          );

          const third = yield* service.distillMemory({ threadId });
          expect(third.appended).toBe(true);
          expect(third.distilledRunCount).toBe(1);
          expect(third.document.content).toContain("t3-memory-watermark: run-3 ordinal=3");

          const fillerBlock = [
            "<!-- t3-distill-entry:start run=run-old -->",
            "### Distilled Memory (2026-12-01)",
            `- ${"A".repeat(65_200)}`,
            "<!-- t3-memory-watermark: run-3 ordinal=3 -->",
            "<!-- t3-distill-entry:end -->",
          ].join("\n");
          const nearCap = `# Team Conventions\n- Keep me forever.\n\n${fillerBlock}\n`;
          yield* service.writeDocument({
            threadId,
            kind: "memory",
            content: nearCap,
            expectedHash: third.document.contentHash,
          });

          fixture.runs.push(
            makeCompletedRun({ threadId, runId: "run-4", ordinal: 4, userMessageId: "msg-u4" }),
          );
          fixture.messages.push(
            makeMessage({
              threadId,
              id: "msg-u4",
              runId: "run-4",
              role: "user",
              text: "Verify pruning",
            }),
            makeMessage({
              threadId,
              id: "msg-a4",
              runId: "run-4",
              role: "assistant",
              text: "Oldest distilled block pruned cleanly while user section survived.",
            }),
          );

          const pruned = yield* service.distillMemory({ threadId });
          expect(pruned.appended).toBe(true);
          expect(pruned.document.sizeBytes).toBeLessThanOrEqual(ROLE_PROFILE_MAX_BYTES);
          expect(pruned.document.content).toContain("Keep me forever.");
          expect(pruned.document.content).not.toContain("run=run-old");
          expect(pruned.document.content).toContain("t3-memory-watermark: run-4 ordinal=4");
        }).pipe(Effect.provide(harness.serviceLayer));
      }),
  );

  effectIt.effect(
    "does not write empty header or advance watermark when user-authored MEMORY.md leaves no room for any distilled bullet",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread-distill-full-user-memory");
        const fixture: MockThreadFixture = {
          id: threadId,
          archivedAt: null,
          deletedAt: null,
          runs: [
            makeCompletedRun({ threadId, runId: "run-1", ordinal: 1, userMessageId: "msg-u1" }),
          ],
          messages: [
            makeMessage({
              threadId,
              id: "msg-u1",
              runId: "run-1",
              role: "user",
              text: "Document incident follow-up",
            }),
            makeMessage({
              threadId,
              id: "msg-a1",
              runId: "run-1",
              role: "assistant",
              text: "Captured full postmortem action items and owner assignments.",
            }),
          ],
        };
        const harness = makeHarness({ threads: [fixture] });

        yield* Effect.gen(function* () {
          const service = yield* RoleProfileService.RoleProfileService;
          const fullUserContent = "U".repeat(65_340);
          const written = yield* service.writeDocument({
            threadId,
            kind: "memory",
            content: fullUserContent,
            expectedHash: null,
          });
          expect(written.document.sizeBytes).toBe(65_340);

          const skipped = yield* service.distillMemory({ threadId });
          expect(skipped.appended).toBe(false);
          expect(skipped.distilledRunCount).toBe(0);
          expect(skipped.skippedReason).toBe("capacity_full");
          expect(skipped.document.content).toBe(fullUserContent);
          expect(skipped.document.contentHash).toBe(written.document.contentHash);
          expect(skipped.document.content).not.toContain("t3-memory-watermark");
          expect(skipped.document.content).not.toContain("### Distilled Memory");

          // Once user frees room, run-1 is still eligible and distills cleanly.
          const trimmed = yield* service.writeDocument({
            threadId,
            kind: "memory",
            content: "# Notes\n",
            expectedHash: skipped.document.contentHash,
          });
          const resumed = yield* service.distillMemory({ threadId });
          expect(resumed.appended).toBe(true);
          expect(resumed.distilledRunCount).toBe(1);
          expect(resumed.skippedReason).toBeUndefined();
          expect(resumed.document.contentHash).not.toBe(trimmed.document.contentHash);
          expect(resumed.document.content).toContain("Captured full postmortem action items");
          expect(resumed.document.content).toContain("t3-memory-watermark: run-1 ordinal=1");

          const upToDate = yield* service.distillMemory({ threadId });
          expect(upToDate.appended).toBe(false);
          expect(upToDate.distilledRunCount).toBe(0);
          expect(upToDate.skippedReason).toBe("up_to_date");
        }).pipe(Effect.provide(harness.serviceLayer));
      }),
  );

  effectIt.effect(
    "aborts auto-distill without recreating MEMORY.md when sole SOUL.md is deleted mid-distill, while manual distill still works on an empty profile",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread-distill-delete-sole-soul");
        const fixture: MockThreadFixture = {
          id: threadId,
          archivedAt: null,
          deletedAt: null,
          runs: [
            makeCompletedRun({ threadId, runId: "run-1", ordinal: 1, userMessageId: "msg-u1" }),
          ],
          messages: [
            makeMessage({
              threadId,
              id: "msg-u1",
              runId: "run-1",
              role: "user",
              text: "Audit concurrency lock",
            }),
            makeMessage({
              threadId,
              id: "msg-a1",
              runId: "run-1",
              role: "assistant",
              text: "Verified per-thread lock serializes SOUL deletion with MEMORY distillation.",
            }),
          ],
        };

        const enteredMessagesRead = yield* Deferred.make<void>();
        const releaseMessagesRead = yield* Deferred.make<void>();
        let pauseOnce = true;

        const harness = makeHarness({
          threads: [fixture],
          onGetThreadRecords: (_id, tables) =>
            pauseOnce && tables.includes("messages")
              ? Effect.gen(function* () {
                  pauseOnce = false;
                  yield* Deferred.succeed(enteredMessagesRead, undefined);
                  yield* Deferred.await(releaseMessagesRead);
                })
              : Effect.void,
        });

        yield* Effect.gen(function* () {
          const service = yield* RoleProfileService.RoleProfileService;

          const writtenSoul = yield* service.writeDocument({
            threadId,
            kind: "soul",
            content: "# Sole SOUL\nGuard invariants.\n",
            expectedHash: null,
          });
          expect(yield* service.hasProfile(threadId)).toBe(true);

          const autoDistillFiber = yield* Effect.forkChild(
            service.distillMemory({ threadId }, { requireExistingProfile: true }),
          );

          yield* Deferred.await(enteredMessagesRead);

          // Delete the sole SOUL.md through the same service while distill is reading messages.
          const deleted = yield* service.deleteDocument({
            threadId,
            kind: "soul",
            expectedHash: writtenSoul.document.contentHash,
          });
          expect(deleted.deleted).toBe(true);
          expect(yield* service.hasProfile(threadId)).toBe(false);

          yield* Deferred.succeed(releaseMessagesRead, undefined);
          const autoResult = yield* Fiber.join(autoDistillFiber);
          expect(autoResult.appended).toBe(false);
          expect(autoResult.distilledRunCount).toBe(0);
          expect(autoResult.skippedReason).toBe("up_to_date");

          const afterAuto = yield* service.readProfile({ threadId });
          expect(afterAuto.soul.exists).toBe(false);
          expect(afterAuto.memory.exists).toBe(false);

          // Control: manual RPC distill (requireExistingProfile omitted/false) still creates MEMORY.md from an empty profile.
          const manualResult = yield* service.distillMemory({ threadId });
          expect(manualResult.appended).toBe(true);
          expect(manualResult.distilledRunCount).toBe(1);
          expect(manualResult.skippedReason).toBeUndefined();
          expect(manualResult.document.exists).toBe(true);
          expect(manualResult.document.content).toContain(
            "Verified per-thread lock serializes SOUL deletion",
          );
        }).pipe(Effect.provide(harness.serviceLayer));
      }),
  );

  effectIt.effect(
    "retries via hash CAS when MEMORY.md rolls back from watermark 2 to watermark 1 + handwritten notes mid-distill without losing run 2",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread-distill-cas-rollback");
        const fixture: MockThreadFixture = {
          id: threadId,
          archivedAt: null,
          deletedAt: null,
          runs: [
            makeCompletedRun({ threadId, runId: "run-1", ordinal: 1, userMessageId: "msg-u1" }),
          ],
          messages: [
            makeMessage({
              threadId,
              id: "msg-u1",
              runId: "run-1",
              role: "user",
              text: "Run 1 topic",
            }),
            makeMessage({
              threadId,
              id: "msg-a1",
              runId: "run-1",
              role: "assistant",
              text: "Run 1 conclusion",
            }),
          ],
        };

        const enteredFirstMessagesRead = yield* Deferred.make<void>();
        const releaseFirstMessagesRead = yield* Deferred.make<void>();
        let armed = false;

        const harness = makeHarness({
          threads: [fixture],
          onGetThreadRecords: (_id, tables) =>
            armed && tables.includes("messages")
              ? Effect.gen(function* () {
                  armed = false;
                  yield* Deferred.succeed(enteredFirstMessagesRead, undefined);
                  yield* Deferred.await(releaseFirstMessagesRead);
                })
              : Effect.void,
        });

        yield* Effect.gen(function* () {
          const service = yield* RoleProfileService.RoleProfileService;

          const v1 = yield* service.distillMemory({ threadId });
          expect(v1.distilledRunCount).toBe(1);
          const v1Content = v1.document.content;

          fixture.runs.push(
            makeCompletedRun({ threadId, runId: "run-2", ordinal: 2, userMessageId: "msg-u2" }),
          );
          fixture.messages.push(
            makeMessage({
              threadId,
              id: "msg-u2",
              runId: "run-2",
              role: "user",
              text: "Run 2 topic",
            }),
            makeMessage({
              threadId,
              id: "msg-a2",
              runId: "run-2",
              role: "assistant",
              text: "Run 2 conclusion must never be lost",
            }),
          );
          const v2 = yield* service.distillMemory({ threadId });
          expect(v2.distilledRunCount).toBe(1);
          expect(v2.document.content).toContain("t3-memory-watermark: run-2 ordinal=2");

          // Add run 3 and pause during attempt 1's messages read.
          fixture.runs.push(
            makeCompletedRun({ threadId, runId: "run-3", ordinal: 3, userMessageId: "msg-u3" }),
          );
          fixture.messages.push(
            makeMessage({
              threadId,
              id: "msg-u3",
              runId: "run-3",
              role: "user",
              text: "Run 3 topic",
            }),
            makeMessage({
              threadId,
              id: "msg-a3",
              runId: "run-3",
              role: "assistant",
              text: "Run 3 conclusion",
            }),
          );

          armed = true;
          const distillFiber = yield* Effect.forkChild(service.distillMemory({ threadId }));
          yield* Deferred.await(enteredFirstMessagesRead);

          // Roll back MEMORY.md to v1 + handwritten note while attempt 1 is paused.
          const rolledBackContent = `${v1Content}\n# Handwritten Note\n- Preserve this manual note.\n`;
          yield* service.writeDocument({
            threadId,
            kind: "memory",
            content: rolledBackContent,
            expectedHash: v2.document.contentHash,
          });

          yield* Deferred.succeed(releaseFirstMessagesRead, undefined);
          const retried = yield* Fiber.join(distillFiber);
          expect(retried.appended).toBe(true);
          expect(retried.distilledRunCount).toBe(2);
          expect(retried.document.content).toContain("Run 1 conclusion");
          expect(retried.document.content).toContain("Preserve this manual note.");
          expect(retried.document.content).toContain("Run 2 conclusion must never be lost");
          expect(retried.document.content).toContain("Run 3 conclusion");
          expect(retried.document.content).toContain("t3-memory-watermark: run-3 ordinal=3");
        }).pipe(Effect.provide(harness.serviceLayer));
      }),
  );

  effectIt.effect(
    "returns conflict with zero writes when concurrent edits exhaust all 3 CAS retry attempts",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread-distill-cas-exhausted");
        const stateDir = makeTempStateDir();
        const roleDir = threadRoleDir(stateDir, threadId);
        NodeFS.mkdirSync(roleDir, { recursive: true });
        const memoryPath = NodePath.join(roleDir, "MEMORY.md");
        NodeFS.writeFileSync(memoryPath, "# Initial\n", "utf8");

        const fixture: MockThreadFixture = {
          id: threadId,
          archivedAt: null,
          deletedAt: null,
          runs: [
            makeCompletedRun({ threadId, runId: "run-1", ordinal: 1, userMessageId: "msg-u1" }),
          ],
          messages: [
            makeMessage({
              threadId,
              id: "msg-u1",
              runId: "run-1",
              role: "user",
              text: "Contended update",
            }),
            makeMessage({
              threadId,
              id: "msg-a1",
              runId: "run-1",
              role: "assistant",
              text: "Must fail with conflict after 3 attempts",
            }),
          ],
        };

        let messageReads = 0;
        const harness = makeHarness({
          stateDir,
          threads: [fixture],
          onGetThreadRecords: (_id, tables) =>
            tables.includes("messages")
              ? Effect.sync(() => {
                  messageReads += 1;
                  NodeFS.writeFileSync(memoryPath, `# External edit ${messageReads}\n`, "utf8");
                })
              : Effect.void,
        });

        const exit = yield* Effect.gen(function* () {
          const service = yield* RoleProfileService.RoleProfileService;
          return yield* service.distillMemory({ threadId });
        }).pipe(Effect.provide(harness.serviceLayer), Effect.exit);

        expectRoleProfileErrorCode(exit, "conflict");
        expect(messageReads).toBe(3);
        expect(NodeFS.readFileSync(memoryPath, "utf8")).toBe("# External edit 3\n");
      }),
  );

  effectIt.effect(
    "counts only actually written runs for 16 long Q&A runs and resumes remaining runs after space is available",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread-distill-16-long");
        const runs: OrchestrationV2Run[] = [];
        const messages: OrchestrationV2ConversationMessage[] = [];
        for (let i = 1; i <= 16; i += 1) {
          const runId = `run-${i}`;
          const userId = `msg-u-${i}`;
          const assistantId = `msg-a-${i}`;
          runs.push(makeCompletedRun({ threadId, runId, ordinal: i, userMessageId: userId }));
          messages.push(
            makeMessage({
              threadId,
              id: userId,
              runId,
              role: "user",
              text: `Question ${i} ${"Q".repeat(120)}`,
            }),
            makeMessage({
              threadId,
              id: assistantId,
              runId,
              role: "assistant",
              text: `Answer ${i} ${"A".repeat(240)}`,
            }),
          );
        }

        const harness = makeHarness({
          threads: [{ id: threadId, archivedAt: null, deletedAt: null, runs, messages }],
        });

        yield* Effect.gen(function* () {
          const service = yield* RoleProfileService.RoleProfileService;
          // Leave tight remaining space (~1,500 B) so even fewer runs fit under the 64 KiB cap first.
          const tightUserPrefix = `# Manual Notes\n${"M".repeat(64_000)}\n`;
          yield* service.writeDocument({
            threadId,
            kind: "memory",
            content: tightUserPrefix,
            expectedHash: null,
          });

          const first = yield* service.distillMemory({ threadId });
          expect(first.appended).toBe(true);
          expect(first.distilledRunCount).toBeGreaterThan(0);
          expect(first.distilledRunCount).toBeLessThan(16);
          const firstBullets = first.document.content
            .split("\n")
            .filter((line) => line.startsWith("- **Question "));
          expect(firstBullets).toHaveLength(first.distilledRunCount);
          expect(first.document.content).toContain("**Question 1 ");
          expect(first.document.content).toContain(
            `t3-memory-watermark: run-${first.distilledRunCount} ordinal=${first.distilledRunCount}`,
          );

          // Free up user prefix while keeping the first distilled block and watermark intact.
          const firstDistilledSection = first.document.content.slice(tightUserPrefix.length).trim();
          const freed = yield* service.writeDocument({
            threadId,
            kind: "memory",
            content: `# Manual Notes\n\n${firstDistilledSection}\n`,
            expectedHash: first.document.contentHash,
          });
          expect(freed.document.sizeBytes).toBeLessThan(4_000);

          let totalWritten = first.distilledRunCount;
          let lastContent = freed.document.content;
          for (let step = 0; step < 5; step += 1) {
            const next = yield* service.distillMemory({ threadId });
            if (!next.appended) {
              expect(next.distilledRunCount).toBe(0);
              break;
            }
            const beforeCount = lastContent
              .split("\n")
              .filter((line) => line.startsWith("- **Question ")).length;
            const afterCount = next.document.content
              .split("\n")
              .filter((line) => line.startsWith("- **Question ")).length;
            expect(afterCount - beforeCount).toBe(next.distilledRunCount);
            totalWritten += next.distilledRunCount;
            expect(next.document.content).toContain(
              `t3-memory-watermark: run-${totalWritten} ordinal=${totalWritten}`,
            );
            lastContent = next.document.content;
          }

          expect(totalWritten).toBe(16);
          for (let i = 1; i <= 16; i += 1) {
            expect(lastContent).toContain(`**Question ${i} `);
          }
          const done = yield* service.distillMemory({ threadId });
          expect(done.appended).toBe(false);
          expect(done.distilledRunCount).toBe(0);
        }).pipe(Effect.provide(harness.serviceLayer));
      }),
  );

  effectIt.effect(
    "preserves run 1 in chronological order for 17 short Q&A runs and drains the remainder on retry",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread-distill-17-short");
        const runs: OrchestrationV2Run[] = [];
        const messages: OrchestrationV2ConversationMessage[] = [];
        for (let i = 1; i <= 17; i += 1) {
          const runId = `run-${i}`;
          const userId = `msg-u-${i}`;
          const assistantId = `msg-a-${i}`;
          runs.push(makeCompletedRun({ threadId, runId, ordinal: i, userMessageId: userId }));
          messages.push(
            makeMessage({
              threadId,
              id: userId,
              runId,
              role: "user",
              text: `Short Q${i}`,
            }),
            makeMessage({
              threadId,
              id: assistantId,
              runId,
              role: "assistant",
              text: `Short A${i}`,
            }),
          );
        }

        const harness = makeHarness({
          threads: [{ id: threadId, archivedAt: null, deletedAt: null, runs, messages }],
        });

        yield* Effect.gen(function* () {
          const service = yield* RoleProfileService.RoleProfileService;

          const batch1 = yield* service.distillMemory({ threadId });
          expect(batch1.appended).toBe(true);
          expect(batch1.distilledRunCount).toBe(16);
          expect(batch1.document.content).toContain("- **Short Q1**: Short A1");
          expect(batch1.document.content).toContain("- **Short Q16**: Short A16");
          expect(batch1.document.content).not.toContain("- **Short Q17**: Short A17");
          expect(batch1.document.content).toContain("t3-memory-watermark: run-16 ordinal=16");

          const batch2 = yield* service.distillMemory({ threadId });
          expect(batch2.appended).toBe(true);
          expect(batch2.distilledRunCount).toBe(1);
          expect(batch2.document.content).toContain("- **Short Q1**: Short A1");
          expect(batch2.document.content).toContain("- **Short Q17**: Short A17");
          expect(batch2.document.content).toContain("t3-memory-watermark: run-17 ordinal=17");

          const batch3 = yield* service.distillMemory({ threadId });
          expect(batch3.appended).toBe(false);
          expect(batch3.distilledRunCount).toBe(0);
        }).pipe(Effect.provide(harness.serviceLayer));
      }),
  );

  effectIt.effect(
    "builds bounded fresh-session context block capped at ROLE_PROFILE_INJECT_MAX_CHARS per doc",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread-inject-bounds");
        const harness = makeHarness({
          threads: [{ id: threadId, archivedAt: null, deletedAt: null, runs: [], messages: [] }],
        });

        yield* Effect.gen(function* () {
          const service = yield* RoleProfileService.RoleProfileService;
          expect(yield* service.buildFreshSessionContextBlock(threadId)).toBe("");

          const longSoul = `SOUL_HEAD_MARKER\n${"S".repeat(6_000)}\nSOUL_TAIL_MARKER`;
          const longMemory = `MEMORY_HEAD_MARKER\n${"M".repeat(6_000)}\nMEMORY_TAIL_MARKER`;
          yield* service.writeDocument({
            threadId,
            kind: "soul",
            content: longSoul,
            expectedHash: null,
          });
          yield* service.writeDocument({
            threadId,
            kind: "memory",
            content: longMemory,
            expectedHash: null,
          });

          const block = yield* service.buildFreshSessionContextBlock(threadId);
          expect(block).toContain("[Role Profile Context]");
          const soulMatch = /<SOUL\.md>\n([\s\S]*?)\n<\/SOUL\.md>/.exec(block);
          const memoryMatch = /<MEMORY\.md>\n([\s\S]*?)\n<\/MEMORY\.md>/.exec(block);
          expect(soulMatch?.[1]).toBeDefined();
          expect(memoryMatch?.[1]).toBeDefined();
          expect(soulMatch![1]!.length).toBeLessThanOrEqual(ROLE_PROFILE_INJECT_MAX_CHARS);
          expect(memoryMatch![1]!.length).toBeLessThanOrEqual(ROLE_PROFILE_INJECT_MAX_CHARS);
          expect(soulMatch![1]).toContain("SOUL_HEAD_MARKER");
          expect(memoryMatch![1]).toContain("MEMORY_HEAD_MARKER");
          expect(memoryMatch![1]).toContain("MEMORY_TAIL_MARKER");
        }).pipe(Effect.provide(harness.serviceLayer));
      }),
  );

  effectIt.effect(
    "serializes concurrent writes on the same thread through the per-thread lock",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread-concurrent-lock");
        const harness = makeHarness({
          threads: [{ id: threadId, archivedAt: null, deletedAt: null, runs: [], messages: [] }],
        });

        yield* Effect.gen(function* () {
          const service = yield* RoleProfileService.RoleProfileService;
          const gate = yield* Deferred.make<void>();
          const f1 = yield* Effect.forkChild(
            Deferred.await(gate).pipe(
              Effect.andThen(
                service.writeDocument({
                  threadId,
                  kind: "soul",
                  content: "# Writer 1",
                  expectedHash: null,
                }),
              ),
              Effect.exit,
            ),
          );
          const f2 = yield* Effect.forkChild(
            Deferred.await(gate).pipe(
              Effect.andThen(
                service.writeDocument({
                  threadId,
                  kind: "soul",
                  content: "# Writer 2",
                  expectedHash: null,
                }),
              ),
              Effect.exit,
            ),
          );
          yield* Deferred.succeed(gate, undefined);
          const [r1, r2] = yield* Effect.all([Fiber.join(f1), Fiber.join(f2)]);
          expect([Exit.isSuccess(r1), Exit.isSuccess(r2)].filter(Boolean)).toHaveLength(1);
        }).pipe(Effect.provide(harness.serviceLayer));
      }),
  );

  effectIt.effect(
    "re-validates hash CAS and retries even on zero-new-runs and empty-candidate distills when MEMORY.md changes concurrently",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread-distill-zero-delta-cas");
        const run1 = makeCompletedRun({
          threadId,
          runId: "run-1",
          ordinal: 1,
          userMessageId: "m-u-1",
        });
        const run2 = makeCompletedRun({
          threadId,
          runId: "run-2",
          ordinal: 2,
          userMessageId: "m-u-2",
        });
        const run3Empty = makeCompletedRun({
          threadId,
          runId: "run-3",
          ordinal: 3,
          userMessageId: "m-u-3",
        });
        const baseMessages: OrchestrationV2ConversationMessage[] = [
          makeMessage({ threadId, id: "m-u-1", runId: "run-1", role: "user", text: "Task 1" }),
          makeMessage({ threadId, id: "m-a-1", runId: "run-1", role: "assistant", text: "Done 1" }),
          makeMessage({ threadId, id: "m-u-2", runId: "run-2", role: "user", text: "Task 2" }),
          makeMessage({ threadId, id: "m-a-2", runId: "run-2", role: "assistant", text: "Done 2" }),
        ];

        const runsRef: OrchestrationV2Run[] = [run1];
        const messagesRef: OrchestrationV2ConversationMessage[] = [...baseMessages];
        let pauseOnTable: "runs" | "messages" | null = null;
        let pauseEntered = yield* Deferred.make<void>();
        let pauseRelease = yield* Deferred.make<void>();

        const harness = makeHarness({
          threads: [
            {
              id: threadId,
              archivedAt: null,
              deletedAt: null,
              runs: runsRef,
              messages: messagesRef,
            },
          ],
          onGetThreadRecords: (_tid, tables) =>
            Effect.gen(function* () {
              if (pauseOnTable !== null && tables.includes(pauseOnTable)) {
                pauseOnTable = null;
                yield* Deferred.succeed(pauseEntered, undefined);
                yield* Deferred.await(pauseRelease);
              }
            }),
        });

        yield* Effect.gen(function* () {
          const service = yield* RoleProfileService.RoleProfileService;

          // Build v1 (watermark run-1) then v2 (watermark run-2).
          const v1 = yield* service.distillMemory({ threadId });
          expect(v1.appended).toBe(true);
          runsRef.push(run2);
          const v2 = yield* service.distillMemory({ threadId });
          expect(v2.appended).toBe(true);

          // Case 1: Zero new runs (at run-2), concurrent rollback to v1 + manual note during runs read.
          pauseOnTable = "runs";
          const fiber1 = yield* Effect.forkChild(service.distillMemory({ threadId }));
          yield* Deferred.await(pauseEntered);
          yield* service.writeDocument({
            threadId,
            kind: "memory",
            content: `${v1.document.content}\n## Manual Note A\n`,
            expectedHash: v2.document.contentHash,
          });
          yield* Deferred.succeed(pauseRelease, undefined);
          const res1 = yield* Fiber.join(fiber1);
          expect(res1.appended).toBe(true);
          expect(res1.distilledRunCount).toBe(1);
          expect(res1.document.content).toContain("## Manual Note A");
          expect(res1.document.content).toContain("- **Task 2**: Done 2");

          // Case 2: Zero new runs (at run-2), concurrent manual note only (no watermark change) returns latest doc.
          pauseEntered = yield* Deferred.make<void>();
          pauseRelease = yield* Deferred.make<void>();
          pauseOnTable = "runs";
          const fiber2 = yield* Effect.forkChild(service.distillMemory({ threadId }));
          yield* Deferred.await(pauseEntered);
          const noted = yield* service.writeDocument({
            threadId,
            kind: "memory",
            content: `${res1.document.content}\n## Manual Note B\n`,
            expectedHash: res1.document.contentHash,
          });
          yield* Deferred.succeed(pauseRelease, undefined);
          const res2 = yield* Fiber.join(fiber2);
          expect(res2.appended).toBe(false);
          expect(res2.skippedReason).toBe("up_to_date");
          expect(res2.document.contentHash).toBe(noted.document.contentHash);
          expect(res2.document.content).toContain("## Manual Note B");

          // Case 3: Run 3 exists with empty messages (candidates.length === 0), concurrent rollback to v1 during messages read.
          runsRef.push(run3Empty);
          messagesRef.push(
            makeMessage({ threadId, id: "m-u-3", runId: "run-3", role: "user", text: "   " }),
          );
          pauseEntered = yield* Deferred.make<void>();
          pauseRelease = yield* Deferred.make<void>();
          pauseOnTable = "messages";
          const fiber3 = yield* Effect.forkChild(service.distillMemory({ threadId }));
          yield* Deferred.await(pauseEntered);
          yield* service.writeDocument({
            threadId,
            kind: "memory",
            content: `${v1.document.content}\n## Manual Note C\n`,
            expectedHash: noted.document.contentHash,
          });
          yield* Deferred.succeed(pauseRelease, undefined);
          const res3 = yield* Fiber.join(fiber3);
          expect(res3.appended).toBe(true);
          expect(res3.distilledRunCount).toBe(1);
          expect(res3.document.content).toContain("## Manual Note C");
          expect(res3.document.content).toContain("- **Task 2**: Done 2");
        }).pipe(Effect.provide(harness.serviceLayer));
      }),
  );

  effectIt.effect(
    "autoDraftSoul generates a structured Chinese SOUL.md draft with zero disk side effects and rejects archived/deleted threads",
    () =>
      Effect.gen(function* () {
        const activeThreadId = ThreadId.make("t-auto-draft-active");
        const archivedThreadId = ThreadId.make("t-auto-draft-archived");
        const missingThreadId = ThreadId.make("t-auto-draft-missing");

        const harness = makeHarness({
          threads: [
            {
              id: activeThreadId,
              title: "Acme · 后端服务架构师",
              archivedAt: null,
              deletedAt: null,
              runs: [
                makeCompletedRun({
                  threadId: activeThreadId,
                  runId: "r-1",
                  ordinal: 1,
                  userMessageId: "m-u-1",
                }),
                makeCompletedRun({
                  threadId: activeThreadId,
                  runId: "r-2",
                  ordinal: 2,
                  userMessageId: "m-u-2",
                }),
              ],
              messages: [
                makeMessage({
                  threadId: activeThreadId,
                  id: "m-u-1",
                  runId: "r-1",
                  role: "user",
                  text: "帮我设计 Effect RPC 与 SQLite 并发锁方案",
                }),
                makeMessage({
                  threadId: activeThreadId,
                  id: "m-a-1",
                  runId: "r-1",
                  role: "assistant",
                  text: "已完成 Effect Service 并发锁和 CAS expectedHash 校验设计。",
                }),
                makeMessage({
                  threadId: activeThreadId,
                  id: "m-u-2",
                  runId: "r-2",
                  role: "user",
                  text: "补充 MCP 工具和 Vitest 集成测试",
                }),
                makeMessage({
                  threadId: activeThreadId,
                  id: "m-a-2",
                  runId: "r-2",
                  role: "assistant",
                  text: "已补齐 MCP 工具权限守卫与 Vitest 测试用例。",
                }),
              ],
            },
            {
              id: archivedThreadId,
              title: "归档老角色",
              archivedAt: DateTime.makeUnsafe("2026-12-15T06:00:00.000Z"),
              deletedAt: null,
              runs: [],
              messages: [],
            },
          ],
        });

        return yield* Effect.gen(function* () {
          const service = yield* RoleProfileService.RoleProfileService;
          const draft = yield* service.autoDraftSoul({ threadId: activeThreadId });

          expect(draft.threadId).toBe(activeThreadId);
          expect(draft.sampledRunCount).toBe(2);
          expect(draft.estimatedTokens).toBeGreaterThan(0);
          expect(draft.content).toContain("Acme · 后端服务架构师");
          expect(draft.content).toContain("## 职责与边界");
          expect(draft.content).toContain("## 原则与红线");
          expect(draft.content).toContain("## 工作协议");
          expect(draft.content).toContain("Effect");
          expect(draft.content).toContain("MCP");

          // Must NOT create or modify any file on disk.
          expect(NodeFS.existsSync(threadRoleDir(harness.stateDir, activeThreadId))).toBe(false);
          const profileAfter = yield* service.readProfile({ threadId: activeThreadId });
          expect(profileAfter.soul.exists).toBe(false);

          // Archived thread returns read_only; missing thread returns not_found.
          const archivedExit = yield* Effect.exit(
            service.autoDraftSoul({ threadId: archivedThreadId }),
          );
          expectRoleProfileErrorCode(archivedExit, "read_only");

          const missingExit = yield* Effect.exit(
            service.autoDraftSoul({ threadId: missingThreadId }),
          );
          expectRoleProfileErrorCode(missingExit, "not_found");
        }).pipe(Effect.provide(harness.serviceLayer));
      }),
  );

  effectIt.effect(
    "enforces read_only across read/write/delete/distill/autoDraftSoul when parent project is archived in real SQLite even if thread is active",
    () =>
      Effect.gen(function* () {
        const stateDir = makeTempStateDir();
        const projectId = ProjectId.make("proj-real-archived");
        const threadId = ThreadId.make("thread-active-in-archived-project");
        const now = "2026-12-15T08:00:00.000Z";
        const nowUtc = DateTime.makeUnsafe(now);

        const sqliteLayer = SqlitePersistence.layerMemory;
        const storesLayer = Layer.mergeAll(ProjectStore.layer, ProjectionStore.layer).pipe(
          Layer.provideMerge(sqliteLayer),
        );
        const settingsLayer = ServerSettingsService.layerTest({
          roleMemoryAutoDistill: true,
        });
        const configLayer = Layer.succeed(ServerConfig.ServerConfig, {
          stateDir,
          baseDir: stateDir,
          cwd: stateDir,
        } as unknown as ServerConfig.ServerConfig["Service"]);
        const roleLayer = RoleProfileService.layer.pipe(
          Layer.provideMerge(Layer.mergeAll(storesLayer, settingsLayer, configLayer)),
        );

        return yield* Effect.gen(function* () {
          const projectStore = yield* ProjectStore.ProjectStoreV2;
          const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
          const roleProfiles = yield* RoleProfileService.RoleProfileService;

          yield* projectStore.apply({
            sequence: 1,
            type: "project.created",
            eventId: EventId.make("ev-proj-create"),
            aggregateKind: "project",
            aggregateId: projectId,
            occurredAt: now,
            commandId: CommandId.make("cmd-proj-create"),
            causationEventId: null,
            correlationId: null,
            metadata: {},
            payload: {
              projectId,
              title: "Archived Parent Project",
              workspaceRoot: stateDir,
              defaultModelSelection: null,
              scripts: [],
              createdAt: now,
              updatedAt: now,
            },
          });

          yield* projectionStore.apply({
            id: EventId.make("ev-thread-create"),
            type: "thread.created",
            threadId,
            occurredAt: nowUtc,
            payload: {
              createdBy: "user",
              creationSource: "web",
              id: threadId,
              projectId,
              title: "活跃子线程",
              providerInstanceId: ProviderInstanceId.make("codex"),
              modelSelection: {
                instanceId: ProviderInstanceId.make("codex"),
                model: "gpt-6.2-sol",
              },
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              activeProviderThreadId: null,
              lineage: {
                parentThreadId: null,
                relationshipToParent: null,
                rootThreadId: threadId,
              },
              forkedFrom: null,
              createdAt: nowUtc,
              updatedAt: nowUtc,
              archivedAt: null,
              settledOverride: null,
              settledAt: null,
              lastVisitedAt: null,
              deletedAt: null,
            },
          });

          // While project is active, SOUL.md can be written normally.
          const initialWrite = yield* roleProfiles.writeDocument({
            threadId,
            kind: "soul",
            content: "# 初始档案",
            expectedHash: null,
          });
          expect(initialWrite.document.exists).toBe(true);

          // Archive parent project while leaving the child thread active (archivedAt === null).
          yield* projectStore.apply({
            sequence: 2,
            type: "project.meta-updated",
            eventId: EventId.make("ev-proj-archive"),
            aggregateKind: "project",
            aggregateId: projectId,
            occurredAt: "2026-12-15T09:00:00.000Z",
            commandId: CommandId.make("cmd-proj-archive"),
            causationEventId: null,
            correlationId: null,
            metadata: {},
            payload: {
              projectId,
              archivedAt: "2026-12-15T09:00:00.000Z",
              updatedAt: "2026-12-15T09:00:00.000Z",
            },
          });

          const profile = yield* roleProfiles.readProfile({ threadId });
          expect(profile.writable).toBe(false);
          expect(profile.soul.content).toBe("# 初始档案");

          const writeExit = yield* Effect.exit(
            roleProfiles.writeDocument({
              threadId,
              kind: "soul",
              content: "# 被归档项目拦截的改动",
              expectedHash: initialWrite.document.contentHash,
            }),
          );
          expectRoleProfileErrorCode(writeExit, "read_only");

          const deleteExit = yield* Effect.exit(
            roleProfiles.deleteDocument({
              threadId,
              kind: "soul",
              expectedHash: initialWrite.document.contentHash,
            }),
          );
          expectRoleProfileErrorCode(deleteExit, "read_only");

          const distillExit = yield* Effect.exit(roleProfiles.distillMemory({ threadId }));
          expectRoleProfileErrorCode(distillExit, "read_only");

          const autoDraftExit = yield* Effect.exit(roleProfiles.autoDraftSoul({ threadId }));
          expectRoleProfileErrorCode(autoDraftExit, "read_only");

          // Verify zero disk mutations occurred after project archive.
          const afterProfile = yield* roleProfiles.readProfile({ threadId });
          expect(afterProfile.soul.content).toBe("# 初始档案");
          expect(afterProfile.memory.exists).toBe(false);
        }).pipe(Effect.provide(roleLayer));
      }),
  );
});
