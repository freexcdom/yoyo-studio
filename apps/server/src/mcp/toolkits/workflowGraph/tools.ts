import {
  ModelSelection,
  OrchestratorMcpClientRequestId,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  ProjectId,
  ProviderInteractionMode,
  ReadRoleProfileResult,
  RoleProfileKind,
  RuntimeMode,
  ThreadId,
  TrimmedNonEmptyString,
  WorkflowGraphCrossModelConflict,
  WorkflowGraphDocument,
  WorkflowGraphEdge,
  WorkflowGraphEscalationPolicy,
  WorkflowGraphNode,
  WorkflowGraphRoleKind,
  WorkflowGraphScope,
  WriteRoleProfileResult,
} from "@t3tools/contracts";
import * as Digest from "effect/crypto/Digest";
import * as FileSystem from "effect/FileSystem";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import * as ServerConfig from "../../../config.ts";
import * as ThreadLaunchService from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as DocumentText from "../../../provider/DocumentText.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as RoleProfileService from "../../../roles/RoleProfileService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as WorkflowGraphService from "../../../workflows/WorkflowGraphService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const workflowDependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  WorkflowGraphService.WorkflowGraphService,
];

const roleProfileDependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  RoleProfileService.RoleProfileService,
];

const roleHireDependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  ThreadLaunchService.ThreadLaunchService,
  ProjectService.ProjectService,
  DocumentText.DocumentText,
  ProviderRegistry.ProviderRegistry,
  ServerSettings.ServerSettingsService,
  RoleProfileService.RoleProfileService,
  FileSystem.FileSystem,
  ServerConfig.ServerConfig,
  SecureRandom.SecureRandom,
  Digest.Digest,
];

const WorkflowGetTool = Tool.make("t3_workflow_get", {
  description:
    "Read the active project or department workflow graph and cross-model review audit. Omit `projectId` for this thread's project. Set `listAll:true` for all graphs in the project.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: Schema.optional(ProjectId),
    scope: Schema.optional(WorkflowGraphScope),
    departmentId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
    listAll: Schema.optional(Schema.Boolean),
  }),
  success: Schema.Struct({
    writable: Schema.Boolean,
    exists: Schema.optional(Schema.Boolean),
    document: Schema.optional(WorkflowGraphDocument),
    graphs: Schema.optional(Schema.Array(WorkflowGraphDocument)),
    crossModelWarnings: Schema.Array(WorkflowGraphCrossModelConflict),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: workflowDependencies,
})
  .annotate(Tool.Title, "Get workflow graph")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const WorkflowSaveTool = Tool.make("t3_workflow_save", {
  description:
    "Create or update a project or department workflow graph. Checks archived/read-only state, node/edge validity, CAS `expectedHash`, and returns cross-model review conflicts.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: Schema.optional(ProjectId),
    scope: Schema.optional(WorkflowGraphScope),
    departmentId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
    name: Schema.optional(Schema.NullOr(Schema.String)),
    nodes: Schema.Array(WorkflowGraphNode),
    edges: Schema.Array(WorkflowGraphEdge),
    escalationPolicy: Schema.optional(WorkflowGraphEscalationPolicy),
    expectedHash: Schema.optional(Schema.NullOr(Schema.String)),
  }),
  success: Schema.Struct({
    document: WorkflowGraphDocument,
    crossModelWarnings: Schema.Array(WorkflowGraphCrossModelConflict),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: workflowDependencies,
})
  .annotate(Tool.Title, "Save workflow graph")
  .annotate(Tool.Destructive, true);

const RoleHireTool = Tool.make("t3_role_hire", {
  description:
    "Hire a missing role thread in this project and write its SOUL.md. Enforces Codex<->Neon cross-model pairing when `counterpartThreadId`/`counterpartDriver` is given or `roleKind:'reviewer'`.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    title: TrimmedNonEmptyString,
    projectId: Schema.optional(ProjectId),
    roleKind: WorkflowGraphRoleKind,
    counterpartThreadId: Schema.optional(ThreadId),
    counterpartDriver: Schema.optional(TrimmedNonEmptyString),
    counterpartModel: Schema.optional(TrimmedNonEmptyString),
    modelSelection: Schema.optional(ModelSelection),
    enforceCrossModel: Schema.optional(Schema.Boolean),
    soulContent: Schema.optional(Schema.String.check(Schema.isMaxLength(65536))),
    departmentId: Schema.optional(TrimmedNonEmptyString),
    prompt: Schema.optional(Schema.String.check(Schema.isMaxLength(120000))),
    runtimeMode: Schema.optional(RuntimeMode),
    interactionMode: Schema.optional(ProviderInteractionMode),
    clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
  }),
  success: Schema.Struct({
    threadId: ThreadId,
    link: Schema.optional(Schema.String),
    projectId: ProjectId,
    departmentId: Schema.NullOr(Schema.String),
    modelSelection: ModelSelection,
    soulWritten: Schema.Boolean,
    crossModelWarning: Schema.NullOr(Schema.String),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: roleHireDependencies,
})
  .annotate(Tool.Title, "Hire a role thread")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const RoleProfileGetTool = Tool.make("t3_role_profile_get", {
  description:
    "Read a thread's persistent SOUL.md and MEMORY.md profile. Omit `threadId` for this thread.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
  }),
  success: ReadRoleProfileResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: roleProfileDependencies,
})
  .annotate(Tool.Title, "Read role profile")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const RoleProfileSaveTool = Tool.make("t3_role_profile_save", {
  description:
    "Update a thread's SOUL.md or MEMORY.md with optimistic-lock CAS (`expectedHash`), archive protection, and 64 KiB cap. Omit `threadId` for this thread.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    kind: RoleProfileKind,
    content: Schema.String.check(Schema.isMaxLength(65536)),
    expectedHash: Schema.optional(Schema.NullOr(Schema.String)),
  }),
  success: WriteRoleProfileResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: roleProfileDependencies,
})
  .annotate(Tool.Title, "Save role profile")
  .annotate(Tool.Destructive, true);

export const WorkflowGraphToolkit = Toolkit.make(
  WorkflowGetTool,
  WorkflowSaveTool,
  RoleHireTool,
  RoleProfileGetTool,
  RoleProfileSaveTool,
);
