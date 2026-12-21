import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  AGENT_RULE_MAX_BYTES,
  type AgentRuleError,
  IsoDateTime,
  ProjectId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import { TestClock } from "effect/testing";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as AgentRulesService from "./AgentRulesService.ts";

const makeProjectRow = (input: {
  readonly id: string;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly archivedAt?: string | null;
  readonly deletedAt?: string | null;
}): ProjectStore.ProjectRow => ({
  projectId: ProjectId.make(input.id),
  title: input.title,
  hasCustomTitle: false,
  workspaceRoot: input.workspaceRoot,
  defaultModelSelection: null,
  defaultThreadEnvMode: null,
  autoPull: false,
  faviconPath: null,
  projectIcon: null,
  scripts: [],
  trackedFolders: [],
  pinnedAt: null,
  archivedAt: input.archivedAt ? IsoDateTime.make(input.archivedAt) : null,
  createdAt: IsoDateTime.make("2026-11-01T00:00:00.000Z"),
  updatedAt: IsoDateTime.make("2026-11-01T00:00:00.000Z"),
  deletedAt: input.deletedAt ? IsoDateTime.make(input.deletedAt) : null,
});

const makeProjectStoreLayer = (rows: ReadonlyArray<ProjectStore.ProjectRow>) =>
  Layer.succeed(
    ProjectStore.ProjectStoreV2,
    ProjectStore.ProjectStoreV2.of({
      apply: () => Effect.void,
      get: (projectId, options) => {
        const match = rows.find(
          (row) =>
            row.projectId === projectId &&
            (options?.includeDeleted === true || row.deletedAt === null),
        );
        return Effect.succeed(match ? Option.some(match) : Option.none());
      },
      list: (options) =>
        Effect.succeed(
          rows.filter(
            (row) =>
              (options?.includeDeleted === true || row.deletedAt === null) &&
              (options?.projectIds === undefined || options.projectIds.includes(row.projectId)),
          ),
        ),
      findActiveByWorkspaceRoot: () => Effect.succeedNone,
      getShell: () => Effect.succeedNone,
      listShells: () => Effect.succeed([]),
    }),
  );

const testRuntimeLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

describe("AgentRulesService", () => {
  it.effect(
    "resolves global provider paths, env overrides, hasOverride, normalized hashes, and project list filtering",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agent-rules-" });
        const fakeHome = path.join(root, "home");
        const customCodexHome = path.join(root, "custom-codex");
        const customClaudeDir = path.join(root, "custom-claude");
        const activeProjectDir = path.join(root, "proj-active");
        const archivedProjectDir = path.join(root, "proj-archived");
        const deletedProjectDir = path.join(root, "proj-deleted");

        yield* fs.makeDirectory(path.join(fakeHome, ".gemini"), { recursive: true });
        yield* fs.makeDirectory(customCodexHome, { recursive: true });
        yield* fs.makeDirectory(customClaudeDir, { recursive: true });
        yield* fs.makeDirectory(activeProjectDir, { recursive: true });
        yield* fs.makeDirectory(archivedProjectDir, { recursive: true });
        yield* fs.makeDirectory(deletedProjectDir, { recursive: true });

        // Same logical rule written with CRLF vs LF must yield identical normalized SHA-256 hash.
        yield* fs.writeFileString(
          path.join(customCodexHome, "AGENTS.md"),
          "# Global\r\nBe concise.\r\n",
        );
        yield* fs.writeFileString(path.join(customCodexHome, "AGENTS.override.md"), "# Override\n");
        yield* fs.writeFileString(
          path.join(fakeHome, ".gemini", "AGENTS.md"),
          "# Global\nBe concise.\n",
        );
        yield* fs.writeFileString(path.join(customClaudeDir, "CLAUDE.md"), "# Claude only\n");

        yield* fs.writeFileString(path.join(activeProjectDir, "AGENTS.md"), "# Repo Rules\n");
        yield* fs.writeFileString(path.join(activeProjectDir, "CLAUDE.md"), "  @AGENTS.md  \n");
        yield* fs.writeFileString(path.join(archivedProjectDir, "AGENTS.md"), "# Archived\n");
        yield* fs.writeFileString(path.join(deletedProjectDir, "AGENTS.md"), "# Deleted\n");

        const projects = [
          makeProjectRow({
            id: "proj-active",
            title: "Active App",
            workspaceRoot: activeProjectDir,
          }),
          makeProjectRow({
            id: "proj-archived",
            title: "Archived App",
            workspaceRoot: archivedProjectDir,
            archivedAt: "2026-11-10T00:00:00.000Z",
          }),
          makeProjectRow({
            id: "proj-deleted",
            title: "Deleted App",
            workspaceRoot: deletedProjectDir,
            deletedAt: "2026-11-11T00:00:00.000Z",
          }),
        ];

        const serviceLayer = AgentRulesService.layer.pipe(
          Layer.provide(makeProjectStoreLayer(projects)),
        );

        yield* Effect.gen(function* () {
          const service = yield* AgentRulesService.AgentRulesService;

          const listed = yield* service.listRules({});
          assert.strictEqual(listed.globalRules.length, 4);

          const codex = listed.globalRules.find((r) => r.provider === "codex");
          const agAgents = listed.globalRules.find(
            (r) => r.provider === "antigravity" && r.file === "AGENTS.md",
          );
          const agGemini = listed.globalRules.find(
            (r) => r.provider === "antigravity" && r.file === "GEMINI.md",
          );
          const claude = listed.globalRules.find((r) => r.provider === "claudeAgent");

          assert.isDefined(codex);
          assert.isDefined(agAgents);
          assert.isDefined(agGemini);
          assert.isDefined(claude);

          assert.strictEqual(codex.displayPath, path.join(customCodexHome, "AGENTS.md"));
          assert.strictEqual(codex.exists, true);
          assert.strictEqual(codex.hasOverride, true);
          assert.strictEqual(codex.lineCount, 2);

          assert.strictEqual(agAgents.displayPath, path.join(fakeHome, ".gemini", "AGENTS.md"));
          assert.strictEqual(agAgents.exists, true);
          assert.strictEqual(agAgents.contentHash, codex.contentHash);

          assert.strictEqual(agGemini.displayPath, path.join(fakeHome, ".gemini", "GEMINI.md"));
          assert.strictEqual(agGemini.exists, false);
          assert.strictEqual(agGemini.contentHash, null);

          assert.strictEqual(claude.displayPath, path.join(customClaudeDir, "CLAUDE.md"));
          assert.strictEqual(claude.exists, true);
          assert.notStrictEqual(claude.contentHash, codex.contentHash);

          // Default list omits archived and deleted projects.
          assert.strictEqual(listed.projectRules.length, 1);
          const activeGroup = listed.projectRules[0]!;
          assert.strictEqual(activeGroup.projectId, ProjectId.make("proj-active"));
          assert.strictEqual(activeGroup.archived, false);
          assert.strictEqual(activeGroup.files.length, 3);
          const claudeProj = activeGroup.files.find((f) => f.file === "CLAUDE.md");
          const agentsProj = activeGroup.files.find((f) => f.file === "AGENTS.md");
          const geminiProj = activeGroup.files.find((f) => f.file === "GEMINI.md");
          assert.strictEqual(claudeProj?.isAgentsPointer, true);
          assert.strictEqual(agentsProj?.isAgentsPointer, false);
          assert.strictEqual(geminiProj?.exists, false);

          // includeArchived returns active + archived, still excludes deleted.
          const withArchived = yield* service.listRules({ includeArchived: true });
          assert.strictEqual(withArchived.projectRules.length, 2);
          assert.deepStrictEqual(
            withArchived.projectRules.map((g) => ({ id: g.projectId, archived: g.archived })),
            [
              { id: ProjectId.make("proj-active"), archived: false },
              { id: ProjectId.make("proj-archived"), archived: true },
            ],
          );
        }).pipe(
          Effect.provide(serviceLayer),
          Effect.provideService(HostProcess.HomeDirectory, fakeHome),
          Effect.provideService(HostProcess.Environment, {
            CODEX_HOME: customCodexHome,
            CLAUDE_CONFIG_DIR: customClaudeDir,
          }),
        );
      }).pipe(Effect.provide(testRuntimeLayer)),
  );

  it.effect(
    "enforces allowlists, missing/deleted project rejection, auto-create global dir vs refuse missing project dir, 256KB limits, and optimistic locking",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agent-rules-rw-" });
        const fakeHome = path.join(root, "home");
        const projectDir = path.join(root, "proj-ok");
        const missingProjectDir = path.join(root, "proj-missing-dir");
        yield* fs.makeDirectory(fakeHome, { recursive: true });
        yield* fs.makeDirectory(projectDir, { recursive: true });

        const projects = [
          makeProjectRow({ id: "proj-ok", title: "OK", workspaceRoot: projectDir }),
          makeProjectRow({
            id: "proj-missing-dir",
            title: "Missing Dir",
            workspaceRoot: missingProjectDir,
          }),
          makeProjectRow({
            id: "proj-deleted",
            title: "Deleted",
            workspaceRoot: projectDir,
            deletedAt: "2026-11-12T00:00:00.000Z",
          }),
        ];

        const serviceLayer = AgentRulesService.layer.pipe(
          Layer.provide(makeProjectStoreLayer(projects)),
        );

        yield* Effect.gen(function* () {
          const service = yield* AgentRulesService.AgentRulesService;

          // Disallowed provider/file pairs are rejected.
          const badGlobal = yield* service
            .readRule({ target: { scope: "global", provider: "codex", file: "CLAUDE.md" } })
            .pipe(Effect.flip);
          assert.strictEqual(badGlobal.code, "invalid-target");

          // Missing or deleted projects are rejected.
          const missingProj = yield* service
            .readRule({
              target: {
                scope: "project",
                projectId: ProjectId.make("proj-unknown"),
                file: "AGENTS.md",
              },
            })
            .pipe(Effect.flip);
          assert.strictEqual(missingProj.code, "project-not-found");

          const deletedProj = yield* service
            .writeRule({
              target: {
                scope: "project",
                projectId: ProjectId.make("proj-deleted"),
                file: "AGENTS.md",
              },
              content: "# Nope",
            })
            .pipe(Effect.flip);
          assert.strictEqual(deletedProj.code, "project-not-found");

          // Missing project workspace directory is NEVER auto-created.
          const missingDirErr = yield* service
            .writeRule({
              target: {
                scope: "project",
                projectId: ProjectId.make("proj-missing-dir"),
                file: "AGENTS.md",
              },
              content: "# Should not create dir",
            })
            .pipe(Effect.flip);
          assert.strictEqual(missingDirErr.code, "project-root-missing");
          assert.strictEqual(yield* fs.exists(missingProjectDir), false);

          // Reading a non-existent global rule returns empty summary without creating ~/.codex.
          const codexTarget = {
            scope: "global" as const,
            provider: "codex" as const,
            file: "AGENTS.md" as const,
          };
          const initialRead = yield* service.readRule({ target: codexTarget });
          assert.strictEqual(initialRead.exists, false);
          assert.strictEqual(initialRead.content, "");
          assert.strictEqual(initialRead.sizeBytes, 0);
          assert.strictEqual(initialRead.lineCount, 0);
          assert.strictEqual(initialRead.updatedAt, null);
          assert.strictEqual(initialRead.contentHash, null);
          assert.strictEqual(yield* fs.exists(path.join(fakeHome, ".codex")), false);

          // Optimistic lock expecting an existing hash on non-existent file fails without creating dir.
          const staleHashOnMissing = yield* service
            .writeRule({
              target: codexTarget,
              content: "# Should fail",
              expectedContentHash: "deadbeef",
            })
            .pipe(Effect.flip);
          assert.strictEqual(staleHashOnMissing.code, "conflict");
          assert.strictEqual(yield* fs.exists(path.join(fakeHome, ".codex")), false);

          // Writing with expectedContentHash: null creates ~/.codex and saves the file.
          const written1 = yield* service.writeRule({
            target: codexTarget,
            content: "# First version\nLine 2\n",
            expectedContentHash: null,
          });
          assert.strictEqual(written1.exists, true);
          assert.strictEqual(written1.lineCount, 2);
          assert.isTrue(written1.contentHash.length === 64);

          // Writing again with expectedContentHash: null conflicts because file now exists.
          const createConflict = yield* service
            .writeRule({
              target: codexTarget,
              content: "# Second",
              expectedContentHash: null,
            })
            .pipe(Effect.flip);
          assert.strictEqual(createConflict.code, "conflict");

          // Writing with mismatched hash conflicts.
          const hashMismatch = yield* service
            .writeRule({
              target: codexTarget,
              content: "# Second",
              expectedContentHash: "00000000",
            })
            .pipe(Effect.flip);
          assert.strictEqual(hashMismatch.code, "conflict");

          // Writing with matching expectedContentHash succeeds.
          const written2 = yield* service.writeRule({
            target: codexTarget,
            content: "# Updated version\n",
            expectedContentHash: written1.contentHash,
          });
          assert.notStrictEqual(written2.contentHash, written1.contentHash);

          // 256KB write limit rejection.
          const oversizedContent = "a".repeat(AGENT_RULE_MAX_BYTES + 1);
          const tooLargeWrite = yield* service
            .writeRule({
              target: {
                scope: "project",
                projectId: ProjectId.make("proj-ok"),
                file: "AGENTS.md",
              },
              content: oversizedContent,
            })
            .pipe(Effect.flip);
          assert.strictEqual(tooLargeWrite.code, "file-too-large");
          assert.strictEqual(tooLargeWrite.sizeBytes, AGENT_RULE_MAX_BYTES + 1);

          // 256KB read limit rejection while listRules stays resilient.
          yield* fs.writeFileString(path.join(projectDir, "AGENTS.md"), oversizedContent);
          const tooLargeRead = yield* service
            .readRule({
              target: {
                scope: "project",
                projectId: ProjectId.make("proj-ok"),
                file: "AGENTS.md",
              },
            })
            .pipe(Effect.flip);
          assert.strictEqual(tooLargeRead.code, "file-too-large");

          const listedWithLarge = yield* service.listRules({});
          const projFile = listedWithLarge.projectRules[0]?.files.find(
            (f) => f.file === "AGENTS.md",
          );
          assert.strictEqual(projFile?.exists, true);
          assert.strictEqual(projFile?.sizeBytes, AGENT_RULE_MAX_BYTES + 1);
          assert.strictEqual(projFile?.contentHash, null);
        }).pipe(
          Effect.provide(serviceLayer),
          Effect.provideService(HostProcess.HomeDirectory, fakeHome),
          Effect.provideService(HostProcess.Environment, {}),
        );
      }).pipe(Effect.provide(testRuntimeLayer)),
  );

  it.effect(
    "syncGlobalRules protects against accidental overwrite atomically and syncs cleanly when allowed",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agent-rules-sync-" });
        const fakeHome = path.join(root, "home");
        yield* fs.makeDirectory(path.join(fakeHome, ".codex"), { recursive: true });
        yield* fs.makeDirectory(path.join(fakeHome, ".claude"), { recursive: true });

        const serviceLayer = AgentRulesService.layer.pipe(Layer.provide(makeProjectStoreLayer([])));

        yield* Effect.gen(function* () {
          const service = yield* AgentRulesService.AgentRulesService;

          // Missing source fails with source-empty.
          const emptyErr = yield* service
            .syncGlobalRules({
              sourceProvider: "codex",
              sourceFile: "AGENTS.md",
              targets: [{ provider: "claudeAgent", file: "CLAUDE.md" }],
            })
            .pipe(Effect.flip);
          assert.strictEqual(emptyErr.code, "source-empty");

          // Source including itself fails with invalid-target.
          yield* fs.writeFileString(path.join(fakeHome, ".codex", "AGENTS.md"), "# Master Rule\n");
          const selfTargetErr = yield* service
            .syncGlobalRules({
              sourceProvider: "codex",
              sourceFile: "AGENTS.md",
              targets: [{ provider: "codex", file: "AGENTS.md" }],
            })
            .pipe(Effect.flip);
          assert.strictEqual(selfTargetErr.code, "invalid-target");

          // Existing differing content in claudeAgent blocks the ENTIRE batch (antigravity must NOT be written).
          yield* fs.writeFileString(
            path.join(fakeHome, ".claude", "CLAUDE.md"),
            "# Different Claude Rules\n",
          );
          const overwriteBlocked = yield* service
            .syncGlobalRules({
              sourceProvider: "codex",
              sourceFile: "AGENTS.md",
              targets: [
                { provider: "antigravity", file: "AGENTS.md" },
                { provider: "claudeAgent", file: "CLAUDE.md" },
              ],
            })
            .pipe(Effect.flip);
          assert.strictEqual(overwriteBlocked.code, "sync-overwrite-blocked");
          assert.deepStrictEqual(overwriteBlocked.conflictingTargets, ["claudeAgent/CLAUDE.md"]);
          // Atomic check: antigravity/AGENTS.md was NOT created!
          assert.strictEqual(yield* fs.exists(path.join(fakeHome, ".gemini", "AGENTS.md")), false);

          // Explicit overwriteNonEmpty: true writes all targets and aligns content hashes.
          const synced = yield* service.syncGlobalRules({
            sourceProvider: "codex",
            sourceFile: "AGENTS.md",
            targets: [
              { provider: "antigravity", file: "AGENTS.md" },
              { provider: "antigravity", file: "GEMINI.md" },
              { provider: "claudeAgent", file: "CLAUDE.md" },
            ],
            overwriteNonEmpty: true,
          });
          assert.strictEqual(synced.updatedTargets.length, 3);
          for (const updated of synced.updatedTargets) {
            assert.strictEqual(updated.exists, true);
            assert.strictEqual(updated.contentHash, synced.source.contentHash);
          }

          // Re-running without overwriteNonEmpty succeeds when all targets already match source hash.
          const idempotent = yield* service.syncGlobalRules({
            sourceProvider: "codex",
            sourceFile: "AGENTS.md",
            targets: [{ provider: "claudeAgent", file: "CLAUDE.md" }],
          });
          assert.strictEqual(idempotent.updatedTargets[0]?.contentHash, synced.source.contentHash);
        }).pipe(
          Effect.provide(serviceLayer),
          Effect.provideService(HostProcess.HomeDirectory, fakeHome),
          Effect.provideService(HostProcess.Environment, {}),
        );
      }).pipe(Effect.provide(testRuntimeLayer)),
  );

  it.effect(
    "blocks symlink escape (existing & dangling) and non-regular files (directories) on read, write, list, and sync",
    () =>
      Effect.gen(function* () {
        const realFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* realFs.makeTempDirectoryScoped({ prefix: "t3-agent-rules-sec-" });
        const fakeHome = path.join(root, "home");
        const codexDir = path.join(fakeHome, ".codex");
        const geminiDir = path.join(fakeHome, ".gemini");
        const outsideDir = path.join(root, "outside");
        const projectDir = path.join(root, "proj-sec");

        yield* realFs.makeDirectory(codexDir, { recursive: true });
        yield* realFs.makeDirectory(geminiDir, { recursive: true });
        yield* realFs.makeDirectory(outsideDir, { recursive: true });
        yield* realFs.makeDirectory(projectDir, { recursive: true });

        const outsideSecret = path.join(outsideDir, "secret.md");
        yield* realFs.writeFileString(outsideSecret, "TOP SECRET");
        const outsideDangling = path.join(outsideDir, "dangling-new.md");

        // Directory masquerading as CLAUDE.md in project root.
        yield* realFs.makeDirectory(path.join(projectDir, "CLAUDE.md"), { recursive: true });

        // Normal file in codexDir for sync source.
        yield* realFs.writeFileString(path.join(codexDir, "AGENTS.md"), "# Safe Source\n");
        // In-root regular target for simulating an allowed in-root symlink.
        yield* realFs.writeFileString(path.join(projectDir, "AGENTS.md"), "# Project Rules\n");

        const resolvedProjectDir = yield* realFs.realPath(projectDir);
        const resolvedGeminiDir = yield* realFs.realPath(geminiDir);
        const resolvedOutsideSecret = yield* realFs.realPath(outsideSecret);

        const escapingExistingPath = path.join(resolvedGeminiDir, "AGENTS.md");
        const escapingDanglingPath = path.join(resolvedGeminiDir, "GEMINI.md");
        const inRootSymlinkPath = path.join(resolvedProjectDir, "GEMINI.md");
        const inRootTargetPath = path.join(resolvedProjectDir, "AGENTS.md");

        // Deterministic FileSystem wrapper simulates OS symlinks across all platforms (including non-elevated Windows).
        const symlinkFsLayer = Layer.succeed(
          FileSystem.FileSystem,
          FileSystem.FileSystem.of({
            ...realFs,
            readLink: (target) => {
              const norm = path.resolve(target);
              if (norm === escapingExistingPath) return Effect.succeed(resolvedOutsideSecret);
              if (norm === escapingDanglingPath) return Effect.succeed(outsideDangling);
              if (norm === inRootSymlinkPath) return Effect.succeed("AGENTS.md");
              return realFs.readLink(target);
            },
            realPath: (target) => {
              const norm = path.resolve(target);
              if (norm === escapingExistingPath) return Effect.succeed(resolvedOutsideSecret);
              if (norm === escapingDanglingPath) {
                return Effect.fail(
                  PlatformError.systemError({
                    _tag: "NotFound",
                    module: "FileSystem",
                    method: "realPath",
                    pathOrDescriptor: target,
                  }),
                );
              }
              if (norm === inRootSymlinkPath) return Effect.succeed(inRootTargetPath);
              return realFs.realPath(target);
            },
            stat: (target) => {
              const norm = path.resolve(target);
              if (norm === escapingExistingPath) return realFs.stat(resolvedOutsideSecret);
              if (norm === inRootSymlinkPath) return realFs.stat(inRootTargetPath);
              return realFs.stat(target);
            },
          }),
        );

        const serviceLayer = AgentRulesService.layer.pipe(
          Layer.provide(
            Layer.merge(
              makeProjectStoreLayer([
                makeProjectRow({ id: "proj-sec", title: "Sec", workspaceRoot: projectDir }),
              ]),
              symlinkFsLayer,
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const service = yield* AgentRulesService.AgentRulesService;

          // Existing symlink escaping root: blocked on read, write, and sync; hidden from list.
          const readEscape: AgentRuleError = yield* service
            .readRule({
              target: { scope: "global", provider: "antigravity", file: "AGENTS.md" },
            })
            .pipe(Effect.flip);
          assert.strictEqual(readEscape.code, "path-escape");

          const writeEscape = yield* service
            .writeRule({
              target: { scope: "global", provider: "antigravity", file: "AGENTS.md" },
              content: "OVERWRITE ATTEMPT",
            })
            .pipe(Effect.flip);
          assert.strictEqual(writeEscape.code, "path-escape");
          assert.strictEqual(yield* realFs.readFileString(outsideSecret), "TOP SECRET");

          // Dangling symlink pointing outside root: blocked on read and write (never creates external file!).
          const writeDanglingEscape = yield* service
            .writeRule({
              target: { scope: "global", provider: "antigravity", file: "GEMINI.md" },
              content: "CREATED OUTSIDE",
            })
            .pipe(Effect.flip);
          assert.strictEqual(writeDanglingEscape.code, "path-escape");
          assert.strictEqual(yield* realFs.exists(outsideDangling), false);

          // Sync preflight aborts before writing ANY target if one target is an escaping symlink.
          const syncEscape = yield* service
            .syncGlobalRules({
              sourceProvider: "codex",
              sourceFile: "AGENTS.md",
              targets: [
                { provider: "claudeAgent", file: "CLAUDE.md" },
                { provider: "antigravity", file: "AGENTS.md" },
              ],
            })
            .pipe(Effect.flip);
          assert.strictEqual(syncEscape.code, "path-escape");
          assert.strictEqual(
            yield* realFs.exists(path.join(fakeHome, ".claude", "CLAUDE.md")),
            false,
          );

          // Directory masquerading as rule file: rejected with not-a-file.
          const readDirErr = yield* service
            .readRule({
              target: {
                scope: "project",
                projectId: ProjectId.make("proj-sec"),
                file: "CLAUDE.md",
              },
            })
            .pipe(Effect.flip);
          assert.strictEqual(readDirErr.code, "not-a-file");

          const writeDirErr = yield* service
            .writeRule({
              target: {
                scope: "project",
                projectId: ProjectId.make("proj-sec"),
                file: "CLAUDE.md",
              },
              content: "# Overwrite dir",
            })
            .pipe(Effect.flip);
          assert.strictEqual(writeDirErr.code, "not-a-file");

          // In-root symlink (project/GEMINI.md -> project/AGENTS.md) is readable, but writes never follow symlinks.
          const inRootRead = yield* service.readRule({
            target: {
              scope: "project",
              projectId: ProjectId.make("proj-sec"),
              file: "GEMINI.md",
            },
          });
          assert.strictEqual(inRootRead.exists, true);
          assert.strictEqual(inRootRead.content, "# Project Rules\n");

          const inRootWriteErr = yield* service
            .writeRule({
              target: {
                scope: "project",
                projectId: ProjectId.make("proj-sec"),
                file: "GEMINI.md",
              },
              content: "# Should not follow symlink",
            })
            .pipe(Effect.flip);
          assert.strictEqual(inRootWriteErr.code, "path-escape");
          assert.strictEqual(
            yield* realFs.readFileString(path.join(projectDir, "AGENTS.md")),
            "# Project Rules\n",
          );

          // listRules never leaks metadata of escaping symlink or directory.
          const listed = yield* service.listRules({});
          const agAgents = listed.globalRules.find(
            (r) => r.provider === "antigravity" && r.file === "AGENTS.md",
          );
          assert.strictEqual(agAgents?.exists, false);
          assert.strictEqual(agAgents?.sizeBytes, 0);
          assert.strictEqual(agAgents?.contentHash, null);

          const projClaude = listed.projectRules[0]?.files.find((f) => f.file === "CLAUDE.md");
          assert.strictEqual(projClaude?.exists, false);
        }).pipe(
          Effect.provide(serviceLayer),
          Effect.provideService(HostProcess.HomeDirectory, fakeHome),
          Effect.provideService(HostProcess.Environment, {}),
        );
      }).pipe(Effect.provide(testRuntimeLayer)),
  );

  it.effect(
    "blocks multi-level dangling symlinks across listRules, readRule, writeRule, and syncGlobalRules without creating external files",
    () =>
      Effect.gen(function* () {
        const realFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* realFs.makeTempDirectoryScoped({ prefix: "t3-agent-rules-multihop-" });
        const fakeHome = path.join(root, "home");
        const codexDir = path.join(fakeHome, ".codex");
        const geminiDir = path.join(fakeHome, ".gemini");
        const claudeDir = path.join(fakeHome, ".claude");
        const outsideDir = path.join(root, "outside");

        yield* realFs.makeDirectory(codexDir, { recursive: true });
        yield* realFs.makeDirectory(path.join(geminiDir, "sub"), { recursive: true });
        yield* realFs.makeDirectory(claudeDir, { recursive: true });
        yield* realFs.makeDirectory(outsideDir, { recursive: true });
        yield* realFs.writeFileString(path.join(codexDir, "AGENTS.md"), "# Source\n");

        const resolvedGeminiDir = yield* realFs.realPath(geminiDir);
        const resolvedClaudeDir = yield* realFs.realPath(claudeDir);
        const outsideMissingFile = path.join(outsideDir, "nonexistent", "file.md");
        const outsideDirectMissing = path.join(outsideDir, "missing.md");

        // Multi-level dangling symlink: .gemini/GEMINI.md -> sub/link -> /outside/nonexistent/file.md
        const geminiHop1 = path.join(resolvedGeminiDir, "GEMINI.md");
        const geminiHop2 = path.join(resolvedGeminiDir, "sub", "link");
        // Intermediate dangling directory symlink: .gemini/AGENTS.md -> broken-dir/file.md where broken-dir -> /outside/nonexistent
        const geminiInterFile = path.join(resolvedGeminiDir, "AGENTS.md");
        const geminiBrokenDir = path.join(resolvedGeminiDir, "broken-dir");
        // Direct dangling symlink: .claude/CLAUDE.md -> /outside/missing.md
        const claudeDirectDangling = path.join(resolvedClaudeDir, "CLAUDE.md");

        const notFoundError = (target: string, method: string) =>
          PlatformError.systemError({
            _tag: "NotFound",
            module: "FileSystem",
            method,
            pathOrDescriptor: target,
          });

        const multiHopFsLayer = Layer.succeed(
          FileSystem.FileSystem,
          FileSystem.FileSystem.of({
            ...realFs,
            readLink: (target) => {
              const norm = path.resolve(target);
              if (norm === geminiHop1) return Effect.succeed(path.join("sub", "link"));
              if (norm === geminiHop2) return Effect.succeed(outsideMissingFile);
              if (norm === geminiInterFile)
                return Effect.succeed(path.join("broken-dir", "file.md"));
              if (norm === geminiBrokenDir)
                return Effect.succeed(path.join(outsideDir, "nonexistent"));
              if (norm === claudeDirectDangling) return Effect.succeed(outsideDirectMissing);
              return realFs.readLink(target);
            },
            realPath: (target) => {
              const norm = path.resolve(target);
              if (
                norm === geminiHop1 ||
                norm === geminiHop2 ||
                norm === geminiInterFile ||
                norm === geminiBrokenDir ||
                norm === claudeDirectDangling
              ) {
                return Effect.fail(notFoundError(target, "realPath"));
              }
              return realFs.realPath(target);
            },
            stat: (target) => {
              const norm = path.resolve(target);
              if (
                norm === geminiHop1 ||
                norm === geminiHop2 ||
                norm === geminiInterFile ||
                norm === geminiBrokenDir ||
                norm === claudeDirectDangling
              ) {
                return Effect.fail(notFoundError(target, "stat"));
              }
              return realFs.stat(target);
            },
          }),
        );

        const serviceLayer = AgentRulesService.layer.pipe(
          Layer.provide(Layer.merge(makeProjectStoreLayer([]), multiHopFsLayer)),
        );

        yield* Effect.gen(function* () {
          const service = yield* AgentRulesService.AgentRulesService;

          const listed = yield* service.listRules({});
          for (const entry of listed.globalRules.filter((r) => r.provider !== "codex")) {
            assert.strictEqual(entry.exists, false);
            assert.strictEqual(entry.contentHash, null);
          }

          for (const target of [
            {
              scope: "global" as const,
              provider: "antigravity" as const,
              file: "GEMINI.md" as const,
            },
            {
              scope: "global" as const,
              provider: "antigravity" as const,
              file: "AGENTS.md" as const,
            },
            {
              scope: "global" as const,
              provider: "claudeAgent" as const,
              file: "CLAUDE.md" as const,
            },
          ]) {
            const readErr = yield* service.readRule({ target }).pipe(Effect.flip);
            assert.strictEqual(readErr.code, "path-escape");

            const writeErr = yield* service
              .writeRule({ target, content: "# Escape attempt\n" })
              .pipe(Effect.flip);
            assert.strictEqual(writeErr.code, "path-escape");
          }

          const syncErr = yield* service
            .syncGlobalRules({
              sourceProvider: "codex",
              sourceFile: "AGENTS.md",
              targets: [
                { provider: "antigravity", file: "GEMINI.md" },
                { provider: "claudeAgent", file: "CLAUDE.md" },
              ],
            })
            .pipe(Effect.flip);
          assert.strictEqual(syncErr.code, "path-escape");

          assert.strictEqual(yield* realFs.exists(outsideMissingFile), false);
          assert.strictEqual(yield* realFs.exists(outsideDirectMissing), false);
        }).pipe(
          Effect.provide(serviceLayer),
          Effect.provideService(HostProcess.HomeDirectory, fakeHome),
          Effect.provideService(HostProcess.Environment, {}),
        );
      }).pipe(Effect.provide(testRuntimeLayer)),
  );

  it.effect(
    "serializes concurrent writeRule calls with the same expectedContentHash so exactly one succeeds and one conflicts",
    () =>
      Effect.gen(function* () {
        const realFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* realFs.makeTempDirectoryScoped({ prefix: "t3-agent-rules-race-" });
        const fakeHome = path.join(root, "home");
        const projectDir = path.join(root, "proj-race");
        yield* realFs.makeDirectory(fakeHome, { recursive: true });
        yield* realFs.makeDirectory(projectDir, { recursive: true });
        yield* realFs.writeFileString(path.join(projectDir, "AGENTS.md"), "# Initial\n");

        const resolvedProjectFile = yield* realFs.realPath(path.join(projectDir, "AGENTS.md"));
        const firstReadEntered = yield* Deferred.make<void>();
        const releaseFirstRead = yield* Deferred.make<void>();
        let gatedOnce = false;

        const barrierFsLayer = Layer.succeed(
          FileSystem.FileSystem,
          FileSystem.FileSystem.of({
            ...realFs,
            readFile: (target) =>
              Effect.gen(function* () {
                if (path.resolve(target) === resolvedProjectFile && !gatedOnce) {
                  gatedOnce = true;
                  yield* Deferred.succeed(firstReadEntered, undefined);
                  yield* Deferred.await(releaseFirstRead);
                }
                return yield* realFs.readFile(target);
              }),
          }),
        );

        const serviceLayer = AgentRulesService.layer.pipe(
          Layer.provide(
            Layer.merge(
              makeProjectStoreLayer([
                makeProjectRow({ id: "proj-race", title: "Race", workspaceRoot: projectDir }),
              ]),
              barrierFsLayer,
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const service = yield* AgentRulesService.AgentRulesService;
          const projectTarget = {
            scope: "project" as const,
            projectId: ProjectId.make("proj-race"),
            file: "AGENTS.md" as const,
          };

          // Read initial hash before activating the write barrier.
          gatedOnce = true;
          const initial = yield* service.readRule({ target: projectTarget });
          assert.isNotNull(initial.contentHash);
          gatedOnce = false;

          // Launch two concurrent writes holding the exact same expectedContentHash.
          const fiberA = yield* Effect.forkChild(
            service
              .writeRule({
                target: projectTarget,
                content: "# Writer A\n",
                expectedContentHash: initial.contentHash,
              })
              .pipe(Effect.result),
          );
          yield* Deferred.await(firstReadEntered);

          const fiberB = yield* Effect.forkChild(
            service
              .writeRule({
                target: projectTarget,
                content: "# Writer B\n",
                expectedContentHash: initial.contentHash,
              })
              .pipe(Effect.result),
          );
          // Give fiberB a chance to queue on the per-path semaphore, then release fiberA.
          yield* Effect.yieldNow;
          yield* Deferred.succeed(releaseFirstRead, undefined);

          const [resA, resB] = yield* Effect.all([Fiber.join(fiberA), Fiber.join(fiberB)]);
          const successes = [resA, resB].filter((res) => res._tag === "Success");
          const failures = [resA, resB].filter((res) => res._tag === "Failure");

          assert.strictEqual(successes.length, 1);
          assert.strictEqual(failures.length, 1);
          assert.strictEqual(failures[0]!.failure.code, "conflict");

          const winnerContent = resA._tag === "Success" ? "# Writer A\n" : "# Writer B\n";
          assert.strictEqual(yield* realFs.readFileString(resolvedProjectFile), winnerContent);
          const finalRead = yield* service.readRule({ target: projectTarget });
          assert.strictEqual(finalRead.contentHash, successes[0]!.success.contentHash);

          // Concurrent initial creation of a missing global rule with expectedContentHash: null.
          const codexTarget = {
            scope: "global" as const,
            provider: "codex" as const,
            file: "AGENTS.md" as const,
          };
          const [createA, createB] = yield* Effect.all(
            [
              service
                .writeRule({
                  target: codexTarget,
                  content: "# Create A\n",
                  expectedContentHash: null,
                })
                .pipe(Effect.result),
              service
                .writeRule({
                  target: codexTarget,
                  content: "# Create B\n",
                  expectedContentHash: null,
                })
                .pipe(Effect.result),
            ],
            { concurrency: "unbounded" },
          );
          const createSuccesses = [createA, createB].filter((res) => res._tag === "Success");
          const createFailures = [createA, createB].filter((res) => res._tag === "Failure");
          assert.strictEqual(createSuccesses.length, 1);
          assert.strictEqual(createFailures.length, 1);
          assert.strictEqual(createFailures[0]!.failure.code, "conflict");
        }).pipe(
          Effect.provide(serviceLayer),
          Effect.provideService(HostProcess.HomeDirectory, fakeHome),
          Effect.provideService(HostProcess.Environment, {}),
        );
      }).pipe(Effect.provide(testRuntimeLayer)),
  );

  it.effect(
    "honestly reports syncedTargets and failedTargets on mid-batch I/O failure without rolling back committed targets or clobbering concurrent external edits",
    () =>
      Effect.gen(function* () {
        const realFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* realFs.makeTempDirectoryScoped({ prefix: "t3-agent-rules-partial-" });
        const fakeHome = path.join(root, "home");
        const codexDir = path.join(fakeHome, ".codex");
        const geminiDir = path.join(fakeHome, ".gemini");
        const claudeDir = path.join(fakeHome, ".claude");

        yield* realFs.makeDirectory(codexDir, { recursive: true });
        yield* realFs.writeFileString(path.join(codexDir, "AGENTS.md"), "# Master Sync Content\n");

        const claudePrefix = path.resolve(claudeDir);
        let writeExternalEditOnClaudeFail = false;

        const failClaudeWriteLayer = Layer.succeed(
          FileSystem.FileSystem,
          FileSystem.FileSystem.of({
            ...realFs,
            writeFile: (target, data, options) => {
              const resolved = path.resolve(target);
              if (resolved.startsWith(claudePrefix)) {
                const failIo = Effect.fail(
                  PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "writeFile",
                    pathOrDescriptor: target,
                  }),
                );
                if (writeExternalEditOnClaudeFail) {
                  return realFs
                    .writeFileString(path.join(geminiDir, "AGENTS.md"), "# external edit\n")
                    .pipe(Effect.andThen(failIo));
                }
                return failIo;
              }
              return realFs.writeFile(target, data, options);
            },
          }),
        );

        const serviceLayer = AgentRulesService.layer.pipe(
          Layer.provide(Layer.merge(makeProjectStoreLayer([]), failClaudeWriteLayer)),
        );

        yield* Effect.gen(function* () {
          const service = yield* AgentRulesService.AgentRulesService;

          // Case A: 3 targets; target 1 commits, target 2 fails before commit, target 3 is never attempted.
          const errPartial = yield* service
            .syncGlobalRules({
              sourceProvider: "codex",
              sourceFile: "AGENTS.md",
              targets: [
                { provider: "antigravity", file: "AGENTS.md" },
                { provider: "claudeAgent", file: "CLAUDE.md" },
                { provider: "antigravity", file: "GEMINI.md" },
              ],
            })
            .pipe(Effect.flip);
          assert.strictEqual(errPartial.code, "io-failed");
          assert.deepStrictEqual(errPartial.syncedTargets, [
            { scope: "global", provider: "antigravity", file: "AGENTS.md" },
          ]);
          assert.deepStrictEqual(errPartial.failedTargets, [
            { scope: "global", provider: "claudeAgent", file: "CLAUDE.md" },
            { scope: "global", provider: "antigravity", file: "GEMINI.md" },
          ]);
          assert.isTrue(errPartial.message.includes("Synced: antigravity/AGENTS.md."));
          assert.isTrue(
            errPartial.message.includes("Failed: claudeAgent/CLAUDE.md, antigravity/GEMINI.md."),
          );
          assert.strictEqual(
            yield* realFs.readFileString(path.join(geminiDir, "AGENTS.md")),
            "# Master Sync Content\n",
          );
          assert.strictEqual(yield* realFs.exists(path.join(claudeDir, "CLAUDE.md")), false);
          assert.strictEqual(yield* realFs.exists(path.join(geminiDir, "GEMINI.md")), false);

          // Case B: External process edits target 1 after target 1 commits and before target 2 fails;
          // target 1's external edit is 100% preserved (never reverted or deleted).
          writeExternalEditOnClaudeFail = true;
          const errExternal = yield* service
            .syncGlobalRules({
              sourceProvider: "codex",
              sourceFile: "AGENTS.md",
              targets: [
                { provider: "antigravity", file: "AGENTS.md" },
                { provider: "claudeAgent", file: "CLAUDE.md" },
              ],
              overwriteNonEmpty: true,
            })
            .pipe(Effect.flip);
          assert.strictEqual(errExternal.code, "io-failed");
          assert.deepStrictEqual(errExternal.syncedTargets, [
            { scope: "global", provider: "antigravity", file: "AGENTS.md" },
          ]);
          assert.deepStrictEqual(errExternal.failedTargets, [
            { scope: "global", provider: "claudeAgent", file: "CLAUDE.md" },
          ]);
          assert.strictEqual(
            yield* realFs.readFileString(path.join(geminiDir, "AGENTS.md")),
            "# external edit\n",
          );
        }).pipe(
          Effect.provide(serviceLayer),
          Effect.provideService(HostProcess.HomeDirectory, fakeHome),
          Effect.provideService(HostProcess.Environment, {}),
        );
      }).pipe(Effect.provide(testRuntimeLayer)),
  );

  it.effect(
    "rejects oversized existing sync targets in preflight with zero writes and records committed targets when post-rename stat fails",
    () =>
      Effect.gen(function* () {
        const realFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* realFs.makeTempDirectoryScoped({ prefix: "t3-agent-rules-commit-" });
        const fakeHome = path.join(root, "home");
        const codexDir = path.join(fakeHome, ".codex");
        const geminiDir = path.join(fakeHome, ".gemini");
        const claudeDir = path.join(fakeHome, ".claude");

        yield* realFs.makeDirectory(codexDir, { recursive: true });
        yield* realFs.makeDirectory(geminiDir, { recursive: true });
        yield* realFs.writeFileString(path.join(codexDir, "AGENTS.md"), "# Sync Source\n");

        const oversizedTarget = "x".repeat(AGENT_RULE_MAX_BYTES + 1);
        yield* realFs.writeFileString(path.join(geminiDir, "AGENTS.md"), oversizedTarget);

        // Case 1: Oversized existing target fails in preflight even when overwriteNonEmpty: true (0 bytes written).
        const plainLayer = AgentRulesService.layer.pipe(Layer.provide(makeProjectStoreLayer([])));
        yield* Effect.gen(function* () {
          const service = yield* AgentRulesService.AgentRulesService;
          const err = yield* service
            .syncGlobalRules({
              sourceProvider: "codex",
              sourceFile: "AGENTS.md",
              targets: [
                { provider: "antigravity", file: "AGENTS.md" },
                { provider: "claudeAgent", file: "CLAUDE.md" },
              ],
              overwriteNonEmpty: true,
            })
            .pipe(Effect.flip);
          assert.strictEqual(err.code, "file-too-large");
          assert.strictEqual(err.sizeBytes, AGENT_RULE_MAX_BYTES + 1);
          assert.strictEqual(
            (yield* realFs.readFileString(path.join(geminiDir, "AGENTS.md"))).length,
            AGENT_RULE_MAX_BYTES + 1,
          );
          assert.strictEqual(yield* realFs.exists(path.join(claudeDir, "CLAUDE.md")), false);
        }).pipe(
          Effect.provide(plainLayer),
          Effect.provideService(HostProcess.HomeDirectory, fakeHome),
          Effect.provideService(HostProcess.Environment, {}),
        );

        // Case 2: Target 2 rename commits, then immediately subsequent stat fails -> BOTH target 1 and target 2 are reported in syncedTargets.
        yield* realFs.writeFileString(path.join(geminiDir, "AGENTS.md"), "# Original Gemini\n");
        yield* realFs.makeDirectory(claudeDir, { recursive: true });
        yield* realFs.writeFileString(path.join(claudeDir, "CLAUDE.md"), "# Original Claude\n");
        const resolvedClaudeFile = yield* realFs.realPath(path.join(claudeDir, "CLAUDE.md"));

        let claudeRenamed = false;
        let failedStatOnce = false;
        const postRenameStatFailLayer = Layer.succeed(
          FileSystem.FileSystem,
          FileSystem.FileSystem.of({
            ...realFs,
            rename: (from, to) =>
              realFs.rename(from, to).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    if (path.resolve(to) === resolvedClaudeFile) {
                      claudeRenamed = true;
                    }
                  }),
                ),
              ),
            stat: (target) => {
              if (claudeRenamed && !failedStatOnce && path.resolve(target) === resolvedClaudeFile) {
                failedStatOnce = true;
                return Effect.fail(
                  PlatformError.systemError({
                    _tag: "Unknown",
                    module: "FileSystem",
                    method: "stat",
                    pathOrDescriptor: target,
                  }),
                );
              }
              return realFs.stat(target);
            },
          }),
        );

        const failStatServiceLayer = AgentRulesService.layer.pipe(
          Layer.provide(Layer.merge(makeProjectStoreLayer([]), postRenameStatFailLayer)),
        );

        yield* Effect.gen(function* () {
          const service = yield* AgentRulesService.AgentRulesService;
          const err = yield* service
            .syncGlobalRules({
              sourceProvider: "codex",
              sourceFile: "AGENTS.md",
              targets: [
                { provider: "antigravity", file: "AGENTS.md" },
                { provider: "claudeAgent", file: "CLAUDE.md" },
              ],
              overwriteNonEmpty: true,
            })
            .pipe(Effect.flip);
          assert.strictEqual(err.code, "io-failed");
          assert.strictEqual(failedStatOnce, true);
          assert.deepStrictEqual(err.syncedTargets, [
            { scope: "global", provider: "antigravity", file: "AGENTS.md" },
            { scope: "global", provider: "claudeAgent", file: "CLAUDE.md" },
          ]);
          assert.strictEqual(err.failedTargets, undefined);
          assert.strictEqual(
            yield* realFs.readFileString(path.join(geminiDir, "AGENTS.md")),
            "# Sync Source\n",
          );
          assert.strictEqual(
            yield* realFs.readFileString(path.join(claudeDir, "CLAUDE.md")),
            "# Sync Source\n",
          );
        }).pipe(
          Effect.provide(failStatServiceLayer),
          Effect.provideService(HostProcess.HomeDirectory, fakeHome),
          Effect.provideService(HostProcess.Environment, {}),
        );
      }).pipe(Effect.provide(testRuntimeLayer)),
  );

  it.effect(
    "preserves existing POSIX file mode bits on atomic writes, defaulting new files to 0o600",
    () =>
      Effect.gen(function* () {
        const realFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* realFs.makeTempDirectoryScoped({ prefix: "t3-agent-rules-mode-" });
        const fakeHome = path.join(root, "home");
        const codexDir = path.join(fakeHome, ".codex");
        const geminiDir = path.join(fakeHome, ".gemini");
        yield* realFs.makeDirectory(codexDir, { recursive: true });
        yield* realFs.makeDirectory(geminiDir, { recursive: true });
        yield* realFs.writeFileString(path.join(codexDir, "AGENTS.md"), "# Source 0600\n");

        const resolvedCodexFile = yield* realFs.realPath(path.join(codexDir, "AGENTS.md"));
        const simulatedModes = new Map<string, number>([[resolvedCodexFile, 0o100600]]);
        const recordedWrites: Array<{
          readonly target: string;
          readonly mode: number | undefined;
        }> = [];
        const recordedChmods: Array<{ readonly target: string; readonly mode: number }> = [];

        const modeTrackingFsLayer = Layer.succeed(
          FileSystem.FileSystem,
          FileSystem.FileSystem.of({
            ...realFs,
            stat: (target) =>
              realFs.stat(target).pipe(
                Effect.map((info) => {
                  const simulated = simulatedModes.get(path.resolve(target));
                  return simulated === undefined ? info : { ...info, mode: simulated };
                }),
              ),
            writeFile: (target, data, options) => {
              recordedWrites.push({ target: path.resolve(target), mode: options?.mode });
              return realFs.writeFile(target, data, options);
            },
            chmod: (target, mode) => {
              recordedChmods.push({ target: path.resolve(target), mode });
              // Skip real OS chmod on Windows while recording POSIX mode invocations deterministically.
              return Effect.void;
            },
          }),
        );

        const serviceLayer = AgentRulesService.layer.pipe(
          Layer.provide(Layer.merge(makeProjectStoreLayer([]), modeTrackingFsLayer)),
        );

        yield* Effect.gen(function* () {
          const service = yield* AgentRulesService.AgentRulesService;

          // 1. New file defaults to 0o600.
          yield* service.writeRule({
            target: { scope: "global", provider: "antigravity", file: "GEMINI.md" },
            content: "# Brand new\n",
          });
          assert.strictEqual(recordedWrites.at(-1)?.mode, 0o600);
          assert.strictEqual(recordedChmods.at(-1)?.mode, 0o600);

          // 2. Overwriting an existing 0o600 file preserves 0o600.
          yield* service.writeRule({
            target: { scope: "global", provider: "codex", file: "AGENTS.md" },
            content: "# Updated 0600\n",
          });
          assert.strictEqual(recordedWrites.at(-1)?.mode, 0o600);
          assert.strictEqual(recordedChmods.at(-1)?.mode, 0o600);

          // 3. Overwriting an existing 0o644 file preserves 0o644.
          simulatedModes.set(resolvedCodexFile, 0o100644);
          yield* service.writeRule({
            target: { scope: "global", provider: "codex", file: "AGENTS.md" },
            content: "# Updated 0644\n",
          });
          assert.strictEqual(recordedWrites.at(-1)?.mode, 0o644);
          assert.strictEqual(recordedChmods.at(-1)?.mode, 0o644);
        }).pipe(
          Effect.provide(serviceLayer),
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.HomeDirectory, fakeHome),
          Effect.provideService(HostProcess.Environment, {}),
        );
      }).pipe(Effect.provide(testRuntimeLayer)),
  );

  it.effect(
    "cleans up staging files when the sync fiber is interrupted mid-batch while leaving committed targets intact",
    () =>
      Effect.gen(function* () {
        const realFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* realFs.makeTempDirectoryScoped({ prefix: "t3-agent-rules-interrupt-" });
        const fakeHome = path.join(root, "home");
        const codexDir = path.join(fakeHome, ".codex");
        const geminiDir = path.join(fakeHome, ".gemini");
        const claudeDir = path.join(fakeHome, ".claude");

        yield* realFs.makeDirectory(codexDir, { recursive: true });
        yield* realFs.makeDirectory(geminiDir, { recursive: true });
        yield* realFs.makeDirectory(claudeDir, { recursive: true });
        yield* realFs.writeFileString(path.join(codexDir, "AGENTS.md"), "# Synced Master\n");
        yield* realFs.writeFileString(path.join(geminiDir, "AGENTS.md"), "# Original Gemini\n");
        yield* realFs.writeFileString(path.join(claudeDir, "CLAUDE.md"), "# Original Claude\n");

        const claudePrefix = path.resolve(claudeDir);
        const target2WriteStarted = yield* Deferred.make<void>();
        const blockTarget2BeforeRename = yield* Deferred.make<void>();

        const interruptFsLayer = Layer.succeed(
          FileSystem.FileSystem,
          FileSystem.FileSystem.of({
            ...realFs,
            writeFile: (target, data, options) =>
              Effect.gen(function* () {
                yield* realFs.writeFile(target, data, options);
                if (path.resolve(target).startsWith(claudePrefix)) {
                  yield* Deferred.succeed(target2WriteStarted, undefined);
                  yield* Deferred.await(blockTarget2BeforeRename);
                }
              }),
          }),
        );

        const serviceLayer = AgentRulesService.layer.pipe(
          Layer.provide(Layer.merge(makeProjectStoreLayer([]), interruptFsLayer)),
        );

        yield* Effect.gen(function* () {
          const service = yield* AgentRulesService.AgentRulesService;
          const syncFiber = yield* Effect.forkChild(
            service.syncGlobalRules({
              sourceProvider: "codex",
              sourceFile: "AGENTS.md",
              targets: [
                { provider: "antigravity", file: "AGENTS.md" },
                { provider: "claudeAgent", file: "CLAUDE.md" },
              ],
              overwriteNonEmpty: true,
            }),
          );

          // Target 1 has committed and Target 2 is paused right before rename; interrupt now.
          yield* Deferred.await(target2WriteStarted);
          yield* Fiber.interrupt(syncFiber);

          // Target 1 remains cleanly committed; Target 2 stays untouched with zero leftover temp files.
          assert.strictEqual(
            yield* realFs.readFileString(path.join(geminiDir, "AGENTS.md")),
            "# Synced Master\n",
          );
          assert.strictEqual(
            yield* realFs.readFileString(path.join(claudeDir, "CLAUDE.md")),
            "# Original Claude\n",
          );
          const claudeEntries = yield* realFs.readDirectory(claudeDir);
          assert.deepStrictEqual(claudeEntries, ["CLAUDE.md"]);
        }).pipe(
          Effect.provide(serviceLayer),
          Effect.provideService(HostProcess.HomeDirectory, fakeHome),
          Effect.provideService(HostProcess.Environment, {}),
        );
      }).pipe(Effect.provide(testRuntimeLayer)),
  );

  it.effect(
    "publishes new sync targets atomically via staging + link, blocks empty existing targets under overwriteNonEmpty: false, and skips identical targets without disk writes",
    () =>
      Effect.gen(function* () {
        const realFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* realFs.realPath(
          yield* realFs.makeTempDirectoryScoped({ prefix: "t3-agent-rules-noovw-" }),
        );
        const fakeHome = path.join(root, "home");
        const codexDir = path.join(fakeHome, ".codex");
        const geminiDir = path.join(fakeHome, ".gemini");
        const claudeDir = path.join(fakeHome, ".claude");

        yield* realFs.makeDirectory(codexDir, { recursive: true });
        yield* realFs.writeFileString(path.join(codexDir, "AGENTS.md"), "# Sync Master\n");

        const geminiAgentsFile = path.resolve(path.join(geminiDir, "AGENTS.md"));
        const geminiMdFile = path.resolve(path.join(geminiDir, "GEMINI.md"));
        const claudeFile = path.resolve(path.join(claudeDir, "CLAUDE.md"));
        const geminiPrefix = path.resolve(geminiDir);

        type TestScenario =
          | "none"
          | "staging-enospc"
          | "post-target1-create"
          | "link-race-create"
          | "track-noop"
          | "post-target1-modify-identical"
          | "post-target1-delete-identical"
          | "post-target2-modify-skipped-target1"
          | "post-target2-delete-skipped-target1";
        let scenario: TestScenario = "none";
        let writeCalls = 0;
        let geminiWriteCalls = 0;
        let claudeWriteCalls = 0;
        let linkCalls = 0;
        let renameCalls = 0;
        const claudePrefix = path.resolve(claudeDir);

        const raceFsLayer = Layer.succeed(
          FileSystem.FileSystem,
          FileSystem.FileSystem.of({
            ...realFs,
            writeFile: (target, data, options) => {
              writeCalls += 1;
              const resolved = path.resolve(target);
              if (resolved.startsWith(geminiPrefix)) {
                geminiWriteCalls += 1;
              }
              if (resolved.startsWith(claudePrefix)) {
                claudeWriteCalls += 1;
              }
              // Case 2: Write 4 partial bytes to the staging file then throw ENOSPC.
              if (
                scenario === "staging-enospc" &&
                resolved.startsWith(geminiPrefix) &&
                path.basename(resolved).startsWith(".AGENTS.md.t3-tmp-")
              ) {
                return realFs.writeFile(target, data.subarray(0, 4), options).pipe(
                  Effect.andThen(
                    Effect.fail(
                      PlatformError.systemError({
                        _tag: "Unknown",
                        module: "FileSystem",
                        method: "writeFile",
                        pathOrDescriptor: target,
                        description: "ENOSPC: no space left on device",
                      }),
                    ),
                  ),
                );
              }
              return realFs.writeFile(target, data, options);
            },
            link: (from, to) => {
              linkCalls += 1;
              const resolvedTo = path.resolve(to);
              // Case 3B: Right before atomic hard-link publish, external editor creates target 2.
              if (scenario === "link-race-create" && resolvedTo === geminiMdFile) {
                return realFs
                  .writeFileString(geminiMdFile, "# raced right before link\n")
                  .pipe(Effect.andThen(realFs.link(from, to)));
              }
              return realFs.link(from, to).pipe(
                Effect.tap(() => {
                  // Case 3A: Immediately after target 1 publishes via link, external editor creates target 2.
                  if (scenario === "post-target1-create" && resolvedTo === geminiAgentsFile) {
                    return realFs
                      .makeDirectory(claudeDir, { recursive: true })
                      .pipe(
                        Effect.andThen(
                          realFs.writeFileString(
                            claudeFile,
                            "# external created after preflight\n",
                          ),
                        ),
                      );
                  }
                  // Case 5A: After target 1 publishes via link, external editor modifies preflight-identical target 2.
                  if (
                    scenario === "post-target1-modify-identical" &&
                    resolvedTo === geminiAgentsFile
                  ) {
                    return realFs.writeFileString(claudeFile, "# externally modified identical\n");
                  }
                  // Case 5B: After target 1 publishes via link, external editor deletes preflight-identical target 2.
                  if (
                    scenario === "post-target1-delete-identical" &&
                    resolvedTo === geminiAgentsFile
                  ) {
                    return realFs.remove(claudeFile, { force: true });
                  }
                  // Case 6A: Swapped order — while target 2 publishes via link, external editor modifies earlier skipped target 1.
                  if (
                    scenario === "post-target2-modify-skipped-target1" &&
                    resolvedTo === claudeFile
                  ) {
                    return realFs.writeFileString(
                      geminiAgentsFile,
                      "# externally modified earlier skipped target 1\n",
                    );
                  }
                  // Case 6B: Swapped order — while target 2 publishes via link, external editor deletes earlier skipped target 1.
                  if (
                    scenario === "post-target2-delete-skipped-target1" &&
                    resolvedTo === claudeFile
                  ) {
                    return realFs.remove(geminiAgentsFile, { force: true });
                  }
                  return Effect.void;
                }),
              );
            },
            rename: (from, to) => {
              renameCalls += 1;
              return realFs.rename(from, to);
            },
          }),
        );

        const serviceLayer = AgentRulesService.layer.pipe(
          Layer.provide(Layer.merge(makeProjectStoreLayer([]), raceFsLayer)),
        );

        yield* Effect.gen(function* () {
          const service = yield* AgentRulesService.AgentRulesService;

          // Case 1: Under overwriteNonEmpty: false, existing empty (0-byte or whitespace) targets are blocked in preflight with 0 disk writes.
          yield* realFs.makeDirectory(claudeDir, { recursive: true });
          yield* realFs.writeFileString(claudeFile, "");
          scenario = "none";
          const errZeroByte = yield* service
            .syncGlobalRules({
              sourceProvider: "codex",
              sourceFile: "AGENTS.md",
              targets: [
                { provider: "antigravity", file: "AGENTS.md" },
                { provider: "claudeAgent", file: "CLAUDE.md" },
              ],
              overwriteNonEmpty: false,
            })
            .pipe(Effect.flip);
          assert.strictEqual(errZeroByte.code, "sync-overwrite-blocked");
          assert.deepStrictEqual(errZeroByte.conflictingTargets, ["claudeAgent/CLAUDE.md"]);
          assert.strictEqual(yield* realFs.exists(geminiAgentsFile), false);

          yield* realFs.writeFileString(claudeFile, "   \n");
          const errWhitespace = yield* service
            .syncGlobalRules({
              sourceProvider: "codex",
              sourceFile: "AGENTS.md",
              targets: [{ provider: "claudeAgent", file: "CLAUDE.md" }],
              overwriteNonEmpty: false,
            })
            .pipe(Effect.flip);
          assert.strictEqual(errWhitespace.code, "sync-overwrite-blocked");
          assert.deepStrictEqual(errWhitespace.conflictingTargets, ["claudeAgent/CLAUDE.md"]);
          assert.strictEqual(yield* realFs.readFileString(claudeFile), "   \n");

          // Explicit overwriteNonEmpty: true overwrites the empty target cleanly.
          const allowedOverwrite = yield* service.syncGlobalRules({
            sourceProvider: "codex",
            sourceFile: "AGENTS.md",
            targets: [{ provider: "claudeAgent", file: "CLAUDE.md" }],
            overwriteNonEmpty: true,
          });
          assert.strictEqual(allowedOverwrite.updatedTargets[0]?.exists, true);
          assert.strictEqual(yield* realFs.readFileString(claudeFile), "# Sync Master\n");

          // Case 4: Already-identical target under overwriteNonEmpty: false is a pure no-op (zero write/link/rename calls).
          scenario = "track-noop";
          writeCalls = 0;
          linkCalls = 0;
          renameCalls = 0;
          const noopResult = yield* service.syncGlobalRules({
            sourceProvider: "codex",
            sourceFile: "AGENTS.md",
            targets: [{ provider: "claudeAgent", file: "CLAUDE.md" }],
            overwriteNonEmpty: false,
          });
          assert.strictEqual(
            noopResult.updatedTargets[0]?.contentHash,
            noopResult.source.contentHash,
          );
          assert.strictEqual(writeCalls, 0);
          assert.strictEqual(linkCalls, 0);
          assert.strictEqual(renameCalls, 0);

          // Case 2: Missing target encounters ENOSPC after 4 bytes in staging file -> no truncated AGENTS.md and zero temp files left.
          yield* realFs.remove(claudeFile, { force: true });
          yield* realFs.remove(geminiAgentsFile, { force: true });
          scenario = "staging-enospc";
          const errEnospc = yield* service
            .syncGlobalRules({
              sourceProvider: "codex",
              sourceFile: "AGENTS.md",
              targets: [{ provider: "antigravity", file: "AGENTS.md" }],
              overwriteNonEmpty: false,
            })
            .pipe(Effect.flip);
          assert.strictEqual(errEnospc.code, "io-failed");
          assert.strictEqual(errEnospc.syncedTargets, undefined);
          assert.deepStrictEqual(errEnospc.failedTargets, [
            { scope: "global", provider: "antigravity", file: "AGENTS.md" },
          ]);
          assert.strictEqual(yield* realFs.exists(geminiAgentsFile), false);
          assert.deepStrictEqual(yield* realFs.readDirectory(geminiDir), []);

          // Case 3A: Target 1 & Target 2 both absent at preflight; Target 2 created after Target 1 publishes via link.
          scenario = "post-target1-create";
          const errCreated = yield* service
            .syncGlobalRules({
              sourceProvider: "codex",
              sourceFile: "AGENTS.md",
              targets: [
                { provider: "antigravity", file: "AGENTS.md" },
                { provider: "claudeAgent", file: "CLAUDE.md" },
              ],
              overwriteNonEmpty: false,
            })
            .pipe(Effect.flip);
          assert.strictEqual(errCreated.code, "sync-overwrite-blocked");
          assert.deepStrictEqual(errCreated.conflictingTargets, ["claudeAgent/CLAUDE.md"]);
          assert.deepStrictEqual(errCreated.syncedTargets, [
            { scope: "global", provider: "antigravity", file: "AGENTS.md" },
          ]);
          assert.deepStrictEqual(errCreated.failedTargets, [
            { scope: "global", provider: "claudeAgent", file: "CLAUDE.md" },
          ]);
          assert.isTrue(errCreated.message.includes("Synced: antigravity/AGENTS.md."));
          assert.isTrue(errCreated.message.includes("Failed: claudeAgent/CLAUDE.md."));
          assert.strictEqual(yield* realFs.readFileString(geminiAgentsFile), "# Sync Master\n");
          assert.strictEqual(
            yield* realFs.readFileString(claudeFile),
            "# external created after preflight\n",
          );

          // Case 3B: Kernel hard-link catches file created after staging write completes and cleans up staging file.
          yield* realFs.remove(geminiAgentsFile, { force: true });
          scenario = "link-race-create";
          const errLinkRace = yield* service
            .syncGlobalRules({
              sourceProvider: "codex",
              sourceFile: "AGENTS.md",
              targets: [
                { provider: "antigravity", file: "AGENTS.md" },
                { provider: "antigravity", file: "GEMINI.md" },
              ],
              overwriteNonEmpty: false,
            })
            .pipe(Effect.flip);
          assert.strictEqual(errLinkRace.code, "sync-overwrite-blocked");
          assert.deepStrictEqual(errLinkRace.conflictingTargets, ["antigravity/GEMINI.md"]);
          assert.deepStrictEqual(errLinkRace.syncedTargets, [
            { scope: "global", provider: "antigravity", file: "AGENTS.md" },
          ]);
          assert.deepStrictEqual(errLinkRace.failedTargets, [
            { scope: "global", provider: "antigravity", file: "GEMINI.md" },
          ]);
          assert.strictEqual(
            yield* realFs.readFileString(geminiMdFile),
            "# raced right before link\n",
          );
          // Staging files must be completely cleaned up in .gemini (only AGENTS.md and GEMINI.md remain).
          assert.deepStrictEqual((yield* realFs.readDirectory(geminiDir)).sort(), [
            "AGENTS.md",
            "GEMINI.md",
          ]);

          // Case 5A: Target 1 missing, Target 2 identical at preflight; Target 2 modified after Target 1 publishes via link.
          yield* realFs.remove(geminiAgentsFile, { force: true });
          yield* realFs.makeDirectory(claudeDir, { recursive: true });
          yield* realFs.writeFileString(claudeFile, "# Sync Master\n");
          claudeWriteCalls = 0;
          renameCalls = 0;
          scenario = "post-target1-modify-identical";
          const errModifiedIdentical = yield* service
            .syncGlobalRules({
              sourceProvider: "codex",
              sourceFile: "AGENTS.md",
              targets: [
                { provider: "antigravity", file: "AGENTS.md" },
                { provider: "claudeAgent", file: "CLAUDE.md" },
              ],
              overwriteNonEmpty: false,
            })
            .pipe(Effect.flip);
          assert.strictEqual(errModifiedIdentical.code, "sync-overwrite-blocked");
          assert.deepStrictEqual(errModifiedIdentical.conflictingTargets, [
            "claudeAgent/CLAUDE.md",
          ]);
          assert.deepStrictEqual(errModifiedIdentical.syncedTargets, [
            { scope: "global", provider: "antigravity", file: "AGENTS.md" },
          ]);
          assert.deepStrictEqual(errModifiedIdentical.failedTargets, [
            { scope: "global", provider: "claudeAgent", file: "CLAUDE.md" },
          ]);
          assert.strictEqual(claudeWriteCalls, 0);
          assert.strictEqual(renameCalls, 0);
          assert.strictEqual(yield* realFs.readFileString(geminiAgentsFile), "# Sync Master\n");
          assert.strictEqual(
            yield* realFs.readFileString(claudeFile),
            "# externally modified identical\n",
          );

          // Case 5B: Target 1 missing, Target 2 identical at preflight; Target 2 deleted after Target 1 publishes via link.
          yield* realFs.remove(geminiAgentsFile, { force: true });
          yield* realFs.writeFileString(claudeFile, "# Sync Master\n");
          claudeWriteCalls = 0;
          renameCalls = 0;
          scenario = "post-target1-delete-identical";
          const errDeletedIdentical = yield* service
            .syncGlobalRules({
              sourceProvider: "codex",
              sourceFile: "AGENTS.md",
              targets: [
                { provider: "antigravity", file: "AGENTS.md" },
                { provider: "claudeAgent", file: "CLAUDE.md" },
              ],
              overwriteNonEmpty: false,
            })
            .pipe(Effect.flip);
          assert.strictEqual(errDeletedIdentical.code, "conflict");
          assert.deepStrictEqual(errDeletedIdentical.syncedTargets, [
            { scope: "global", provider: "antigravity", file: "AGENTS.md" },
          ]);
          assert.deepStrictEqual(errDeletedIdentical.failedTargets, [
            { scope: "global", provider: "claudeAgent", file: "CLAUDE.md" },
          ]);
          assert.strictEqual(claudeWriteCalls, 0);
          assert.strictEqual(renameCalls, 0);
          assert.strictEqual(yield* realFs.readFileString(geminiAgentsFile), "# Sync Master\n");
          assert.strictEqual(yield* realFs.exists(claudeFile), false);

          // Case 6A: Swapped order — Target 1 identical (skipped), Target 2 missing; Target 1 modified when Target 2 publishes via link.
          yield* realFs.writeFileString(geminiAgentsFile, "# Sync Master\n");
          yield* realFs.remove(claudeFile, { force: true });
          geminiWriteCalls = 0;
          renameCalls = 0;
          scenario = "post-target2-modify-skipped-target1";
          const errSwappedModified = yield* service
            .syncGlobalRules({
              sourceProvider: "codex",
              sourceFile: "AGENTS.md",
              targets: [
                { provider: "antigravity", file: "AGENTS.md" },
                { provider: "claudeAgent", file: "CLAUDE.md" },
              ],
              overwriteNonEmpty: false,
            })
            .pipe(Effect.flip);
          assert.strictEqual(errSwappedModified.code, "sync-overwrite-blocked");
          assert.deepStrictEqual(errSwappedModified.conflictingTargets, ["antigravity/AGENTS.md"]);
          assert.deepStrictEqual(errSwappedModified.syncedTargets, [
            { scope: "global", provider: "claudeAgent", file: "CLAUDE.md" },
          ]);
          assert.deepStrictEqual(errSwappedModified.failedTargets, [
            { scope: "global", provider: "antigravity", file: "AGENTS.md" },
          ]);
          assert.strictEqual(geminiWriteCalls, 0);
          assert.strictEqual(renameCalls, 0);
          assert.strictEqual(
            yield* realFs.readFileString(geminiAgentsFile),
            "# externally modified earlier skipped target 1\n",
          );
          assert.strictEqual(yield* realFs.readFileString(claudeFile), "# Sync Master\n");

          // Case 6B: Swapped order — Target 1 identical (skipped), Target 2 missing; Target 1 deleted when Target 2 publishes via link.
          yield* realFs.writeFileString(geminiAgentsFile, "# Sync Master\n");
          yield* realFs.remove(claudeFile, { force: true });
          geminiWriteCalls = 0;
          renameCalls = 0;
          scenario = "post-target2-delete-skipped-target1";
          const errSwappedDeleted = yield* service
            .syncGlobalRules({
              sourceProvider: "codex",
              sourceFile: "AGENTS.md",
              targets: [
                { provider: "antigravity", file: "AGENTS.md" },
                { provider: "claudeAgent", file: "CLAUDE.md" },
              ],
              overwriteNonEmpty: false,
            })
            .pipe(Effect.flip);
          assert.strictEqual(errSwappedDeleted.code, "conflict");
          assert.deepStrictEqual(errSwappedDeleted.syncedTargets, [
            { scope: "global", provider: "claudeAgent", file: "CLAUDE.md" },
          ]);
          assert.deepStrictEqual(errSwappedDeleted.failedTargets, [
            { scope: "global", provider: "antigravity", file: "AGENTS.md" },
          ]);
          assert.strictEqual(geminiWriteCalls, 0);
          assert.strictEqual(renameCalls, 0);
          assert.strictEqual(yield* realFs.exists(geminiAgentsFile), false);
          assert.strictEqual(yield* realFs.readFileString(claudeFile), "# Sync Master\n");
        }).pipe(
          Effect.provide(serviceLayer),
          Effect.provideService(HostProcess.HomeDirectory, fakeHome),
          Effect.provideService(HostProcess.Environment, {}),
        );
      }).pipe(Effect.provide(testRuntimeLayer)),
  );

  it.effect(
    "retries transient Windows rename locks (EBUSY/EPERM) up to 3 times and cleans up staging files if retries exhaust",
    () =>
      Effect.gen(function* () {
        const realFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* realFs.realPath(
          yield* realFs.makeTempDirectoryScoped({ prefix: "t3-agent-rules-win-retry-" }),
        );
        const fakeHome = path.join(root, "home");
        const codexDir = path.join(fakeHome, ".codex");
        yield* realFs.makeDirectory(codexDir, { recursive: true });
        yield* realFs.writeFileString(path.join(codexDir, "AGENTS.md"), "# Initial\n");

        let failAttemptsRemaining = 0;
        let renameAttempts = 0;
        const renameAttemptSignals = yield* Queue.unbounded<number>();
        const transientErrors = [
          PlatformError.systemError({
            _tag: "Busy",
            module: "FileSystem",
            method: "rename",
            pathOrDescriptor: "AGENTS.md",
            description: "EBUSY: resource busy or locked",
          }),
          PlatformError.systemError({
            _tag: "PermissionDenied",
            module: "FileSystem",
            method: "rename",
            pathOrDescriptor: "AGENTS.md",
            description: "EPERM: operation not permitted",
          }),
        ] as const;

        const retryFsLayer = Layer.succeed(
          FileSystem.FileSystem,
          FileSystem.FileSystem.of({
            ...realFs,
            rename: (from, to) =>
              Effect.gen(function* () {
                renameAttempts += 1;
                const currentAttempt = renameAttempts;
                if (failAttemptsRemaining > 0) {
                  const err = transientErrors[(currentAttempt - 1) % transientErrors.length]!;
                  failAttemptsRemaining -= 1;
                  yield* Queue.offer(renameAttemptSignals, currentAttempt);
                  return yield* err;
                }
                return yield* realFs.rename(from, to);
              }),
          }),
        );

        const serviceLayer = AgentRulesService.layer.pipe(
          Layer.provide(Layer.merge(makeProjectStoreLayer([]), retryFsLayer)),
        );

        yield* Effect.gen(function* () {
          const service = yield* AgentRulesService.AgentRulesService;

          // Case 1: First 2 renames fail with EBUSY/EPERM while target hash stays unchanged -> 3rd succeeds after 30ms + 80ms backoff.
          const initial = yield* service.readRule({
            target: { scope: "global", provider: "codex", file: "AGENTS.md" },
          });
          assert.isNotNull(initial.contentHash);
          failAttemptsRemaining = 2;
          renameAttempts = 0;
          const recoverFiber = yield* Effect.forkChild(
            service.writeRule({
              target: { scope: "global", provider: "codex", file: "AGENTS.md" },
              content: "# Recovered After Transient Lock\n",
              expectedContentHash: initial.contentHash,
            }),
          );
          yield* Queue.take(renameAttemptSignals);
          yield* Effect.yieldNow;
          yield* TestClock.adjust("30 millis");
          yield* Queue.take(renameAttemptSignals);
          yield* Effect.yieldNow;
          yield* TestClock.adjust("80 millis");
          const written = yield* Fiber.join(recoverFiber);
          assert.strictEqual(renameAttempts, 3);
          assert.strictEqual(written.exists, true);
          assert.strictEqual(
            yield* realFs.readFileString(path.join(codexDir, "AGENTS.md")),
            "# Recovered After Transient Lock\n",
          );
          assert.deepStrictEqual(yield* realFs.readDirectory(codexDir), ["AGENTS.md"]);

          // Case 2: All 4 attempts (initial + 3 retries) fail -> returns io-failed and removes staging file.
          failAttemptsRemaining = 4;
          renameAttempts = 0;
          const exhaustFiber = yield* Effect.forkChild(
            service
              .writeRule({
                target: { scope: "global", provider: "codex", file: "AGENTS.md" },
                content: "# Should Fail After Exhausting Retries\n",
              })
              .pipe(Effect.flip),
          );
          yield* Queue.take(renameAttemptSignals);
          yield* Effect.yieldNow;
          yield* TestClock.adjust("30 millis");
          yield* Queue.take(renameAttemptSignals);
          yield* Effect.yieldNow;
          yield* TestClock.adjust("80 millis");
          yield* Queue.take(renameAttemptSignals);
          yield* Effect.yieldNow;
          yield* TestClock.adjust("150 millis");
          yield* Queue.take(renameAttemptSignals);
          const err = yield* Fiber.join(exhaustFiber);
          assert.strictEqual(renameAttempts, 4);
          assert.strictEqual(err.code, "io-failed");
          assert.strictEqual(
            yield* realFs.readFileString(path.join(codexDir, "AGENTS.md")),
            "# Recovered After Transient Lock\n",
          );
          assert.deepStrictEqual(yield* realFs.readDirectory(codexDir), ["AGENTS.md"]);

          // Case 3: Existing file with expectedContentHash -> 1st rename hits EBUSY -> external
          // editor writes new content during backoff -> retry re-checks hash, fails with conflict,
          // preserves external content, and cleans up staging temp file without a 2nd rename.
          const beforeExternal = yield* service.readRule({
            target: { scope: "global", provider: "codex", file: "AGENTS.md" },
          });
          assert.isNotNull(beforeExternal.contentHash);
          failAttemptsRemaining = 1;
          renameAttempts = 0;
          const conflictFiber = yield* Effect.forkChild(
            service
              .writeRule({
                target: { scope: "global", provider: "codex", file: "AGENTS.md" },
                content: "# Stale Save That Must Not Overwrite External Edit\n",
                expectedContentHash: beforeExternal.contentHash,
              })
              .pipe(Effect.flip),
          );
          yield* Queue.take(renameAttemptSignals);
          yield* Effect.yieldNow;
          yield* realFs.writeFileString(
            path.join(codexDir, "AGENTS.md"),
            "# External Editor Concurrent Save\n",
          );
          yield* TestClock.adjust("30 millis");
          const conflictErr = yield* Fiber.join(conflictFiber);
          assert.strictEqual(renameAttempts, 1);
          assert.strictEqual(conflictErr.code, "conflict");
          assert.strictEqual(
            yield* realFs.readFileString(path.join(codexDir, "AGENTS.md")),
            "# External Editor Concurrent Save\n",
          );
          assert.deepStrictEqual(yield* realFs.readDirectory(codexDir), ["AGENTS.md"]);

          // Case 4: Missing file with expectedContentHash: null -> 1st rename hits EBUSY -> external
          // editor creates the file during backoff -> retry aborts with conflict and cleans up temp file.
          const claudeDir = path.join(fakeHome, ".claude");
          yield* realFs.makeDirectory(claudeDir, { recursive: true });
          failAttemptsRemaining = 1;
          renameAttempts = 0;
          const createConflictFiber = yield* Effect.forkChild(
            service
              .writeRule({
                target: { scope: "global", provider: "claudeAgent", file: "CLAUDE.md" },
                content: "# Stale Create That Must Not Overwrite External File\n",
                expectedContentHash: null,
              })
              .pipe(Effect.flip),
          );
          yield* Queue.take(renameAttemptSignals);
          yield* Effect.yieldNow;
          yield* realFs.writeFileString(
            path.join(claudeDir, "CLAUDE.md"),
            "# External Editor Created File\n",
          );
          yield* TestClock.adjust("30 millis");
          const createConflictErr = yield* Fiber.join(createConflictFiber);
          assert.strictEqual(renameAttempts, 1);
          assert.strictEqual(createConflictErr.code, "conflict");
          assert.strictEqual(
            yield* realFs.readFileString(path.join(claudeDir, "CLAUDE.md")),
            "# External Editor Created File\n",
          );
          assert.deepStrictEqual(yield* realFs.readDirectory(claudeDir), ["CLAUDE.md"]);
        }).pipe(
          Effect.provide(serviceLayer),
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(HostProcess.HomeDirectory, fakeHome),
          Effect.provideService(HostProcess.Environment, {}),
        );
      }).pipe(Effect.provide(testRuntimeLayer)),
  );
});
