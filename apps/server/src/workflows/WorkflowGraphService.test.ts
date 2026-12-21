// @effect-diagnostics nodeBuiltinImport:off -- filesystem fixtures verify symlink guards and Windows EBUSY rename retry.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { it as effectIt } from "@effect/vitest";
import {
  ProjectId,
  ThreadId,
  WORKFLOW_GRAPH_HISTORY_LIMIT,
  WORKFLOW_GRAPH_MAX_BYTES,
  WORKFLOW_GRAPH_SUMMARY_MAX_CHARS,
  WorkflowGraphError,
  type WorkflowGraphEdge,
  type WorkflowGraphErrorCode,
  type WorkflowGraphNode,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { afterEach, describe, expect } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as WorkflowGraphService from "./WorkflowGraphService.ts";

const isWorkflowGraphError = Schema.is(WorkflowGraphError);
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

function makeTempStateDir(): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-workflow-graph-test-"));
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

function projectWorkflowDir(stateDir: string, projectId: ProjectId): string {
  const digest = NodeCrypto.createHash("sha256")
    .update(String(projectId), "utf8")
    .digest("hex")
    .slice(0, 32);
  return NodePath.join(stateDir, "workflows", digest);
}

function expectWorkflowGraphErrorCode<A, E>(
  exit: Exit.Exit<A, E>,
  expectedCode: WorkflowGraphErrorCode,
): void {
  expect(Exit.isFailure(exit)).toBe(true);
  if (Exit.isFailure(exit)) {
    const error = Cause.squash(exit.cause);
    expect(isWorkflowGraphError(error)).toBe(true);
    if (isWorkflowGraphError(error)) {
      expect(error.code).toBe(expectedCode);
    }
  }
}

interface MockProjectFixture {
  readonly id: ProjectId;
  archivedAt: string | null;
  deletedAt: string | null;
}

function makeHarness(options?: {
  readonly stateDir?: string;
  readonly platform?: NodeJS.Platform;
  readonly projects?: ReadonlyArray<MockProjectFixture>;
  readonly serviceOptions?: WorkflowGraphService.WorkflowGraphServiceOptions;
  readonly onProjectGet?: (projectId: ProjectId, callCount: number) => void;
}) {
  const stateDir = options?.stateDir ?? makeTempStateDir();
  const projectMap = new Map<string, MockProjectFixture>(
    (options?.projects ?? []).map((project) => [String(project.id), project]),
  );
  let getCalls = 0;

  const projectStoreLayer = Layer.succeed(ProjectStore.ProjectStoreV2, {
    get: (projectId: ProjectId) =>
      Effect.sync(() => {
        getCalls += 1;
        options?.onProjectGet?.(projectId, getCalls);
        const entry = projectMap.get(String(projectId));
        if (!entry) return Option.none();
        return Option.some({
          projectId: entry.id,
          title: "Test Project",
          hasCustomTitle: true,
          workspaceRoot: "/tmp/test-project",
          defaultModelSelection: null,
          defaultThreadEnvMode: null,
          autoPull: false,
          faviconPath: null,
          projectIcon: null,
          scripts: [],
          trackedFolders: [],
          pinnedAt: null,
          archivedAt: entry.archivedAt,
          createdAt: "2026-12-15T00:00:00.000Z",
          updatedAt: "2026-12-15T00:00:00.000Z",
          deletedAt: entry.deletedAt,
        } as never);
      }),
  } as unknown as ProjectStore.ProjectStoreV2["Service"]);

  const configLayer = Layer.succeed(ServerConfig.ServerConfig, {
    stateDir,
  } as unknown as ServerConfig.ServerConfig["Service"]);

  const platformLayer =
    options?.platform !== undefined
      ? Layer.succeed(HostProcess.Platform, options.platform)
      : Layer.empty;

  const layer = (
    options?.serviceOptions
      ? WorkflowGraphService.layerWithOptions(options.serviceOptions)
      : WorkflowGraphService.layer
  ).pipe(Layer.provide(Layer.mergeAll(projectStoreLayer, configLayer, platformLayer)));

  return { stateDir, layer, projectMap };
}

const SAMPLE_NODES: readonly WorkflowGraphNode[] = [
  {
    id: "pm",
    label: "项目经理",
    roleKind: "coordinator",
    threadId: ThreadId.make("t-pm"),
    driverKind: "antigravity",
    model: "gemini-4-neon",
    effort: "high",
    serviceTier: null,
    freshContext: false,
    condition: null,
    position: { x: 0, y: 0 },
  },
  {
    id: "dev",
    label: "后端开发",
    roleKind: "implementer",
    threadId: ThreadId.make("t-dev"),
    driverKind: "codex",
    model: "gpt-6.2-sol",
    effort: "high",
    serviceTier: "default",
    freshContext: false,
    condition: null,
    position: { x: 240, y: 0 },
  },
  {
    id: "qa",
    label: "独立审查官",
    roleKind: "reviewer",
    threadId: ThreadId.make("t-qa"),
    driverKind: "antigravity",
    model: "gemini-4-neon",
    effort: "high",
    serviceTier: null,
    freshContext: true,
    condition: null,
    position: { x: 480, y: 0 },
  },
];

const SAMPLE_EDGES: readonly WorkflowGraphEdge[] = [
  { id: "e-pm-dev", source: "pm", target: "dev", kind: "handoff", label: "派单" },
  { id: "e-dev-qa", source: "dev", target: "qa", kind: "handoff", label: "送审" },
  { id: "e-qa-dev", source: "qa", target: "dev", kind: "review_reject", label: "打回返修" },
];

describe("WorkflowGraphService", () => {
  effectIt.effect(
    "supports project & department CRUD, list sorting, and cross-model warnings",
    () =>
      Effect.gen(function* () {
        const projectId = ProjectId.make("proj-crud");
        const harness = makeHarness({
          projects: [{ id: projectId, archivedAt: null, deletedAt: null }],
        });

        return yield* Effect.gen(function* () {
          const service = yield* WorkflowGraphService.WorkflowGraphService;

          const initial = yield* service.getGraph({ projectId, scope: "project" });
          expect(initial.exists).toBe(false);
          expect(initial.writable).toBe(true);
          expect(initial.document.version).toBe(0);
          expect(initial.document.contentHash).toBeNull();
          expect(initial.crossModelWarnings).toEqual([]);

          const savedProject = yield* service.saveGraph({
            projectId,
            scope: "project",
            name: "主流程",
            nodes: SAMPLE_NODES,
            edges: SAMPLE_EDGES,
            escalationPolicy: "hybrid",
            expectedHash: null,
          });
          expect(savedProject.document.version).toBe(1);
          expect(savedProject.document.contentHash).toBeTruthy();
          expect(savedProject.crossModelWarnings).toEqual([]);

          // Save department graph with same-family Codex -> Codex review conflict.
          const savedDept = yield* service.saveGraph({
            projectId,
            scope: "department",
            departmentId: "dept-rd",
            name: "研发部流程",
            nodes: [
              SAMPLE_NODES[1]!,
              { ...SAMPLE_NODES[2]!, driverKind: "codex", model: "gpt-6.2-astra" },
            ],
            edges: [{ id: "e1", source: "dev", target: "qa", kind: "handoff" }],
            expectedHash: null,
          });
          expect(savedDept.crossModelWarnings).toHaveLength(1);
          expect(savedDept.crossModelWarnings[0]?.code).toBe("same_family_review");
          expect(savedDept.crossModelWarnings[0]?.recommendation.driverKind).toBe("antigravity");

          const listed = yield* service.listGraphs({ projectId });
          expect(listed.writable).toBe(true);
          expect(listed.graphs).toHaveLength(2);
          expect(listed.graphs[0]?.scope).toBe("project");
          expect(listed.graphs[1]?.scope).toBe("department");
          expect(listed.graphs[1]?.departmentId).toBe("dept-rd");
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  effectIt.effect("enforces expectedHash CAS conflict on save and rollback", () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("proj-cas");
      const harness = makeHarness({
        projects: [{ id: projectId, archivedAt: null, deletedAt: null }],
      });

      return yield* Effect.gen(function* () {
        const service = yield* WorkflowGraphService.WorkflowGraphService;
        const v1 = yield* service.saveGraph({
          projectId,
          scope: "project",
          nodes: [SAMPLE_NODES[0]!],
          edges: [],
          expectedHash: null,
        });

        const staleSave = yield* Effect.exit(
          service.saveGraph({
            projectId,
            scope: "project",
            nodes: [SAMPLE_NODES[0]!, SAMPLE_NODES[1]!],
            edges: [],
            expectedHash: "wrong-hash",
          }),
        );
        expectWorkflowGraphErrorCode(staleSave, "conflict");

        const v2 = yield* service.saveGraph({
          projectId,
          scope: "project",
          nodes: [SAMPLE_NODES[0]!, SAMPLE_NODES[1]!],
          edges: [{ id: "e1", source: "pm", target: "dev", kind: "handoff" }],
          expectedHash: v1.document.contentHash,
        });
        expect(v2.document.version).toBe(2);

        const staleRollback = yield* Effect.exit(
          service.rollbackGraph({
            projectId,
            scope: "project",
            targetVersion: 1,
            expectedHash: v1.document.contentHash,
          }),
        );
        expectWorkflowGraphErrorCode(staleRollback, "conflict");
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  effectIt.effect(
    "enforces read_only for archived projects (including recheck inside scope lock) and not_found for deleted projects",
    () =>
      Effect.gen(function* () {
        const archivedId = ProjectId.make("proj-archived");
        const deletedId = ProjectId.make("proj-deleted");
        const racingId = ProjectId.make("proj-race-archive");
        const racingFixture: MockProjectFixture = {
          id: racingId,
          archivedAt: null,
          deletedAt: null,
        };
        let racingGetCalls = 0;
        const harness = makeHarness({
          projects: [
            { id: archivedId, archivedAt: "2026-12-15T01:00:00.000Z", deletedAt: null },
            { id: deletedId, archivedAt: null, deletedAt: "2026-12-15T01:00:00.000Z" },
            racingFixture,
          ],
          onProjectGet: (projectId) => {
            // Archive right before the in-lock re-verification check.
            if (projectId === racingId) {
              racingGetCalls += 1;
              if (racingGetCalls === 2) {
                racingFixture.archivedAt = "2026-12-15T02:00:00.000Z";
              }
            }
          },
        });

        return yield* Effect.gen(function* () {
          const service = yield* WorkflowGraphService.WorkflowGraphService;

          const readArchived = yield* service.getGraph({
            projectId: archivedId,
            scope: "project",
          });
          expect(readArchived.writable).toBe(false);

          const saveArchived = yield* Effect.exit(
            service.saveGraph({
              projectId: archivedId,
              scope: "project",
              nodes: [SAMPLE_NODES[0]!],
              edges: [],
              expectedHash: null,
            }),
          );
          expectWorkflowGraphErrorCode(saveArchived, "read_only");

          const readDeleted = yield* Effect.exit(
            service.getGraph({ projectId: deletedId, scope: "project" }),
          );
          expectWorkflowGraphErrorCode(readDeleted, "not_found");

          const saveRacing = yield* Effect.exit(
            service.saveGraph({
              projectId: racingId,
              scope: "project",
              nodes: [SAMPLE_NODES[0]!],
              edges: [],
              expectedHash: null,
            }),
          );
          expectWorkflowGraphErrorCode(saveRacing, "read_only");
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  effectIt.effect("retains up to 10 history versions and rolls back cleanly", () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("proj-history");
      const harness = makeHarness({
        projects: [{ id: projectId, archivedAt: null, deletedAt: null }],
      });

      return yield* Effect.gen(function* () {
        const service = yield* WorkflowGraphService.WorkflowGraphService;
        let expectedHash: string | null = null;
        for (let version = 1; version <= 12; version += 1) {
          const saved: { readonly document: { readonly contentHash: string | null } } =
            yield* service.saveGraph({
              projectId,
              scope: "project",
              name: `Version ${version}`,
              nodes: [{ ...SAMPLE_NODES[0]!, label: `PM-v${version}` }],
              edges: [],
              expectedHash,
            });
          expectedHash = saved.document.contentHash;
        }

        const latest = yield* service.getGraph({ projectId, scope: "project" });
        expect(latest.document.version).toBe(12);
        expect(latest.document.history).toHaveLength(WORKFLOW_GRAPH_HISTORY_LIMIT);
        expect(latest.document.history[0]?.version).toBe(11);
        expect(latest.document.history.at(-1)?.version).toBe(2);

        // Version 1 was evicted past the 10-version cap.
        const missingVersion = yield* Effect.exit(
          service.rollbackGraph({
            projectId,
            scope: "project",
            targetVersion: 1,
            expectedHash: latest.document.contentHash,
          }),
        );
        expectWorkflowGraphErrorCode(missingVersion, "version_not_found");

        const rolledBack = yield* service.rollbackGraph({
          projectId,
          scope: "project",
          targetVersion: 5,
          expectedHash: latest.document.contentHash,
        });
        expect(rolledBack.rolledBackFromVersion).toBe(12);
        expect(rolledBack.restoredVersion).toBe(5);
        expect(rolledBack.document.version).toBe(13);
        expect(rolledBack.document.name).toBe("Version 5");
        expect(rolledBack.document.nodes[0]?.label).toBe("PM-v5");
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  effectIt.effect("retries Windows transient EBUSY rename errors and commits atomically", () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("proj-win-ebusy");
      let renameCalls = 0;
      const harness = makeHarness({
        platform: "win32",
        projects: [{ id: projectId, archivedAt: null, deletedAt: null }],
        serviceOptions: {
          renameSync: (oldPath, newPath) => {
            renameCalls += 1;
            if (renameCalls <= 2) {
              const err = new Error("EBUSY: resource busy or locked") as NodeJS.ErrnoException;
              err.code = "EBUSY";
              throw err;
            }
            NodeFS.renameSync(oldPath, newPath);
          },
        },
      });

      return yield* Effect.gen(function* () {
        const service = yield* WorkflowGraphService.WorkflowGraphService;
        const saved = yield* service.saveGraph({
          projectId,
          scope: "project",
          nodes: SAMPLE_NODES,
          edges: SAMPLE_EDGES,
          expectedHash: null,
        });
        expect(renameCalls).toBe(3);
        expect(saved.document.version).toBe(1);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  effectIt.effect("rejects symlink path escapes and enforces 64 KiB file size cap", () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("proj-guard");
      const outsideDir = makeTempStateDir();
      const stateDir = makeTempStateDir();
      const hostPlatform = yield* HostProcess.Platform;
      const workflowsDir = NodePath.join(stateDir, "workflows");
      const linked = tryCreateDirectoryLinkSync(outsideDir, workflowsDir, hostPlatform);

      const harness = makeHarness({
        stateDir,
        projects: [{ id: projectId, archivedAt: null, deletedAt: null }],
      });

      return yield* Effect.gen(function* () {
        const service = yield* WorkflowGraphService.WorkflowGraphService;
        if (linked) {
          const escapedRead = yield* Effect.exit(service.getGraph({ projectId, scope: "project" }));
          expectWorkflowGraphErrorCode(escapedRead, "path_escape");

          const escapedSave = yield* Effect.exit(
            service.saveGraph({
              projectId,
              scope: "project",
              nodes: [SAMPLE_NODES[0]!],
              edges: [],
              expectedHash: null,
            }),
          );
          expectWorkflowGraphErrorCode(escapedSave, "path_escape");
        }

        // Remove symlink and verify 64 KiB limit and topology checks on clean stateDir.
        if (linked) {
          NodeFS.rmSync(workflowsDir, { recursive: true, force: true });
        }

        const oversizedNodes: WorkflowGraphNode[] = Array.from({ length: 120 }, (_, index) => ({
          id: `node-${index}`,
          label: `节点-${index}-${"长说明".repeat(80)}`,
          roleKind: "specialist" as const,
          freshContext: false,
          position: { x: index * 10, y: 0 },
        }));
        expect(Buffer.byteLength(JSON.stringify(oversizedNodes), "utf8")).toBeGreaterThan(
          WORKFLOW_GRAPH_MAX_BYTES,
        );
        const tooLarge = yield* Effect.exit(
          service.saveGraph({
            projectId,
            scope: "project",
            nodes: oversizedNodes,
            edges: [],
            expectedHash: null,
          }),
        );
        expectWorkflowGraphErrorCode(tooLarge, "too_large");

        const danglingEdge = yield* Effect.exit(
          service.saveGraph({
            projectId,
            scope: "project",
            nodes: [SAMPLE_NODES[0]!],
            edges: [{ id: "bad", source: "pm", target: "missing", kind: "handoff" }],
            expectedHash: null,
          }),
        );
        expectWorkflowGraphErrorCode(danglingEdge, "invalid_graph");
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  effectIt.effect(
    "builds bounded fresh-session workflow summary (<= 1,500 chars) and returns empty when unconfigured",
    () =>
      Effect.gen(function* () {
        const projectId = ProjectId.make("proj-summary");
        const harness = makeHarness({
          projects: [{ id: projectId, archivedAt: null, deletedAt: null }],
        });

        return yield* Effect.gen(function* () {
          const service = yield* WorkflowGraphService.WorkflowGraphService;

          expect(yield* service.buildFreshSessionWorkflowSummary(projectId)).toBe("");

          yield* service.saveGraph({
            projectId,
            scope: "project",
            name: "核心研发总流程",
            nodes: SAMPLE_NODES,
            edges: SAMPLE_EDGES,
            expectedHash: null,
          });

          const summary = yield* service.buildFreshSessionWorkflowSummary(projectId);
          expect(summary).toContain("[Active Project Workflow Graphs]");
          expect(summary).toContain("核心研发总流程");
          expect(summary).toContain("项目经理");
          expect(summary).toContain("独立审查官");
          expect(summary.length).toBeLessThanOrEqual(WORKFLOW_GRAPH_SUMMARY_MAX_CHARS);

          // Save many verbose nodes in a department graph to verify hard 1,500-char truncation.
          const verboseNodes: WorkflowGraphNode[] = Array.from({ length: 24 }, (_, idx) => ({
            id: `n-${idx}`,
            label: `阶段${idx}-${"详细职责描述".repeat(12)}`,
            roleKind: idx % 2 === 0 ? "implementer" : "reviewer",
            driverKind: "codex",
            model: "gpt-6.2-sol",
            effort: "high",
            serviceTier: "default",
            freshContext: false,
            position: { x: idx * 100, y: 0 },
          }));
          const verboseEdges: WorkflowGraphEdge[] = verboseNodes.slice(0, -1).map((node, idx) => ({
            id: `e-${idx}`,
            source: node.id,
            target: verboseNodes[idx + 1]!.id,
            kind: "handoff",
          }));
          yield* service.saveGraph({
            projectId,
            scope: "department",
            departmentId: "dept-verbose",
            nodes: verboseNodes,
            edges: verboseEdges,
            expectedHash: null,
          });

          const longSummary = yield* service.buildFreshSessionWorkflowSummary(projectId);
          expect(longSummary.length).toBeLessThanOrEqual(WORKFLOW_GRAPH_SUMMARY_MAX_CHARS);
          expect(longSummary.endsWith("…[truncated]")).toBe(true);
          expect(
            NodeFS.existsSync(
              NodePath.join(projectWorkflowDir(harness.stateDir, projectId), "project.json"),
            ),
          ).toBe(true);
        }).pipe(Effect.provide(harness.layer));
      }),
  );
});
