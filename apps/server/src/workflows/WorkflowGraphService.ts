// @effect-diagnostics nodeBuiltinImport:off -- synchronous lstat/realpath/O_NOFOLLOW/rename eliminates async TOCTOU windows between validation and disk commit.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  evaluateWorkflowCrossModelConflicts,
  WORKFLOW_GRAPH_HISTORY_LIMIT,
  WORKFLOW_GRAPH_MAX_BYTES,
  WORKFLOW_GRAPH_SUMMARY_MAX_CHARS,
  WorkflowGraphDocument,
  WorkflowGraphError,
  type GetWorkflowGraphInput,
  type GetWorkflowGraphResult,
  type ListWorkflowGraphsInput,
  type ListWorkflowGraphsResult,
  type ProjectId,
  type RollbackWorkflowGraphInput,
  type RollbackWorkflowGraphResult,
  type SaveWorkflowGraphInput,
  type SaveWorkflowGraphResult,
  type WorkflowGraphEdge,
  type WorkflowGraphEscalationPolicy,
  type WorkflowGraphNode,
  type WorkflowGraphScope,
  type WorkflowGraphSnapshot,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";

const utf8Encoder = new TextEncoder();
const WORKFLOWS_SUBDIRECTORY = "workflows";
const WINDOWS_RENAME_RETRY_DELAYS_MS = [30, 80, 150] as const;

const isWorkflowGraphError = Schema.is(WorkflowGraphError);
const decodeWorkflowGraphDocument = Schema.decodeUnknownSync(WorkflowGraphDocument);

interface FsIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
}

export interface WorkflowGraphServiceOptions {
  /** Optional sync rename override for deterministic concurrency and retry testing. */
  readonly renameSync?: (oldPath: string, newPath: string) => void;
}

function sha256Prefix(value: string, length: number = 32): string {
  return NodeCrypto.createHash("sha256").update(value, "utf8").digest("hex").slice(0, length);
}

function hashProjectId(projectId: ProjectId): string {
  return sha256Prefix(String(projectId), 32);
}

function fileNameForScope(scope: WorkflowGraphScope, departmentId: string | null): string {
  if (scope === "project") {
    return "project.json";
  }
  return `dept-${sha256Prefix(departmentId ?? "", 32)}.json`;
}

function normalizeScope(input: {
  readonly projectId: ProjectId;
  readonly scope: WorkflowGraphScope;
  readonly departmentId?: string | null | undefined;
}): { readonly scope: WorkflowGraphScope; readonly departmentId: string | null } {
  const trimmedDept = input.departmentId?.trim() ?? "";
  if (input.scope === "project") {
    if (trimmedDept.length > 0) {
      throw new WorkflowGraphError({
        code: "invalid_graph",
        projectId: input.projectId,
        scope: input.scope,
        departmentId: trimmedDept,
        detail: "Project-scoped workflow graphs must not specify a departmentId.",
      });
    }
    return { scope: "project", departmentId: null };
  }
  if (trimmedDept.length === 0) {
    throw new WorkflowGraphError({
      code: "invalid_graph",
      projectId: input.projectId,
      scope: input.scope,
      departmentId: null,
      detail: "Department-scoped workflow graphs require a non-empty departmentId.",
    });
  }
  return { scope: "department", departmentId: trimmedDept };
}

function validateGraphTopology(input: {
  readonly projectId: ProjectId;
  readonly scope: WorkflowGraphScope;
  readonly departmentId: string | null;
  readonly nodes: ReadonlyArray<WorkflowGraphNode>;
  readonly edges: ReadonlyArray<WorkflowGraphEdge>;
}): void {
  const nodeIds = new Set<string>();
  for (const node of input.nodes) {
    if (nodeIds.has(node.id)) {
      throw new WorkflowGraphError({
        code: "invalid_graph",
        projectId: input.projectId,
        scope: input.scope,
        departmentId: input.departmentId,
        detail: `Duplicate workflow node id "${node.id}".`,
      });
    }
    nodeIds.add(node.id);
  }

  const edgeIds = new Set<string>();
  for (const edge of input.edges) {
    if (edgeIds.has(edge.id)) {
      throw new WorkflowGraphError({
        code: "invalid_graph",
        projectId: input.projectId,
        scope: input.scope,
        departmentId: input.departmentId,
        detail: `Duplicate workflow edge id "${edge.id}".`,
      });
    }
    edgeIds.add(edge.id);
    if (edge.source === edge.target) {
      throw new WorkflowGraphError({
        code: "invalid_graph",
        projectId: input.projectId,
        scope: input.scope,
        departmentId: input.departmentId,
        detail: `Workflow edge "${edge.id}" cannot connect node "${edge.source}" to itself.`,
      });
    }
    if (!nodeIds.has(edge.source) || !nodeIds.has(edge.target)) {
      throw new WorkflowGraphError({
        code: "invalid_graph",
        projectId: input.projectId,
        scope: input.scope,
        departmentId: input.departmentId,
        detail: `Workflow edge "${edge.id}" references a missing node.`,
      });
    }
  }
}

function computeGraphContentHash(input: {
  readonly projectId: ProjectId;
  readonly scope: WorkflowGraphScope;
  readonly departmentId: string | null;
  readonly name: string | null;
  readonly nodes: ReadonlyArray<WorkflowGraphNode>;
  readonly edges: ReadonlyArray<WorkflowGraphEdge>;
  readonly escalationPolicy: WorkflowGraphEscalationPolicy;
  readonly version: number;
}): string {
  const canonical = JSON.stringify({
    projectId: input.projectId,
    scope: input.scope,
    departmentId: input.departmentId,
    name: input.name,
    nodes: input.nodes,
    edges: input.edges,
    escalationPolicy: input.escalationPolicy,
    version: input.version,
  });
  return NodeCrypto.createHash("sha256").update(canonical, "utf8").digest("hex");
}

function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).byteLength;
}

function isNodeErrorCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { readonly code?: unknown }).code === code
  );
}

function lstatOrNull(filePath: string): NodeFS.BigIntStats | null {
  try {
    return NodeFS.lstatSync(filePath, { bigint: true });
  } catch (error) {
    if (isNodeErrorCode(error, "ENOENT") || isNodeErrorCode(error, "ENOTDIR")) {
      return null;
    }
    throw error;
  }
}

function isStrictlyInsideRoot(
  platform: NodeJS.Platform,
  resolvedRoot: string,
  resolvedCandidate: string,
): boolean {
  const normalizedRoot = NodePath.resolve(resolvedRoot);
  const normalizedCandidate = NodePath.resolve(resolvedCandidate);
  const rootForCompare = platform === "win32" ? normalizedRoot.toLowerCase() : normalizedRoot;
  const candidateForCompare =
    platform === "win32" ? normalizedCandidate.toLowerCase() : normalizedCandidate;
  const relative = NodePath.relative(rootForCompare, candidateForCompare);
  return (
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(`..${NodePath.sep}`) &&
    !relative.startsWith("../") &&
    !NodePath.isAbsolute(relative)
  );
}

function isWindowsTransientRenameError(error: unknown): boolean {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { readonly code?: unknown }).code;
    if (code === "EBUSY" || code === "EPERM" || code === "EACCES") {
      return true;
    }
  }
  return /\b(?:EBUSY|EPERM|EACCES)\b/i.test(String(error));
}

function emptyDocument(input: {
  readonly projectId: ProjectId;
  readonly scope: WorkflowGraphScope;
  readonly departmentId: string | null;
}): WorkflowGraphDocument {
  return {
    projectId: input.projectId,
    scope: input.scope,
    departmentId: input.departmentId,
    name: null,
    nodes: [],
    edges: [],
    escalationPolicy: "hybrid",
    version: 0,
    updatedAt: null,
    contentHash: null,
    history: [],
  };
}

function verifySafeWorkflowPathsSync(input: {
  readonly platform: NodeJS.Platform;
  readonly stateDir: string;
  readonly projectId: ProjectId;
  readonly projectDigest: string;
  readonly scope?: WorkflowGraphScope | undefined;
  readonly departmentId?: string | null | undefined;
  readonly fileName?: string | undefined;
  readonly requireExisting: boolean;
}): {
  readonly realStateDir: string;
  readonly workflowsDir: string;
  readonly projectDir: string;
  readonly targetFile: string | null;
  readonly stateDirExists: boolean;
  readonly workflowsDirExists: boolean;
  readonly projectDirExists: boolean;
} {
  const escapeError = () =>
    new WorkflowGraphError({
      code: "path_escape",
      projectId: input.projectId,
      ...(input.scope ? { scope: input.scope } : {}),
      ...(input.departmentId !== undefined ? { departmentId: input.departmentId } : {}),
    });

  const resolvedStateDir = NodePath.resolve(input.stateDir);
  let cursor = resolvedStateDir;
  const missingTail: string[] = [];
  while (true) {
    const stat = lstatOrNull(cursor);
    if (stat !== null) {
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw escapeError();
      }
      break;
    }
    const parent = NodePath.dirname(cursor);
    if (parent === cursor) break;
    missingTail.unshift(NodePath.basename(cursor));
    cursor = parent;
  }

  const stateDirExists = missingTail.length === 0;
  if (!stateDirExists && input.requireExisting) {
    const workflowsDir = NodePath.join(resolvedStateDir, WORKFLOWS_SUBDIRECTORY);
    const projectDir = NodePath.join(workflowsDir, input.projectDigest);
    return {
      realStateDir: resolvedStateDir,
      workflowsDir,
      projectDir,
      targetFile: input.fileName ? NodePath.join(projectDir, input.fileName) : null,
      stateDirExists: false,
      workflowsDirExists: false,
      projectDirExists: false,
    };
  }

  const realAnchor = NodeFS.realpathSync(cursor);
  const realStateDir =
    missingTail.length > 0 ? NodePath.join(realAnchor, ...missingTail) : realAnchor;

  if (stateDirExists) {
    const stateStat = lstatOrNull(realStateDir);
    if (!stateStat || stateStat.isSymbolicLink() || !stateStat.isDirectory()) {
      throw escapeError();
    }
  }

  const workflowsDir = NodePath.join(realStateDir, WORKFLOWS_SUBDIRECTORY);
  if (!isStrictlyInsideRoot(input.platform, realStateDir, workflowsDir)) {
    throw escapeError();
  }

  const workflowsDirStat = stateDirExists ? lstatOrNull(workflowsDir) : null;
  let verifiedWorkflowsDir = workflowsDir;
  if (workflowsDirStat !== null) {
    if (workflowsDirStat.isSymbolicLink() || !workflowsDirStat.isDirectory()) {
      throw escapeError();
    }
    verifiedWorkflowsDir = NodeFS.realpathSync(workflowsDir);
    if (!isStrictlyInsideRoot(input.platform, realStateDir, verifiedWorkflowsDir)) {
      throw escapeError();
    }
  }

  const projectDir = NodePath.join(verifiedWorkflowsDir, input.projectDigest);
  if (!isStrictlyInsideRoot(input.platform, verifiedWorkflowsDir, projectDir)) {
    throw escapeError();
  }

  const projectDirStat = workflowsDirStat !== null ? lstatOrNull(projectDir) : null;
  let verifiedProjectDir = projectDir;
  if (projectDirStat !== null) {
    if (projectDirStat.isSymbolicLink() || !projectDirStat.isDirectory()) {
      throw escapeError();
    }
    verifiedProjectDir = NodeFS.realpathSync(projectDir);
    if (!isStrictlyInsideRoot(input.platform, verifiedWorkflowsDir, verifiedProjectDir)) {
      throw escapeError();
    }
  }

  let targetFile: string | null = null;
  if (input.fileName !== undefined) {
    targetFile = NodePath.join(verifiedProjectDir, input.fileName);
    if (!isStrictlyInsideRoot(input.platform, verifiedProjectDir, targetFile)) {
      throw escapeError();
    }
    const fileStat = projectDirStat !== null ? lstatOrNull(targetFile) : null;
    if (fileStat !== null) {
      if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
        throw escapeError();
      }
      const realTarget = NodeFS.realpathSync(targetFile);
      if (!isStrictlyInsideRoot(input.platform, verifiedProjectDir, realTarget)) {
        throw escapeError();
      }
    }
  }

  return {
    realStateDir,
    workflowsDir: verifiedWorkflowsDir,
    projectDir: verifiedProjectDir,
    targetFile,
    stateDirExists,
    workflowsDirExists: workflowsDirStat !== null,
    projectDirExists: projectDirStat !== null,
  };
}

function readStoredDocumentSync(input: {
  readonly filePath: string;
  readonly projectId: ProjectId;
  readonly scope?: WorkflowGraphScope | undefined;
  readonly departmentId?: string | null | undefined;
}): WorkflowGraphDocument | null {
  const stat = lstatOrNull(input.filePath);
  if (stat === null) return null;
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new WorkflowGraphError({
      code: "path_escape",
      projectId: input.projectId,
      ...(input.scope ? { scope: input.scope } : {}),
      ...(input.departmentId !== undefined ? { departmentId: input.departmentId } : {}),
    });
  }
  const sizeBytes = Number(stat.size);
  if (sizeBytes > WORKFLOW_GRAPH_MAX_BYTES) {
    throw new WorkflowGraphError({
      code: "too_large",
      projectId: input.projectId,
      ...(input.scope ? { scope: input.scope } : {}),
      ...(input.departmentId !== undefined ? { departmentId: input.departmentId } : {}),
      sizeBytes,
      maxBytes: WORKFLOW_GRAPH_MAX_BYTES,
    });
  }
  const raw = NodeFS.readFileSync(input.filePath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    throw new WorkflowGraphError({
      code: "io_error",
      projectId: input.projectId,
      ...(input.scope ? { scope: input.scope } : {}),
      ...(input.departmentId !== undefined ? { departmentId: input.departmentId } : {}),
      cause,
    });
  }
  try {
    return decodeWorkflowGraphDocument(parsed);
  } catch (cause) {
    throw new WorkflowGraphError({
      code: "invalid_graph",
      projectId: input.projectId,
      ...(input.scope ? { scope: input.scope } : {}),
      ...(input.departmentId !== undefined ? { departmentId: input.departmentId } : {}),
      detail: "Stored workflow graph JSON does not match the expected schema.",
      cause,
    });
  }
}

function serializeDocumentFittingLimit(input: {
  readonly document: WorkflowGraphDocument;
  readonly projectId: ProjectId;
  readonly scope: WorkflowGraphScope;
  readonly departmentId: string | null;
}): { readonly document: WorkflowGraphDocument; readonly serialized: string } {
  let candidate = input.document;
  let serialized = `${JSON.stringify(candidate, null, 2)}\n`;
  let bytes = utf8ByteLength(serialized);
  if (bytes <= WORKFLOW_GRAPH_MAX_BYTES) {
    return { document: candidate, serialized };
  }

  // Drop oldest history snapshots first so long-lived workflows stay within the 64 KiB cap.
  let trimmedHistory = [...candidate.history];
  while (bytes > WORKFLOW_GRAPH_MAX_BYTES && trimmedHistory.length > 0) {
    trimmedHistory = trimmedHistory.slice(0, trimmedHistory.length - 1);
    candidate = {
      projectId: input.document.projectId,
      scope: input.document.scope,
      departmentId: input.document.departmentId,
      ...(input.document.name !== undefined ? { name: input.document.name } : {}),
      nodes: input.document.nodes,
      edges: input.document.edges,
      escalationPolicy: input.document.escalationPolicy,
      version: input.document.version,
      updatedAt: input.document.updatedAt,
      contentHash: input.document.contentHash,
      history: trimmedHistory,
    };
    serialized = `${JSON.stringify(candidate, null, 2)}\n`;
    bytes = utf8ByteLength(serialized);
  }

  if (bytes > WORKFLOW_GRAPH_MAX_BYTES) {
    throw new WorkflowGraphError({
      code: "too_large",
      projectId: input.projectId,
      scope: input.scope,
      departmentId: input.departmentId,
      sizeBytes: bytes,
      maxBytes: WORKFLOW_GRAPH_MAX_BYTES,
    });
  }

  return { document: candidate, serialized };
}

function snapshotFromDocument(doc: WorkflowGraphDocument): WorkflowGraphSnapshot | null {
  if (doc.version <= 0 || doc.updatedAt === null || doc.contentHash === null) {
    return null;
  }
  return {
    version: doc.version,
    updatedAt: doc.updatedAt,
    contentHash: doc.contentHash,
    ...(doc.name !== undefined ? { name: doc.name } : {}),
    nodes: doc.nodes,
    edges: doc.edges,
    escalationPolicy: doc.escalationPolicy,
  };
}

function formatSummaryForGraphs(graphs: ReadonlyArray<WorkflowGraphDocument>): string {
  const configured = graphs.filter((graph) => graph.version > 0 && graph.nodes.length > 0);
  if (configured.length === 0) return "";

  const lines: string[] = [
    "[Active Project Workflow Graphs]",
    "Follow the active workflow chain below. Use t3_workflow_get / t3_workflow_save to inspect or update graphs.",
  ];

  for (const graph of configured) {
    const scopeTitle =
      graph.scope === "project"
        ? `Project workflow${graph.name ? ` (${graph.name})` : ""} v${graph.version}`
        : `Department "${graph.departmentId}"${graph.name ? ` (${graph.name})` : ""} v${graph.version}`;
    lines.push("", `## ${scopeTitle} [escalation: ${graph.escalationPolicy}]`);

    const nodeDescriptions = graph.nodes.map((node) => {
      const modelTag = [node.driverKind, node.model].filter(Boolean).join("/");
      const meta = [
        node.roleKind,
        modelTag || null,
        node.effort ? `effort:${node.effort}` : null,
        node.threadId ? `thread:${node.threadId}` : null,
      ]
        .filter(Boolean)
        .join(", ");
      return `${node.label} (${meta})`;
    });
    lines.push(`- Nodes: ${nodeDescriptions.join(" | ")}`);

    if (graph.edges.length > 0) {
      const labelById = new Map(graph.nodes.map((node) => [node.id, node.label]));
      const edgeDescriptions = graph.edges.map((edge) => {
        const from = labelById.get(edge.source) ?? edge.source;
        const to = labelById.get(edge.target) ?? edge.target;
        return `${from} -[${edge.kind}]-> ${to}`;
      });
      lines.push(`- Flow: ${edgeDescriptions.join("; ")}`);
    }

    const warnings = evaluateWorkflowCrossModelConflicts(graph.nodes, graph.edges);
    if (warnings.length > 0) {
      lines.push(
        `- Cross-model review warnings (${warnings.length}): ${warnings
          .map((warning) => warning.message)
          .join(" ")}`,
      );
    }
  }

  const joined = lines.join("\n").trim();
  if (joined.length <= WORKFLOW_GRAPH_SUMMARY_MAX_CHARS) {
    return joined;
  }
  const suffix = "\n…[truncated]";
  return `${joined.slice(0, Math.max(0, WORKFLOW_GRAPH_SUMMARY_MAX_CHARS - suffix.length)).trimEnd()}${suffix}`;
}

export class WorkflowGraphService extends Context.Service<
  WorkflowGraphService,
  {
    readonly getGraph: (
      input: GetWorkflowGraphInput,
    ) => Effect.Effect<GetWorkflowGraphResult, WorkflowGraphError>;
    readonly listGraphs: (
      input: ListWorkflowGraphsInput,
    ) => Effect.Effect<ListWorkflowGraphsResult, WorkflowGraphError>;
    readonly saveGraph: (
      input: SaveWorkflowGraphInput,
    ) => Effect.Effect<SaveWorkflowGraphResult, WorkflowGraphError>;
    readonly rollbackGraph: (
      input: RollbackWorkflowGraphInput,
    ) => Effect.Effect<RollbackWorkflowGraphResult, WorkflowGraphError>;
    readonly buildFreshSessionWorkflowSummary: (projectId: ProjectId) => Effect.Effect<string>;
  }
>()("t3/workflows/WorkflowGraphService") {}

const make = Effect.fn("WorkflowGraphService.make")(function* (
  options?: WorkflowGraphServiceOptions,
) {
  const platform = yield* HostProcess.Platform;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const projectStore = yield* ProjectStore.ProjectStoreV2;

  const scopeLocks = new Map<string, Semaphore.Semaphore>();
  const scopeLocksGuard = yield* Semaphore.make(1);
  const renameSync = options?.renameSync ?? NodeFS.renameSync;
  let stagingNonce = 0;

  const getScopeSemaphore = (scopeKey: string): Effect.Effect<Semaphore.Semaphore> =>
    scopeLocksGuard.withPermits(1)(
      Effect.gen(function* () {
        let existing = scopeLocks.get(scopeKey);
        if (existing === undefined) {
          existing = yield* Semaphore.make(1);
          scopeLocks.set(scopeKey, existing);
        }
        return existing;
      }),
    );

  const withScopeLock = <A, E, R>(
    scopeKey: string,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> =>
    getScopeSemaphore(scopeKey).pipe(
      Effect.flatMap((semaphore) => semaphore.withPermits(1)(effect)),
    );

  const resolveProjectAccess = Effect.fnUntraced(function* (
    projectId: ProjectId,
    scope?: WorkflowGraphScope,
    departmentId?: string | null,
  ): Effect.fn.Return<{ readonly writable: boolean }, WorkflowGraphError> {
    const project = yield* projectStore.get(projectId).pipe(
      Effect.mapError(
        (cause) =>
          new WorkflowGraphError({
            code: "io_error",
            projectId,
            ...(scope ? { scope } : {}),
            ...(departmentId !== undefined ? { departmentId } : {}),
            cause,
          }),
      ),
    );
    if (Option.isNone(project) || project.value.deletedAt !== null) {
      return yield* new WorkflowGraphError({
        code: "not_found",
        projectId,
        ...(scope ? { scope } : {}),
        ...(departmentId !== undefined ? { departmentId } : {}),
      });
    }
    return { writable: project.value.archivedAt === null };
  });

  const assertProjectWritable = Effect.fnUntraced(function* (
    projectId: ProjectId,
    scope: WorkflowGraphScope,
    departmentId: string | null,
  ): Effect.fn.Return<void, WorkflowGraphError> {
    const access = yield* resolveProjectAccess(projectId, scope, departmentId);
    if (!access.writable) {
      return yield* new WorkflowGraphError({
        code: "read_only",
        projectId,
        scope,
        departmentId,
      });
    }
  });

  const commitWriteSync = (input: {
    readonly projectId: ProjectId;
    readonly projectDigest: string;
    readonly scope: WorkflowGraphScope;
    readonly departmentId: string | null;
    readonly expectedHash: string | null | undefined;
    readonly nowMs: number;
    readonly buildNextDocument: (current: WorkflowGraphDocument) => WorkflowGraphDocument;
  }): WorkflowGraphDocument => {
    const fileName = fileNameForScope(input.scope, input.departmentId);
    const checked = verifySafeWorkflowPathsSync({
      platform,
      stateDir: serverConfig.stateDir,
      projectId: input.projectId,
      projectDigest: input.projectDigest,
      scope: input.scope,
      departmentId: input.departmentId,
      fileName,
      requireExisting: false,
    });

    const existingDoc =
      checked.projectDirExists && checked.targetFile !== null
        ? readStoredDocumentSync({
            filePath: checked.targetFile,
            projectId: input.projectId,
            scope: input.scope,
            departmentId: input.departmentId,
          })
        : null;
    const currentDoc =
      existingDoc ??
      emptyDocument({
        projectId: input.projectId,
        scope: input.scope,
        departmentId: input.departmentId,
      });
    const expectedExistingHash = currentDoc.contentHash;

    if (input.expectedHash !== undefined && expectedExistingHash !== input.expectedHash) {
      throw new WorkflowGraphError({
        code: "conflict",
        projectId: input.projectId,
        scope: input.scope,
        departmentId: input.departmentId,
      });
    }

    const rawNextDoc = input.buildNextDocument(currentDoc);
    const { document: nextDoc, serialized } = serializeDocumentFittingLimit({
      document: rawNextDoc,
      projectId: input.projectId,
      scope: input.scope,
      departmentId: input.departmentId,
    });

    const escapeError = () =>
      new WorkflowGraphError({
        code: "path_escape",
        projectId: input.projectId,
        scope: input.scope,
        departmentId: input.departmentId,
      });

    if (!checked.stateDirExists) {
      NodeFS.mkdirSync(checked.realStateDir, { recursive: true, mode: 0o700 });
    }
    const stateStatAfter = lstatOrNull(checked.realStateDir);
    if (!stateStatAfter || stateStatAfter.isSymbolicLink() || !stateStatAfter.isDirectory()) {
      throw escapeError();
    }
    const verifiedStateDir = NodeFS.realpathSync(checked.realStateDir);

    const workflowsDir = NodePath.join(verifiedStateDir, WORKFLOWS_SUBDIRECTORY);
    if (!isStrictlyInsideRoot(platform, verifiedStateDir, workflowsDir)) {
      throw escapeError();
    }
    const workflowsStatBefore = lstatOrNull(workflowsDir);
    if (workflowsStatBefore === null) {
      NodeFS.mkdirSync(workflowsDir, { mode: 0o700 });
    } else if (workflowsStatBefore.isSymbolicLink() || !workflowsStatBefore.isDirectory()) {
      throw escapeError();
    }
    const verifiedWorkflowsDir = NodeFS.realpathSync(workflowsDir);
    if (!isStrictlyInsideRoot(platform, verifiedStateDir, verifiedWorkflowsDir)) {
      throw escapeError();
    }
    const workflowsDirStat = NodeFS.lstatSync(verifiedWorkflowsDir, { bigint: true });
    const workflowsDirIdentity: FsIdentity = {
      dev: workflowsDirStat.dev,
      ino: workflowsDirStat.ino,
    };

    const projectDir = NodePath.join(verifiedWorkflowsDir, input.projectDigest);
    if (!isStrictlyInsideRoot(platform, verifiedWorkflowsDir, projectDir)) {
      throw escapeError();
    }
    const projectDirStatBefore = lstatOrNull(projectDir);
    if (projectDirStatBefore === null) {
      NodeFS.mkdirSync(projectDir, { mode: 0o700 });
    } else if (projectDirStatBefore.isSymbolicLink() || !projectDirStatBefore.isDirectory()) {
      throw escapeError();
    }
    const verifiedProjectDir = NodeFS.realpathSync(projectDir);
    if (!isStrictlyInsideRoot(platform, verifiedWorkflowsDir, verifiedProjectDir)) {
      throw escapeError();
    }
    const projectDirStat = NodeFS.lstatSync(verifiedProjectDir, { bigint: true });
    const dirIdentity: FsIdentity = { dev: projectDirStat.dev, ino: projectDirStat.ino };

    const finalPath = NodePath.join(verifiedProjectDir, fileName);
    const existingTargetStat = lstatOrNull(finalPath);
    if (
      existingTargetStat !== null &&
      (existingTargetStat.isSymbolicLink() || !existingTargetStat.isFile())
    ) {
      throw escapeError();
    }

    stagingNonce += 1;
    const tempPath = NodePath.join(
      verifiedProjectDir,
      `.${fileName}.${process.pid}.${input.nowMs}.${stagingNonce}.tmp`,
    );
    const openFlags =
      NodeFS.constants.O_WRONLY |
      NodeFS.constants.O_CREAT |
      NodeFS.constants.O_EXCL |
      (typeof NodeFS.constants.O_NOFOLLOW === "number" ? NodeFS.constants.O_NOFOLLOW : 0);

    let fd: number | null = null;
    let tempCreated = false;
    let tempIdentity: FsIdentity | null = null;
    let renamed = false;

    try {
      fd = NodeFS.openSync(tempPath, openFlags, 0o600);
      tempCreated = true;
      const tempStat = NodeFS.fstatSync(fd, { bigint: true });
      tempIdentity = { dev: tempStat.dev, ino: tempStat.ino };
      NodeFS.writeFileSync(fd, serialized, "utf8");
      NodeFS.fsyncSync(fd);
      NodeFS.closeSync(fd);
      fd = null;

      let attempt = 0;
      while (true) {
        const workflowsCheck = lstatOrNull(verifiedWorkflowsDir);
        if (
          !workflowsCheck ||
          workflowsCheck.isSymbolicLink() ||
          workflowsCheck.dev !== workflowsDirIdentity.dev ||
          workflowsCheck.ino !== workflowsDirIdentity.ino
        ) {
          throw escapeError();
        }
        const dirCheck = lstatOrNull(verifiedProjectDir);
        if (
          !dirCheck ||
          dirCheck.isSymbolicLink() ||
          dirCheck.dev !== dirIdentity.dev ||
          dirCheck.ino !== dirIdentity.ino
        ) {
          throw escapeError();
        }
        const tempCheck = lstatOrNull(tempPath);
        if (
          !tempCheck ||
          tempCheck.isSymbolicLink() ||
          tempCheck.dev !== tempIdentity.dev ||
          tempCheck.ino !== tempIdentity.ino
        ) {
          throw escapeError();
        }
        const latestDiskDoc = readStoredDocumentSync({
          filePath: finalPath,
          projectId: input.projectId,
          scope: input.scope,
          departmentId: input.departmentId,
        });
        const latestDiskHash = latestDiskDoc?.contentHash ?? null;
        if (
          (input.expectedHash !== undefined && latestDiskHash !== input.expectedHash) ||
          latestDiskHash !== expectedExistingHash
        ) {
          throw new WorkflowGraphError({
            code: "conflict",
            projectId: input.projectId,
            scope: input.scope,
            departmentId: input.departmentId,
          });
        }

        try {
          renameSync(tempPath, finalPath);
          renamed = true;
          break;
        } catch (renameErr) {
          if (
            platform === "win32" &&
            isWindowsTransientRenameError(renameErr) &&
            attempt < WINDOWS_RENAME_RETRY_DELAYS_MS.length
          ) {
            const delay = WINDOWS_RENAME_RETRY_DELAYS_MS[attempt]!;
            attempt += 1;
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
            continue;
          }
          throw renameErr;
        }
      }
    } finally {
      if (fd !== null) {
        try {
          NodeFS.closeSync(fd);
        } catch {
          // Ignore close error on cleanup path.
        }
      }
      if (tempCreated && !renamed && tempIdentity !== null) {
        try {
          const dirCheck = lstatOrNull(verifiedProjectDir);
          const fileCheck = lstatOrNull(tempPath);
          if (
            dirCheck &&
            !dirCheck.isSymbolicLink() &&
            dirCheck.dev === dirIdentity.dev &&
            dirCheck.ino === dirIdentity.ino &&
            fileCheck &&
            !fileCheck.isSymbolicLink() &&
            fileCheck.dev === tempIdentity.dev &&
            fileCheck.ino === tempIdentity.ino
          ) {
            NodeFS.unlinkSync(tempPath);
          }
        } catch {
          // Ignore unlink error on cleanup path.
        }
      }
    }

    return nextDoc;
  };

  const readAllProjectGraphsSync = (projectId: ProjectId): ReadonlyArray<WorkflowGraphDocument> => {
    const projectDigest = hashProjectId(projectId);
    const checked = verifySafeWorkflowPathsSync({
      platform,
      stateDir: serverConfig.stateDir,
      projectId,
      projectDigest,
      requireExisting: true,
    });
    if (!checked.stateDirExists || !checked.workflowsDirExists || !checked.projectDirExists) {
      return [];
    }

    const entries = NodeFS.readdirSync(checked.projectDir, { withFileTypes: true });
    const graphs: WorkflowGraphDocument[] = [];
    for (const entry of entries) {
      if (entry.name.startsWith(".") || !entry.name.endsWith(".json")) continue;
      const fullPath = NodePath.join(checked.projectDir, entry.name);
      if (!isStrictlyInsideRoot(platform, checked.projectDir, fullPath)) {
        throw new WorkflowGraphError({ code: "path_escape", projectId });
      }
      const doc = readStoredDocumentSync({ filePath: fullPath, projectId });
      if (doc !== null) {
        graphs.push(doc);
      }
    }

    graphs.sort((left, right) => {
      if (left.scope !== right.scope) {
        return left.scope === "project" ? -1 : 1;
      }
      return (left.departmentId ?? "").localeCompare(right.departmentId ?? "");
    });
    return graphs;
  };

  const getGraph = Effect.fn("WorkflowGraphService.getGraph")(function* (
    input: GetWorkflowGraphInput,
  ): Effect.fn.Return<GetWorkflowGraphResult, WorkflowGraphError> {
    const normalized = yield* Effect.try({
      try: () => normalizeScope(input),
      catch: (error) =>
        isWorkflowGraphError(error)
          ? error
          : new WorkflowGraphError({
              code: "invalid_graph",
              projectId: input.projectId,
              cause: error,
            }),
    });
    const access = yield* resolveProjectAccess(
      input.projectId,
      normalized.scope,
      normalized.departmentId,
    );
    const projectDigest = hashProjectId(input.projectId);
    const fileName = fileNameForScope(normalized.scope, normalized.departmentId);

    const existing = yield* Effect.try({
      try: () => {
        const checked = verifySafeWorkflowPathsSync({
          platform,
          stateDir: serverConfig.stateDir,
          projectId: input.projectId,
          projectDigest,
          scope: normalized.scope,
          departmentId: normalized.departmentId,
          fileName,
          requireExisting: true,
        });
        if (
          !checked.stateDirExists ||
          !checked.workflowsDirExists ||
          !checked.projectDirExists ||
          checked.targetFile === null
        ) {
          return null;
        }
        return readStoredDocumentSync({
          filePath: checked.targetFile,
          projectId: input.projectId,
          scope: normalized.scope,
          departmentId: normalized.departmentId,
        });
      },
      catch: (error) =>
        isWorkflowGraphError(error)
          ? error
          : new WorkflowGraphError({
              code: "io_error",
              projectId: input.projectId,
              scope: normalized.scope,
              departmentId: normalized.departmentId,
              cause: error,
            }),
    });

    const document =
      existing ??
      emptyDocument({
        projectId: input.projectId,
        scope: normalized.scope,
        departmentId: normalized.departmentId,
      });

    return {
      writable: access.writable,
      exists: existing !== null,
      document,
      crossModelWarnings: [...evaluateWorkflowCrossModelConflicts(document.nodes, document.edges)],
    };
  });

  const listGraphs = Effect.fn("WorkflowGraphService.listGraphs")(function* (
    input: ListWorkflowGraphsInput,
  ): Effect.fn.Return<ListWorkflowGraphsResult, WorkflowGraphError> {
    const access = yield* resolveProjectAccess(input.projectId);
    const graphs = yield* Effect.try({
      try: () => readAllProjectGraphsSync(input.projectId),
      catch: (error) =>
        isWorkflowGraphError(error)
          ? error
          : new WorkflowGraphError({ code: "io_error", projectId: input.projectId, cause: error }),
    });
    return {
      projectId: input.projectId,
      writable: access.writable,
      graphs: [...graphs],
    };
  });

  const saveGraph = Effect.fn("WorkflowGraphService.saveGraph")(function* (
    input: SaveWorkflowGraphInput,
  ): Effect.fn.Return<SaveWorkflowGraphResult, WorkflowGraphError> {
    const normalized = yield* Effect.try({
      try: () => {
        const scopeInfo = normalizeScope(input);
        validateGraphTopology({
          projectId: input.projectId,
          scope: scopeInfo.scope,
          departmentId: scopeInfo.departmentId,
          nodes: input.nodes,
          edges: input.edges,
        });
        return scopeInfo;
      },
      catch: (error) =>
        isWorkflowGraphError(error)
          ? error
          : new WorkflowGraphError({
              code: "invalid_graph",
              projectId: input.projectId,
              cause: error,
            }),
    });

    yield* assertProjectWritable(input.projectId, normalized.scope, normalized.departmentId);

    const projectDigest = hashProjectId(input.projectId);
    const scopeKey = `${input.projectId}:${normalized.scope}:${normalized.departmentId ?? ""}`;

    const document = yield* withScopeLock(
      scopeKey,
      Effect.gen(function* () {
        const nowMs = yield* Clock.currentTimeMillis;
        // Re-verify project archive/delete state inside the lock immediately before disk commit.
        yield* assertProjectWritable(input.projectId, normalized.scope, normalized.departmentId);

        return yield* Effect.try({
          try: () =>
            commitWriteSync({
              projectId: input.projectId,
              projectDigest,
              scope: normalized.scope,
              departmentId: normalized.departmentId,
              expectedHash: input.expectedHash,
              nowMs,
              buildNextDocument: (current) => {
                const previousSnapshot = snapshotFromDocument(current);
                const nextHistory = [
                  ...(previousSnapshot ? [previousSnapshot] : []),
                  ...current.history,
                ].slice(0, WORKFLOW_GRAPH_HISTORY_LIMIT);
                const nextVersion = current.version + 1;
                const nextName = input.name === undefined ? (current.name ?? null) : input.name;
                const nextPolicy = input.escalationPolicy ?? current.escalationPolicy;
                const updatedAt = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
                const contentHash = computeGraphContentHash({
                  projectId: input.projectId,
                  scope: normalized.scope,
                  departmentId: normalized.departmentId,
                  name: nextName,
                  nodes: input.nodes,
                  edges: input.edges,
                  escalationPolicy: nextPolicy,
                  version: nextVersion,
                });
                return {
                  projectId: input.projectId,
                  scope: normalized.scope,
                  departmentId: normalized.departmentId,
                  name: nextName,
                  nodes: [...input.nodes],
                  edges: [...input.edges],
                  escalationPolicy: nextPolicy,
                  version: nextVersion,
                  updatedAt,
                  contentHash,
                  history: nextHistory,
                };
              },
            }),
          catch: (error) =>
            isWorkflowGraphError(error)
              ? error
              : new WorkflowGraphError({
                  code: "io_error",
                  projectId: input.projectId,
                  scope: normalized.scope,
                  departmentId: normalized.departmentId,
                  cause: error,
                }),
        });
      }),
    );

    return {
      document,
      crossModelWarnings: [...evaluateWorkflowCrossModelConflicts(document.nodes, document.edges)],
    };
  });

  const rollbackGraph = Effect.fn("WorkflowGraphService.rollbackGraph")(function* (
    input: RollbackWorkflowGraphInput,
  ): Effect.fn.Return<RollbackWorkflowGraphResult, WorkflowGraphError> {
    const normalized = yield* Effect.try({
      try: () => normalizeScope(input),
      catch: (error) =>
        isWorkflowGraphError(error)
          ? error
          : new WorkflowGraphError({
              code: "invalid_graph",
              projectId: input.projectId,
              cause: error,
            }),
    });

    yield* assertProjectWritable(input.projectId, normalized.scope, normalized.departmentId);

    const projectDigest = hashProjectId(input.projectId);
    const scopeKey = `${input.projectId}:${normalized.scope}:${normalized.departmentId ?? ""}`;
    let rolledBackFromVersion = 0;

    const document = yield* withScopeLock(
      scopeKey,
      Effect.gen(function* () {
        const nowMs = yield* Clock.currentTimeMillis;
        yield* assertProjectWritable(input.projectId, normalized.scope, normalized.departmentId);

        return yield* Effect.try({
          try: () =>
            commitWriteSync({
              projectId: input.projectId,
              projectDigest,
              scope: normalized.scope,
              departmentId: normalized.departmentId,
              expectedHash: input.expectedHash,
              nowMs,
              buildNextDocument: (current) => {
                if (current.version === 0) {
                  throw new WorkflowGraphError({
                    code: "not_found",
                    projectId: input.projectId,
                    scope: normalized.scope,
                    departmentId: normalized.departmentId,
                  });
                }
                const target = current.history.find(
                  (snapshot) => snapshot.version === input.targetVersion,
                );
                if (!target) {
                  throw new WorkflowGraphError({
                    code: "version_not_found",
                    projectId: input.projectId,
                    scope: normalized.scope,
                    departmentId: normalized.departmentId,
                    detail: `Version v${input.targetVersion} was not found in workflow graph history.`,
                  });
                }
                rolledBackFromVersion = current.version;
                const previousSnapshot = snapshotFromDocument(current);
                const nextHistory = [
                  ...(previousSnapshot ? [previousSnapshot] : []),
                  ...current.history,
                ].slice(0, WORKFLOW_GRAPH_HISTORY_LIMIT);
                const nextVersion = current.version + 1;
                const nextName = target.name ?? null;
                const updatedAt = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
                const contentHash = computeGraphContentHash({
                  projectId: input.projectId,
                  scope: normalized.scope,
                  departmentId: normalized.departmentId,
                  name: nextName,
                  nodes: target.nodes,
                  edges: target.edges,
                  escalationPolicy: target.escalationPolicy,
                  version: nextVersion,
                });
                return {
                  projectId: input.projectId,
                  scope: normalized.scope,
                  departmentId: normalized.departmentId,
                  name: nextName,
                  nodes: [...target.nodes],
                  edges: [...target.edges],
                  escalationPolicy: target.escalationPolicy,
                  version: nextVersion,
                  updatedAt,
                  contentHash,
                  history: nextHistory,
                };
              },
            }),
          catch: (error) =>
            isWorkflowGraphError(error)
              ? error
              : new WorkflowGraphError({
                  code: "io_error",
                  projectId: input.projectId,
                  scope: normalized.scope,
                  departmentId: normalized.departmentId,
                  cause: error,
                }),
        });
      }),
    );

    return {
      document,
      rolledBackFromVersion,
      restoredVersion: input.targetVersion,
      crossModelWarnings: [...evaluateWorkflowCrossModelConflicts(document.nodes, document.edges)],
    };
  });

  const buildFreshSessionWorkflowSummary = Effect.fn(
    "WorkflowGraphService.buildFreshSessionWorkflowSummary",
  )(function* (projectId: ProjectId): Effect.fn.Return<string> {
    const project = yield* projectStore
      .get(projectId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(project) || project.value.deletedAt !== null) {
      return "";
    }

    const graphs = yield* Effect.try({
      try: () => readAllProjectGraphsSync(projectId),
      catch: (error) =>
        isWorkflowGraphError(error)
          ? error
          : new WorkflowGraphError({ code: "io_error", projectId, cause: error }),
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Failed to read project workflow graphs for fresh session summary", {
          projectId,
          cause,
        }).pipe(Effect.as([] as ReadonlyArray<WorkflowGraphDocument>)),
      ),
    );

    return formatSummaryForGraphs(graphs);
  });

  return WorkflowGraphService.of({
    getGraph,
    listGraphs,
    saveGraph,
    rollbackGraph,
    buildFreshSessionWorkflowSummary,
  });
});

export const layer = Layer.effect(WorkflowGraphService, make());

export const layerWithOptions = (options: WorkflowGraphServiceOptions) =>
  Layer.effect(WorkflowGraphService, make(options));
