// @effect-diagnostics nodeBuiltinImport:off -- temp directory fixture for real WorkflowGraphService and RoleProfileService integration tests.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AuthSessionId,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ModelSelection,
  type OrchestrationV2ThreadShell,
  type Project as ProjectRecord,
  type ServerProvider,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { afterEach, describe } from "vite-plus/test";

import * as ServerConfig from "../../../config.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunch from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as DocumentText from "../../../provider/DocumentText.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as RoleProfileService from "../../../roles/RoleProfileService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as WorkflowGraphService from "../../../workflows/WorkflowGraphService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as WorkflowGraphHandlers from "./handlers.ts";
import { WorkflowGraphToolkit } from "./tools.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort temp cleanup.
    }
  }
});

function makeTempStateDir(): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-mcp-workflow-graph-test-"));
  tempDirs.push(dir);
  return dir;
}

function makeProviders(options?: {
  readonly includeCodex?: boolean;
  readonly includeAntigravity?: boolean;
}): ReadonlyArray<ServerProvider> {
  const list: ServerProvider[] = [];
  if (options?.includeCodex !== false) {
    list.push({
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      status: "ready",
      version: null,
      auth: { status: "authenticated" },
      checkedAt: "2026-12-15T00:00:00.000Z",
      slashCommands: [],
      skills: [],
      models: [
        {
          slug: "gpt-6.2-sol",
          name: "GPT-6.2-Sol",
          isCustom: false,
          capabilities: {
            optionDescriptors: [
              {
                id: "reasoningEffort",
                label: "Reasoning",
                type: "select",
                role: "reasoning",
                currentValue: "high",
                options: [
                  { id: "high", label: "High" },
                  { id: "xhigh", label: "XHigh" },
                  { id: "max", label: "Max" },
                ],
              },
              {
                id: "serviceTier",
                label: "Service Tier",
                type: "select",
                currentValue: "default",
                options: [
                  { id: "default", label: "Standard" },
                  { id: "priority", label: "Priority" },
                ],
              },
            ],
          },
        },
      ],
    } as unknown as ServerProvider);
  }
  if (options?.includeAntigravity !== false) {
    list.push({
      instanceId: ProviderInstanceId.make("antigravity"),
      driver: ProviderDriverKind.make("antigravity"),
      enabled: true,
      installed: true,
      status: "ready",
      version: null,
      auth: { status: "authenticated" },
      checkedAt: "2026-12-15T00:00:00.000Z",
      slashCommands: [],
      skills: [],
      models: [
        {
          slug: "gemini-4-neon",
          name: "Gemini 4 Neon",
          isCustom: false,
          capabilities: {
            optionDescriptors: [
              {
                id: "thought_level",
                label: "Thought",
                type: "select",
                role: "reasoning",
                currentValue: "high",
                options: [{ id: "high", label: "High" }],
              },
            ],
          },
        },
      ],
    } as unknown as ServerProvider);
  }
  return list;
}

function makeShell(input: {
  readonly id: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly modelSelection: ModelSelection;
  readonly archivedAt?: DateTime.Utc | null;
}): OrchestrationV2ThreadShell {
  return {
    id: input.id,
    projectId: input.projectId,
    title: input.title,
    modelSelection: input.modelSelection,
    providerInstanceId: input.modelSelection.instanceId,
    runtimeMode: "full-access",
    interactionMode: "default",
    archivedAt: input.archivedAt ?? null,
    deletedAt: null,
    settledAt: null,
    settledOverride: null,
    snoozedUntil: null,
    lineage: {
      relationshipToParent: "none",
      parentThreadId: null,
      rootThreadId: input.id,
      depth: 0,
    },
    createdAt: DateTime.makeUnsafe("2026-12-15T00:00:00.000Z"),
    updatedAt: DateTime.makeUnsafe("2026-12-15T00:00:00.000Z"),
  } as unknown as OrchestrationV2ThreadShell;
}

function makeToolkitHarness(options?: {
  readonly readOnlyClient?: boolean;
  readonly providers?: ReadonlyArray<ServerProvider>;
  readonly callerModelSelection?: ModelSelection;
}) {
  const stateDir = makeTempStateDir();
  const activeProjectId = ProjectId.make("proj-active");
  const archivedProjectId = ProjectId.make("proj-archived");

  const pmThreadId = ThreadId.make("t-pm-caller");
  const codexDevThreadId = ThreadId.make("t-codex-dev");
  const neonDevThreadId = ThreadId.make("t-neon-dev");
  const archivedThreadId = ThreadId.make("t-archived");
  const archivedProjectActiveThreadId = ThreadId.make("t-archived-proj-active");

  const threadMap = new Map<string, OrchestrationV2ThreadShell>([
    [
      pmThreadId,
      makeShell({
        id: pmThreadId,
        projectId: activeProjectId,
        title: "项目经理",
        modelSelection: options?.callerModelSelection ?? {
          instanceId: ProviderInstanceId.make("antigravity"),
          model: "gemini-4-neon",
        },
      }),
    ],
    [
      codexDevThreadId,
      makeShell({
        id: codexDevThreadId,
        projectId: activeProjectId,
        title: "后端工程师",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-6.2-sol",
        },
      }),
    ],
    [
      neonDevThreadId,
      makeShell({
        id: neonDevThreadId,
        projectId: activeProjectId,
        title: "前端工程师",
        modelSelection: options?.callerModelSelection ?? {
          instanceId: ProviderInstanceId.make("antigravity"),
          model: "gemini-4-neon",
        },
      }),
    ],
    [
      archivedThreadId,
      makeShell({
        id: archivedThreadId,
        projectId: activeProjectId,
        title: "归档角色",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-6.2-sol",
        },
        archivedAt: DateTime.makeUnsafe("2026-12-15T01:00:00.000Z"),
      }),
    ],
    [
      archivedProjectActiveThreadId,
      makeShell({
        id: archivedProjectActiveThreadId,
        projectId: archivedProjectId,
        title: "归档项目下的活跃线程",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-6.2-sol",
        },
        archivedAt: null,
      }),
    ],
  ]);

  const projectsMap = new Map<string, ProjectRecord>([
    [
      activeProjectId,
      {
        id: activeProjectId,
        title: "Active Project",
        workspaceRoot: stateDir,
        archivedAt: null,
        deletedAt: null,
        scripts: [],
        trackedFolders: [],
      } as unknown as ProjectRecord,
    ],
    [
      archivedProjectId,
      {
        id: archivedProjectId,
        title: "Archived Project",
        workspaceRoot: stateDir,
        archivedAt: "2026-12-15T01:00:00.000Z",
        deletedAt: null,
        scripts: [],
        trackedFolders: [],
      } as unknown as ProjectRecord,
    ],
  ]);

  const providers = options?.providers ?? makeProviders();
  const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];

  const projectStoreLayer = Layer.succeed(ProjectStore.ProjectStoreV2, {
    get: (projectId: ProjectId) =>
      Effect.sync(() => {
        const record = projectsMap.get(String(projectId));
        if (!record) return Option.none();
        return Option.some({
          projectId: record.id,
          title: record.title,
          hasCustomTitle: true,
          workspaceRoot: record.workspaceRoot,
          defaultModelSelection: null,
          defaultThreadEnvMode: null,
          autoPull: false,
          faviconPath: null,
          projectIcon: null,
          scripts: [],
          trackedFolders: [],
          pinnedAt: null,
          archivedAt: record.archivedAt,
          createdAt: "2026-12-15T00:00:00.000Z",
          updatedAt: "2026-12-15T00:00:00.000Z",
          deletedAt: null,
        } as never);
      }),
  } as unknown as ProjectStore.ProjectStoreV2["Service"]);

  const projectionStoreLayer = Layer.succeed(ProjectionStore.ProjectionStoreV2, {
    getThreadShell: (threadId: ThreadId) => Effect.succeed(threadMap.get(String(threadId)) ?? null),
    getThreadRecords: () => Effect.succeed({ runs: [], messages: [] } as never),
  } as unknown as ProjectionStore.ProjectionStoreV2["Service"]);

  const configLayer = Layer.succeed(ServerConfig.ServerConfig, {
    stateDir,
  } as unknown as ServerConfig.ServerConfig["Service"]);

  const settingsLayer = ServerSettings.layerTest({
    projectSettingsOverrides: {
      [activeProjectId]: {
        providerInstances: {
          [ProviderInstanceId.make("codex")]: { enabled: true },
          [ProviderInstanceId.make("antigravity")]: { enabled: true },
        },
      },
    } as NonNullable<
      NonNullable<Parameters<typeof ServerSettings.layerTest>[0]>["projectSettingsOverrides"]
    >,
  });

  const roleProfileLayer = RoleProfileService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(configLayer, settingsLayer, projectionStoreLayer, projectStoreLayer),
    ),
  );
  const workflowGraphLayer = WorkflowGraphService.layer.pipe(
    Layer.provide(Layer.mergeAll(configLayer, projectStoreLayer)),
  );

  const threadLaunchLayer = Layer.mock(ThreadLaunch.ThreadLaunchService)({
    launch: (input: ThreadLaunch.ThreadLaunchInput) =>
      Effect.sync(() => {
        launched.push(input);
        const existing = threadMap.get(String(input.threadId));
        if (existing) {
          return {
            sequence: 1,
            storedEvents: [],
            projection: {
              thread: existing,
              runs: [],
            },
            resumed: true,
          } as never;
        }
        const createdShell = makeShell({
          id: input.threadId!,
          projectId: input.projectId,
          title: input.title,
          modelSelection: input.modelSelection,
        });
        threadMap.set(String(input.threadId), createdShell);
        return {
          sequence: 1,
          storedEvents: [],
          projection: {
            thread: createdShell,
            runs: [],
          },
          resumed: false,
        } as never;
      }),
  });

  const threadManagementLayer = Layer.mock(ThreadManagement.ThreadManagementService)({
    getThreadShell: (threadId: ThreadId) => Effect.succeed(threadMap.get(String(threadId)) ?? null),
    assertProviderInstanceEnabled: () => Effect.void,
  });

  const projectServiceLayer = Layer.mock(Project.ProjectService)({
    getById: (projectId: ProjectId) =>
      Effect.succeed(Option.fromNullishOr(projectsMap.get(String(projectId)))),
  });

  const invocationLayer = Layer.succeed(McpInvocationContext.McpInvocationContext, {
    environmentId: EnvironmentId.make("env-mcp-test"),
    requestNamespace: "mcp:workflow-graph-test",
    thread: options?.readOnlyClient
      ? undefined
      : {
          threadId: pmThreadId,
          providerSessionId: "session-pm",
          providerInstanceId: ProviderInstanceId.make("antigravity"),
        },
    client: options?.readOnlyClient
      ? {
          sessionId: AuthSessionId.make("session-ro"),
          label: "Read-only client",
          access: "read-only" as const,
          linked: false,
        }
      : undefined,
    issuedAt: 0,
    capabilities: new Set(["orchestration"] as const),
  });

  const baseDeps = Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layer,
    DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer)),
    configLayer,
    settingsLayer,
    projectStoreLayer,
    projectionStoreLayer,
    roleProfileLayer,
    workflowGraphLayer,
    threadLaunchLayer,
    threadManagementLayer,
    projectServiceLayer,
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.succeed(providers),
    }),
    invocationLayer,
  );

  const layer = McpToolAccess.HandlersLayer.layer(WorkflowGraphHandlers.layer).pipe(
    Layer.provideMerge(baseDeps),
  );

  const callTool = <Name extends keyof typeof WorkflowGraphToolkit.tools>(
    name: Name,
    params: (typeof WorkflowGraphToolkit.tools)[Name]["parametersSchema"]["Type"],
  ) =>
    Effect.gen(function* () {
      const toolkit = yield* WorkflowGraphToolkit;
      const chunks = yield* toolkit
        .handle(name as never, params as never)
        .pipe(Stream.unwrap, Stream.runCollect);
      return chunks.at(-1)! as
        | {
            readonly isFailure: false;
            readonly result: (typeof WorkflowGraphToolkit.tools)[Name]["successSchema"]["Type"];
          }
        | {
            readonly isFailure: true;
            readonly result: (typeof WorkflowGraphToolkit.tools)[Name]["failureSchema"]["Type"];
          };
    });

  return {
    layer,
    callTool,
    activeProjectId,
    archivedProjectId,
    pmThreadId,
    codexDevThreadId,
    neonDevThreadId,
    archivedThreadId,
    archivedProjectActiveThreadId,
    launched,
  };
}

describe("WorkflowGraph MCP Toolkit", () => {
  it.effect(
    "t3_workflow_get and t3_workflow_save persist graphs, return cross-model warnings, and block archived projects",
    () =>
      Effect.gen(function* () {
        const harness = makeToolkitHarness();
        return yield* Effect.gen(function* () {
          const initial = yield* harness.callTool("t3_workflow_get", {
            scope: "project",
          });
          expect(initial.isFailure).toBe(false);
          if (!initial.isFailure) {
            expect(initial.result.exists).toBe(false);
            expect(initial.result.writable).toBe(true);
          }

          const saved = yield* harness.callTool("t3_workflow_save", {
            scope: "department",
            departmentId: "dept-rd",
            name: "研发部流程",
            nodes: [
              {
                id: "dev",
                label: "后端开发",
                roleKind: "implementer",
                threadId: harness.codexDevThreadId,
                driverKind: "codex",
                model: "gpt-6.2-sol",
                effort: "high",
                serviceTier: "default",
                freshContext: false,
                position: { x: 0, y: 0 },
              },
              {
                id: "qa",
                label: "同族审查",
                roleKind: "reviewer",
                driverKind: "codex",
                model: "gpt-6.2-sol",
                effort: "high",
                serviceTier: "default",
                freshContext: true,
                position: { x: 240, y: 0 },
              },
            ],
            edges: [{ id: "e1", source: "dev", target: "qa", kind: "handoff" }],
            expectedHash: null,
          });
          expect(saved.isFailure).toBe(false);
          if (!saved.isFailure) {
            expect(saved.result.document.version).toBe(1);
            expect(saved.result.crossModelWarnings).toHaveLength(1);
            expect(saved.result.crossModelWarnings[0]?.code).toBe("same_family_review");
          }

          const listed = yield* harness.callTool("t3_workflow_get", { listAll: true });
          expect(listed.isFailure).toBe(false);
          if (!listed.isFailure) {
            expect(listed.result.graphs).toHaveLength(1);
            expect(listed.result.crossModelWarnings).toHaveLength(1);
          }

          const archivedSave = yield* harness.callTool("t3_workflow_save", {
            projectId: harness.archivedProjectId,
            scope: "project",
            nodes: [],
            edges: [],
            expectedHash: null,
          });
          expect(archivedSave.isFailure).toBe(true);
          if (archivedSave.isFailure) {
            expect(archivedSave.result.code).toBe("capability_denied");
          }
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "t3_role_hire enforces bidirectional Codex <-> Neon pairing, writes Chinese SOUL.md, and refuses archived/same-family violations",
    () =>
      Effect.gen(function* () {
        const harness = makeToolkitHarness();
        return yield* Effect.gen(function* () {
          // 1. Codex dev counterpart -> automatically picks Antigravity / Gemini 4 Neon (high)
          const hiredNeonQa = yield* harness.callTool("t3_role_hire", {
            title: "前端与交互审查官",
            roleKind: "reviewer",
            counterpartThreadId: harness.codexDevThreadId,
            departmentId: "dept-rd",
          });
          expect(hiredNeonQa.isFailure, JSON.stringify(hiredNeonQa.result)).toBe(false);
          if (!hiredNeonQa.isFailure) {
            expect(hiredNeonQa.result.modelSelection.instanceId).toBe("antigravity");
            expect(hiredNeonQa.result.modelSelection.model).toBe("gemini-4-neon");
            expect(hiredNeonQa.result.soulWritten).toBe(true);
            expect(hiredNeonQa.result.crossModelWarning).toBeNull();

            const soulRead = yield* harness.callTool("t3_role_profile_get", {
              threadId: hiredNeonQa.result.threadId,
            });
            expect(soulRead.isFailure).toBe(false);
            if (!soulRead.isFailure) {
              expect(soulRead.result.soul.exists).toBe(true);
              expect(soulRead.result.soul.content).toContain("## 职责与边界");
              expect(soulRead.result.soul.content).toContain("## 原则与红线");
              expect(soulRead.result.soul.content).toContain("## 工作协议");
            }
          }

          // 2. Neon dev counterpart -> automatically picks Codex / gpt-6.2-sol (high, Standard)
          const hiredCodexQa = yield* harness.callTool("t3_role_hire", {
            title: "严格代码审核官",
            roleKind: "reviewer",
            counterpartThreadId: harness.neonDevThreadId,
          });
          expect(hiredCodexQa.isFailure).toBe(false);
          if (!hiredCodexQa.isFailure) {
            expect(hiredCodexQa.result.modelSelection.instanceId).toBe("codex");
            expect(hiredCodexQa.result.modelSelection.model).toBe("gpt-6.2-sol");
            expect(hiredCodexQa.result.modelSelection.options).toEqual(
              expect.arrayContaining([
                { id: "reasoningEffort", value: "high" },
                { id: "serviceTier", value: "default" },
              ]),
            );
            expect(hiredCodexQa.result.crossModelWarning).toBeNull();
          }

          // 3. Explicit same-family model with enforceCrossModel (default true) auto-switches and warns
          const autoSwitched = yield* harness.callTool("t3_role_hire", {
            title: "误配同族审查官",
            roleKind: "reviewer",
            counterpartDriver: "codex",
            modelSelection: {
              instanceId: ProviderInstanceId.make("codex"),
              model: "gpt-6.2-sol",
            },
          });
          expect(autoSwitched.isFailure).toBe(false);
          if (!autoSwitched.isFailure) {
            expect(autoSwitched.result.modelSelection.instanceId).toBe("antigravity");
            expect(autoSwitched.result.modelSelection.model).toBe("gemini-4-neon");
            expect(autoSwitched.result.crossModelWarning).toContain("automatically switched");
          }

          // 4. Archived project refuses hiring
          const archivedHire = yield* harness.callTool("t3_role_hire", {
            projectId: harness.archivedProjectId,
            title: "归档项目角色",
            roleKind: "specialist",
          });
          expect(archivedHire.isFailure).toBe(true);
          if (archivedHire.isFailure) {
            expect(archivedHire.result.code).toBe("capability_denied");
          }
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "t3_role_hire refuses same-family self-review when heterogeneous provider is unavailable",
    () =>
      Effect.gen(function* () {
        const harness = makeToolkitHarness({
          providers: makeProviders({ includeCodex: true, includeAntigravity: false }),
        });
        return yield* Effect.gen(function* () {
          const refused = yield* harness.callTool("t3_role_hire", {
            title: "无法异构的审查官",
            roleKind: "reviewer",
            counterpartDriver: "codex",
            modelSelection: {
              instanceId: ProviderInstanceId.make("codex"),
              model: "gpt-6.2-sol",
            },
            enforceCrossModel: true,
          });
          expect(refused.isFailure).toBe(true);
          if (refused.isFailure) {
            expect(refused.result.code).toBe("invalid_request");
            expect(refused.result.message).toContain("Refused same-family");
          }
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "t3_role_profile_get and t3_role_profile_save enforce CAS, archive protection, and read-only client refusal",
    () =>
      Effect.gen(function* () {
        const harness = makeToolkitHarness();
        yield* Effect.gen(function* () {
          const saved = yield* harness.callTool("t3_role_profile_save", {
            kind: "soul",
            content: "# 项目经理\n负责协调交付。",
            expectedHash: null,
          });
          expect(saved.isFailure).toBe(false);
          if (!saved.isFailure) {
            const stale = yield* harness.callTool("t3_role_profile_save", {
              kind: "soul",
              content: "# 冲突覆盖",
              expectedHash: "wrong-hash",
            });
            expect(stale.isFailure).toBe(true);
            if (stale.isFailure) {
              expect(stale.result.code).toBe("invalid_request");
            }
          }

          const archivedWrite = yield* harness.callTool("t3_role_profile_save", {
            threadId: harness.archivedThreadId,
            kind: "soul",
            content: "# 禁止写入归档线程",
            expectedHash: null,
          });
          expect(archivedWrite.isFailure).toBe(true);
          if (archivedWrite.isFailure) {
            expect(archivedWrite.result.code).toBe("capability_denied");
          }

          // Archived project makes active child thread read-only for both get & save.
          const archivedProjGet = yield* harness.callTool("t3_role_profile_get", {
            threadId: harness.archivedProjectActiveThreadId,
          });
          expect(archivedProjGet.isFailure).toBe(false);
          if (!archivedProjGet.isFailure) {
            expect(archivedProjGet.result.writable).toBe(false);
          }

          const archivedProjSave = yield* harness.callTool("t3_role_profile_save", {
            threadId: harness.archivedProjectActiveThreadId,
            kind: "soul",
            content: "# 归档项目下的子线程也禁止写入",
            expectedHash: null,
          });
          expect(archivedProjSave.isFailure).toBe(true);
          if (archivedProjSave.isFailure) {
            expect(archivedProjSave.result.code).toBe("capability_denied");
          }
        }).pipe(Effect.provide(harness.layer));

        // Read-only MCP client can read but cannot write workflow or role profile.
        const roHarness = makeToolkitHarness({ readOnlyClient: true });
        yield* Effect.gen(function* () {
          const roSaveWorkflow = yield* roHarness.callTool("t3_workflow_save", {
            projectId: roHarness.activeProjectId,
            scope: "project",
            nodes: [],
            edges: [],
          });
          expect(roSaveWorkflow.isFailure).toBe(true);
          if (roSaveWorkflow.isFailure) {
            expect(roSaveWorkflow.result.code).toBe("capability_denied");
          }

          const roSaveProfile = yield* roHarness.callTool("t3_role_profile_save", {
            threadId: roHarness.pmThreadId,
            kind: "memory",
            content: "blocked",
          });
          expect(roSaveProfile.isFailure).toBe(true);
          if (roSaveProfile.isFailure) {
            expect(roSaveProfile.result.code).toBe("capability_denied");
          }
        }).pipe(Effect.provide(roHarness.layer));
      }),
  );

  it.effect(
    "t3_role_hire refuses scarce claude-opus-5-5 fallback and trusts live counterpart thread over stale driver hints",
    () =>
      Effect.gen(function* () {
        const opusOnlyProviders: ReadonlyArray<ServerProvider> = [
          ...makeProviders({ includeCodex: true, includeAntigravity: false }),
          {
            instanceId: ProviderInstanceId.make("antigravity"),
            driver: ProviderDriverKind.make("antigravity"),
            enabled: true,
            installed: true,
            status: "ready",
            version: null,
            auth: { status: "authenticated" },
            checkedAt: "2026-12-15T00:00:00.000Z",
            slashCommands: [],
            skills: [],
            models: [
              {
                slug: "claude-opus-5-5",
                name: "Claude Opus 5.5",
                isCustom: false,
                capabilities: {
                  reasoningEffortLevels: [],
                  supportsFastMode: false,
                  supportsThinkingToggle: false,
                  contextWindowOptions: [],
                  promptInjectedEffortLevels: [],
                  optionDescriptors: [],
                },
              },
            ],
          } as unknown as ServerProvider,
        ];

        const opusHarness = makeToolkitHarness({ providers: opusOnlyProviders });
        yield* Effect.gen(function* () {
          const refused = yield* opusHarness.callTool("t3_role_hire", {
            title: "不能降级到 Opus 的审查官",
            roleKind: "reviewer",
            counterpartThreadId: opusHarness.codexDevThreadId,
          });
          expect(refused.isFailure).toBe(true);
          if (refused.isFailure) {
            expect(refused.result.code).toBe("provider_unavailable");
          }
          expect(opusHarness.launched).toHaveLength(0);

          // Even with a stale counterpartDriver="antigravity" hint, live Codex counterpart thread wins and refuses.
          const staleHintRefused = yield* opusHarness.callTool("t3_role_hire", {
            title: "带过期提示的审查官",
            roleKind: "reviewer",
            counterpartThreadId: opusHarness.codexDevThreadId,
            counterpartDriver: "antigravity",
          });
          expect(staleHintRefused.isFailure).toBe(true);
          if (staleHintRefused.isFailure) {
            expect(staleHintRefused.result.code).toBe("provider_unavailable");
          }
          expect(opusHarness.launched).toHaveLength(0);
        }).pipe(Effect.provide(opusHarness.layer));

        // When Neon IS available, a real Codex counterpart thread overrides a stale antigravity hint and hires Neon.
        const fullHarness = makeToolkitHarness();
        yield* Effect.gen(function* () {
          const hired = yield* fullHarness.callTool("t3_role_hire", {
            title: "按真实线程选型的审查官",
            roleKind: "reviewer",
            counterpartThreadId: fullHarness.codexDevThreadId,
            counterpartDriver: "antigravity",
          });
          expect(hired.isFailure).toBe(false);
          if (!hired.isFailure) {
            expect(hired.result.modelSelection.instanceId).toBe("antigravity");
            expect(hired.result.modelSelection.model).toBe("gemini-4-neon");
          }
        }).pipe(Effect.provide(fullHarness.layer));
      }),
  );

  it.effect(
    "t3_role_hire validates UTF-8 SOUL.md size before launching and preserves user edits on idempotent replay",
    () =>
      Effect.gen(function* () {
        const harness = makeToolkitHarness();
        return yield* Effect.gen(function* () {
          // 22,000 Chinese chars = 66,000 UTF-8 bytes > 65,536 byte cap -> reject before calling launch.
          const oversizedSoul = "汉".repeat(22_000);
          const rejected = yield* harness.callTool("t3_role_hire", {
            title: "超长档案角色",
            roleKind: "specialist",
            soulContent: oversizedSoul,
            prompt: "请立即开始工作",
          });
          expect(rejected.isFailure).toBe(true);
          if (rejected.isFailure) {
            expect(rejected.result.code).toBe("invalid_request");
            expect(rejected.result.message).toContain("64 KiB");
          }
          expect(harness.launched).toHaveLength(0);

          // Initial hire with clientRequestId writes INITIAL SOUL.md.
          const first = yield* harness.callTool("t3_role_hire", {
            title: "幂等测试角色",
            roleKind: "specialist",
            clientRequestId: "hire-idempotent-1",
            soulContent: "INITIAL",
          });
          expect(first.isFailure).toBe(false);
          if (!first.isFailure) {
            expect(first.result.soulWritten).toBe(true);
            const hiredThreadId = first.result.threadId;

            // User manually edits SOUL.md to EDITED.
            const edited = yield* harness.callTool("t3_role_profile_save", {
              threadId: hiredThreadId,
              kind: "soul",
              content: "EDITED",
            });
            expect(edited.isFailure).toBe(false);

            // Replay with the same clientRequestId (launch returns resumed=true) must NOT overwrite EDITED.
            const replayed = yield* harness.callTool("t3_role_hire", {
              title: "幂等测试角色",
              roleKind: "specialist",
              clientRequestId: "hire-idempotent-1",
              soulContent: "INITIAL",
            });
            expect(replayed.isFailure).toBe(false);
            if (!replayed.isFailure) {
              expect(replayed.result.threadId).toBe(hiredThreadId);
              expect(replayed.result.soulWritten).toBe(false);
            }

            const afterReplay = yield* harness.callTool("t3_role_profile_get", {
              threadId: hiredThreadId,
            });
            expect(afterReplay.isFailure).toBe(false);
            if (!afterReplay.isFailure) {
              expect(afterReplay.result.soul.content).toBe("EDITED");
            }
          }
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "t3_role_hire never silently inherits scarce claude-opus-5-5 from caller across coordinator/implementer/specialist or enforceCrossModel=false",
    () =>
      Effect.gen(function* () {
        const opusOnlyProviders: ReadonlyArray<ServerProvider> = [
          {
            instanceId: ProviderInstanceId.make("antigravity"),
            driver: ProviderDriverKind.make("antigravity"),
            enabled: true,
            installed: true,
            status: "ready",
            version: null,
            auth: { status: "authenticated" },
            checkedAt: "2026-12-15T00:00:00.000Z",
            slashCommands: [],
            skills: [],
            models: [{ slug: "claude-opus-5-5", name: "Claude Opus 5.5", isCustom: false }],
          } as unknown as ServerProvider,
        ];
        const opusHarness = makeToolkitHarness({
          providers: opusOnlyProviders,
          callerModelSelection: {
            instanceId: ProviderInstanceId.make("antigravity"),
            model: "claude-opus-5-5",
          },
        });
        yield* Effect.gen(function* () {
          for (const roleKind of ["coordinator", "implementer", "specialist"] as const) {
            const res = yield* opusHarness.callTool("t3_role_hire", {
              title: `Opus 拦截-${roleKind}`,
              roleKind,
            });
            expect(res.isFailure).toBe(true);
            if (res.isFailure) {
              expect(res.result.code).toBe("provider_unavailable");
            }
          }
          // Even with enforceCrossModel: false, auto-selection must not silently inherit scarce Opus.
          const relaxed = yield* opusHarness.callTool("t3_role_hire", {
            title: "宽松模式仍禁自动继承 Opus",
            roleKind: "reviewer",
            counterpartThreadId: opusHarness.codexDevThreadId,
            enforceCrossModel: false,
          });
          expect(relaxed.isFailure).toBe(true);
          if (relaxed.isFailure) {
            expect(relaxed.result.code).toBe("provider_unavailable");
          }
          expect(opusHarness.launched).toHaveLength(0);
        }).pipe(Effect.provide(opusHarness.layer));
      }),
  );
});
