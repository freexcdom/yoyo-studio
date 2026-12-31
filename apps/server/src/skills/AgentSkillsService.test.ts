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
  ProviderDriverKind,
  ServerSettingsError,
  type AgentSkillError,
  type ServerSettings,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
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

  it.effect(
    "persists non-destructive catalog cards (including read-only builtins), auto-describes skills, imports packages, and syncs across all global engines",
    () =>
      Effect.gen(function* () {
        const fsEffect = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const platform = yield* HostProcess.Platform;
        const root = yield* fsEffect.makeTempDirectoryScoped({ prefix: "t3-agent-skills-hub-" });
        const fakeHome = path.join(root, "home");
        const projRoot = path.join(root, "proj-main");
        const builtinRoot = path.join(root, "builtin-ag");
        const catalogFilePath = path.join(root, "skills-catalog.json");

        writeSkillFile(
          builtinRoot,
          "run-workflow",
          "---\nname: run-workflow\ndescription: Orchestrate multi-step Python workflows.\n---\n# Run Workflow\n",
        );

        const projId = ProjectId.make("proj-main");
        const serviceLayer = AgentSkillsService.layerWithOptions({
          builtinRoots: { antigravity: [builtinRoot], codex: [], claudeAgent: [] },
          catalogFilePath,
          fetchImpl: (async () =>
            new Response(
              "---\nname: remote-guide\ndescription: Guide imported from GitHub.\n---\n# Remote Guide\n",
              { status: 200 },
            )) as typeof fetch,
        }).pipe(
          Layer.provide(
            Layer.mergeAll(
              testRuntimeLayer,
              makeHostProcessLayer({ platform, homeDirectory: fakeHome }),
              makeProjectStoreLayer([
                makeProjectRow({
                  id: "proj-main",
                  title: "Main Workspace",
                  workspaceRoot: projRoot,
                }),
              ]),
              makeServerSettingsLayer(DEFAULT_SERVER_SETTINGS),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const svc = yield* AgentSkillsService.AgentSkillsService;

          // 1. Annotate a read-only builtin skill via skills-catalog.json without touching builtin SKILL.md.
          const updatedBuiltin = yield* svc.updateCatalogMeta({
            target: { scope: "builtin", location: "antigravity", skillSlug: "run-workflow" },
            meta: {
              title: "Workflow Runner",
              summary: "Run scripted multi-agent pipelines.",
              category: "productivity",
              starred: true,
            },
          });
          assert.strictEqual(updatedBuiltin.catalogMeta?.title, "Workflow Runner");
          assert.strictEqual(updatedBuiltin.catalogMeta?.starred, true);
          assert.isTrue(NodeFS.existsSync(catalogFilePath));

          // 2. Import pasted skill across all 3 global engines with auto-describe.
          const pasted = yield* svc.importSkill({
            source: {
              kind: "paste",
              content:
                "# Editorial Polish\n\nRewrite drafts into natural, clear prose. Use when editing long articles.\n",
            },
            scope: "global",
            globalLocations: ["antigravity", "codex", "claudeAgent"],
            autoDescribe: true,
            locale: "en",
          });
          assert.strictEqual(pasted.slug, "editorial-polish");
          assert.strictEqual(pasted.imported.length, 3);
          assert.strictEqual(pasted.catalogMeta?.category, "writing");
          assert.isTrue(
            NodeFS.existsSync(
              NodePath.join(
                fakeHome,
                ".gemini",
                "config",
                "skills",
                "editorial-polish",
                "SKILL.md",
              ),
            ),
          );
          assert.isTrue(
            NodeFS.existsSync(
              NodePath.join(fakeHome, ".codex", "skills", "editorial-polish", "SKILL.md"),
            ),
          );
          assert.isTrue(
            NodeFS.existsSync(
              NodePath.join(fakeHome, ".claude", "skills", "editorial-polish", "SKILL.md"),
            ),
          );

          // 3. Re-importing same slug without overwrite fails cleanly with conflict.
          const conflictErr = yield* Effect.flip(
            svc.importSkill({
              source: { kind: "paste", content: "# Duplicate\n\nBody.\n" },
              skillSlug: "editorial-polish",
              scope: "global",
              globalLocations: ["antigravity"],
              overwriteExisting: false,
            }),
          );
          assert.strictEqual((conflictErr as AgentSkillError).code, "conflict");

          // 4. Import multi-file package with companion scripts into Antigravity only, then syncGlobalSkill to Codex & Claude.
          const multiFile = yield* svc.importSkill({
            source: {
              kind: "files",
              files: [
                {
                  relativePath: "qa-suite/SKILL.md",
                  contentBase64: Buffer.from(
                    "---\nname: qa-suite\ndescription: Automated QA suite.\n---\n# QA Suite\n",
                  ).toString("base64"),
                },
                {
                  relativePath: "qa-suite/scripts/run.mjs",
                  contentBase64: Buffer.from("console.log('qa');\n").toString("base64"),
                },
              ],
            },
            scope: "global",
            globalLocations: ["antigravity"],
            autoDescribe: false,
          });
          assert.strictEqual(multiFile.importedFileCount, 2);
          assert.strictEqual(multiFile.imported[0]?.companionFileCount, 1);

          const synced = yield* svc.syncGlobalSkill({
            skillSlug: "qa-suite",
            sourceLocation: "antigravity",
            targetLocations: ["codex", "claudeAgent"],
          });
          assert.strictEqual(synced.synced.length, 2);
          assert.strictEqual(synced.skippedLocations.length, 0);
          assert.isTrue(
            NodeFS.existsSync(
              NodePath.join(fakeHome, ".codex", "skills", "qa-suite", "scripts", "run.mjs"),
            ),
          );
          assert.isTrue(
            NodeFS.existsSync(
              NodePath.join(fakeHome, ".claude", "skills", "qa-suite", "scripts", "run.mjs"),
            ),
          );

          // Second sync without overwrite skips both existing targets.
          const syncedAgain = yield* svc.syncGlobalSkill({
            skillSlug: "qa-suite",
            sourceLocation: "antigravity",
            targetLocations: ["codex", "claudeAgent"],
            overwriteExisting: false,
          });
          assert.strictEqual(syncedAgain.synced.length, 0);
          assert.deepStrictEqual(syncedAgain.skippedLocations, ["codex", "claudeAgent"]);

          // 5. Auto-describe skips already-described skills and fills unorganized ones.
          const described = yield* svc.autoDescribeSkills({
            targets: [
              { scope: "builtin", location: "antigravity", skillSlug: "run-workflow" },
              { scope: "global", location: "antigravity", skillSlug: "qa-suite" },
            ],
            locale: "en",
            overwriteExisting: false,
          });
          assert.strictEqual(described.updated.length, 1);
          assert.strictEqual(described.skippedCount, 1);
          assert.strictEqual(described.updated[0]?.catalogKey, "global:qa-suite");

          // 6. GitHub raw URL import stores sourceUrl on catalog meta and saves into project scope.
          const githubImported = yield* svc.importSkill({
            source: {
              kind: "github",
              url: "https://raw.githubusercontent.com/acme/skills/main/remote-guide/SKILL.md",
            },
            scope: "project",
            projectId: projId,
            projectLocation: "agents",
            autoDescribe: true,
          });
          assert.strictEqual(githubImported.slug, "remote-guide");
          assert.strictEqual(
            githubImported.catalogMeta?.sourceUrl,
            "https://raw.githubusercontent.com/acme/skills/main/remote-guide/SKILL.md",
          );

          // 7. Synced delete removes all synced global copies and prunes orphaned catalog metadata.
          const qaRead = yield* svc.readSkill({
            target: { scope: "global", location: "antigravity", skillSlug: "qa-suite" },
          });
          const deleted = yield* svc.deleteSkill({
            target: { scope: "global", location: "antigravity", skillSlug: "qa-suite" },
            expectedHash: qaRead.summary.contentHash!,
            syncGlobalLocations: ["antigravity", "codex", "claudeAgent"],
          });
          assert.strictEqual(deleted.deleted, true);
          assert.strictEqual(deleted.deletedLocations?.length, 3);
          assert.isFalse(
            NodeFS.existsSync(NodePath.join(fakeHome, ".codex", "skills", "qa-suite")),
          );
          const persistedCatalog = JSON.parse(NodeFS.readFileSync(catalogFilePath, "utf8")) as {
            entries: Record<string, unknown>;
          };
          assert.isUndefined(persistedCatalog.entries["global:qa-suite"]);
          assert.isDefined(persistedCatalog.entries["global:run-workflow"]);
        }).pipe(Effect.provide(serviceLayer));
      }).pipe(Effect.provide(testRuntimeLayer)),
  );

  it.effect(
    "enforces per-target hash checks on synced write/delete, rejects intermediate project symlink escapes, and rolls back failed multi-engine imports/writes/deletes",
    () =>
      Effect.gen(function* () {
        const fsEffect = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const platform = yield* HostProcess.Platform;
        const root = yield* fsEffect.makeTempDirectoryScoped({ prefix: "t3-agent-skills-r1-" });
        const fakeHome = path.join(root, "home");
        const projRoot = path.join(root, "proj-boundary");
        const outsideRoot = path.join(root, "outside-target");
        const catalogFilePath = path.join(root, "skills-catalog.json");

        NodeFS.mkdirSync(fakeHome, { recursive: true });
        NodeFS.mkdirSync(projRoot, { recursive: true });
        NodeFS.mkdirSync(NodePath.join(outsideRoot, "skills", "outside-skill"), {
          recursive: true,
        });
        NodeFS.writeFileSync(
          NodePath.join(outsideRoot, "skills", "outside-skill", "SKILL.md"),
          "---\nname: outside-skill\n---\n# Outside Secret\n",
          "utf8",
        );
        // P1 #2: Project `.agents` is a symlink/junction pointing outside workspaceRoot where `skills/` already exists.
        NodeFS.symlinkSync(
          outsideRoot,
          NodePath.join(projRoot, ".agents"),
          platform === "win32" ? "junction" : "dir",
        );

        let failRenameSubstring: string | null = null;
        const serviceLayer = AgentSkillsService.layerWithOptions({
          builtinRoots: { antigravity: [], codex: [], claudeAgent: [] },
          catalogFilePath,
          renameSync: (oldPath, newPath) => {
            if (
              failRenameSubstring &&
              oldPath.includes(".t3-skill-import-") &&
              newPath.includes(failRenameSubstring)
            ) {
              const err = Object.assign(new Error("Simulated EACCES"), { code: "EACCES" });
              throw err;
            }
            NodeFS.renameSync(oldPath, newPath);
          },
          fetchImpl: (async (url: string | URL | Request) => {
            if (String(url).includes("codeload.github.com")) {
              return new Response(null, { status: 503 });
            }
            return new Response("---\nname: companion-skill\n---\n# Fallback Only\n", {
              status: 200,
            });
          }) as typeof fetch,
        }).pipe(
          Layer.provide(
            Layer.mergeAll(
              testRuntimeLayer,
              makeHostProcessLayer({ platform, homeDirectory: fakeHome }),
              makeProjectStoreLayer([
                makeProjectRow({ id: "proj-boundary", title: "Boundary", workspaceRoot: projRoot }),
                makeProjectRow({
                  id: "proj-arch",
                  title: "Archived",
                  workspaceRoot: path.join(root, "proj-arch"),
                  archivedAt: "2026-12-01T00:00:00.000Z",
                }),
              ]),
              makeServerSettingsLayer(DEFAULT_SERVER_SETTINGS),
            ),
          ),
        );

        // Create archived project skill & normal project `.claude` skill for P2 #1 & P2 #7 tests
        const archProjRoot = path.join(root, "proj-arch");
        writeSkillFile(
          path.join(archProjRoot, ".agents", "skills"),
          "arch-skill",
          "---\nname: arch-skill\n---\n# Archived\n",
        );

        yield* Effect.gen(function* () {
          const svc = yield* AgentSkillsService.AgentSkillsService;

          // P1 #2: Intermediate `.agents` symlink escape blocked for list, read, write, import, delete.
          const listed = yield* svc.listSkills({});
          assert.isFalse(listed.skills.some((s) => s.slug === "outside-skill"));

          const readEscapeErr = yield* Effect.flip(
            svc.readSkill({
              target: {
                scope: "project",
                projectId: ProjectId.make("proj-boundary"),
                location: "agents",
                skillSlug: "outside-skill",
              },
            }),
          );
          assert.strictEqual((readEscapeErr as AgentSkillError).code, "path_escape");

          const importEscapeErr = yield* Effect.flip(
            svc.importSkill({
              source: { kind: "paste", content: "# Evil\n\nEscape.\n" },
              skillSlug: "outside-skill",
              scope: "project",
              projectId: ProjectId.make("proj-boundary"),
              projectLocation: "agents",
              overwriteExisting: true,
            }),
          );
          assert.strictEqual((importEscapeErr as AgentSkillError).code, "path_escape");
          assert.include(
            NodeFS.readFileSync(
              NodePath.join(outsideRoot, "skills", "outside-skill", "SKILL.md"),
              "utf8",
            ),
            "Outside Secret",
          );

          // P1 #1: Diverged same-slug global skills must NOT be overwritten on synced write or deleted on synced delete.
          writeSkillFile(
            path.join(fakeHome, ".gemini", "config", "skills"),
            "same-slug",
            "---\nname: same-slug\n---\n# AG Original\n",
          );
          writeSkillFile(
            path.join(fakeHome, ".codex", "skills"),
            "same-slug",
            "---\nname: same-slug\n---\n# Codex Independent\n",
          );
          const agRead = yield* svc.readSkill({
            target: { scope: "global", location: "antigravity", skillSlug: "same-slug" },
          });

          const divergedWriteErr = yield* Effect.flip(
            svc.writeSkill({
              target: { scope: "global", location: "antigravity", skillSlug: "same-slug" },
              content: "---\nname: same-slug\n---\n# Overwrite Attempt\n",
              expectedHash: agRead.summary.contentHash,
              syncGlobalLocations: ["antigravity", "codex"],
            }),
          );
          assert.strictEqual((divergedWriteErr as AgentSkillError).code, "conflict");
          assert.include(
            NodeFS.readFileSync(
              NodePath.join(fakeHome, ".gemini", "config", "skills", "same-slug", "SKILL.md"),
              "utf8",
            ),
            "AG Original",
          );
          assert.include(
            NodeFS.readFileSync(
              NodePath.join(fakeHome, ".codex", "skills", "same-slug", "SKILL.md"),
              "utf8",
            ),
            "Codex Independent",
          );

          const divergedDeleteErr = yield* Effect.flip(
            svc.deleteSkill({
              target: { scope: "global", location: "antigravity", skillSlug: "same-slug" },
              expectedHash: agRead.summary.contentHash!,
              syncGlobalLocations: ["antigravity", "codex"],
            }),
          );
          assert.strictEqual((divergedDeleteErr as AgentSkillError).code, "conflict");
          // Even when both expectedHash & syncGlobalExpectedHashes are omitted, diverged siblings must still reject!
          const omittedHashWriteErr = yield* Effect.flip(
            svc.writeSkill({
              target: { scope: "global", location: "antigravity", skillSlug: "same-slug" },
              content: "---\nname: same-slug\n---\n# Omitted Hash Overwrite\n",
              syncGlobalLocations: ["antigravity", "codex"],
            }),
          );
          assert.strictEqual((omittedHashWriteErr as AgentSkillError).code, "conflict");
          const omittedHashDeleteErr = yield* Effect.flip(
            svc.deleteSkill({
              target: { scope: "global", location: "antigravity", skillSlug: "same-slug" },
              syncGlobalLocations: ["antigravity", "codex"],
            }),
          );
          assert.strictEqual((omittedHashDeleteErr as AgentSkillError).code, "conflict");
          assert.isTrue(
            NodeFS.existsSync(
              NodePath.join(fakeHome, ".gemini", "config", "skills", "same-slug", "SKILL.md"),
            ),
          );
          assert.isTrue(
            NodeFS.existsSync(NodePath.join(fakeHome, ".codex", "skills", "same-slug", "SKILL.md")),
          );

          // P1 #3: Multi-engine overwrite import rolls back ALL prior engines when the final engine throws EACCES.
          yield* svc.importSkill({
            source: { kind: "paste", content: "---\nname: tri-sync\n---\n# Version 1\n" },
            scope: "global",
            globalLocations: ["antigravity", "codex", "claudeAgent"],
            autoDescribe: false,
          });
          failRenameSubstring = NodePath.join(".codex", "skills", "tri-sync");
          const rollbackErr = yield* Effect.flip(
            svc.importSkill({
              source: { kind: "paste", content: "---\nname: tri-sync\n---\n# Version 2\n" },
              scope: "global",
              globalLocations: ["antigravity", "codex", "claudeAgent"],
              overwriteExisting: true,
              autoDescribe: false,
            }),
          );
          failRenameSubstring = null;
          assert.strictEqual((rollbackErr as AgentSkillError).code, "io_error");
          for (const filePath of [
            NodePath.join(fakeHome, ".gemini", "config", "skills", "tri-sync", "SKILL.md"),
            NodePath.join(fakeHome, ".claude", "skills", "tri-sync", "SKILL.md"),
            NodePath.join(fakeHome, ".codex", "skills", "tri-sync", "SKILL.md"),
          ]) {
            assert.include(NodeFS.readFileSync(filePath, "utf8"), "Version 1");
          }

          // P2 #1: Archived project rejects updateCatalogMeta and is skipped by autoDescribeSkills.
          const archMetaErr = yield* Effect.flip(
            svc.updateCatalogMeta({
              target: {
                scope: "project",
                projectId: ProjectId.make("proj-arch"),
                location: "agents",
                skillSlug: "arch-skill",
              },
              meta: { title: "Should Fail" },
            }),
          );
          assert.strictEqual((archMetaErr as AgentSkillError).code, "read_only");

          const archAuto = yield* svc.autoDescribeSkills({
            targets: [
              {
                scope: "project",
                projectId: ProjectId.make("proj-arch"),
                location: "agents",
                skillSlug: "arch-skill",
              },
            ],
            overwriteExisting: true,
          });
          assert.strictEqual(archAuto.updated.length, 0);
          assert.strictEqual(archAuto.skippedCount, 1);

          // P2 #2: syncGlobalSkill rejects oversized SKILL.md BEFORE creating destination folder.
          writeSkillFile(
            path.join(fakeHome, ".gemini", "config", "skills"),
            "huge-skill",
            `---\nname: huge-skill\n---\n${"x".repeat(AGENT_SKILL_MAX_BYTES + 100)}`,
          );
          const hugeSyncErr = yield* Effect.flip(
            svc.syncGlobalSkill({
              skillSlug: "huge-skill",
              sourceLocation: "antigravity",
              targetLocations: ["codex"],
            }),
          );
          assert.strictEqual((hugeSyncErr as AgentSkillError).code, "too_large");
          assert.isFalse(
            NodeFS.existsSync(NodePath.join(fakeHome, ".codex", "skills", "huge-skill")),
          );

          // P2 #4: GitHub raw fallback refuses to overwrite an existing skill with companion files.
          yield* svc.importSkill({
            source: {
              kind: "files",
              files: [
                {
                  relativePath: "companion-skill/SKILL.md",
                  contentBase64: Buffer.from("---\nname: companion-skill\n---\n# V1\n").toString(
                    "base64",
                  ),
                },
                {
                  relativePath: "companion-skill/scripts/tool.mjs",
                  contentBase64: Buffer.from("export const keep = true;\n").toString("base64"),
                },
              ],
            },
            scope: "global",
            globalLocations: ["antigravity"],
            autoDescribe: false,
          });
          const partialOverwriteErr = yield* Effect.flip(
            svc.importSkill({
              source: {
                kind: "github",
                url: "https://github.com/acme/skills/blob/main/skills/companion-skill/SKILL.md",
              },
              scope: "global",
              globalLocations: ["antigravity"],
              overwriteExisting: true,
            }),
          );
          assert.strictEqual((partialOverwriteErr as AgentSkillError).code, "network_error");
          assert.isTrue(
            NodeFS.existsSync(
              NodePath.join(
                fakeHome,
                ".gemini",
                "config",
                "skills",
                "companion-skill",
                "scripts",
                "tool.mjs",
              ),
            ),
          );

          // P2 #6: Non-destructive autoDescribe preserves manual title/category/tags; field-level merge preserves saved fields.
          const manualCard = yield* svc.updateCatalogMeta({
            target: { scope: "global", location: "antigravity", skillSlug: "tri-sync" },
            meta: {
              title: "My Custom Name",
              category: "ops",
              tags: ["deploy"],
            },
          });
          const filled = yield* svc.autoDescribeSkills({
            targets: [{ scope: "global", location: "antigravity", skillSlug: "tri-sync" }],
            overwriteExisting: false,
          });
          assert.strictEqual(filled.updated[0]?.catalogMeta.title, "My Custom Name");
          assert.strictEqual(filled.updated[0]?.catalogMeta.category, "ops");
          assert.deepStrictEqual(filled.updated[0]?.catalogMeta.tags, ["deploy"]);
          assert.isDefined(filled.updated[0]?.catalogMeta.summary);
          assert.strictEqual(filled.updated[0]?.catalogMeta.autoGenerated, false);

          const mergedStar = yield* svc.updateCatalogMeta({
            target: { scope: "global", location: "antigravity", skillSlug: "tri-sync" },
            meta: { starred: true },
            merge: true,
          });
          assert.strictEqual(mergedStar.catalogMeta?.title, "My Custom Name");
          assert.strictEqual(mergedStar.catalogMeta?.starred, true);

          // Stale expectedUpdatedAt is rejected with conflict.
          const staleCardErr = yield* Effect.flip(
            svc.updateCatalogMeta({
              target: { scope: "global", location: "antigravity", skillSlug: "tri-sync" },
              meta: { title: "Stale Overwrite" },
              expectedUpdatedAt: manualCard.catalogMeta?.updatedAt ?? null,
            }),
          );
          assert.strictEqual((staleCardErr as AgentSkillError).code, "conflict");

          // P2 #5: One malformed entry preserves sibling cards; corrupted JSON refuses overwrite.
          const rawCatalog = JSON.parse(NodeFS.readFileSync(catalogFilePath, "utf8")) as {
            version: number;
            entries: Record<string, unknown>;
          };
          rawCatalog.entries["global:bad-entry"] = { title: "Broken", tags: "not-an-array" };
          NodeFS.writeFileSync(catalogFilePath, JSON.stringify(rawCatalog), "utf8");
          const listedAfterBadEntry = yield* svc.listSkills({});
          const triSkill = listedAfterBadEntry.skills.find((s) => s.slug === "tri-sync");
          assert.strictEqual(triSkill?.catalogMeta?.title, "My Custom Name");

          const corruptJson = "{ broken json";
          NodeFS.writeFileSync(catalogFilePath, corruptJson, "utf8");
          const corruptWriteErr = yield* Effect.flip(
            svc.updateCatalogMeta({
              target: { scope: "global", location: "antigravity", skillSlug: "tri-sync" },
              meta: { starred: false },
              merge: true,
            }),
          );
          assert.strictEqual((corruptWriteErr as AgentSkillError).code, "io_error");
          assert.strictEqual(NodeFS.readFileSync(catalogFilePath, "utf8"), corruptJson);

          // P2 #7: Deleting one project location preserves the shared catalog card while another location exists.
          const healthyCatalogFile = path.join(root, "skills-catalog-p27.json");
          const dualProjRoot = path.join(root, "proj-dual");
          writeSkillFile(
            path.join(dualProjRoot, ".agents", "skills"),
            "shared-proj",
            "---\nname: shared-proj\n---\n# Agents Copy\n",
          );
          writeSkillFile(
            path.join(dualProjRoot, ".claude", "skills"),
            "shared-proj",
            "---\nname: shared-proj\n---\n# Claude Copy\n",
          );
          const dualLayer = AgentSkillsService.layerWithOptions({
            builtinRoots: { antigravity: [], codex: [], claudeAgent: [] },
            catalogFilePath: healthyCatalogFile,
          }).pipe(
            Layer.provide(
              Layer.mergeAll(
                testRuntimeLayer,
                makeHostProcessLayer({ platform, homeDirectory: fakeHome }),
                makeProjectStoreLayer([
                  makeProjectRow({ id: "proj-dual", title: "Dual", workspaceRoot: dualProjRoot }),
                ]),
                makeServerSettingsLayer(DEFAULT_SERVER_SETTINGS),
              ),
            ),
          );
          yield* Effect.gen(function* () {
            const dualSvc = yield* AgentSkillsService.AgentSkillsService;
            const dualProjId = ProjectId.make("proj-dual");
            yield* dualSvc.updateCatalogMeta({
              target: {
                scope: "project",
                projectId: dualProjId,
                location: "agents",
                skillSlug: "shared-proj",
              },
              meta: { title: "Shared Project Card", category: "coding" },
            });
            yield* dualSvc.deleteSkill({
              target: {
                scope: "project",
                projectId: dualProjId,
                location: "agents",
                skillSlug: "shared-proj",
              },
            });
            const claudeRead = yield* dualSvc.readSkill({
              target: {
                scope: "project",
                projectId: dualProjId,
                location: "claudeAgent",
                skillSlug: "shared-proj",
              },
            });
            assert.strictEqual(claudeRead.summary.catalogMeta?.title, "Shared Project Card");

            // P2 #6: Importing a same-slug skill into a new engine with overwriteExisting:false preserves existing manual card.
            yield* dualSvc.importSkill({
              source: { kind: "paste", content: "---\nname: keep-card\n---\n# Initial\n" },
              scope: "global",
              globalLocations: ["antigravity"],
              autoDescribe: false,
            });
            yield* dualSvc.updateCatalogMeta({
              target: { scope: "global", location: "antigravity", skillSlug: "keep-card" },
              meta: {
                title: "Handcrafted Title",
                summary: "Handcrafted summary.",
                whenToUse: "When doing custom reviews.",
                category: "ops",
                tags: ["manual"],
              },
            });
            const importedSecondEngine = yield* dualSvc.importSkill({
              source: {
                kind: "paste",
                content: "---\nname: keep-card\ndescription: Auto generated noise.\n---\n# Noise\n",
              },
              scope: "global",
              globalLocations: ["codex"],
              overwriteExisting: false,
              autoDescribe: true,
            });
            assert.strictEqual(importedSecondEngine.catalogMeta?.title, "Handcrafted Title");
            assert.strictEqual(importedSecondEngine.catalogMeta?.summary, "Handcrafted summary.");
            assert.strictEqual(
              importedSecondEngine.catalogMeta?.whenToUse,
              "When doing custom reviews.",
            );
            assert.strictEqual(importedSecondEngine.catalogMeta?.category, "ops");
            assert.deepStrictEqual(importedSecondEngine.catalogMeta?.tags, ["manual"]);
          }).pipe(Effect.provide(dualLayer));
        }).pipe(Effect.provide(serviceLayer));
      }).pipe(Effect.provide(testRuntimeLayer)),
  );

  it.effect(
    "supports 3-state standby import, catalog token accounting, and on-demand standby expansion with strict disable guards",
    () =>
      Effect.gen(function* () {
        const fsEffect = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const platform = yield* HostProcess.Platform;
        const tmpRoot = yield* fsEffect.makeTempDirectoryScoped({ prefix: "t3-agent-skills-s2-" });
        const userHome = path.join(tmpRoot, "home");
        const projectRoot = path.join(tmpRoot, "workspace");
        NodeFS.mkdirSync(userHome, { recursive: true });
        NodeFS.mkdirSync(projectRoot, { recursive: true });

        const projectId = ProjectId.make("proj-standby");
        let currentSettings: ServerSettings = {
          ...DEFAULT_SERVER_SETTINGS,
          disabledGlobalSkillNames: ["blocked-skill"],
          standbyGlobalSkillNames: ["standby-writer"],
          autoSkillsByProject: {},
        };

        const agSkillsDir = path.join(userHome, ".gemini", "config", "skills");
        writeSkillFile(
          agSkillsDir,
          "standby-writer",
          "---\nname: standby-writer\ndescription: Polish prose\n---\n\n# Standby Writer\nWrite vividly.\n",
        );
        writeSkillFile(
          agSkillsDir,
          "auto-coder",
          "---\nname: auto-coder\ndescription: Always active coder\n---\n\n# Auto Coder\nAlways on.\n",
        );
        writeSkillFile(
          agSkillsDir,
          "blocked-skill",
          "---\nname: blocked-skill\ndescription: Disabled skill\n---\n\n# Blocked\nMust never expand.\n",
        );

        const settingsLayer = Layer.succeed(ServerSettingsService.ServerSettingsService, {
          getSettings: Effect.sync(() => currentSettings),
          updateSettings: (patch: Partial<ServerSettings>) =>
            Effect.sync(() => {
              currentSettings = {
                ...currentSettings,
                ...(patch.disabledGlobalSkillNames !== undefined
                  ? { disabledGlobalSkillNames: patch.disabledGlobalSkillNames }
                  : {}),
                ...(patch.standbyGlobalSkillNames !== undefined
                  ? { standbyGlobalSkillNames: patch.standbyGlobalSkillNames }
                  : {}),
                ...(patch.disabledSkillsByProject !== undefined
                  ? { disabledSkillsByProject: patch.disabledSkillsByProject }
                  : {}),
                ...(patch.standbySkillsByProject !== undefined
                  ? { standbySkillsByProject: patch.standbySkillsByProject }
                  : {}),
                ...(patch.autoSkillsByProject !== undefined
                  ? { autoSkillsByProject: patch.autoSkillsByProject }
                  : {}),
              };
              return currentSettings;
            }),
        } as unknown as ServerSettingsService.ServerSettingsService["Service"]);

        const serviceLayer = AgentSkillsService.layerWithOptions({
          builtinRoots: { antigravity: [], codex: [], claudeAgent: [] },
        }).pipe(
          Layer.provide(
            Layer.mergeAll(
              testRuntimeLayer,
              makeHostProcessLayer({ platform, homeDirectory: userHome }),
              makeProjectStoreLayer([
                makeProjectRow({
                  id: "proj-standby",
                  title: "Standby Workspace",
                  workspaceRoot: projectRoot,
                }),
              ]),
              settingsLayer,
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const svc = yield* AgentSkillsService.AgentSkillsService;

          const listed = yield* svc.listSkills({});
          assert.strictEqual(listed.standbyCount, 1);
          const standbyItem = listed.skills.find((s) => s.slug === "standby-writer");
          const autoItem = listed.skills.find((s) => s.slug === "auto-coder");
          const blockedItem = listed.skills.find((s) => s.slug === "blocked-skill");
          assert.strictEqual(standbyItem?.globalMode, "standby");
          assert.strictEqual(standbyItem?.enabled, false);
          assert.strictEqual(autoItem?.globalMode, "auto");
          assert.strictEqual(autoItem?.enabled, true);
          assert.strictEqual(blockedItem?.globalMode, "disabled");
          assert.strictEqual(blockedItem?.enabled, false);
          // Only auto-coder counts toward enabledCatalogTokens (standby costs 0).
          assert.strictEqual(listed.enabledCatalogTokens, autoItem?.estimatedCatalogTokens);

          // Import a new skill directly into standby (0-token default).
          const imported = yield* svc.importSkill({
            source: {
              kind: "paste",
              content:
                "---\nname: quick-note\ndescription: Summarize meeting notes\n---\n\n# Quick Note\nSummarize concisely.\n",
            },
            scope: "global",
            globalLocations: ["antigravity"],
            initialMode: "standby",
          });
          assert.strictEqual(imported.imported[0]?.globalMode, "standby");
          assert.strictEqual(imported.imported[0]?.enabled, false);
          assert.ok(currentSettings.standbyGlobalSkillNames.includes("quick-note"));

          // On-demand expansion expands standby skills, ignores auto skills, refuses disabled skills,
          // and skips mentions inside inline code.
          const expanded = yield* svc.buildOnDemandStandbySkillContext({
            text: "请用 $standby-writer 和 $auto-coder，不要用 `$quick-note`，也别触发 $blocked-skill",
            projectId,
          });
          assert.ok(expanded.includes("<on_demand_skills>"));
          assert.ok(expanded.includes('slug="standby-writer"'));
          assert.ok(expanded.includes("Write vividly."));
          assert.ok(!expanded.includes('slug="auto-coder"'));
          assert.ok(!expanded.includes('slug="quick-note"'));
          assert.ok(!expanded.includes('slug="blocked-skill"'));

          // Thread override `true` (already loaded natively for thread) or `false` skips one-turn injection.
          const skippedWithOverride = yield* svc.buildOnDemandStandbySkillContext({
            text: "Use $standby-writer now",
            projectId,
            toolOverrides: { skills: { "standby-writer": true } },
          });
          assert.strictEqual(skippedWithOverride, "");

          // Promoting standby-writer to auto in projectId also skips standby injection (already auto-loaded).
          currentSettings = {
            ...currentSettings,
            autoSkillsByProject: { [projectId]: ["standby-writer"] },
          };
          const skippedWhenAuto = yield* svc.buildOnDemandStandbySkillContext({
            text: "Use $standby-writer now",
            projectId,
          });
          assert.strictEqual(skippedWhenAuto, "");
        }).pipe(Effect.provide(serviceLayer));
      }).pipe(Effect.provide(testRuntimeLayer)),
  );

  it.effect(
    "enforces strict project-over-global YAML name precedence, cross-engine pin fallback, atomic concurrent standby imports, rollback on policy failure, and zero full-library reads on unmatched $env:PATH",
    () =>
      Effect.gen(function* () {
        const fsEffect = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const platform = yield* HostProcess.Platform;
        const tmpRoot = yield* fsEffect.makeTempDirectoryScoped({ prefix: "t3-agent-skills-r1-" });
        const userHome = path.join(tmpRoot, "home");
        const projectRoot = path.join(tmpRoot, "workspace");
        NodeFS.mkdirSync(userHome, { recursive: true });
        NodeFS.mkdirSync(projectRoot, { recursive: true });

        const projectId = ProjectId.make("proj-precedence");
        const projectAgentsDir = path.join(projectRoot, ".agents", "skills");
        const agSkillsDir = path.join(userHome, ".gemini", "config", "skills");
        const codexSkillsDir = path.join(userHome, ".codex", "skills");

        // P2-1: project skill in folder `local-writer` with YAML `name: writer` must beat global folder `writer`.
        writeSkillFile(
          projectAgentsDir,
          "local-writer",
          "---\nname: writer\ndescription: Project writer\n---\n\nPROJECT_WRITER_BODY\n",
        );
        writeSkillFile(
          agSkillsDir,
          "writer",
          "---\nname: writer\ndescription: Global writer\n---\n\nGLOBAL_WRITER_BODY\n",
        );

        // P2-4: standby skill installed ONLY in Antigravity vs installed in Codex.
        writeSkillFile(
          agSkillsDir,
          "ag-only-standby",
          "---\nname: ag-only-standby\ndescription: Antigravity only\n---\n\nAG_ONLY_BODY\n",
        );
        writeSkillFile(
          codexSkillsDir,
          "codex-standby",
          "---\nname: codex-standby\ndescription: Codex native\n---\n\nCODEX_NATIVE_BODY\n",
        );

        // P2-8: 30 unrelated non-standby skills on disk must NOT be full-read when `$env:PATH` is sent.
        for (let i = 0; i < 30; i += 1) {
          writeSkillFile(
            agSkillsDir,
            `bulk-skill-${i}`,
            `---\nname: bulk-skill-${i}\ndescription: Unrelated ${i}\n---\n\nUNRELATED_BODY_${i}\n`,
          );
        }

        const realSettingsLayer = ServerSettingsService.layerTest({
          standbyGlobalSkillNames: ["writer", "ag-only-standby", "codex-standby"],
        });

        const accessedFiles: Array<{
          readonly kind: "header" | "body";
          readonly skillFile: string;
        }> = [];
        const serviceLayer = AgentSkillsService.layerWithOptions({
          builtinRoots: { antigravity: [], codex: [], claudeAgent: [] },
          onStandbySkillFileAccess: (event) => {
            accessedFiles.push(event);
          },
        }).pipe(
          Layer.provideMerge(realSettingsLayer),
          Layer.provide(
            Layer.mergeAll(
              testRuntimeLayer,
              makeHostProcessLayer({ platform, homeDirectory: userHome }),
              makeProjectStoreLayer([
                makeProjectRow({
                  id: "proj-precedence",
                  title: "Precedence Workspace",
                  workspaceRoot: projectRoot,
                }),
              ]),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const svc = yield* AgentSkillsService.AgentSkillsService;
          const settingsSvc = yield* ServerSettingsService.ServerSettingsService;

          // P2-1: project YAML name `writer` beats global slug `writer`.
          const expandedWriter = yield* svc.buildOnDemandStandbySkillContext({
            text: "Use $writer please",
            projectId,
            providerDriver: ProviderDriverKind.make("codex"),
          });
          assert.ok(expandedWriter.includes("PROJECT_WRITER_BODY"));
          assert.ok(!expandedWriter.includes("GLOBAL_WRITER_BODY"));

          // P2-4: thread-pinned skill missing from Codex's folder still expands on demand for Codex,
          // whereas a thread-pinned skill installed in Codex skips redundant expansion.
          const fallbackForMissingEngine = yield* svc.buildOnDemandStandbySkillContext({
            text: "Use $ag-only-standby now",
            projectId,
            toolOverrides: { skills: { "ag-only-standby": true } },
            providerDriver: ProviderDriverKind.make("codex"),
          });
          assert.ok(fallbackForMissingEngine.includes("AG_ONLY_BODY"));

          const skippedWhenNativeOnCodex = yield* svc.buildOnDemandStandbySkillContext({
            text: "Use $codex-standby now",
            projectId,
            toolOverrides: { skills: { "codex-standby": true } },
            providerDriver: ProviderDriverKind.make("codex"),
          });
          assert.strictEqual(skippedWhenNativeOnCodex, "");

          // P2-8: common PowerShell `$env:PATH` does not read any of the 30 unrelated skills or any body.
          accessedFiles.length = 0;
          const unmatched = yield* svc.buildOnDemandStandbySkillContext({
            text: "Check $env:PATH and $HOME in PowerShell",
            projectId,
            providerDriver: ProviderDriverKind.make("codex"),
          });
          assert.strictEqual(unmatched, "");
          const unrelatedReads = accessedFiles.filter((event) =>
            event.skillFile.includes("bulk-skill-"),
          );
          const bodyReads = accessedFiles.filter((event) => event.kind === "body");
          assert.strictEqual(unrelatedReads.length, 0);
          assert.strictEqual(bodyReads.length, 0);

          // P2-6a: two concurrent standby imports against ServerSettings preserve BOTH entries.
          yield* Effect.all(
            [
              svc.importSkill({
                source: {
                  kind: "paste",
                  content: "---\nname: concurrent-a\ndescription: Skill A\n---\nBody A\n",
                },
                scope: "global",
                globalLocations: ["antigravity"],
                initialMode: "standby",
              }),
              svc.importSkill({
                source: {
                  kind: "paste",
                  content: "---\nname: concurrent-b\ndescription: Skill B\n---\nBody B\n",
                },
                scope: "global",
                globalLocations: ["antigravity"],
                initialMode: "standby",
              }),
            ],
            { concurrency: "unbounded" },
          );
          const afterConcurrent = yield* settingsSvc.getSettings;
          assert.ok(afterConcurrent.standbyGlobalSkillNames.includes("concurrent-a"));
          assert.ok(afterConcurrent.standbyGlobalSkillNames.includes("concurrent-b"));
        }).pipe(Effect.provide(serviceLayer));

        // P2-6b: settings persistence failure fails importSkill and rolls back newly created files.
        const failingSettingsLayer = Layer.succeed(ServerSettingsService.ServerSettingsService, {
          getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
          updateSettings: () =>
            Effect.fail(
              new ServerSettingsError({
                settingsPath: "settings.json",
                operation: "write-file",
                cause: new Error("disk full"),
              }),
            ),
        } as unknown as ServerSettingsService.ServerSettingsService["Service"]);

        const failingServiceLayer = AgentSkillsService.layerWithOptions({
          builtinRoots: { antigravity: [], codex: [], claudeAgent: [] },
        }).pipe(
          Layer.provide(
            Layer.mergeAll(
              testRuntimeLayer,
              makeHostProcessLayer({ platform, homeDirectory: userHome }),
              makeProjectStoreLayer([]),
              failingSettingsLayer,
            ),
          ),
        );

        const failedExit = yield* Effect.gen(function* () {
          const svc = yield* AgentSkillsService.AgentSkillsService;
          return yield* Effect.result(
            svc.importSkill({
              source: {
                kind: "paste",
                content: "---\nname: rollback-me\ndescription: Should rollback\n---\nBody\n",
              },
              scope: "global",
              globalLocations: ["antigravity"],
              initialMode: "standby",
            }),
          );
        }).pipe(Effect.provide(failingServiceLayer));

        assert.strictEqual(failedExit._tag, "Failure");
        assert.strictEqual(NodeFS.existsSync(path.join(agSkillsDir, "rollback-me")), false);

        // P1 R2 regression: a delayed failing policy rollback on importer A must hold the target
        // lock until rollback completes so concurrent importer B for the same slug cannot be deleted.
        const aEnteredPolicy = yield* Deferred.make<void>();
        const releaseAPolicy = yield* Deferred.make<void>();
        let policyCalls = 0;
        let raceSettings: ServerSettings = DEFAULT_SERVER_SETTINGS;
        const racingSettingsLayer = Layer.succeed(ServerSettingsService.ServerSettingsService, {
          getSettings: Effect.sync(() => raceSettings),
          updateSettings: (patch: Partial<ServerSettings>) =>
            Effect.gen(function* () {
              policyCalls += 1;
              if (policyCalls === 1) {
                yield* Deferred.succeed(aEnteredPolicy, undefined);
                yield* Deferred.await(releaseAPolicy);
                return yield* new ServerSettingsError({
                  settingsPath: "settings.json",
                  operation: "write-file",
                  cause: new Error("simulated transient failure for importer A"),
                });
              }
              raceSettings = {
                ...raceSettings,
                ...(patch.standbyGlobalSkillNames !== undefined
                  ? { standbyGlobalSkillNames: patch.standbyGlobalSkillNames }
                  : {}),
              };
              return raceSettings;
            }),
        } as unknown as ServerSettingsService.ServerSettingsService["Service"]);

        const racingServiceLayer = AgentSkillsService.layerWithOptions({
          builtinRoots: { antigravity: [], codex: [], claudeAgent: [] },
        }).pipe(
          Layer.provide(
            Layer.mergeAll(
              testRuntimeLayer,
              makeHostProcessLayer({ platform, homeDirectory: userHome }),
              makeProjectStoreLayer([]),
              racingSettingsLayer,
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const svc = yield* AgentSkillsService.AgentSkillsService;
          const fiberA = yield* Effect.forkChild(
            Effect.result(
              svc.importSkill({
                source: {
                  kind: "paste",
                  content: "---\nname: same-slug-race\ndescription: A\n---\nBODY_FROM_A\n",
                },
                scope: "global",
                globalLocations: ["antigravity"],
                initialMode: "standby",
              }),
            ),
          );
          yield* Deferred.await(aEnteredPolicy);

          // Start importer B for the same slug while A is blocked in policy write.
          const fiberB = yield* Effect.forkChild(
            Effect.result(
              svc.importSkill({
                source: {
                  kind: "paste",
                  content: "---\nname: same-slug-race\ndescription: B\n---\nBODY_FROM_B\n",
                },
                scope: "global",
                globalLocations: ["antigravity"],
                overwriteExisting: true,
                initialMode: "standby",
              }),
            ),
          );

          yield* Deferred.succeed(releaseAPolicy, undefined);
          const [resA, resB] = yield* Effect.all([Fiber.join(fiberA), Fiber.join(fiberB)]);
          assert.strictEqual(resA._tag, "Failure");
          assert.strictEqual(resB._tag, "Success");

          const finalSkillFile = path.join(agSkillsDir, "same-slug-race", "SKILL.md");
          assert.strictEqual(NodeFS.existsSync(finalSkillFile), true);
          assert.ok(NodeFS.readFileSync(finalSkillFile, "utf8").includes("BODY_FROM_B"));
        }).pipe(Effect.provide(racingServiceLayer));
      }).pipe(Effect.provide(testRuntimeLayer)),
  );
});
