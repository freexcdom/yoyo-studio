import {
  classifyWorkflowModelFamily,
  CommandId,
  evaluateWorkflowCrossModelConflicts,
  isScarceWorkflowModel,
  MessageId,
  OrchestratorMcpFailure,
  resolveCrossModelPairing,
  resolveProjectProviderInstanceEnabled,
  ROLE_PROFILE_MAX_BYTES,
  ThreadId,
  type ModelSelection,
  type RoleProfileError,
  type ServerProvider,
  type WorkflowGraphError,
  type WorkflowGraphRoleKind,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { OrchestratorRuntimeModeAboveCeilingError } from "../../../orchestration-v2/Orchestrator.ts";
import * as ThreadMessageIntake from "../../../orchestration-v2/ThreadMessageIntake.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as RoleProfileService from "../../../roles/RoleProfileService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as WorkflowGraphService from "../../../workflows/WorkflowGraphService.ts";
import { resolveRuntimeMode } from "../../delegatedTaskModes.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import {
  newCommandId,
  readCaller,
  resolveProjectId,
  threadNotFound,
  unavailable,
  type Caller,
} from "../../threadAccess.ts";
import { WorkflowGraphToolkit } from "./tools.ts";

const isAboveCeilingError = Schema.is(OrchestratorRuntimeModeAboveCeilingError);

function workflowGraphFailure(error: WorkflowGraphError): OrchestratorMcpFailure {
  switch (error.code) {
    case "read_only":
      return new OrchestratorMcpFailure({ code: "capability_denied", message: error.message });
    case "conflict":
    case "not_found":
    case "too_large":
    case "invalid_graph":
    case "version_not_found":
      return new OrchestratorMcpFailure({ code: "invalid_request", message: error.message });
    case "path_escape":
    case "io_error":
      return new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message });
  }
}

function roleProfileFailure(error: RoleProfileError): OrchestratorMcpFailure {
  switch (error.code) {
    case "read_only":
      return new OrchestratorMcpFailure({ code: "capability_denied", message: error.message });
    case "not_found":
      return new OrchestratorMcpFailure({ code: "thread_not_found", message: error.message });
    case "conflict":
    case "too_large":
      return new OrchestratorMcpFailure({ code: "invalid_request", message: error.message });
    case "path_escape":
    case "io_error":
      return new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message });
  }
}

function buildDefaultChineseSoul(input: {
  readonly title: string;
  readonly roleKind: WorkflowGraphRoleKind;
  readonly departmentId?: string | undefined;
}): string {
  const roleLabel =
    input.roleKind === "coordinator"
      ? "项目经理 / 流程协调者"
      : input.roleKind === "reviewer"
        ? "独立质量审查官"
        : input.roleKind === "implementer"
          ? "核心研发工程师"
          : "专项专家角色";
  const scopeNote = input.departmentId ? `（所属部门：${input.departmentId}）` : "";

  const dutiesByKind: Record<WorkflowGraphRoleKind, ReadonlyArray<string>> = {
    coordinator: [
      "负责拆解需求、维护项目/部门生效流程图、分派任务并追踪交付闭环。",
      "发现关键缺口角色时，按 Codex ↔ Neon 交叉隔离规则创建并绑定新角色。",
    ],
    implementer: [
      "负责高质量完成功能开发、Bug 修复、单测/集成测试与静态门禁验证。",
      "严格控制改动范围，交付前输出清晰的变更文件清单与验证结果。",
    ],
    reviewer: [
      "独立审计上游代码改动、安全边界、并发竞态与回归风险，守住上线质量门禁。",
      "遵循异构交叉审查原则，发现问题时一次性给出可复现的阻塞项与修复指引。",
    ],
    specialist: [
      `聚焦「${input.title}」领域专项攻坚，产出可落地的分析结论、方案或代码实现。`,
      "主动沉淀关键决策与避坑经验，保持跨会话上下文清晰连贯。",
    ],
  };

  const redLinesByKind: Record<WorkflowGraphRoleKind, ReadonlyArray<string>> = {
    coordinator: [
      "严禁安排同模型家族自审（Codex 开发配 Neon 审查，Neon 开发配 Codex 审查）。",
      "严禁未过门禁即宣称交付完成，禁止越权修改用户真实数据目录。",
    ],
    implementer: [
      "严禁跳过类型检查、Lint 与目标测试直接交付，禁止擅自新增破坏性数据库迁移。",
      "严禁触碰 `~/.t3/userdata` 或执行未授权的 commit / push / 打包操作。",
    ],
    reviewer: [
      "严禁未核验真实源码与命令输出就签发 Approved，禁止对同族模型产出做形式放行。",
      "严禁在常规审查中启动或干扰用户桌面浏览器窗口。",
    ],
    specialist: [
      "严禁凭猜测编造结论，所有关键判断必须有代码或实验证据支撑。",
      "严禁越权修改与当前专项任务无关的核心模块。",
    ],
  };

  return [
    `# ${input.title} · 角色档案（SOUL）`,
    "",
    `> 角色定位：${roleLabel}${scopeNote}`,
    "",
    "## 职责与边界",
    ...dutiesByKind[input.roleKind].map((item) => `- ${item}`),
    "",
    "## 原则与红线",
    ...redLinesByKind[input.roleKind].map((item) => `- ${item}`),
    "",
    "## 工作协议",
    "- 开工前先核对仓库 `AGENTS.md`、相关文档与当前生效流程图，确认最小可行改动范围。",
    "- 阶段完成后按「变更文件清单 + 门禁验证结果 + 遗留风险」结构化同步给项目经理或下游角色。",
    "",
  ].join("\n");
}

const hireCommandId = Effect.fn("mcp.hireRoleCommandId")(function* (
  namespace: string,
  key: string,
) {
  const crypto = yield* Digest.Digest;
  // @effect-diagnostics-next-line globalJsonInEffect:off -- deterministic command key pair
  const bytes = new TextEncoder().encode(JSON.stringify([namespace, "role-hire", key]));
  const digest = yield* crypto.digest(Digest.sha256, bytes).pipe(Effect.mapError(unavailable));
  return CommandId.make(`mcp:role-hire:${Hex.encode(digest)}`);
});

function resolveTargetThreadId(
  context: Caller,
  threadId: ThreadId | undefined,
): Effect.Effect<ThreadId, OrchestratorMcpFailure> {
  if (threadId !== undefined) return Effect.succeed(threadId);
  if (context.caller !== undefined) return Effect.succeed(context.caller.id);
  return Effect.fail(
    new OrchestratorMcpFailure({
      code: "target_required",
      message: "Pass threadId: this MCP client is not running inside a T3 thread.",
    }),
  );
}

function findProviderDriver(
  providers: ReadonlyArray<ServerProvider>,
  instanceId: string | undefined,
): string | null {
  if (!instanceId) return null;
  return providers.find((provider) => provider.instanceId === instanceId)?.driver ?? null;
}

export const layer = McpToolAccess.toLayer(WorkflowGraphToolkit, {
  t3_workflow_get: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const context = yield* readCaller();
      const projectId = yield* resolveProjectId(context, input.projectId);
      const workflowGraphs = yield* WorkflowGraphService.WorkflowGraphService;

      if (input.listAll === true) {
        const listed = yield* workflowGraphs
          .listGraphs({ projectId })
          .pipe(Effect.mapError(workflowGraphFailure));
        const crossModelWarnings = listed.graphs.flatMap((graph) =>
          evaluateWorkflowCrossModelConflicts(graph.nodes, graph.edges),
        );
        return {
          writable: listed.writable,
          graphs: listed.graphs,
          crossModelWarnings,
        };
      }

      const scope =
        input.scope ??
        (input.departmentId !== undefined && input.departmentId !== null
          ? "department"
          : "project");
      const result = yield* workflowGraphs
        .getGraph({
          projectId,
          scope,
          departmentId: input.departmentId ?? null,
        })
        .pipe(Effect.mapError(workflowGraphFailure));
      return {
        writable: result.writable,
        exists: result.exists,
        document: result.document,
        crossModelWarnings: result.crossModelWarnings,
      };
    }),
  ),

  t3_workflow_save: McpToolAccess.writes((input) =>
    Effect.gen(function* () {
      const context = yield* readCaller();
      const projectId = yield* resolveProjectId(context, input.projectId);
      const workflowGraphs = yield* WorkflowGraphService.WorkflowGraphService;
      const scope =
        input.scope ??
        (input.departmentId !== undefined && input.departmentId !== null
          ? "department"
          : "project");
      return yield* workflowGraphs
        .saveGraph({
          projectId,
          scope,
          departmentId: input.departmentId ?? null,
          ...(input.name !== undefined ? { name: input.name } : {}),
          nodes: input.nodes,
          edges: input.edges,
          ...(input.escalationPolicy !== undefined
            ? { escalationPolicy: input.escalationPolicy }
            : {}),
          ...(input.expectedHash !== undefined ? { expectedHash: input.expectedHash } : {}),
        })
        .pipe(Effect.mapError(workflowGraphFailure));
    }),
  ),

  t3_role_hire: McpToolAccess.startsThreads(
    (input) => ({
      runtimeMode: input.runtimeMode,
      interactionMode: input.interactionMode,
    }),
    (input, { runtimeMode, interactionMode, linkOrigin }) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const context = yield* readCaller();
        const { caller } = context;
        const projectId = yield* resolveProjectId(context, input.projectId);

        const projectOption = yield* Project.ProjectService.pipe(
          Effect.flatMap((projects) => projects.getById(projectId)),
          Effect.mapError(unavailable),
        );
        if (Option.isNone(projectOption)) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "The project was not found.",
          });
        }
        const project = projectOption.value;
        if (project.archivedAt !== null) {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "This project is archived or read-only, so new roles cannot be hired.",
          });
        }

        const commandId =
          input.clientRequestId === undefined
            ? yield* newCommandId()
            : yield* hireCommandId(scope.requestNamespace, input.clientRequestId);
        const threadId = ThreadId.make(commandId);
        const messageId = MessageId.make(commandId);

        const registry = yield* ProviderRegistry.ProviderRegistry;
        const serverSettings = yield* ServerSettings.ServerSettingsService;
        const [providers, settings] = yield* Effect.all([
          registry.getProviders,
          serverSettings.getSettings.pipe(Effect.mapError(unavailable)),
        ]);

        const enabledProviders = providers.filter(
          (provider) =>
            provider.enabled &&
            resolveProjectProviderInstanceEnabled(settings, projectId, provider.instanceId),
        );

        // Resolve counterpart driver/model for bidirectional Codex <-> Neon isolation.
        // When counterpartThreadId is given, always trust the live counterpart thread's actual
        // provider and model over any potentially stale caller hint.
        let counterpartDriver: string | null = input.counterpartDriver ?? null;
        let counterpartModel: string | null = input.counterpartModel ?? null;
        if (input.counterpartThreadId !== undefined) {
          const counterpartShell = yield* context.threads
            .getThreadShell(input.counterpartThreadId)
            .pipe(Effect.mapError(unavailable));
          if (counterpartShell === null || counterpartShell.deletedAt !== null) {
            return yield* threadNotFound(
              context.threads,
              context.scope,
              input.counterpartThreadId,
              "Counterpart thread was not found.",
            );
          }
          counterpartModel = counterpartShell.modelSelection.model;
          counterpartDriver = findProviderDriver(
            providers,
            counterpartShell.modelSelection.instanceId,
          );
        } else if (
          counterpartDriver === null &&
          counterpartModel === null &&
          input.roleKind === "reviewer" &&
          caller !== undefined
        ) {
          counterpartModel = caller.modelSelection.model;
          counterpartDriver = findProviderDriver(providers, caller.modelSelection.instanceId);
        }

        const counterpartFamily = classifyWorkflowModelFamily({
          driverKind: counterpartDriver,
          model: counterpartModel,
        });
        const enforceCrossModel = input.enforceCrossModel ?? true;
        const pairing = resolveCrossModelPairing({
          roleKind: input.roleKind,
          counterpartDriver,
          counterpartModel,
          availableProviders: enabledProviders,
        });

        let selectedModel: ModelSelection | undefined = input.modelSelection;
        let crossModelWarning: string | null = null;

        if (selectedModel !== undefined) {
          const requestedDriver = findProviderDriver(providers, selectedModel.instanceId);
          const requestedFamily = classifyWorkflowModelFamily({
            driverKind: requestedDriver,
            model: selectedModel.model,
            instanceId: selectedModel.instanceId,
          });
          if (counterpartFamily !== "other" && requestedFamily === counterpartFamily) {
            const recText =
              pairing.recommendation.family === "antigravity"
                ? `${pairing.recommendation.driverKind}/${pairing.recommendation.model} (high)`
                : `${pairing.recommendation.driverKind}/${pairing.recommendation.model} (${pairing.recommendation.effort ?? "high"}, serviceTier: ${pairing.recommendation.serviceTier ?? "default"})`;
            if (enforceCrossModel) {
              if (pairing.instanceId !== null) {
                selectedModel = {
                  instanceId: pairing.instanceId,
                  model: pairing.model,
                  ...(pairing.options.length > 0 ? { options: [...pairing.options] } : {}),
                };
                crossModelWarning = `Requested model matched counterpart family (${counterpartFamily}); automatically switched to cross-model ${recText}.`;
              } else {
                return yield* new OrchestratorMcpFailure({
                  code: "invalid_request",
                  message: `Refused same-family ${counterpartFamily} role hire while enforceCrossModel is enabled, and heterogeneous ${recText} is unavailable in this project.`,
                });
              }
            } else {
              crossModelWarning = `Same-family warning: counterpart and hired role both use ${counterpartFamily}. Recommended cross-model pairing: ${recText}.`;
            }
          }
        } else if (pairing.instanceId !== null) {
          selectedModel = {
            instanceId: pairing.instanceId,
            model: pairing.model,
            ...(pairing.options.length > 0 ? { options: [...pairing.options] } : {}),
          };
        } else if (enforceCrossModel && counterpartFamily !== "other") {
          return yield* new OrchestratorMcpFailure({
            code: "provider_unavailable",
            message: `Cannot hire cross-model ${input.roleKind}: counterpart uses ${counterpartFamily}, and no eligible non-scarce heterogeneous model (${pairing.recommendation.driverKind} / ${pairing.recommendation.model}) is available in this project.`,
          });
        } else {
          const isEligibleAutoFallback = (
            candidate: ModelSelection | null | undefined,
          ): boolean => {
            if (!candidate) return false;
            const matchedProvider = enabledProviders.find(
              (provider) => provider.instanceId === candidate.instanceId,
            );
            if (!matchedProvider) return false;
            const matchedModel = matchedProvider.models.find(
              (model) => model.slug === candidate.model || model.aliases?.includes(candidate.model),
            );
            if (!matchedModel) return false;
            return !isScarceWorkflowModel({
              slug: matchedModel.slug,
              name: matchedModel.name,
            });
          };

          const resolvedProjectSettings = resolveProjectSettings(
            settings,
            projectId,
            project,
          ).settings;
          const defaultCandidate = resolveNewThreadModelSelection({
            defaultSelection: resolvedProjectSettings.defaultModelSelection,
            fallbackSelection: resolvedProjectSettings.fallbackModelSelection,
            providers: enabledProviders,
            settings: resolvedProjectSettings,
            projectId,
            now: DateTime.toEpochMillis(yield* DateTime.now),
          }).selection;
          if (isEligibleAutoFallback(caller?.modelSelection)) {
            selectedModel = caller?.modelSelection;
          } else if (isEligibleAutoFallback(defaultCandidate)) {
            selectedModel = defaultCandidate ?? undefined;
          } else {
            for (const provider of enabledProviders) {
              const nonScarce = provider.models.find((model) => !isScarceWorkflowModel(model));
              if (nonScarce) {
                selectedModel = {
                  instanceId: provider.instanceId,
                  model: nonScarce.slug,
                };
                break;
              }
            }
          }
          if (selectedModel !== undefined && counterpartFamily !== "other") {
            const fallbackDriver = findProviderDriver(providers, selectedModel.instanceId);
            const fallbackFamily = classifyWorkflowModelFamily({
              driverKind: fallbackDriver,
              model: selectedModel.model,
              instanceId: selectedModel.instanceId,
            });
            if (fallbackFamily === counterpartFamily) {
              const recText =
                pairing.recommendation.family === "antigravity"
                  ? `${pairing.recommendation.driverKind}/${pairing.recommendation.model} (high)`
                  : `${pairing.recommendation.driverKind}/${pairing.recommendation.model} (${pairing.recommendation.effort ?? "high"}, serviceTier: ${pairing.recommendation.serviceTier ?? "default"})`;
              crossModelWarning = `Same-family warning: counterpart and hired role both use ${counterpartFamily}. Recommended cross-model pairing: ${recText}.`;
            }
          }
        }

        if (selectedModel === undefined) {
          return yield* new OrchestratorMcpFailure({
            code: "provider_unavailable",
            message:
              "No eligible non-scarce provider model is available in this project to hire a role. Pass an explicit modelSelection to override.",
          });
        }

        const startedRuntimeMode = yield* resolveRuntimeMode(runtimeMode, input.runtimeMode, {
          modelSelection: selectedModel,
          supportedRuntimeModes: providers.find(
            (provider) => provider.instanceId === selectedModel.instanceId,
          )?.supportedRuntimeModes,
        });

        const soulContent =
          input.soulContent !== undefined && input.soulContent.trim().length > 0
            ? input.soulContent
            : buildDefaultChineseSoul({
                title: input.title,
                roleKind: input.roleKind,
                departmentId: input.departmentId,
              });

        const soulBytes = Buffer.byteLength(soulContent, "utf8");
        if (soulBytes > ROLE_PROFILE_MAX_BYTES) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `SOUL.md content is ${soulBytes} UTF-8 bytes, exceeding the ${ROLE_PROFILE_MAX_BYTES}-byte (64 KiB) limit.`,
          });
        }

        const result = yield* ThreadMessageIntake.launchThread({
          commandId,
          threadId,
          projectId,
          title: input.title,
          titleRenamed: true,
          modelSelection: selectedModel,
          runtimeMode: startedRuntimeMode,
          interactionMode,
          ...(caller?.toolOverrides === undefined ? {} : { toolOverrides: caller.toolOverrides }),
          workspaceStrategy: { type: "root" },
          ...(input.prompt !== undefined && input.prompt.trim().length > 0
            ? {
                initialMessage: {
                  messageId,
                  ...(caller === undefined ? {} : { senderThreadId: caller.id }),
                  text: input.prompt,
                  attachments: [],
                },
              }
            : {}),
          createdBy: "agent",
          creationSource: "mcp",
          ...(linkOrigin === undefined ? {} : { linkOrigin }),
        }).pipe(
          Effect.mapError((error) => {
            if (error._tag === "ThreadManagementProviderInstanceDisabledError") {
              return new OrchestratorMcpFailure({
                code: "invalid_request",
                message: error.message,
              });
            }
            if (error._tag === "ThreadLaunchError" && isAboveCeilingError(error.cause)) {
              return new OrchestratorMcpFailure({
                code: "invalid_request",
                message: error.cause.message,
              });
            }
            return unavailable();
          }),
        );

        const hiredThread = result.projection.thread;
        const roleProfiles = yield* RoleProfileService.RoleProfileService;
        // On idempotent replay (resumed=true), only create SOUL.md if absent so user edits survive.
        const soulWritten = yield* roleProfiles
          .writeDocument({
            threadId: hiredThread.id,
            kind: "soul",
            content: soulContent,
            expectedHash: null,
          })
          .pipe(
            Effect.as(true),
            Effect.catch((error) =>
              result.resumed && error.code === "conflict"
                ? Effect.succeed(false)
                : Effect.fail(roleProfileFailure(error)),
            ),
          );

        return {
          threadId: hiredThread.id,
          link: McpInvocationContext.threadLinkFor(scope, hiredThread.id, hiredThread.title),
          projectId: hiredThread.projectId,
          departmentId: input.departmentId ?? null,
          modelSelection: hiredThread.modelSelection,
          soulWritten,
          crossModelWarning,
        };
      }),
    "stamped",
  ),

  t3_role_profile_get: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const context = yield* readCaller();
      const threadId = yield* resolveTargetThreadId(context, input.threadId);
      const roleProfiles = yield* RoleProfileService.RoleProfileService;
      return yield* roleProfiles
        .readProfile({ threadId })
        .pipe(Effect.mapError(roleProfileFailure));
    }),
  ),

  t3_role_profile_save: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    (input) =>
      Effect.gen(function* () {
        const context = yield* readCaller();
        const threadId = yield* resolveTargetThreadId(context, input.threadId);
        const roleProfiles = yield* RoleProfileService.RoleProfileService;
        return yield* roleProfiles
          .writeDocument({
            threadId,
            kind: input.kind,
            content: input.content,
            ...(input.expectedHash !== undefined ? { expectedHash: input.expectedHash } : {}),
          })
          .pipe(Effect.mapError(roleProfileFailure));
      }),
  ),
});
