// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  AGENT_SKILL_MAX_BYTES,
  DEFAULT_SERVER_SETTINGS,
  IsoDateTime,
  ProjectId,
  type AgentSkillError,
  type ServerSettings,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import * as AgentSkillsService from "./AgentSkillsService.ts";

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

const makeServerSettingsLayer = (initial: ServerSettings) =>
  ServerSettingsService.layerTest(initial);

const writeSkillFile = (rootDir: string, slug: string, content: string) => {
  const dir = NodePath.join(rootDir, slug);
  NodeFS.mkdirSync(dir, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(dir, "SKILL.md"), content, "utf8");
};

const makeHostProcessLayer = (input: {
  readonly platform: NodeJS.Platform;
  readonly homeDirectory: string;
  readonly env?: Record<string, string>;
}) =>
  Layer.mergeAll(
    Layer.succeed(HostProcess.Platform, input.platform),
    Layer.succeed(HostProcess.HomeDirectory, input.homeDirectory),
    Layer.succeed(HostProcess.Environment, {
      HOME: input.homeDirectory,
      USERPROFILE: input.homeDirectory,
      ...input.env,
    }),
  );

const testRuntimeLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

describe("AgentSkillsService", () => {
  it.effect(
    "discovers global, project, and builtin skills with visibility, tokens, and disable flags",
    () =>
      Effect.gen(function* () {
        const fsEffect = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const platform = yield* HostProcess.Platform;
        const root = yield* fsEffect.makeTempDirectoryScoped({ prefix: "t3-agent-skills-list-" });
        const fakeHome = path.join(root, "home");
        const engRoot = path.join(root, "proj-eng");
        const archivedRoot = path.join(root, "proj-archived");
        const builtinRoot = path.join(root, "builtin-ag");

        writeSkillFile(
          path.join(fakeHome, ".gemini", "config", "skills"),
          "human-writing",
          "---\nname: human-writing\ndescription: Natural Chinese editorial writing guide.\n---\n# Human Writing\n",
        );
        writeSkillFile(
          path.join(fakeHome, ".claude", "skills"),
          "claude-review",
          "---\nname: claude-review\ndescription: Focused Claude code review helper.\n---\n# Claude Review\n",
        );
        writeSkillFile(
          path.join(fakeHome, ".codex", "skills"),
          "codex-fast",
          "---\nname: codex-fast\ndescription: Fast Codex engineering helper.\n---\n# Codex Fast\n",
        );
        writeSkillFile(
          path.join(engRoot, ".agents", "skills"),
          "test-t3-app",
          "---\nname: test-t3-app\ndescription: Browser verification workflow for T3 Code.\n---\n# Test T3 App\n",
        );
        writeSkillFile(
          path.join(engRoot, ".claude", "skills"),
          "eng-claude-only",
          "---\nname: eng-claude-only\ndescription: Project Claude skill.\n---\n# Eng Claude\n",
        );
        writeSkillFile(
          path.join(archivedRoot, ".agents", "skills"),
          "archived-skill",
          "---\nname: archived-skill\ndescription: Should not appear.\n---\n",
        );
        writeSkillFile(
          builtinRoot,
          "run-workflow",
          "---\nname: run-workflow\ndescription: Builtin workflow runner guide.\n---\n# Run Workflow\n",
        );

        const engId = ProjectId.make("proj-eng");
        const serviceLayer = AgentSkillsService.layerWithOptions({
          builtinRoots: {
            antigravity: [builtinRoot],
            codex: [],
            claudeAgent: [],
          },
        }).pipe(
          Layer.provide(
            Layer.mergeAll(
              testRuntimeLayer,
              makeHostProcessLayer({ platform, homeDirectory: fakeHome }),
              makeProjectStoreLayer([
                makeProjectRow({ id: "proj-eng", title: "Engineering", workspaceRoot: engRoot }),
                makeProjectRow({
                  id: "proj-archived",
                  title: "Archived",
                  workspaceRoot: archivedRoot,
                  archivedAt: "2026-11-10T00:00:00.000Z",
                }),
              ]),
              makeServerSettingsLayer({
                ...DEFAULT_SERVER_SETTINGS,
                disabledGlobalSkillNames: ["codex-fast"],
                disabledSkillsByProject: {
                  [engId]: ["human-writing"],
                },
              }),
            ),
          ),
        );

        const result = yield* Effect.gen(function* () {
          const svc = yield* AgentSkillsService.AgentSkillsService;
          return yield* svc.listSkills({});
        }).pipe(Effect.provide(serviceLayer));

        // Archived project is excluded from projects and skills.
        assert.deepStrictEqual(
          result.projects.map((p) => p.projectId),
          [engId],
        );
        assert.isFalse(result.skills.some((s) => s.slug === "archived-skill"));

        const bySlug = new Map(result.skills.map((s) => [s.slug, s]));
        assert.deepStrictEqual(bySlug.get("human-writing")?.visibleProviders, ["antigravity"]);
        assert.strictEqual(bySlug.get("human-writing")?.enabled, true);
        assert.deepStrictEqual(bySlug.get("human-writing")?.disabledProjectIds, [engId]);

        assert.deepStrictEqual(bySlug.get("claude-review")?.visibleProviders, ["claudeAgent"]);
        assert.deepStrictEqual(bySlug.get("codex-fast")?.visibleProviders, ["codex"]);
        assert.strictEqual(bySlug.get("codex-fast")?.enabled, false);

        assert.deepStrictEqual(bySlug.get("test-t3-app")?.visibleProviders, [
          "codex",
          "antigravity",
        ]);
        assert.strictEqual(bySlug.get("test-t3-app")?.projectTitle, "Engineering");
        assert.strictEqual(bySlug.get("test-t3-app")?.writable, true);

        // Archived project skills appear read-only when includeArchived: true, and reject mutations.
        const archivedIncluded = yield* Effect.gen(function* () {
          const svc = yield* AgentSkillsService.AgentSkillsService;
          return yield* svc.listSkills({ includeArchived: true });
        }).pipe(Effect.provide(serviceLayer));
        const archivedSkill = archivedIncluded.skills.find((s) => s.slug === "archived-skill");
        assert.isDefined(archivedSkill);
        assert.strictEqual(archivedSkill?.writable, false);

        const archivedWriteErr = yield* Effect.gen(function* () {
          const svc = yield* AgentSkillsService.AgentSkillsService;
          return yield* Effect.flip(
            svc.writeSkill({
              target: {
                scope: "project",
                projectId: ProjectId.make("proj-archived"),
                location: "agents",
                skillSlug: "archived-skill",
              },
              content: "# Mutate archived\n",
              expectedHash: archivedSkill?.contentHash ?? null,
              createIfMissing: false,
            }),
          );
        }).pipe(Effect.provide(serviceLayer));
        assert.strictEqual((archivedWriteErr as AgentSkillError).code, "read_only");

        const archivedDeleteErr = yield* Effect.gen(function* () {
          const svc = yield* AgentSkillsService.AgentSkillsService;
          return yield* Effect.flip(
            svc.deleteSkill({
              target: {
                scope: "project",
                projectId: ProjectId.make("proj-archived"),
                location: "agents",
                skillSlug: "archived-skill",
              },
              ...(archivedSkill?.contentHash ? { expectedHash: archivedSkill.contentHash } : {}),
            }),
          );
        }).pipe(Effect.provide(serviceLayer));
        assert.strictEqual((archivedDeleteErr as AgentSkillError).code, "read_only");
        assert.isTrue(
          NodeFS.existsSync(NodePath.join(archivedRoot, ".agents", "skills", "archived-skill")),
        );

        assert.deepStrictEqual(bySlug.get("eng-claude-only")?.visibleProviders, ["claudeAgent"]);

        assert.strictEqual(bySlug.get("run-workflow")?.scope, "builtin");
        assert.strictEqual(bySlug.get("run-workflow")?.writable, false);

        // Enabled tokens strictly less than total because codex-fast is globally disabled.
        assert.isAbove(result.totalCatalogTokens, result.enabledCatalogTokens);
        assert.isAbove(result.enabledCatalogTokens, 0);
      }).pipe(Effect.provide(testRuntimeLayer)),
  );

  it.effect(
    "blocks invalid slugs, symlink escapes, builtin mutations, oversized files, and optimistic lock conflicts",
    () =>
      Effect.gen(function* () {
        const fsEffect = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const platform = yield* HostProcess.Platform;
        const root = yield* fsEffect.makeTempDirectoryScoped({ prefix: "t3-agent-skills-sec-" });
        const fakeHome = path.join(root, "home");
        const outsideDir = path.join(root, "outside-secret");
        const builtinRoot = path.join(root, "builtin-ag");
        const agSkillsRoot = path.join(fakeHome, ".gemini", "config", "skills");

        NodeFS.mkdirSync(outsideDir, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(outsideDir, "SKILL.md"), "# Secret Outside\n", "utf8");
        NodeFS.mkdirSync(agSkillsRoot, { recursive: true });
        writeSkillFile(builtinRoot, "builtin-only", "---\nname: builtin-only\n---\n# Builtin\n");

        // Create a directory junction / symlink escaping outside agSkillsRoot.
        const escapedDir = NodePath.join(agSkillsRoot, "escaped-link");
        NodeFS.symlinkSync(outsideDir, escapedDir, platform === "win32" ? "junction" : "dir");

        const serviceLayer = AgentSkillsService.layerWithOptions({
          builtinRoots: { antigravity: [builtinRoot], codex: [], claudeAgent: [] },
        }).pipe(
          Layer.provide(
            Layer.mergeAll(
              testRuntimeLayer,
              makeHostProcessLayer({ platform, homeDirectory: fakeHome }),
              makeProjectStoreLayer([]),
              makeServerSettingsLayer(DEFAULT_SERVER_SETTINGS),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const svc = yield* AgentSkillsService.AgentSkillsService;

          // Listing skips symlinked skill directories safely.
          const listed = yield* svc.listSkills({});
          assert.isFalse(listed.skills.some((s) => s.slug === "escaped-link"));

          // 1. Invalid slug injection rejected.
          const badSlugErr = yield* Effect.flip(
            svc.writeSkill({
              target: { scope: "global", location: "antigravity", skillSlug: "../escape" },
              content: "# Evil\n",
              expectedHash: null,
              createIfMissing: true,
            }),
          );
          assert.strictEqual((badSlugErr as AgentSkillError).code, "invalid_slug");

          // 2. Symlink escape blocked on read, write, and delete.
          const escapeReadErr = yield* Effect.flip(
            svc.readSkill({
              target: { scope: "global", location: "antigravity", skillSlug: "escaped-link" },
            }),
          );
          assert.strictEqual((escapeReadErr as AgentSkillError).code, "path_escape");

          const escapeWriteErr = yield* Effect.flip(
            svc.writeSkill({
              target: { scope: "global", location: "antigravity", skillSlug: "escaped-link" },
              content: "# Overwrite Attempt\n",
              expectedHash: null,
              createIfMissing: true,
            }),
          );
          assert.strictEqual((escapeWriteErr as AgentSkillError).code, "path_escape");

          const escapeDeleteErr = yield* Effect.flip(
            svc.deleteSkill({
              target: { scope: "global", location: "antigravity", skillSlug: "escaped-link" },
            }),
          );
          assert.strictEqual((escapeDeleteErr as AgentSkillError).code, "path_escape");
          assert.strictEqual(
            NodeFS.readFileSync(NodePath.join(outsideDir, "SKILL.md"), "utf8"),
            "# Secret Outside\n",
          );

          // 3. Builtin skills are strictly read-only.
          const builtinWriteErr = yield* Effect.flip(
            svc.writeSkill({
              target: { scope: "builtin", location: "antigravity", skillSlug: "builtin-only" },
              content: "# Mutated\n",
              expectedHash: null,
              createIfMissing: false,
            }),
          );
          assert.strictEqual((builtinWriteErr as AgentSkillError).code, "read_only");

          const builtinDeleteErr = yield* Effect.flip(
            svc.deleteSkill({
              target: { scope: "builtin", location: "antigravity", skillSlug: "builtin-only" },
            }),
          );
          assert.strictEqual((builtinDeleteErr as AgentSkillError).code, "read_only");

          // 4. Oversized content (> 256 KiB) rejected.
          const tooLargeErr = yield* Effect.flip(
            svc.writeSkill({
              target: { scope: "global", location: "antigravity", skillSlug: "huge-skill" },
              content: "x".repeat(AGENT_SKILL_MAX_BYTES + 1),
              expectedHash: null,
              createIfMissing: true,
            }),
          );
          assert.strictEqual((tooLargeErr as AgentSkillError).code, "too_large");

          // 5. Full CRUD + optimistic lock conflict protection.
          const target = {
            scope: "global" as const,
            location: "antigravity" as const,
            skillSlug: "custom-deploy",
          };
          const created = yield* svc.writeSkill({
            target,
            content: "---\nname: custom-deploy\ndescription: Deploy checklist.\n---\n# V1\n",
            expectedHash: null,
            createIfMissing: true,
          });
          assert.isNotNull(created.summary.contentHash);

          // Duplicate create with expectedHash: null conflicts.
          const dupErr = yield* Effect.flip(
            svc.writeSkill({
              target,
              content: "# Duplicate\n",
              expectedHash: null,
              createIfMissing: true,
            }),
          );
          assert.strictEqual((dupErr as AgentSkillError).code, "conflict");

          // Read returns exact content and matching hash.
          const readBack = yield* svc.readSkill({ target });
          assert.strictEqual(readBack.summary.contentHash, created.summary.contentHash);
          assert.include(readBack.content, "# V1");

          // Stale hash fails with conflict.
          const staleWriteErr = yield* Effect.flip(
            svc.writeSkill({
              target,
              content: "# V2 Stale\n",
              expectedHash: "deadbeef",
              createIfMissing: false,
            }),
          );
          assert.strictEqual((staleWriteErr as AgentSkillError).code, "conflict");

          // Valid hash succeeds and advances hash.
          const updated = yield* svc.writeSkill({
            target,
            content: "---\nname: custom-deploy\ndescription: Deploy checklist v2.\n---\n# V2\n",
            expectedHash: created.summary.contentHash,
            createIfMissing: false,
          });
          assert.notStrictEqual(updated.summary.contentHash, created.summary.contentHash);

          // Stale hash on delete fails with conflict.
          const staleDeleteErr = yield* Effect.flip(
            svc.deleteSkill({
              target,
              expectedHash: created.summary.contentHash!,
            }),
          );
          assert.strictEqual((staleDeleteErr as AgentSkillError).code, "conflict");

          // External editor modifies file on disk after read: both write and delete must conflict
          // without silently overwriting or deleting the external edit.
          const skillFilePath = NodePath.join(agSkillsRoot, "custom-deploy", "SKILL.md");
          const externalContent =
            "---\nname: custom-deploy\ndescription: External edit.\n---\n# External V3\n";
          NodeFS.writeFileSync(skillFilePath, externalContent, "utf8");

          const externalWriteConflict = yield* Effect.flip(
            svc.writeSkill({
              target,
              content: "# Stale UI Save\n",
              expectedHash: updated.summary.contentHash,
              createIfMissing: false,
            }),
          );
          assert.strictEqual((externalWriteConflict as AgentSkillError).code, "conflict");
          assert.strictEqual(NodeFS.readFileSync(skillFilePath, "utf8"), externalContent);

          const externalDeleteConflict = yield* Effect.flip(
            svc.deleteSkill({
              target,
              expectedHash: updated.summary.contentHash!,
            }),
          );
          assert.strictEqual((externalDeleteConflict as AgentSkillError).code, "conflict");
          assert.strictEqual(NodeFS.readFileSync(skillFilePath, "utf8"), externalContent);

          // Reloading fresh hash lets delete succeed cleanly.
          const reloaded = yield* svc.readSkill({ target });
          const deleted = yield* svc.deleteSkill({
            target,
            expectedHash: reloaded.summary.contentHash!,
          });
          assert.strictEqual(deleted.deleted, true);
          assert.isFalse(NodeFS.existsSync(NodePath.join(agSkillsRoot, "custom-deploy")));
        }).pipe(Effect.provide(serviceLayer));
      }).pipe(Effect.provide(testRuntimeLayer)),
  );

  it.effect(
    "detects external edits during Windows EBUSY write retries (overwrite & create) and during delete quarantine without losing external edits",
    () =>
      Effect.gen(function* () {
        const fsEffect = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fsEffect.makeTempDirectoryScoped({ prefix: "t3-agent-skills-race-" });
        const fakeHome = path.join(root, "home");
        const agSkillsRoot = path.join(fakeHome, ".gemini", "config", "skills");

        writeSkillFile(
          agSkillsRoot,
          "retry-overwrite",
          "---\nname: retry-overwrite\ndescription: V1.\n---\n# V1\n",
        );
        writeSkillFile(
          agSkillsRoot,
          "delete-race",
          "---\nname: delete-race\ndescription: Delete V1.\n---\n# Delete V1\n",
        );
        writeSkillFile(
          agSkillsRoot,
          "delete-omitted-hash-race",
          "---\nname: delete-omitted-hash-race\ndescription: Delete V1.\n---\n# Omitted Hash V1\n",
        );

        let overwriteInjected = false;
        let createInjected = false;
        let deleteInjected = false;
        let deleteOmittedHashInjected = false;

        const serviceLayer = AgentSkillsService.layerWithOptions({
          builtinRoots: { antigravity: [], codex: [], claudeAgent: [] },
          renameSync: (oldPath, newPath) => {
            if (
              !overwriteInjected &&
              newPath.endsWith(NodePath.join("retry-overwrite", "SKILL.md"))
            ) {
              overwriteInjected = true;
              NodeFS.writeFileSync(
                newPath,
                "---\nname: retry-overwrite\ndescription: External edit.\n---\n# External V2\n",
                "utf8",
              );
              throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
            }
            if (!createInjected && newPath.endsWith(NodePath.join("retry-create", "SKILL.md"))) {
              createInjected = true;
              NodeFS.writeFileSync(
                newPath,
                "---\nname: retry-create\ndescription: External create.\n---\n# External Created\n",
                "utf8",
              );
              throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
            }
            if (
              !deleteInjected &&
              oldPath.endsWith("delete-race") &&
              newPath.includes(".t3-skill-delete-")
            ) {
              deleteInjected = true;
              NodeFS.writeFileSync(
                NodePath.join(oldPath, "SKILL.md"),
                "---\nname: delete-race\ndescription: External save before quarantine.\n---\n# External Keep\n",
                "utf8",
              );
            }
            if (
              !deleteOmittedHashInjected &&
              oldPath.endsWith("delete-omitted-hash-race") &&
              newPath.includes(".t3-skill-delete-")
            ) {
              deleteOmittedHashInjected = true;
              NodeFS.writeFileSync(
                NodePath.join(oldPath, "SKILL.md"),
                "---\nname: delete-omitted-hash-race\ndescription: External edit without expectedHash.\n---\n# External Keep Omitted\n",
                "utf8",
              );
            }
            NodeFS.renameSync(oldPath, newPath);
          },
        }).pipe(
          Layer.provide(
            Layer.mergeAll(
              makeHostProcessLayer({ platform: "win32", homeDirectory: fakeHome }),
              makeProjectStoreLayer([]),
              makeServerSettingsLayer(DEFAULT_SERVER_SETTINGS),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const svc = yield* AgentSkillsService.AgentSkillsService;

          // 1. Overwrite EBUSY retry conflict: external edit during retry must not be overwritten.
          const overwriteTarget = {
            scope: "global" as const,
            location: "antigravity" as const,
            skillSlug: "retry-overwrite",
          };
          const initialOverwrite = yield* svc.readSkill({ target: overwriteTarget });
          const overwriteConflict = yield* Effect.flip(
            svc.writeSkill({
              target: overwriteTarget,
              content: "# Stale UI Save\n",
              expectedHash: initialOverwrite.summary.contentHash,
              createIfMissing: false,
            }),
          );
          assert.strictEqual((overwriteConflict as AgentSkillError).code, "conflict");
          assert.strictEqual(
            NodeFS.readFileSync(NodePath.join(agSkillsRoot, "retry-overwrite", "SKILL.md"), "utf8"),
            "---\nname: retry-overwrite\ndescription: External edit.\n---\n# External V2\n",
          );
          assert.deepStrictEqual(
            NodeFS.readdirSync(NodePath.join(agSkillsRoot, "retry-overwrite")).filter((name) =>
              name.endsWith(".tmp"),
            ),
            [],
          );

          // 2. Create-if-missing EBUSY retry conflict: external creation must not be overwritten.
          const createTarget = {
            scope: "global" as const,
            location: "antigravity" as const,
            skillSlug: "retry-create",
          };
          const createConflict = yield* Effect.flip(
            svc.writeSkill({
              target: createTarget,
              content: "# UI Create\n",
              expectedHash: null,
              createIfMissing: true,
            }),
          );
          assert.strictEqual((createConflict as AgentSkillError).code, "conflict");
          assert.strictEqual(
            NodeFS.readFileSync(NodePath.join(agSkillsRoot, "retry-create", "SKILL.md"), "utf8"),
            "---\nname: retry-create\ndescription: External create.\n---\n# External Created\n",
          );
          assert.deepStrictEqual(
            NodeFS.readdirSync(NodePath.join(agSkillsRoot, "retry-create")).filter((name) =>
              name.endsWith(".tmp"),
            ),
            [],
          );

          // 3. Delete quarantine conflict: external edit before quarantine restores directory intact.
          const deleteTarget = {
            scope: "global" as const,
            location: "antigravity" as const,
            skillSlug: "delete-race",
          };
          const initialDelete = yield* svc.readSkill({ target: deleteTarget });
          const deleteConflict = yield* Effect.flip(
            svc.deleteSkill({
              target: deleteTarget,
              expectedHash: initialDelete.summary.contentHash!,
            }),
          );
          assert.strictEqual((deleteConflict as AgentSkillError).code, "conflict");
          assert.strictEqual(
            NodeFS.readFileSync(NodePath.join(agSkillsRoot, "delete-race", "SKILL.md"), "utf8"),
            "---\nname: delete-race\ndescription: External save before quarantine.\n---\n# External Keep\n",
          );
          assert.deepStrictEqual(
            NodeFS.readdirSync(agSkillsRoot).filter((name) => name.startsWith(".t3-skill-delete-")),
            [],
          );

          // 4. Delete with omitted expectedHash still compares against initial read hash and
          // atomically restores the directory if modified externally before quarantine.
          const omittedHashDeleteTarget = {
            scope: "global" as const,
            location: "antigravity" as const,
            skillSlug: "delete-omitted-hash-race",
          };
          const omittedHashConflict = yield* Effect.flip(
            svc.deleteSkill({
              target: omittedHashDeleteTarget,
            }),
          );
          assert.strictEqual((omittedHashConflict as AgentSkillError).code, "conflict");
          assert.strictEqual(
            NodeFS.readFileSync(
              NodePath.join(agSkillsRoot, "delete-omitted-hash-race", "SKILL.md"),
              "utf8",
            ),
            "---\nname: delete-omitted-hash-race\ndescription: External edit without expectedHash.\n---\n# External Keep Omitted\n",
          );
          assert.deepStrictEqual(
            NodeFS.readdirSync(agSkillsRoot).filter((name) => name.startsWith(".t3-skill-delete-")),
            [],
          );
        }).pipe(Effect.provide(serviceLayer));
      }).pipe(Effect.provide(testRuntimeLayer)),
  );

  it.effect(
    "re-checks project archivedAt inside the write/delete lock after async waits and rejects newly archived projects",
    () =>
      Effect.gen(function* () {
        const fsEffect = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const platform = yield* HostProcess.Platform;
        const root = yield* fsEffect.makeTempDirectoryScoped({
          prefix: "t3-agent-skills-archive-race-",
        });
        const fakeHome = path.join(root, "home");
        const projRoot = path.join(root, "proj-race");
        const projId = ProjectId.make("proj-race");

        writeSkillFile(
          path.join(projRoot, ".agents", "skills"),
          "guarded-skill",
          "---\nname: guarded-skill\ndescription: Original.\n---\n# Original\n",
        );

        let projectRow = makeProjectRow({
          id: "proj-race",
          title: "Race Project",
          workspaceRoot: projRoot,
        });
        let archiveOnNextSettingsRead = false;
        let archiveOnSecondProjectLookup = false;
        let projectLookupCount = 0;

        const dynamicProjectStoreLayer = Layer.succeed(
          ProjectStore.ProjectStoreV2,
          ProjectStore.ProjectStoreV2.of({
            apply: () => Effect.void,
            get: (projectId) =>
              Effect.sync(() =>
                projectId === projectRow.projectId ? Option.some(projectRow) : Option.none(),
              ),
            list: () =>
              Effect.sync(() => {
                projectLookupCount += 1;
                if (archiveOnSecondProjectLookup && projectLookupCount >= 2) {
                  projectRow = {
                    ...projectRow,
                    archivedAt: IsoDateTime.make("2026-12-15T00:00:00.000Z"),
                  };
                }
                return [projectRow];
              }),
            findActiveByWorkspaceRoot: () => Effect.succeedNone,
            getShell: () => Effect.succeedNone,
            listShells: () => Effect.succeed([]),
          }),
        );

        const baseSettingsLayer = makeServerSettingsLayer(DEFAULT_SERVER_SETTINGS);
        const racingSettingsLayer = Layer.effect(
          ServerSettingsService.ServerSettingsService,
          Effect.gen(function* () {
            const base = yield* ServerSettingsService.ServerSettingsService;
            return ServerSettingsService.ServerSettingsService.of({
              ...base,
              getSettings: Effect.gen(function* () {
                if (archiveOnNextSettingsRead) {
                  archiveOnNextSettingsRead = false;
                  projectRow = {
                    ...projectRow,
                    archivedAt: IsoDateTime.make("2026-12-15T00:00:00.000Z"),
                  };
                }
                return yield* base.getSettings;
              }),
            });
          }),
        ).pipe(Layer.provide(baseSettingsLayer));

        const serviceLayer = AgentSkillsService.layerWithOptions({
          builtinRoots: { antigravity: [], codex: [], claudeAgent: [] },
        }).pipe(
          Layer.provide(
            Layer.mergeAll(
              makeHostProcessLayer({ platform, homeDirectory: fakeHome }),
              dynamicProjectStoreLayer,
              racingSettingsLayer,
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const svc = yield* AgentSkillsService.AgentSkillsService;
          const target = {
            scope: "project" as const,
            projectId: projId,
            location: "agents" as const,
            skillSlug: "guarded-skill",
          };
          const initial = yield* svc.readSkill({ target });

          // Archive project during writeSkill's getSettings async wait: must fail with read_only.
          archiveOnNextSettingsRead = true;
          const writeErr = yield* Effect.flip(
            svc.writeSkill({
              target,
              content: "# Mutated After Archive\n",
              expectedHash: initial.summary.contentHash,
              createIfMissing: false,
            }),
          );
          assert.strictEqual((writeErr as AgentSkillError).code, "read_only");
          assert.strictEqual(
            NodeFS.readFileSync(
              NodePath.join(projRoot, ".agents", "skills", "guarded-skill", "SKILL.md"),
              "utf8",
            ),
            "---\nname: guarded-skill\ndescription: Original.\n---\n# Original\n",
          );

          // Reset to active, then archive project between initial delete check and locked commit check.
          projectRow = makeProjectRow({
            id: "proj-race",
            title: "Race Project",
            workspaceRoot: projRoot,
          });
          projectLookupCount = 0;
          archiveOnSecondProjectLookup = true;
          const deleteErr = yield* Effect.flip(
            svc.deleteSkill({
              target,
              expectedHash: initial.summary.contentHash!,
            }),
          );
          assert.strictEqual((deleteErr as AgentSkillError).code, "read_only");
          assert.isTrue(
            NodeFS.existsSync(
              NodePath.join(projRoot, ".agents", "skills", "guarded-skill", "SKILL.md"),
            ),
          );
        }).pipe(Effect.provide(serviceLayer));
      }).pipe(Effect.provide(testRuntimeLayer)),
  );
});
