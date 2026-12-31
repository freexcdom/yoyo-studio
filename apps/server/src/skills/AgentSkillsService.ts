// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  AGENT_SKILL_MAX_BYTES,
  AGENT_SKILL_MAX_IMPORT_BYTES,
  AGENT_SKILL_MAX_IMPORT_FILES,
  AgentSkillError,
  estimateAgentSkillCatalogTokens,
  isValidAgentSkillSlug,
  type AgentSkillActivationMode,
  type AgentSkillCatalogMeta,
  type AgentSkillProvider,
  type AgentSkillTarget,
  type AutoDescribeAgentSkillsInput,
  type AutoDescribeAgentSkillsResult,
  type AutoDescribedAgentSkillItem,
  type BuiltinAgentSkillLocation,
  type DeleteAgentSkillInput,
  type DeleteAgentSkillResult,
  type GlobalAgentSkillLocation,
  type ImportAgentSkillInput,
  type ImportAgentSkillResult,
  type ListAgentSkillsInput,
  type ListAgentSkillsResult,
  type ManagedAgentSkillProjectSummary,
  type ManagedAgentSkillSummary,
  type ProjectAgentSkillLocation,
  type ProjectId,
  type ProviderDriverKind,
  type ReadAgentSkillInput,
  type ReadAgentSkillResult,
  type ServerSettings,
  type SyncGlobalAgentSkillInput,
  type SyncGlobalAgentSkillResult,
  type ThreadToolOverrides,
  type UpdateAgentSkillCatalogMetaInput,
  type UpdateAgentSkillCatalogMetaResult,
  type WriteAgentSkillInput,
  type WriteAgentSkillResult,
} from "@t3tools/contracts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { isSkillDisabled } from "@t3tools/shared/agentTools";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { parse as parseYamlDocument } from "yaml";

import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { resolveAntigravityUserHome } from "../provider/Drivers/AntigravitySkills.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import {
  analyzeSkillForCatalogMeta,
  hasHumanCatalogDescription,
  mergeAutoDescribedCatalogMeta,
  sanitizeCatalogMeta,
  skillCatalogKeyForTarget,
} from "./skillCatalogAnalyzer.ts";
import {
  normalizeSkillDisableKey,
  resolveSkillActivationModeForSkill,
} from "./skillDisableFilter.ts";
import {
  ON_DEMAND_SKILL_MAX_COUNT,
  extractInvokedSkillTokens,
  formatOnDemandStandbySkillsContext,
  type OnDemandStandbySkillPayload,
} from "./standbySkillPrompt.ts";
import {
  decodeStrictBase64,
  extractSkillFilesFromZipBuffer,
  fetchGitHubSkillPackage,
  normalizePastedSkillMarkdown,
  prepareSkillImportFromBase64Files,
  validateImportRelativePath,
  type PreparedImportFile,
  type PreparedSkillImportPackage,
} from "./skillImportSupport.ts";

const utf8Encoder = new TextEncoder();
const SKILL_FILENAME = "SKILL.md";
const CATALOG_FILENAME = "skills-catalog.json";
const MAX_COMPANION_SCAN_DEPTH = 8;
const MAX_COMPANION_SCAN_ENTRIES = 500;
const MAX_ARCHIVE_BASE64_BYTES = 20 * 1024 * 1024;
const ALL_GLOBAL_LOCATIONS: ReadonlyArray<GlobalAgentSkillLocation> = [
  "antigravity",
  "codex",
  "claudeAgent",
];
const WINDOWS_RENAME_RETRY_DELAYS_MS = [30, 80, 150] as const;
const isAgentSkillError = Schema.is(AgentSkillError);

function readAntigravityProfileBuiltinSkillDirs(agProvidersDir: string): ReadonlyArray<string> {
  const dirs: string[] = [];
  try {
    const entries = NodeFS.readdirSync(agProvidersDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const candidate = NodePath.join(
        agProvidersDir,
        entry.name,
        "antigravity-acp",
        "builtin",
        "skills",
      );
      const stat = lstatOrNull(candidate);
      if (stat?.isDirectory() && !stat.isSymbolicLink()) {
        dirs.push(candidate);
      }
    }
  } catch {
    // Provider profile dir may not exist on fresh environments.
  }
  return dirs;
}

function normalizeContentForHash(content: string): string {
  return content.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function computeContentHashSync(content: string): string {
  return NodeCrypto.createHash("sha256")
    .update(normalizeContentForHash(content), "utf8")
    .digest("hex");
}

function countLines(content: string): number {
  const normalized = normalizeContentForHash(content);
  if (normalized.length === 0) return 0;
  const trimmed = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
  return trimmed.length === 0 ? 1 : trimmed.split("\n").length;
}

function readEnvironmentVariable(
  environment: NodeJS.ProcessEnv,
  name: string,
  platform: NodeJS.Platform,
): string | undefined {
  if (platform !== "win32") {
    const value = environment[name]?.trim();
    return value ? value : undefined;
  }
  const expected = name.toUpperCase();
  for (const [key, raw] of Object.entries(environment)) {
    if (key.toUpperCase() === expected) {
      const value = raw?.trim();
      if (value) return value;
    }
  }
  return undefined;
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

function parseSkillFrontmatter(
  content: string,
  fallbackSlug: string,
): {
  readonly name: string;
  readonly displayName: string;
  readonly description: string;
} {
  const normalized = content.replace(/^\uFEFF/, "");
  let name = fallbackSlug;
  let description = "";

  if (normalized.startsWith("---")) {
    const secondFence = normalized.indexOf("\n---", 3);
    if (secondFence !== -1) {
      const yamlBody = normalized.slice(3, secondFence).trim();
      try {
        const parsed = parseYamlDocument(yamlBody) as Record<string, unknown> | null;
        if (parsed && typeof parsed === "object") {
          if (typeof parsed.name === "string" && parsed.name.trim().length > 0) {
            name = parsed.name.trim();
          }
          if (typeof parsed.description === "string" && parsed.description.trim().length > 0) {
            description = parsed.description.trim();
          }
        }
      } catch {
        // Malformed frontmatter falls back cleanly to slug + empty description.
      }
    }
  }

  return {
    name,
    displayName: name,
    description,
  };
}

function visibleProvidersForTarget(target: AgentSkillTarget): ReadonlyArray<AgentSkillProvider> {
  switch (target.scope) {
    case "global":
      return [target.location];
    case "project":
      return target.location === "agents" ? ["codex", "antigravity"] : ["claudeAgent"];
    case "builtin":
      return [target.location];
  }
}

function formatSkillId(target: AgentSkillTarget): string {
  switch (target.scope) {
    case "global":
      return `global:${target.location}:${target.skillSlug}`;
    case "project":
      return `project:${target.projectId}:${target.location}:${target.skillSlug}`;
    case "builtin":
      return `builtin:${target.location}:${target.skillSlug}`;
  }
}

function formatTargetLabel(target: AgentSkillTarget): string {
  return formatSkillId(target);
}

function resolveGlobalSkillMode(
  settings: Pick<ServerSettings, "disabledGlobalSkillNames" | "standbyGlobalSkillNames">,
  name: string,
  slug: string,
): AgentSkillActivationMode {
  return resolveSkillActivationModeForSkill({
    settings: {
      disabledGlobalSkillNames: settings.disabledGlobalSkillNames,
      standbyGlobalSkillNames: settings.standbyGlobalSkillNames,
      disabledSkillsByProject: {},
    },
    name,
    slug,
    projectId: null,
  });
}

function projectIdsMatchingSkill(
  record: Readonly<Record<string, ReadonlyArray<string>>>,
  name: string,
  slug: string,
): ReadonlyArray<ProjectId> {
  const nameKey = normalizeSkillDisableKey(name);
  const slugKey = normalizeSkillDisableKey(slug);
  const ids: ProjectId[] = [];
  for (const [projectId, entries] of Object.entries(record)) {
    const matched = entries.some((entry) => {
      const key = normalizeSkillDisableKey(entry);
      return key === nameKey || key === slugKey;
    });
    if (matched) {
      ids.push(projectId as ProjectId);
    }
  }
  return ids;
}

export class AgentSkillsService extends Context.Service<
  AgentSkillsService,
  {
    readonly listSkills: (
      input: ListAgentSkillsInput,
    ) => Effect.Effect<ListAgentSkillsResult, AgentSkillError>;
    readonly readSkill: (
      input: ReadAgentSkillInput,
    ) => Effect.Effect<ReadAgentSkillResult, AgentSkillError>;
    readonly writeSkill: (
      input: WriteAgentSkillInput,
    ) => Effect.Effect<WriteAgentSkillResult, AgentSkillError>;
    readonly deleteSkill: (
      input: DeleteAgentSkillInput,
    ) => Effect.Effect<DeleteAgentSkillResult, AgentSkillError>;
    readonly updateCatalogMeta: (
      input: UpdateAgentSkillCatalogMetaInput,
    ) => Effect.Effect<UpdateAgentSkillCatalogMetaResult, AgentSkillError>;
    readonly autoDescribeSkills: (
      input: AutoDescribeAgentSkillsInput,
    ) => Effect.Effect<AutoDescribeAgentSkillsResult, AgentSkillError>;
    readonly importSkill: (
      input: ImportAgentSkillInput,
    ) => Effect.Effect<ImportAgentSkillResult, AgentSkillError>;
    readonly syncGlobalSkill: (
      input: SyncGlobalAgentSkillInput,
    ) => Effect.Effect<SyncGlobalAgentSkillResult, AgentSkillError>;
    readonly buildOnDemandStandbySkillContext: (input: {
      readonly text: string | ReadonlyArray<string>;
      readonly projectId: ProjectId | null;
      readonly toolOverrides?: ThreadToolOverrides | undefined;
      readonly providerDriver?: ProviderDriverKind | undefined;
    }) => Effect.Effect<string>;
  }
>()("t3/skills/AgentSkillsService") {}

interface ResolvedSkillRoot {
  readonly rootDir: string;
  readonly displayPrefix: string;
  readonly writable: boolean;
  readonly boundaryDir?: string;
  readonly projectId?: ProjectId;
  readonly projectTitle?: string;
}

export interface AgentSkillsServiceOptions {
  /** Optional explicit builtin roots for deterministic testing or custom deployments. */
  readonly builtinRoots?: Partial<Record<BuiltinAgentSkillLocation, ReadonlyArray<string>>>;
  /** Optional sync rename override for deterministic concurrency and retry testing. */
  readonly renameSync?: (oldPath: string, newPath: string) => void;
  /** Optional explicit catalog metadata file path for isolated tests. */
  readonly catalogFilePath?: string;
  /** Optional fetch implementation for deterministic remote GitHub import tests. */
  readonly fetchImpl?: typeof fetch;
  /** Optional AI enrichment hook for skill catalog auto-description. */
  readonly describeWithAi?: (input: {
    readonly slug: string;
    readonly name: string;
    readonly description: string;
    readonly content: string;
    readonly locale?: string | undefined;
  }) => Effect.Effect<Partial<AgentSkillCatalogMeta> | null>;
  /** Optional test hook invoked whenever standby lookup reads a skill header or full body. */
  readonly onStandbySkillFileAccess?: (input: {
    readonly kind: "header" | "body";
    readonly skillFile: string;
  }) => void;
}

const isNodeErrorCode = (error: unknown, code: string): boolean =>
  typeof error === "object" &&
  error !== null &&
  "code" in error &&
  (error as { readonly code?: unknown }).code === code;

const lstatOrNull = (filePath: string): NodeFS.BigIntStats | null => {
  try {
    return NodeFS.lstatSync(filePath, { bigint: true });
  } catch (error) {
    if (isNodeErrorCode(error, "ENOENT") || isNodeErrorCode(error, "ENOTDIR")) {
      return null;
    }
    throw error;
  }
};

const make = Effect.fn("AgentSkillsService.make")(function* (options?: AgentSkillsServiceOptions) {
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const environment = yield* HostProcess.Environment;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const projectStore = yield* ProjectStore.ProjectStoreV2;
  const serverSettings = yield* ServerSettingsService.ServerSettingsService;
  const serverConfigOption = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const providerRegistryOption = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);

  const pathLocks = new Map<string, Semaphore.Semaphore>();
  const pathLocksGuard = yield* Semaphore.make(1);
  const frontmatterNameCache = new Map<
    string,
    { readonly mtimeMs: bigint; readonly size: bigint; readonly name: string }
  >();
  const renameSync = options?.renameSync ?? NodeFS.renameSync;
  let stagingNonce = 0;

  const catalogFilePath: string | null =
    options?.catalogFilePath !== undefined
      ? path.resolve(options.catalogFilePath)
      : Option.isSome(serverConfigOption)
        ? path.join(serverConfigOption.value.baseDir, CATALOG_FILENAME)
        : null;
  const inMemoryCatalog = new Map<string, AgentSkillCatalogMeta>();

  const nextMonotonicCatalogUpdatedAt = (
    previousUpdatedAt: AgentSkillCatalogMeta["updatedAt"] | undefined,
    nowMs: number,
  ): AgentSkillCatalogMeta["updatedAt"] => {
    const prevMs = previousUpdatedAt ? Date.parse(previousUpdatedAt) : Number.NaN;
    const effectiveMs = Number.isFinite(prevMs) && prevMs >= nowMs ? prevMs + 1 : nowMs;
    return DateTime.formatIso(DateTime.makeUnsafe(effectiveMs));
  };

  const coerceCatalogEntry = (raw: unknown): AgentSkillCatalogMeta | null => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const record = raw as Record<string, unknown>;
    const tags = Array.isArray(record.tags)
      ? record.tags.filter((item): item is string => typeof item === "string")
      : undefined;
    const updatedAt =
      typeof record.updatedAt === "string" && !Number.isNaN(Date.parse(record.updatedAt))
        ? (record.updatedAt as AgentSkillCatalogMeta["updatedAt"])
        : undefined;
    return sanitizeCatalogMeta({
      ...(typeof record.title === "string" ? { title: record.title } : {}),
      ...(typeof record.summary === "string" ? { summary: record.summary } : {}),
      ...(typeof record.whenToUse === "string" ? { whenToUse: record.whenToUse } : {}),
      ...(typeof record.category === "string" ? { category: record.category } : {}),
      ...(tags !== undefined ? { tags } : {}),
      ...(typeof record.starred === "boolean" ? { starred: record.starred } : {}),
      ...(typeof record.sourceUrl === "string" ? { sourceUrl: record.sourceUrl } : {}),
      ...(typeof record.autoGenerated === "boolean" ? { autoGenerated: record.autoGenerated } : {}),
      ...(updatedAt !== undefined ? { updatedAt } : {}),
    });
  };

  /** Strict catalog read used by all write paths: refuses to overwrite a corrupted catalog file. */
  const readCatalogEntriesStrictSync = (): Record<string, AgentSkillCatalogMeta> => {
    if (catalogFilePath === null) {
      return Object.fromEntries(inMemoryCatalog.entries());
    }
    const stat = lstatOrNull(catalogFilePath);
    if (stat === null) return {};
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new AgentSkillError({ code: "path_escape", targetLabel: CATALOG_FILENAME });
    }
    let parsed: unknown;
    try {
      const raw = NodeFS.readFileSync(catalogFilePath, "utf8");
      parsed = JSON.parse(raw);
    } catch (cause) {
      throw new AgentSkillError({
        code: "io_error",
        targetLabel: CATALOG_FILENAME,
        detail: `${CATALOG_FILENAME} is unreadable or contains invalid JSON; refusing to overwrite existing skill cards.`,
        cause,
      });
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new AgentSkillError({
        code: "io_error",
        targetLabel: CATALOG_FILENAME,
        detail: `${CATALOG_FILENAME} has an invalid top-level structure; refusing to overwrite existing skill cards.`,
      });
    }
    const top = parsed as { readonly version?: unknown; readonly entries?: unknown };
    if (
      top.version !== 1 ||
      !top.entries ||
      typeof top.entries !== "object" ||
      Array.isArray(top.entries)
    ) {
      throw new AgentSkillError({
        code: "io_error",
        targetLabel: CATALOG_FILENAME,
        detail: `${CATALOG_FILENAME} has an unsupported format; refusing to overwrite existing skill cards.`,
      });
    }
    const clean: Record<string, AgentSkillCatalogMeta> = {};
    for (const [key, value] of Object.entries(top.entries as Record<string, unknown>)) {
      const sanitized = coerceCatalogEntry(value);
      if (sanitized !== null) {
        clean[key] = sanitized;
      }
    }
    return clean;
  };

  /** Best-effort catalog read used only by read-only listing/inspecting paths. */
  const readCatalogEntriesBestEffortSync = (): Record<string, AgentSkillCatalogMeta> => {
    try {
      return readCatalogEntriesStrictSync();
    } catch {
      return {};
    }
  };

  const writeCatalogEntriesSync = (
    entries: Record<string, AgentSkillCatalogMeta>,
    nowMs: number,
  ) => {
    if (catalogFilePath === null) {
      inMemoryCatalog.clear();
      for (const [key, value] of Object.entries(entries)) {
        inMemoryCatalog.set(key, value);
      }
      return;
    }
    const dir = NodePath.dirname(catalogFilePath);
    NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const existingStat = lstatOrNull(catalogFilePath);
    if (existingStat !== null && (existingStat.isSymbolicLink() || !existingStat.isFile())) {
      throw new AgentSkillError({ code: "path_escape", targetLabel: CATALOG_FILENAME });
    }
    stagingNonce += 1;
    const tempPath = NodePath.join(
      dir,
      `.${CATALOG_FILENAME}.${process.pid}.${nowMs}.${stagingNonce}.tmp`,
    );
    const payload = JSON.stringify({ version: 1, entries }, null, 2) + "\n";
    let fd: number | null = null;
    let renamed = false;
    try {
      const openFlags =
        NodeFS.constants.O_WRONLY |
        NodeFS.constants.O_CREAT |
        NodeFS.constants.O_EXCL |
        (typeof NodeFS.constants.O_NOFOLLOW === "number" ? NodeFS.constants.O_NOFOLLOW : 0);
      fd = NodeFS.openSync(tempPath, openFlags, 0o600);
      NodeFS.writeFileSync(fd, payload, "utf8");
      NodeFS.fsyncSync(fd);
      NodeFS.closeSync(fd);
      fd = null;
      let attempt = 0;
      while (true) {
        try {
          renameSync(tempPath, catalogFilePath);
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
          // ignore
        }
      }
      if (!renamed) {
        try {
          NodeFS.unlinkSync(tempPath);
        } catch {
          // ignore
        }
      }
    }
  };

  const countCompanionFilesSync = (skillDir: string): number => {
    let count = 0;
    let scanned = 0;
    const walk = (dir: string, depth: number) => {
      if (depth > MAX_COMPANION_SCAN_DEPTH || scanned >= MAX_COMPANION_SCAN_ENTRIES) return;
      let entries: NodeFS.Dirent[];
      try {
        entries = NodeFS.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (scanned >= MAX_COMPANION_SCAN_ENTRIES) return;
        scanned += 1;
        if (
          entry.name === ".DS_Store" ||
          entry.name === "Thumbs.db" ||
          entry.name === ".git" ||
          entry.name.startsWith(`.${SKILL_FILENAME}.`)
        ) {
          continue;
        }
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          walk(NodePath.join(dir, entry.name), depth + 1);
        } else if (entry.isFile()) {
          if (depth === 0 && entry.name.toLowerCase() === "skill.md") continue;
          count += 1;
        }
      }
    };
    walk(skillDir, 0);
    return count;
  };

  const readSkillDirectoryFilesSync = (
    skillDir: string,
    targetLabel: string,
  ): ReadonlyArray<PreparedImportFile> => {
    const files: PreparedImportFile[] = [];
    let totalBytes = 0;
    const walk = (currentDir: string, relPrefix: string, depth: number) => {
      if (depth > MAX_COMPANION_SCAN_DEPTH) {
        throw new AgentSkillError({
          code: "invalid_import",
          targetLabel,
          detail: "Skill directory is nested too deeply to sync.",
        });
      }
      const entries = NodeFS.readdirSync(currentDir, { withFileTypes: true });
      for (const entry of entries) {
        if (
          entry.name === ".DS_Store" ||
          entry.name === "Thumbs.db" ||
          entry.name === ".git" ||
          entry.name.startsWith(`.${SKILL_FILENAME}.`)
        ) {
          continue;
        }
        const fullPath = NodePath.join(currentDir, entry.name);
        const stat = lstatOrNull(fullPath);
        if (!stat || stat.isSymbolicLink()) {
          throw new AgentSkillError({
            code: "path_escape",
            targetLabel,
            detail: `Refused to sync symlink inside skill folder: ${entry.name}`,
          });
        }
        const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        if (stat.isDirectory()) {
          walk(fullPath, relPath, depth + 1);
          continue;
        }
        if (!stat.isFile()) continue;
        const safePath = validateImportRelativePath(relPath);
        if (safePath === null) continue;
        if (files.length + 1 > AGENT_SKILL_MAX_IMPORT_FILES) {
          throw new AgentSkillError({
            code: "too_large",
            targetLabel,
            detail: `Skill exceeds the ${AGENT_SKILL_MAX_IMPORT_FILES}-file sync limit.`,
          });
        }
        const size = Number(stat.size);
        totalBytes += size;
        if (totalBytes > AGENT_SKILL_MAX_IMPORT_BYTES) {
          throw new AgentSkillError({
            code: "too_large",
            targetLabel,
            sizeBytes: totalBytes,
            maxBytes: AGENT_SKILL_MAX_IMPORT_BYTES,
          });
        }
        const bytes = NodeFS.readFileSync(fullPath);
        files.push({
          relativePath: safePath.toLowerCase() === "skill.md" ? SKILL_FILENAME : safePath,
          bytes,
        });
      }
    };
    walk(skillDir, "", 0);
    return files;
  };

  const renameDirWithWindowsRetry = (oldPath: string, newPath: string) => {
    let attempt = 0;
    while (true) {
      try {
        renameSync(oldPath, newPath);
        return;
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
  };

  interface PackageCommitPlan {
    readonly root: ResolvedSkillRoot;
    readonly slug: string;
    readonly files: ReadonlyArray<PreparedImportFile>;
    readonly targetLabel: string;
    readonly overwriteExisting: boolean;
  }

  /**
   * Two-phase transactional commit across one or more skill roots.
   * Phase 1 verifies boundaries and stages every target without modifying any live directory.
   * Phase 2 swaps each target while retaining backups until ALL targets succeed; any failure rolls
   * back every previously swapped target in reverse order.
   */
  const commitSkillPackagesTransactionalSync = (
    plans: ReadonlyArray<PackageCommitPlan>,
    nowMs: number,
  ): void => {
    if (plans.length === 0) return;

    interface PreparedStage {
      readonly plan: PackageCommitPlan;
      readonly verifiedRoot: string;
      readonly rootIdentity: { readonly dev: bigint; readonly ino: bigint };
      readonly finalSkillDir: string;
      readonly stagingDir: string;
      readonly verifiedStagingDir: string;
      readonly backupDir: string;
    }

    const openFlags =
      NodeFS.constants.O_WRONLY |
      NodeFS.constants.O_CREAT |
      NodeFS.constants.O_EXCL |
      (typeof NodeFS.constants.O_NOFOLLOW === "number" ? NodeFS.constants.O_NOFOLLOW : 0);

    const prepared: PreparedStage[] = [];
    const committed: Array<{
      readonly stage: PreparedStage;
      readonly hadBackup: boolean;
    }> = [];

    try {
      // Phase 1: Validate every target boundary & stage all files before touching live dirs.
      for (const plan of plans) {
        const checked = verifySafeRootAndFilePath({
          platform,
          rootDir: plan.root.rootDir,
          boundaryDir: plan.root.boundaryDir,
          slug: plan.slug,
          targetLabel: plan.targetLabel,
          requireExistingRoot: false,
        });
        const existingDirStat = checked.rootExists ? lstatOrNull(checked.skillDir) : null;
        if (existingDirStat !== null) {
          if (existingDirStat.isSymbolicLink() || !existingDirStat.isDirectory()) {
            throw new AgentSkillError({ code: "path_escape", targetLabel: plan.targetLabel });
          }
          if (!plan.overwriteExisting) {
            throw new AgentSkillError({
              code: "conflict",
              targetLabel: plan.targetLabel,
              detail: `Skill '${plan.slug}' already exists in ${plan.root.displayPrefix}. Enable overwrite to replace it.`,
            });
          }
        }

        NodeFS.mkdirSync(checked.realRoot, { recursive: true, mode: 0o700 });
        const rechecked = verifySafeRootAndFilePath({
          platform,
          rootDir: plan.root.rootDir,
          boundaryDir: plan.root.boundaryDir,
          slug: plan.slug,
          targetLabel: plan.targetLabel,
          requireExistingRoot: true,
        });
        if (!rechecked.rootExists) {
          throw new AgentSkillError({ code: "path_escape", targetLabel: plan.targetLabel });
        }
        const rootStatAfter = lstatOrNull(rechecked.realRoot);
        if (!rootStatAfter || rootStatAfter.isSymbolicLink() || !rootStatAfter.isDirectory()) {
          throw new AgentSkillError({ code: "path_escape", targetLabel: plan.targetLabel });
        }
        const verifiedRoot = NodeFS.realpathSync(rechecked.realRoot);
        const finalSkillDir = NodePath.join(verifiedRoot, plan.slug);
        if (!isStrictlyInsideRoot(platform, verifiedRoot, finalSkillDir)) {
          throw new AgentSkillError({ code: "path_escape", targetLabel: plan.targetLabel });
        }

        stagingNonce += 1;
        const stagingDir = NodePath.join(
          verifiedRoot,
          `.t3-skill-import-${process.pid}-${nowMs}-${stagingNonce}`,
        );
        const backupDir = NodePath.join(
          verifiedRoot,
          `.t3-skill-backup-${process.pid}-${nowMs}-${stagingNonce}`,
        );
        NodeFS.mkdirSync(stagingDir, { mode: 0o700 });
        const verifiedStagingDir = NodeFS.realpathSync(stagingDir);

        prepared.push({
          plan,
          verifiedRoot,
          rootIdentity: { dev: rootStatAfter.dev, ino: rootStatAfter.ino },
          finalSkillDir,
          stagingDir,
          verifiedStagingDir,
          backupDir,
        });

        for (const file of plan.files) {
          const safeRel = validateImportRelativePath(file.relativePath);
          if (safeRel === null) continue;
          const segments = safeRel.split("/");
          const destPath = NodePath.join(verifiedStagingDir, ...segments);
          if (!isStrictlyInsideRoot(platform, verifiedStagingDir, destPath)) {
            throw new AgentSkillError({ code: "path_escape", targetLabel: plan.targetLabel });
          }
          const parentDir = NodePath.dirname(destPath);
          NodeFS.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
          const realParent = NodeFS.realpathSync(parentDir);
          if (
            realParent !== verifiedStagingDir &&
            !isStrictlyInsideRoot(platform, verifiedStagingDir, realParent)
          ) {
            throw new AgentSkillError({ code: "path_escape", targetLabel: plan.targetLabel });
          }
          let fd: number | null = null;
          try {
            fd = NodeFS.openSync(destPath, openFlags, 0o600);
            NodeFS.writeFileSync(fd, file.bytes);
            NodeFS.fsyncSync(fd);
          } finally {
            if (fd !== null) NodeFS.closeSync(fd);
          }
        }
      }

      // Phase 2: Commit each staged directory while preserving every backup until all succeed.
      for (const stage of prepared) {
        // Re-verify root boundary & identity immediately before swapping live directories.
        const latestCheck = verifySafeRootAndFilePath({
          platform,
          rootDir: stage.plan.root.rootDir,
          boundaryDir: stage.plan.root.boundaryDir,
          slug: stage.plan.slug,
          targetLabel: stage.plan.targetLabel,
          requireExistingRoot: true,
        });
        const latestRootStat = lstatOrNull(stage.verifiedRoot);
        if (
          !latestCheck.rootExists ||
          !latestRootStat ||
          latestRootStat.isSymbolicLink() ||
          latestRootStat.dev !== stage.rootIdentity.dev ||
          latestRootStat.ino !== stage.rootIdentity.ino
        ) {
          throw new AgentSkillError({ code: "path_escape", targetLabel: stage.plan.targetLabel });
        }

        let movedExistingToBackup = false;
        let swapped = false;
        try {
          const currentTargetStat = lstatOrNull(stage.finalSkillDir);
          if (currentTargetStat !== null) {
            if (currentTargetStat.isSymbolicLink() || !currentTargetStat.isDirectory()) {
              throw new AgentSkillError({
                code: "path_escape",
                targetLabel: stage.plan.targetLabel,
              });
            }
            if (!stage.plan.overwriteExisting) {
              throw new AgentSkillError({
                code: "conflict",
                targetLabel: stage.plan.targetLabel,
                detail: `Skill '${stage.plan.slug}' already exists in ${stage.plan.root.displayPrefix}.`,
              });
            }
            renameDirWithWindowsRetry(stage.finalSkillDir, stage.backupDir);
            movedExistingToBackup = true;
          }

          renameDirWithWindowsRetry(stage.verifiedStagingDir, stage.finalSkillDir);
          swapped = true;
          committed.push({ stage, hadBackup: movedExistingToBackup });
        } catch (stageError) {
          if (!swapped && movedExistingToBackup && lstatOrNull(stage.finalSkillDir) === null) {
            try {
              renameDirWithWindowsRetry(stage.backupDir, stage.finalSkillDir);
            } catch {
              // Best-effort restore for partially moved target.
            }
          }
          throw stageError;
        }
      }

      // All targets committed cleanly -> remove retained backups.
      for (const entry of committed) {
        if (entry.hadBackup) {
          try {
            NodeFS.rmSync(entry.stage.backupDir, { recursive: true, force: true });
          } catch {
            // Best-effort cleanup of replaced backup dir.
          }
        }
      }
    } catch (error) {
      // Reverse rollback of every target committed before the failure.
      for (let i = committed.length - 1; i >= 0; i -= 1) {
        const entry = committed[i]!;
        const rollbackAside = NodePath.join(
          entry.stage.verifiedRoot,
          `.t3-skill-rollback-${process.pid}-${nowMs}-${++stagingNonce}`,
        );
        try {
          if (lstatOrNull(entry.stage.finalSkillDir) !== null) {
            renameDirWithWindowsRetry(entry.stage.finalSkillDir, rollbackAside);
          }
          if (entry.hadBackup && lstatOrNull(entry.stage.backupDir) !== null) {
            renameDirWithWindowsRetry(entry.stage.backupDir, entry.stage.finalSkillDir);
          }
        } catch {
          // Best-effort rollback.
        } finally {
          if (lstatOrNull(rollbackAside) !== null) {
            try {
              NodeFS.rmSync(rollbackAside, { recursive: true, force: true });
            } catch {
              // Best-effort cleanup.
            }
          }
        }
      }
      throw error;
    } finally {
      for (const stage of prepared) {
        if (lstatOrNull(stage.stagingDir) !== null) {
          try {
            NodeFS.rmSync(stage.stagingDir, { recursive: true, force: true });
          } catch {
            // Best-effort cleanup.
          }
        }
      }
    }
  };

  const getPathSemaphore = (key: string): Effect.Effect<Semaphore.Semaphore> =>
    pathLocksGuard.withPermits(1)(
      Effect.gen(function* () {
        let existing = pathLocks.get(key);
        if (existing === undefined) {
          existing = yield* Semaphore.make(1);
          pathLocks.set(key, existing);
        }
        return existing;
      }),
    );

  const withPathLock = <A, E, R>(
    key: string,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> =>
    getPathSemaphore(key).pipe(Effect.flatMap((semaphore) => semaphore.withPermits(1)(effect)));

  const runWithAllLocks = <A, E, R>(
    rawKeys: ReadonlyArray<string>,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> => {
    const sortedUnique = [...new Set(rawKeys)].sort((a, b) => a.localeCompare(b));
    return sortedUnique.reduceRight((acc, key) => withPathLock(key, acc), effect);
  };

  const resolveUserEnv = () => ({
    platform,
    environment,
    userHome: resolveAntigravityUserHome(platform, environment, homeDirectory),
  });

  const resolveGlobalSkillRoot = (location: GlobalAgentSkillLocation): ResolvedSkillRoot => {
    const { userHome } = resolveUserEnv();
    switch (location) {
      case "antigravity": {
        const override = readEnvironmentVariable(environment, "GEMINI_HOME", platform);
        const geminiHome = override
          ? path.resolve(expandHomePath(override, userHome))
          : path.join(userHome, ".gemini");
        return {
          rootDir: path.join(geminiHome, "config", "skills"),
          boundaryDir: override ? geminiHome : userHome,
          displayPrefix: override
            ? path.join(geminiHome, "config", "skills")
            : "~/.gemini/config/skills",
          writable: true,
        };
      }
      case "claudeAgent": {
        const override = readEnvironmentVariable(environment, "CLAUDE_CONFIG_DIR", platform);
        const claudeHome = override
          ? path.resolve(expandHomePath(override, userHome))
          : path.join(userHome, ".claude");
        return {
          rootDir: path.join(claudeHome, "skills"),
          boundaryDir: override ? claudeHome : userHome,
          displayPrefix: override ? path.join(claudeHome, "skills") : "~/.claude/skills",
          writable: true,
        };
      }
      case "codex": {
        const override = readEnvironmentVariable(environment, "CODEX_HOME", platform);
        const codexHome = override
          ? path.resolve(expandHomePath(override, userHome))
          : path.join(userHome, ".codex");
        return {
          rootDir: path.join(codexHome, "skills"),
          boundaryDir: override ? codexHome : userHome,
          displayPrefix: override ? path.join(codexHome, "skills") : "~/.codex/skills",
          writable: true,
        };
      }
    }
  };

  const resolveBuiltinRoots = (
    location: BuiltinAgentSkillLocation,
  ): ReadonlyArray<ResolvedSkillRoot> => {
    if (options?.builtinRoots?.[location]) {
      return options.builtinRoots[location]!.map((rootDir) => ({
        rootDir: path.resolve(rootDir),
        displayPrefix: rootDir,
        writable: false,
      }));
    }

    const { userHome } = resolveUserEnv();
    const roots: ResolvedSkillRoot[] = [];

    if (location === "codex") {
      const override = readEnvironmentVariable(environment, "CODEX_HOME", platform);
      const codexHome = override
        ? path.resolve(expandHomePath(override, userHome))
        : path.join(userHome, ".codex");
      roots.push({
        rootDir: path.join(codexHome, "skills", ".system"),
        displayPrefix: "~/.codex/skills/.system",
        writable: false,
      });
    } else if (location === "antigravity") {
      const override = readEnvironmentVariable(environment, "GEMINI_HOME", platform);
      const geminiHome = override
        ? path.resolve(expandHomePath(override, userHome))
        : path.join(userHome, ".gemini");
      roots.push({
        rootDir: path.join(geminiHome, "antigravity-acp", "builtin", "skills"),
        displayPrefix: "builtin:antigravity",
        writable: false,
      });

      // Also scan T3-managed Antigravity provider profile builtin skills when present.
      if (Option.isSome(serverConfigOption)) {
        const agProvidersDir = path.join(
          serverConfigOption.value.baseDir,
          "providers",
          "antigravity",
        );
        for (const candidate of readAntigravityProfileBuiltinSkillDirs(agProvidersDir)) {
          roots.push({
            rootDir: candidate,
            displayPrefix: "builtin:antigravity",
            writable: false,
          });
        }
      }
    }

    return roots;
  };

  const resolveProjectSkillRoot = Effect.fnUntraced(function* (
    projectId: ProjectId,
    location: ProjectAgentSkillLocation,
    targetLabel: string,
  ): Effect.fn.Return<ResolvedSkillRoot, AgentSkillError> {
    const matches = yield* projectStore
      .list({ projectIds: [projectId] })
      .pipe(
        Effect.mapError((cause) => new AgentSkillError({ code: "io_error", targetLabel, cause })),
      );
    const project = matches[0];
    if (!project || project.deletedAt !== null) {
      return yield* new AgentSkillError({ code: "not_found", targetLabel });
    }
    const subDir =
      location === "agents" ? path.join(".agents", "skills") : path.join(".claude", "skills");
    return {
      rootDir: path.join(project.workspaceRoot, subDir),
      boundaryDir: project.workspaceRoot,
      displayPrefix: `${project.workspaceRoot}/${location === "agents" ? ".agents/skills" : ".claude/skills"}`,
      writable: project.archivedAt === null,
      projectId: project.projectId,
      projectTitle: project.title,
    };
  });

  const verifyRootWithinBoundarySync = (input: {
    readonly platform: NodeJS.Platform;
    readonly rootDir: string;
    readonly boundaryDir?: string | undefined;
    readonly targetLabel: string;
    readonly requireExistingRoot: boolean;
  }): { readonly realRoot: string; readonly rootExists: boolean } => {
    const resolvedRoot = NodePath.resolve(input.rootDir);

    if (input.boundaryDir !== undefined) {
      const resolvedBoundary = NodePath.resolve(input.boundaryDir);
      const relToBoundary = NodePath.relative(resolvedBoundary, resolvedRoot);
      if (relToBoundary.startsWith("..") || NodePath.isAbsolute(relToBoundary)) {
        throw new AgentSkillError({ code: "path_escape", targetLabel: input.targetLabel });
      }
      const relativeSegments = relToBoundary
        .split(NodePath.sep)
        .filter((segment) => segment.length > 0 && segment !== ".");

      const boundaryStat = lstatOrNull(resolvedBoundary);
      if (boundaryStat === null) {
        if (input.requireExistingRoot) {
          return { realRoot: resolvedRoot, rootExists: false };
        }
        // Boundary dir does not exist yet (e.g., fresh test home dir): verify existing ancestors up
        // to the nearest existing dir contain no symlinks.
        let cursor = resolvedBoundary;
        const missingBoundaryTail: string[] = [];
        while (true) {
          const stat = lstatOrNull(cursor);
          if (stat !== null) {
            if (stat.isSymbolicLink() || !stat.isDirectory()) {
              throw new AgentSkillError({ code: "path_escape", targetLabel: input.targetLabel });
            }
            break;
          }
          const parent = NodePath.dirname(cursor);
          if (parent === cursor) break;
          missingBoundaryTail.unshift(NodePath.basename(cursor));
          cursor = parent;
        }
        const realAncestor = NodeFS.realpathSync(cursor);
        const realBoundary =
          missingBoundaryTail.length > 0
            ? NodePath.join(realAncestor, ...missingBoundaryTail)
            : realAncestor;
        const realRoot =
          relativeSegments.length > 0
            ? NodePath.join(realBoundary, ...relativeSegments)
            : realBoundary;
        return { realRoot, rootExists: false };
      }

      if (boundaryStat.isSymbolicLink() || !boundaryStat.isDirectory()) {
        throw new AgentSkillError({ code: "path_escape", targetLabel: input.targetLabel });
      }
      const realBoundary = NodeFS.realpathSync(resolvedBoundary);

      // Walk strictly downward from realBoundary through EVERY intermediate segment (.agents,
      // .claude, .gemini, config, skills) so intermediate symlinks/junctions can never bypass checks.
      let currentPath = realBoundary;
      const missingTail: string[] = [];
      let hitMissing = false;
      for (const segment of relativeSegments) {
        if (hitMissing) {
          missingTail.push(segment);
          continue;
        }
        const nextPath = NodePath.join(currentPath, segment);
        const segStat = lstatOrNull(nextPath);
        if (segStat === null) {
          hitMissing = true;
          missingTail.push(segment);
          continue;
        }
        if (segStat.isSymbolicLink() || !segStat.isDirectory()) {
          throw new AgentSkillError({ code: "path_escape", targetLabel: input.targetLabel });
        }
        const realNext = NodeFS.realpathSync(nextPath);
        if (!isStrictlyInsideRoot(input.platform, realBoundary, realNext)) {
          throw new AgentSkillError({ code: "path_escape", targetLabel: input.targetLabel });
        }
        currentPath = realNext;
      }

      if (hitMissing) {
        if (input.requireExistingRoot) {
          return { realRoot: NodePath.join(currentPath, ...missingTail), rootExists: false };
        }
        return { realRoot: NodePath.join(currentPath, ...missingTail), rootExists: false };
      }
      return { realRoot: currentPath, rootExists: true };
    }

    // Fallback for roots without an explicit boundary (e.g., explicit builtin roots):
    let cursor = resolvedRoot;
    const missingTail: string[] = [];
    while (true) {
      const stat = lstatOrNull(cursor);
      if (stat !== null) {
        if (stat.isSymbolicLink() || !stat.isDirectory()) {
          throw new AgentSkillError({ code: "path_escape", targetLabel: input.targetLabel });
        }
        break;
      }
      const parent = NodePath.dirname(cursor);
      if (parent === cursor) break;
      missingTail.unshift(NodePath.basename(cursor));
      cursor = parent;
    }

    const rootExists = missingTail.length === 0;
    if (!rootExists && input.requireExistingRoot) {
      return { realRoot: resolvedRoot, rootExists: false };
    }
    const realAnchor = NodeFS.realpathSync(cursor);
    const realRoot =
      missingTail.length > 0 ? NodePath.join(realAnchor, ...missingTail) : realAnchor;
    return { realRoot, rootExists };
  };

  const verifySafeRootAndFilePath = (input: {
    readonly platform: NodeJS.Platform;
    readonly rootDir: string;
    readonly boundaryDir?: string | undefined;
    readonly slug: string;
    readonly targetLabel: string;
    readonly requireExistingRoot: boolean;
  }): {
    readonly realRoot: string;
    readonly skillDir: string;
    readonly skillFile: string;
    readonly rootExists: boolean;
  } => {
    if (!isValidAgentSkillSlug(input.slug)) {
      throw new AgentSkillError({ code: "invalid_slug", targetLabel: input.targetLabel });
    }
    const { realRoot, rootExists } = verifyRootWithinBoundarySync({
      platform: input.platform,
      rootDir: input.rootDir,
      boundaryDir: input.boundaryDir,
      targetLabel: input.targetLabel,
      requireExistingRoot: input.requireExistingRoot,
    });

    const skillDir = NodePath.join(realRoot, input.slug);
    const skillFile = NodePath.join(skillDir, SKILL_FILENAME);

    if (!rootExists && input.requireExistingRoot) {
      return { realRoot, skillDir, skillFile, rootExists: false };
    }

    if (!isStrictlyInsideRoot(input.platform, realRoot, skillDir)) {
      throw new AgentSkillError({ code: "path_escape", targetLabel: input.targetLabel });
    }
    if (!isStrictlyInsideRoot(input.platform, realRoot, skillFile)) {
      throw new AgentSkillError({ code: "path_escape", targetLabel: input.targetLabel });
    }

    // If skillDir already exists, reject symlinks and verify realpath remains strictly inside realRoot.
    const dirStat = lstatOrNull(skillDir);
    if (dirStat !== null) {
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
        throw new AgentSkillError({ code: "path_escape", targetLabel: input.targetLabel });
      }
      const realSkillDir = NodeFS.realpathSync(skillDir);
      if (!isStrictlyInsideRoot(input.platform, realRoot, realSkillDir)) {
        throw new AgentSkillError({ code: "path_escape", targetLabel: input.targetLabel });
      }
    }

    // If skillFile already exists, reject symlinks and verify realpath remains strictly inside realRoot.
    const fileStat = lstatOrNull(skillFile);
    if (fileStat !== null) {
      if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
        throw new AgentSkillError({ code: "path_escape", targetLabel: input.targetLabel });
      }
      const realSkillFile = NodeFS.realpathSync(skillFile);
      if (!isStrictlyInsideRoot(input.platform, realRoot, realSkillFile)) {
        throw new AgentSkillError({ code: "path_escape", targetLabel: input.targetLabel });
      }
    }

    return { realRoot, skillDir, skillFile, rootExists };
  };

  const readSkillFileChecked = Effect.fnUntraced(function* (input: {
    readonly platform: NodeJS.Platform;
    readonly root: ResolvedSkillRoot;
    readonly target: AgentSkillTarget;
    readonly settings: ServerSettings;
    readonly catalogEntries?: Readonly<Record<string, AgentSkillCatalogMeta>>;
  }): Effect.fn.Return<
    { readonly summary: ManagedAgentSkillSummary; readonly content: string },
    AgentSkillError
  > {
    const targetLabel = formatTargetLabel(input.target);
    const checked = yield* Effect.try({
      try: () =>
        verifySafeRootAndFilePath({
          platform: input.platform,
          rootDir: input.root.rootDir,
          boundaryDir: input.root.boundaryDir,
          slug: input.target.skillSlug,
          targetLabel,
          requireExistingRoot: true,
        }),
      catch: (error) =>
        isAgentSkillError(error)
          ? error
          : new AgentSkillError({ code: "io_error", targetLabel, cause: error }),
    });

    if (!checked.rootExists) {
      return yield* new AgentSkillError({ code: "not_found", targetLabel });
    }

    const fileInfo = yield* Effect.try({
      try: () => {
        const stat = lstatOrNull(checked.skillFile);
        if (stat === null) return null;
        if (stat.isSymbolicLink() || !stat.isFile()) {
          throw new AgentSkillError({ code: "path_escape", targetLabel });
        }
        const sizeBytes = Number(stat.size);
        if (sizeBytes > AGENT_SKILL_MAX_BYTES) {
          throw new AgentSkillError({
            code: "too_large",
            targetLabel,
            sizeBytes,
            maxBytes: AGENT_SKILL_MAX_BYTES,
          });
        }
        const content = NodeFS.readFileSync(checked.skillFile, "utf8");
        const updatedAt = DateTime.formatIso(DateTime.makeUnsafe(Number(stat.mtimeMs)));
        return { content, sizeBytes, updatedAt };
      },
      catch: (error) =>
        isAgentSkillError(error)
          ? error
          : new AgentSkillError({ code: "io_error", targetLabel, cause: error }),
    });

    if (fileInfo === null) {
      return yield* new AgentSkillError({ code: "not_found", targetLabel });
    }

    const contentHash = computeContentHashSync(fileInfo.content);
    const meta = parseSkillFrontmatter(fileInfo.content, input.target.skillSlug);
    const globalMode = resolveGlobalSkillMode(input.settings, meta.name, input.target.skillSlug);
    const disabledProjectIds = projectIdsMatchingSkill(
      input.settings.disabledSkillsByProject,
      meta.name,
      input.target.skillSlug,
    );
    const standbyProjectIds = projectIdsMatchingSkill(
      input.settings.standbySkillsByProject,
      meta.name,
      input.target.skillSlug,
    );
    const autoProjectIds = projectIdsMatchingSkill(
      input.settings.autoSkillsByProject,
      meta.name,
      input.target.skillSlug,
    );
    const catalogEntries = input.catalogEntries ?? readCatalogEntriesBestEffortSync();
    const catalogMeta = catalogEntries[skillCatalogKeyForTarget(input.target)];
    const companionFileCount = countCompanionFilesSync(checked.skillDir);

    const summary: ManagedAgentSkillSummary = {
      id: formatSkillId(input.target),
      slug: input.target.skillSlug,
      name: meta.name,
      displayName: meta.displayName,
      description: meta.description,
      scope: input.target.scope,
      location: input.target.location,
      visibleProviders: visibleProvidersForTarget(input.target),
      displayPath: `${input.root.displayPrefix}/${input.target.skillSlug}/${SKILL_FILENAME}`,
      ...(input.root.projectId !== undefined ? { projectId: input.root.projectId } : {}),
      ...(input.root.projectTitle !== undefined ? { projectTitle: input.root.projectTitle } : {}),
      writable: input.root.writable,
      enabled: globalMode === "auto",
      globalMode,
      disabledProjectIds,
      standbyProjectIds,
      autoProjectIds,
      estimatedCatalogTokens: estimateAgentSkillCatalogTokens(meta.name, meta.description),
      sizeBytes: fileInfo.sizeBytes,
      lineCount: countLines(fileInfo.content),
      updatedAt: fileInfo.updatedAt,
      contentHash,
      ...(catalogMeta !== undefined ? { catalogMeta } : {}),
      ...(companionFileCount > 0 ? { companionFileCount } : {}),
    };

    return { summary, content: fileInfo.content };
  });

  const scanRootForSummaries = Effect.fnUntraced(function* (input: {
    readonly platform: NodeJS.Platform;
    readonly root: ResolvedSkillRoot;
    readonly makeTarget: (slug: string) => AgentSkillTarget;
    readonly settings: ServerSettings;
    readonly catalogEntries: Readonly<Record<string, AgentSkillCatalogMeta>>;
  }): Effect.fn.Return<ReadonlyArray<ManagedAgentSkillSummary>> {
    const safeRoot = yield* Effect.sync(() => {
      try {
        const checked = verifyRootWithinBoundarySync({
          platform: input.platform,
          rootDir: input.root.rootDir,
          boundaryDir: input.root.boundaryDir,
          targetLabel: input.root.displayPrefix,
          requireExistingRoot: true,
        });
        return checked.rootExists ? checked.realRoot : null;
      } catch {
        return null;
      }
    });
    if (safeRoot === null) {
      return [];
    }

    const slugs = yield* Effect.sync(() => {
      try {
        return NodeFS.readdirSync(safeRoot, { withFileTypes: true })
          .filter((entry) => entry.isDirectory() && isValidAgentSkillSlug(entry.name))
          .map((entry) => entry.name)
          .sort((a, b) => a.localeCompare(b));
      } catch {
        return [];
      }
    });

    const summaries: ManagedAgentSkillSummary[] = [];
    for (const slug of slugs) {
      const target = input.makeTarget(slug);
      const result = yield* readSkillFileChecked({
        platform: input.platform,
        root: input.root,
        target,
        settings: input.settings,
        catalogEntries: input.catalogEntries,
      }).pipe(Effect.option);
      if (Option.isSome(result)) {
        summaries.push(result.value.summary);
      }
    }
    return summaries;
  });

  const triggerProviderRefreshBestEffort = Effect.gen(function* () {
    if (Option.isNone(providerRegistryOption)) return;
    yield* providerRegistryOption.value.refresh().pipe(Effect.ignore);
  });

  const listSkills = Effect.fn("AgentSkillsService.listSkills")(function* (
    input: ListAgentSkillsInput,
  ): Effect.fn.Return<ListAgentSkillsResult, AgentSkillError> {
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError((cause) => new AgentSkillError({ code: "io_error", cause })),
    );
    const rawProjects = yield* projectStore
      .list()
      .pipe(Effect.mapError((cause) => new AgentSkillError({ code: "io_error", cause })));

    const visibleProjects = rawProjects.filter(
      (project) =>
        project.deletedAt === null &&
        (input.includeArchived === true || project.archivedAt === null),
    );
    const projectSummaries: ManagedAgentSkillProjectSummary[] = visibleProjects.map((project) => ({
      projectId: project.projectId,
      projectTitle: project.title,
      workspaceRoot: project.workspaceRoot,
      archived: project.archivedAt !== null,
    }));

    const skills: ManagedAgentSkillSummary[] = [];
    const seenIds = new Set<string>();
    const appendUnique = (items: ReadonlyArray<ManagedAgentSkillSummary>) => {
      for (const item of items) {
        if (seenIds.has(item.id)) continue;
        seenIds.add(item.id);
        skills.push(item);
      }
    };

    const catalogEntries = yield* Effect.sync(() => readCatalogEntriesBestEffortSync());

    // 1. Global skills across all 3 engines
    for (const location of ALL_GLOBAL_LOCATIONS) {
      const root = resolveGlobalSkillRoot(location);
      const found = yield* scanRootForSummaries({
        platform,
        root,
        makeTarget: (skillSlug) => ({ scope: "global", location, skillSlug }),
        settings,
        catalogEntries,
      });
      appendUnique(found);
    }

    // 2. Project skills (.agents/skills & .claude/skills)
    for (const project of visibleProjects) {
      for (const location of ["agents", "claudeAgent"] as const) {
        const subDir =
          location === "agents" ? path.join(".agents", "skills") : path.join(".claude", "skills");
        const root: ResolvedSkillRoot = {
          rootDir: path.join(project.workspaceRoot, subDir),
          boundaryDir: project.workspaceRoot,
          displayPrefix: `${project.workspaceRoot}/${location === "agents" ? ".agents/skills" : ".claude/skills"}`,
          writable: project.archivedAt === null,
          projectId: project.projectId,
          projectTitle: project.title,
        };
        const found = yield* scanRootForSummaries({
          platform,
          root,
          makeTarget: (skillSlug) => ({
            scope: "project",
            projectId: project.projectId,
            location,
            skillSlug,
          }),
          settings,
          catalogEntries,
        });
        appendUnique(found);
      }
    }

    // 3. Builtin read-only skills
    for (const location of ["antigravity", "codex", "claudeAgent"] as const) {
      const builtinRoots = resolveBuiltinRoots(location);
      for (const root of builtinRoots) {
        const found = yield* scanRootForSummaries({
          platform,
          root,
          makeTarget: (skillSlug) => ({ scope: "builtin", location, skillSlug }),
          settings,
          catalogEntries,
        });
        appendUnique(found);
      }
    }

    let totalCatalogTokens = 0;
    let enabledCatalogTokens = 0;
    let standbyCount = 0;
    for (const skill of skills) {
      totalCatalogTokens += skill.estimatedCatalogTokens;
      if (skill.globalMode === "standby") {
        standbyCount += 1;
      } else if (skill.enabled) {
        enabledCatalogTokens += skill.estimatedCatalogTokens;
      }
    }

    return {
      skills,
      projects: projectSummaries,
      totalCatalogTokens,
      enabledCatalogTokens,
      standbyCount,
    };
  });

  const resolveTargetRoot = Effect.fnUntraced(function* (
    target: AgentSkillTarget,
  ): Effect.fn.Return<ResolvedSkillRoot, AgentSkillError> {
    const targetLabel = formatTargetLabel(target);
    if (!isValidAgentSkillSlug(target.skillSlug)) {
      return yield* new AgentSkillError({ code: "invalid_slug", targetLabel });
    }
    if (target.scope === "global") {
      return resolveGlobalSkillRoot(target.location);
    }
    if (target.scope === "project") {
      return yield* resolveProjectSkillRoot(target.projectId, target.location, targetLabel);
    }
    const builtinRoots = resolveBuiltinRoots(target.location);
    for (const root of builtinRoots) {
      const exists = yield* Effect.sync(() => {
        try {
          const checked = verifySafeRootAndFilePath({
            platform,
            rootDir: root.rootDir,
            slug: target.skillSlug,
            targetLabel,
            requireExistingRoot: true,
          });
          return checked.rootExists && lstatOrNull(checked.skillFile)?.isFile() === true;
        } catch {
          return false;
        }
      });
      if (exists) return root;
    }
    return yield* new AgentSkillError({ code: "not_found", targetLabel });
  });

  const readSkill = Effect.fn("AgentSkillsService.readSkill")(function* (
    input: ReadAgentSkillInput,
  ): Effect.fn.Return<ReadAgentSkillResult, AgentSkillError> {
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError((cause) => new AgentSkillError({ code: "io_error", cause })),
    );
    const root = yield* resolveTargetRoot(input.target);
    const loaded = yield* readSkillFileChecked({
      platform,
      root,
      target: input.target,
      settings,
    });
    return {
      target: input.target,
      summary: loaded.summary,
      content: loaded.content,
    };
  });

  const writeSkill = Effect.fn("AgentSkillsService.writeSkill")(function* (
    input: WriteAgentSkillInput,
  ): Effect.fn.Return<WriteAgentSkillResult, AgentSkillError> {
    const targetLabel = formatTargetLabel(input.target);
    if (!isValidAgentSkillSlug(input.target.skillSlug)) {
      return yield* new AgentSkillError({ code: "invalid_slug", targetLabel });
    }
    if (input.target.scope === "builtin") {
      return yield* new AgentSkillError({ code: "read_only", targetLabel });
    }

    const contentBytes = utf8Encoder.encode(input.content).byteLength;
    if (contentBytes > AGENT_SKILL_MAX_BYTES) {
      return yield* new AgentSkillError({
        code: "too_large",
        targetLabel,
        sizeBytes: contentBytes,
        maxBytes: AGENT_SKILL_MAX_BYTES,
      });
    }

    const assertProjectStillWritable = Effect.fnUntraced(function* (
      target: AgentSkillTarget,
      label: string,
    ): Effect.fn.Return<ResolvedSkillRoot, AgentSkillError> {
      const latestRoot = yield* resolveTargetRoot(target);
      if (!latestRoot.writable) {
        return yield* new AgentSkillError({ code: "read_only", targetLabel: label });
      }
      return latestRoot;
    });

    yield* assertProjectStillWritable(input.target, targetLabel);

    interface WriteTargetPlan {
      readonly target: AgentSkillTarget;
      readonly targetLabel: string;
      readonly expectedHash: string | null | undefined;
      readonly createIfMissing: boolean | undefined;
      readonly isPrimary: boolean;
    }

    const targetPlans: WriteTargetPlan[] = [
      {
        target: input.target,
        targetLabel,
        expectedHash: input.expectedHash,
        createIfMissing: input.createIfMissing,
        isPrimary: true,
      },
    ];
    if (
      input.target.scope === "global" &&
      input.syncGlobalLocations &&
      input.syncGlobalLocations.length > 0
    ) {
      const extraLocations = [...new Set(input.syncGlobalLocations)].filter(
        (loc) => loc !== input.target.location,
      );
      for (const extraLocation of extraLocations) {
        const extraTarget: AgentSkillTarget = {
          scope: "global",
          location: extraLocation,
          skillSlug: input.target.skillSlug,
        };
        const explicitExtraHash =
          input.syncGlobalExpectedHashes && extraLocation in input.syncGlobalExpectedHashes
            ? input.syncGlobalExpectedHashes[extraLocation]
            : undefined;
        // On create (primary expectedHash === null), every synced sibling MUST also not exist
        // (expectedHash = null). On edit, require explicit per-target hash or match primary hash
        // so divergent independent skills are never silently overwritten.
        const extraExpectedHash =
          input.expectedHash === null
            ? null
            : explicitExtraHash !== undefined
              ? explicitExtraHash
              : input.expectedHash;
        targetPlans.push({
          target: extraTarget,
          targetLabel: formatTargetLabel(extraTarget),
          expectedHash: extraExpectedHash,
          createIfMissing: extraExpectedHash === null ? true : input.createIfMissing,
          isPrimary: false,
        });
      }
    }

    const writtenSummaries = yield* runWithAllLocks(
      targetPlans.map((plan) => formatSkillId(plan.target)),
      Effect.gen(function* () {
        const settings = yield* serverSettings.getSettings.pipe(
          Effect.mapError((cause) => new AgentSkillError({ code: "io_error", cause })),
        );
        const nowMs = yield* Clock.currentTimeMillis;

        // Re-check project archive/existence state for every target immediately before committing.
        const resolvedPlans: Array<WriteTargetPlan & { readonly latestRoot: ResolvedSkillRoot }> =
          [];
        for (const plan of targetPlans) {
          const latestRoot = yield* assertProjectStillWritable(plan.target, plan.targetLabel);
          resolvedPlans.push({ ...plan, latestRoot });
        }

        return yield* Effect.try({
          try: () => {
            interface PreparedWrite {
              readonly plan: WriteTargetPlan & { readonly latestRoot: ResolvedSkillRoot };
              readonly verifiedSkillDir: string;
              readonly dirIdentity: { readonly dev: bigint; readonly ino: bigint };
              readonly createdSkillDir: boolean;
              readonly finalPath: string;
              readonly tempPath: string;
              readonly tempIdentity: { readonly dev: bigint; readonly ino: bigint };
              readonly backupPath: string | null;
              readonly expectedExistingHash: string | null;
            }

            const openFlags =
              NodeFS.constants.O_WRONLY |
              NodeFS.constants.O_CREAT |
              NodeFS.constants.O_EXCL |
              (typeof NodeFS.constants.O_NOFOLLOW === "number" ? NodeFS.constants.O_NOFOLLOW : 0);

            const preparedWrites: PreparedWrite[] = [];
            const committedWrites: PreparedWrite[] = [];
            let primaryObservedHash: string | null | undefined;

            try {
              // Phase 1: Validate every target's boundary, optimistic hash, and stage temp files.
              // Primary target is always processed first so multi-target writes without explicit
              // hashes still verify every sibling matches primary's version before modifying disk.
              for (const plan of resolvedPlans) {
                const checked = verifySafeRootAndFilePath({
                  platform,
                  rootDir: plan.latestRoot.rootDir,
                  boundaryDir: plan.latestRoot.boundaryDir,
                  slug: plan.target.skillSlug,
                  targetLabel: plan.targetLabel,
                  requireExistingRoot: false,
                });

                const initialStat = checked.rootExists ? lstatOrNull(checked.skillFile) : null;
                let expectedExistingHash: string | null = null;
                let existingContent: string | null = null;
                if (initialStat !== null) {
                  if (initialStat.isSymbolicLink() || !initialStat.isFile()) {
                    throw new AgentSkillError({
                      code: "path_escape",
                      targetLabel: plan.targetLabel,
                    });
                  }
                  const existingSize = Number(initialStat.size);
                  if (existingSize > AGENT_SKILL_MAX_BYTES) {
                    throw new AgentSkillError({
                      code: "too_large",
                      targetLabel: plan.targetLabel,
                      sizeBytes: existingSize,
                      maxBytes: AGENT_SKILL_MAX_BYTES,
                    });
                  }
                  existingContent = NodeFS.readFileSync(checked.skillFile, "utf8");
                  expectedExistingHash = computeContentHashSync(existingContent);
                } else if (plan.createIfMissing === false) {
                  throw new AgentSkillError({ code: "not_found", targetLabel: plan.targetLabel });
                }

                if (plan.isPrimary) {
                  primaryObservedHash = expectedExistingHash;
                }
                const effectiveExpectedHash =
                  plan.expectedHash !== undefined
                    ? plan.expectedHash
                    : !plan.isPrimary && resolvedPlans.length > 1
                      ? primaryObservedHash
                      : undefined;
                if (
                  effectiveExpectedHash !== undefined &&
                  expectedExistingHash !== effectiveExpectedHash
                ) {
                  throw new AgentSkillError({ code: "conflict", targetLabel: plan.targetLabel });
                }

                NodeFS.mkdirSync(checked.realRoot, { recursive: true, mode: 0o700 });
                const rechecked = verifySafeRootAndFilePath({
                  platform,
                  rootDir: plan.latestRoot.rootDir,
                  boundaryDir: plan.latestRoot.boundaryDir,
                  slug: plan.target.skillSlug,
                  targetLabel: plan.targetLabel,
                  requireExistingRoot: true,
                });
                const rootStatAfter = lstatOrNull(rechecked.realRoot);
                if (
                  !rechecked.rootExists ||
                  !rootStatAfter ||
                  rootStatAfter.isSymbolicLink() ||
                  !rootStatAfter.isDirectory()
                ) {
                  throw new AgentSkillError({
                    code: "path_escape",
                    targetLabel: plan.targetLabel,
                  });
                }
                const verifiedRoot = NodeFS.realpathSync(rechecked.realRoot);

                const skillDir = NodePath.join(verifiedRoot, plan.target.skillSlug);
                if (!isStrictlyInsideRoot(platform, verifiedRoot, skillDir)) {
                  throw new AgentSkillError({
                    code: "path_escape",
                    targetLabel: plan.targetLabel,
                  });
                }
                const existingDirStat = lstatOrNull(skillDir);
                let createdSkillDir = false;
                if (existingDirStat === null) {
                  NodeFS.mkdirSync(skillDir, { mode: 0o700 });
                  createdSkillDir = true;
                } else if (existingDirStat.isSymbolicLink() || !existingDirStat.isDirectory()) {
                  throw new AgentSkillError({
                    code: "path_escape",
                    targetLabel: plan.targetLabel,
                  });
                }
                const verifiedSkillDir = NodeFS.realpathSync(skillDir);
                if (!isStrictlyInsideRoot(platform, verifiedRoot, verifiedSkillDir)) {
                  throw new AgentSkillError({
                    code: "path_escape",
                    targetLabel: plan.targetLabel,
                  });
                }
                const dirIdentity = NodeFS.lstatSync(verifiedSkillDir, { bigint: true });

                const finalPath = NodePath.join(verifiedSkillDir, SKILL_FILENAME);
                const existingFileStat = lstatOrNull(finalPath);
                if (
                  existingFileStat !== null &&
                  (existingFileStat.isSymbolicLink() || !existingFileStat.isFile())
                ) {
                  throw new AgentSkillError({
                    code: "path_escape",
                    targetLabel: plan.targetLabel,
                  });
                }

                stagingNonce += 1;
                const tempPath = NodePath.join(
                  verifiedSkillDir,
                  `.${SKILL_FILENAME}.${process.pid}.${nowMs}.${stagingNonce}.tmp`,
                );
                let fd: number | null = null;
                let tempIdentity: { readonly dev: bigint; readonly ino: bigint };
                try {
                  fd = NodeFS.openSync(tempPath, openFlags, 0o600);
                  const tempStat = NodeFS.fstatSync(fd, { bigint: true });
                  tempIdentity = { dev: tempStat.dev, ino: tempStat.ino };
                  NodeFS.writeFileSync(fd, input.content, "utf8");
                  NodeFS.fsyncSync(fd);
                  NodeFS.closeSync(fd);
                  fd = null;
                } catch (stageErr) {
                  if (fd !== null) {
                    try {
                      NodeFS.closeSync(fd);
                    } catch {
                      // ignore
                    }
                  }
                  try {
                    NodeFS.unlinkSync(tempPath);
                  } catch {
                    // ignore
                  }
                  if (createdSkillDir) {
                    try {
                      NodeFS.rmdirSync(verifiedSkillDir);
                    } catch {
                      // ignore
                    }
                  }
                  throw stageErr;
                }

                // For multi-target writes overwriting an existing SKILL.md, stage an atomic backup
                // so a later target failure restores every prior target's exact bytes.
                let backupPath: string | null = null;
                if (resolvedPlans.length > 1 && existingContent !== null) {
                  stagingNonce += 1;
                  backupPath = NodePath.join(
                    verifiedSkillDir,
                    `.${SKILL_FILENAME}.${process.pid}.${nowMs}.${stagingNonce}.bak`,
                  );
                  let bfd: number | null = null;
                  try {
                    bfd = NodeFS.openSync(backupPath, openFlags, 0o600);
                    NodeFS.writeFileSync(bfd, existingContent, "utf8");
                    NodeFS.fsyncSync(bfd);
                    NodeFS.closeSync(bfd);
                    bfd = null;
                  } catch (bakErr) {
                    if (bfd !== null) {
                      try {
                        NodeFS.closeSync(bfd);
                      } catch {
                        // ignore
                      }
                    }
                    try {
                      NodeFS.unlinkSync(backupPath);
                    } catch {
                      // ignore
                    }
                    try {
                      NodeFS.unlinkSync(tempPath);
                    } catch {
                      // ignore
                    }
                    throw bakErr;
                  }
                }

                preparedWrites.push({
                  plan,
                  verifiedSkillDir,
                  dirIdentity: { dev: dirIdentity.dev, ino: dirIdentity.ino },
                  createdSkillDir,
                  finalPath,
                  tempPath,
                  tempIdentity,
                  backupPath,
                  expectedExistingHash,
                });
              }

              // Phase 2: Commit each target with identity/hash re-verification on every retry.
              for (const item of preparedWrites) {
                let attempt = 0;
                while (true) {
                  const latestBoundary = verifySafeRootAndFilePath({
                    platform,
                    rootDir: item.plan.latestRoot.rootDir,
                    boundaryDir: item.plan.latestRoot.boundaryDir,
                    slug: item.plan.target.skillSlug,
                    targetLabel: item.plan.targetLabel,
                    requireExistingRoot: true,
                  });
                  const dirCheck = lstatOrNull(item.verifiedSkillDir);
                  if (
                    !latestBoundary.rootExists ||
                    !dirCheck ||
                    dirCheck.isSymbolicLink() ||
                    dirCheck.dev !== item.dirIdentity.dev ||
                    dirCheck.ino !== item.dirIdentity.ino
                  ) {
                    throw new AgentSkillError({
                      code: "path_escape",
                      targetLabel: item.plan.targetLabel,
                    });
                  }
                  const tempCheck = lstatOrNull(item.tempPath);
                  if (
                    !tempCheck ||
                    tempCheck.isSymbolicLink() ||
                    tempCheck.dev !== item.tempIdentity.dev ||
                    tempCheck.ino !== item.tempIdentity.ino
                  ) {
                    throw new AgentSkillError({
                      code: "path_escape",
                      targetLabel: item.plan.targetLabel,
                    });
                  }
                  const targetCheck = lstatOrNull(item.finalPath);
                  if (
                    targetCheck !== null &&
                    (targetCheck.isSymbolicLink() || !targetCheck.isFile())
                  ) {
                    throw new AgentSkillError({
                      code: "path_escape",
                      targetLabel: item.plan.targetLabel,
                    });
                  }
                  const latestDiskHash =
                    targetCheck === null
                      ? null
                      : computeContentHashSync(NodeFS.readFileSync(item.finalPath, "utf8"));
                  if (
                    (item.plan.expectedHash !== undefined &&
                      latestDiskHash !== item.plan.expectedHash) ||
                    latestDiskHash !== item.expectedExistingHash
                  ) {
                    throw new AgentSkillError({
                      code: "conflict",
                      targetLabel: item.plan.targetLabel,
                    });
                  }

                  try {
                    renameSync(item.tempPath, item.finalPath);
                    committedWrites.push(item);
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
              }

              // Build all summaries BEFORE deleting backups so any stat/read failure can still
              // roll back every committed target cleanly without data loss.
              const catalogEntries = readCatalogEntriesBestEffortSync();
              const results = committedWrites.map((item) => {
                const finalStat = lstatOrNull(item.finalPath);
                if (!finalStat || finalStat.isSymbolicLink() || !finalStat.isFile()) {
                  throw new AgentSkillError({
                    code: "io_error",
                    targetLabel: item.plan.targetLabel,
                  });
                }
                const meta = parseSkillFrontmatter(input.content, item.plan.target.skillSlug);
                const globalMode = resolveGlobalSkillMode(
                  settings,
                  meta.name,
                  item.plan.target.skillSlug,
                );
                const disabledProjectIds = projectIdsMatchingSkill(
                  settings.disabledSkillsByProject,
                  meta.name,
                  item.plan.target.skillSlug,
                );
                const standbyProjectIds = projectIdsMatchingSkill(
                  settings.standbySkillsByProject,
                  meta.name,
                  item.plan.target.skillSlug,
                );
                const autoProjectIds = projectIdsMatchingSkill(
                  settings.autoSkillsByProject,
                  meta.name,
                  item.plan.target.skillSlug,
                );
                const catalogMeta = catalogEntries[skillCatalogKeyForTarget(item.plan.target)];
                const companionFileCount = countCompanionFilesSync(item.verifiedSkillDir);
                const summary: ManagedAgentSkillSummary = {
                  id: formatSkillId(item.plan.target),
                  slug: item.plan.target.skillSlug,
                  name: meta.name,
                  displayName: meta.displayName,
                  description: meta.description,
                  scope: item.plan.target.scope,
                  location: item.plan.target.location,
                  visibleProviders: visibleProvidersForTarget(item.plan.target),
                  displayPath: `${item.plan.latestRoot.displayPrefix}/${item.plan.target.skillSlug}/${SKILL_FILENAME}`,
                  ...(item.plan.latestRoot.projectId !== undefined
                    ? { projectId: item.plan.latestRoot.projectId }
                    : {}),
                  ...(item.plan.latestRoot.projectTitle !== undefined
                    ? { projectTitle: item.plan.latestRoot.projectTitle }
                    : {}),
                  writable: item.plan.latestRoot.writable,
                  enabled: globalMode === "auto",
                  globalMode,
                  disabledProjectIds,
                  standbyProjectIds,
                  autoProjectIds,
                  estimatedCatalogTokens: estimateAgentSkillCatalogTokens(
                    meta.name,
                    meta.description,
                  ),
                  sizeBytes: Number(finalStat.size),
                  lineCount: countLines(input.content),
                  updatedAt: DateTime.formatIso(DateTime.makeUnsafe(Number(finalStat.mtimeMs))),
                  contentHash: computeContentHashSync(input.content),
                  ...(catalogMeta !== undefined ? { catalogMeta } : {}),
                  ...(companionFileCount > 0 ? { companionFileCount } : {}),
                };
                return { isPrimary: item.plan.isPrimary, summary };
              });

              // All fallible steps succeeded -> remove retained backups.
              for (const item of committedWrites) {
                if (item.backupPath !== null) {
                  try {
                    NodeFS.unlinkSync(item.backupPath);
                  } catch {
                    // ignore
                  }
                }
              }

              return results;
            } catch (error) {
              // Reverse rollback of any already-committed targets.
              for (let i = committedWrites.length - 1; i >= 0; i -= 1) {
                const item = committedWrites[i]!;
                try {
                  if (item.backupPath !== null && lstatOrNull(item.backupPath) !== null) {
                    renameDirWithWindowsRetry(item.backupPath, item.finalPath);
                  } else if (item.expectedExistingHash === null) {
                    // Only delete newly created files; never delete a pre-existing file if backup is absent.
                    if (lstatOrNull(item.finalPath) !== null) {
                      NodeFS.unlinkSync(item.finalPath);
                    }
                    if (item.createdSkillDir) {
                      NodeFS.rmdirSync(item.verifiedSkillDir);
                    }
                  }
                } catch {
                  // Best-effort rollback.
                }
              }
              throw error;
            } finally {
              for (const item of preparedWrites) {
                const wasCommitted = committedWrites.includes(item);
                if (!wasCommitted) {
                  try {
                    const dirCheck = lstatOrNull(item.verifiedSkillDir);
                    const fileCheck = lstatOrNull(item.tempPath);
                    if (
                      dirCheck &&
                      !dirCheck.isSymbolicLink() &&
                      dirCheck.dev === item.dirIdentity.dev &&
                      dirCheck.ino === item.dirIdentity.ino &&
                      fileCheck &&
                      !fileCheck.isSymbolicLink() &&
                      fileCheck.dev === item.tempIdentity.dev &&
                      fileCheck.ino === item.tempIdentity.ino
                    ) {
                      NodeFS.unlinkSync(item.tempPath);
                    }
                  } catch {
                    // ignore
                  }
                  if (item.createdSkillDir) {
                    try {
                      NodeFS.rmdirSync(item.verifiedSkillDir);
                    } catch {
                      // ignore
                    }
                  }
                }
                if (item.backupPath !== null && lstatOrNull(item.backupPath) !== null) {
                  try {
                    NodeFS.unlinkSync(item.backupPath);
                  } catch {
                    // ignore
                  }
                }
              }
            }
          },
          catch: (error) =>
            isAgentSkillError(error)
              ? error
              : new AgentSkillError({ code: "io_error", targetLabel, cause: error }),
        });
      }),
    );

    const primaryEntry = writtenSummaries.find((entry) => entry.isPrimary) ?? writtenSummaries[0]!;
    const writtenSummary = primaryEntry.summary;
    const syncedSummaries = writtenSummaries
      .filter((entry) => !entry.isPrimary)
      .map((entry) => entry.summary);

    let persistedMeta = writtenSummary.catalogMeta;
    if (input.catalogMeta !== undefined) {
      const catalogKey = skillCatalogKeyForTarget(input.target);
      const nowMs = yield* Clock.currentTimeMillis;
      const nowIso = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
      persistedMeta = yield* withPathLock(
        "skills-catalog",
        Effect.try({
          try: () => {
            const entries = readCatalogEntriesStrictSync();
            const merged = sanitizeCatalogMeta({
              ...entries[catalogKey],
              ...input.catalogMeta,
              updatedAt: nowIso,
            });
            if (merged === null) {
              delete entries[catalogKey];
            } else {
              entries[catalogKey] = merged;
            }
            writeCatalogEntriesSync(entries, nowMs);
            return merged ?? undefined;
          },
          catch: (error) =>
            isAgentSkillError(error)
              ? error
              : new AgentSkillError({
                  code: "io_error",
                  targetLabel: CATALOG_FILENAME,
                  cause: error,
                }),
        }),
      );
    }

    yield* Effect.forkDetach(triggerProviderRefreshBestEffort);
    const finalSummary: ManagedAgentSkillSummary =
      persistedMeta !== undefined
        ? { ...writtenSummary, catalogMeta: persistedMeta }
        : writtenSummary;
    const finalSyncedSummaries =
      persistedMeta !== undefined
        ? syncedSummaries.map((summary) => ({ ...summary, catalogMeta: persistedMeta }))
        : syncedSummaries;
    return {
      target: input.target,
      summary: finalSummary,
      ...(finalSyncedSummaries.length > 0 ? { syncedSummaries: finalSyncedSummaries } : {}),
    };
  });

  const deleteSkill = Effect.fn("AgentSkillsService.deleteSkill")(function* (
    input: DeleteAgentSkillInput,
  ): Effect.fn.Return<DeleteAgentSkillResult, AgentSkillError> {
    const targetLabel = formatTargetLabel(input.target);
    if (!isValidAgentSkillSlug(input.target.skillSlug)) {
      return yield* new AgentSkillError({ code: "invalid_slug", targetLabel });
    }
    if (input.target.scope === "builtin") {
      return yield* new AgentSkillError({ code: "read_only", targetLabel });
    }

    const initialRoot = yield* resolveTargetRoot(input.target);
    if (!initialRoot.writable) {
      return yield* new AgentSkillError({ code: "read_only", targetLabel });
    }

    interface DeleteTargetPlan {
      readonly target: AgentSkillTarget;
      readonly targetLabel: string;
      readonly expectedHash: string | null | undefined;
      readonly required: boolean;
    }

    const targetPlans: DeleteTargetPlan[] = [
      {
        target: input.target,
        targetLabel,
        expectedHash: input.expectedHash,
        required: true,
      },
    ];
    if (
      input.target.scope === "global" &&
      input.syncGlobalLocations &&
      input.syncGlobalLocations.length > 0
    ) {
      const extraLocations = [...new Set(input.syncGlobalLocations)].filter(
        (loc) => loc !== input.target.location,
      );
      for (const extraLocation of extraLocations) {
        const extraTarget: AgentSkillTarget = {
          scope: "global",
          location: extraLocation,
          skillSlug: input.target.skillSlug,
        };
        const explicitExtraHash =
          input.syncGlobalExpectedHashes && extraLocation in input.syncGlobalExpectedHashes
            ? input.syncGlobalExpectedHashes[extraLocation]
            : undefined;
        // Require matching version hash on synced siblings so independently edited skills are never deleted.
        const extraExpectedHash =
          explicitExtraHash !== undefined ? explicitExtraHash : input.expectedHash;
        targetPlans.push({
          target: extraTarget,
          targetLabel: formatTargetLabel(extraTarget),
          expectedHash: extraExpectedHash,
          required: explicitExtraHash !== undefined && explicitExtraHash !== null,
        });
      }
    }

    const deletedLocations = yield* runWithAllLocks(
      targetPlans.map((plan) => formatSkillId(plan.target)),
      Effect.gen(function* () {
        const nowMs = yield* Clock.currentTimeMillis;

        // Re-check project archive/existence state immediately before committing deletion.
        const resolvedPlans: Array<DeleteTargetPlan & { readonly latestRoot: ResolvedSkillRoot }> =
          [];
        for (const plan of targetPlans) {
          const latestRoot = yield* resolveTargetRoot(plan.target);
          if (!latestRoot.writable) {
            return yield* new AgentSkillError({ code: "read_only", targetLabel: plan.targetLabel });
          }
          resolvedPlans.push({ ...plan, latestRoot });
        }

        return yield* Effect.try({
          try: () => {
            interface QuarantinePlan {
              readonly plan: DeleteTargetPlan & { readonly latestRoot: ResolvedSkillRoot };
              readonly realRoot: string;
              readonly realSkillDir: string;
              readonly dirIdentity: { readonly dev: bigint; readonly ino: bigint };
              readonly expectedStagedHash: string;
              readonly stagedDeleteDir: string;
            }

            const toQuarantine: QuarantinePlan[] = [];
            const quarantined: QuarantinePlan[] = [];
            let primaryObservedHash: string | undefined;

            // Phase 1: Validate every target's boundary, existence, and expectedHash before moving anything.
            // Primary target is always checked first so multi-target deletes without explicit hashes
            // still reject diverged siblings instead of deleting independent skills.
            for (const plan of resolvedPlans) {
              const checked = verifySafeRootAndFilePath({
                platform,
                rootDir: plan.latestRoot.rootDir,
                boundaryDir: plan.latestRoot.boundaryDir,
                slug: plan.target.skillSlug,
                targetLabel: plan.targetLabel,
                requireExistingRoot: true,
              });
              const dirStat = checked.rootExists ? lstatOrNull(checked.skillDir) : null;
              if (!checked.rootExists || dirStat === null) {
                if (plan.required) {
                  throw new AgentSkillError({ code: "not_found", targetLabel: plan.targetLabel });
                }
                continue;
              }
              if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
                throw new AgentSkillError({ code: "path_escape", targetLabel: plan.targetLabel });
              }
              const fileStat = lstatOrNull(checked.skillFile);
              if (fileStat === null) {
                if (plan.required) {
                  throw new AgentSkillError({ code: "not_found", targetLabel: plan.targetLabel });
                }
                continue;
              }
              if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
                throw new AgentSkillError({ code: "path_escape", targetLabel: plan.targetLabel });
              }
              const currentSize = Number(fileStat.size);
              if (currentSize > AGENT_SKILL_MAX_BYTES) {
                throw new AgentSkillError({
                  code: "too_large",
                  targetLabel: plan.targetLabel,
                  sizeBytes: currentSize,
                  maxBytes: AGENT_SKILL_MAX_BYTES,
                });
              }
              const currentContent = NodeFS.readFileSync(checked.skillFile, "utf8");
              const currentHash = computeContentHashSync(currentContent);
              if (plan === resolvedPlans[0]) {
                primaryObservedHash = currentHash;
              }
              const effectiveExpectedHash =
                plan.expectedHash !== undefined
                  ? plan.expectedHash
                  : plan !== resolvedPlans[0] && resolvedPlans.length > 1
                    ? primaryObservedHash
                    : undefined;
              const expectedStagedHash = effectiveExpectedHash ?? currentHash;
              if (effectiveExpectedHash !== undefined && currentHash !== effectiveExpectedHash) {
                throw new AgentSkillError({ code: "conflict", targetLabel: plan.targetLabel });
              }

              const realRoot = NodeFS.realpathSync(checked.realRoot);
              const realSkillDir = NodeFS.realpathSync(checked.skillDir);
              if (!isStrictlyInsideRoot(platform, realRoot, realSkillDir)) {
                throw new AgentSkillError({ code: "path_escape", targetLabel: plan.targetLabel });
              }

              stagingNonce += 1;
              toQuarantine.push({
                plan,
                realRoot,
                realSkillDir,
                dirIdentity: { dev: dirStat.dev, ino: dirStat.ino },
                expectedStagedHash,
                stagedDeleteDir: NodePath.join(
                  realRoot,
                  `.t3-skill-delete-${process.pid}-${nowMs}-${stagingNonce}`,
                ),
              });
            }

            // Phase 2: Re-verify boundary & dir identity, atomically quarantine EVERY target, and
            // verify isolated SKILL.md hash. Any failure restores ALL quarantined dirs in reverse.
            try {
              for (const item of toQuarantine) {
                const latestBoundary = verifySafeRootAndFilePath({
                  platform,
                  rootDir: item.plan.latestRoot.rootDir,
                  boundaryDir: item.plan.latestRoot.boundaryDir,
                  slug: item.plan.target.skillSlug,
                  targetLabel: item.plan.targetLabel,
                  requireExistingRoot: true,
                });
                const latestDirStat = lstatOrNull(item.realSkillDir);
                if (
                  !latestBoundary.rootExists ||
                  !latestDirStat ||
                  latestDirStat.isSymbolicLink() ||
                  latestDirStat.dev !== item.dirIdentity.dev ||
                  latestDirStat.ino !== item.dirIdentity.ino
                ) {
                  throw new AgentSkillError({
                    code: "path_escape",
                    targetLabel: item.plan.targetLabel,
                  });
                }

                renameSync(item.realSkillDir, item.stagedDeleteDir);
                quarantined.push(item);

                const stagedSkillFile = NodePath.join(item.stagedDeleteDir, SKILL_FILENAME);
                const stagedStat = lstatOrNull(stagedSkillFile);
                if (!stagedStat || stagedStat.isSymbolicLink() || !stagedStat.isFile()) {
                  throw new AgentSkillError({
                    code: "conflict",
                    targetLabel: item.plan.targetLabel,
                  });
                }
                const stagedContent = NodeFS.readFileSync(stagedSkillFile, "utf8");
                const stagedHash = computeContentHashSync(stagedContent);
                if (stagedHash !== item.expectedStagedHash) {
                  throw new AgentSkillError({
                    code: "conflict",
                    targetLabel: item.plan.targetLabel,
                  });
                }
              }
            } catch (error) {
              for (let i = quarantined.length - 1; i >= 0; i -= 1) {
                const item = quarantined[i]!;
                if (
                  lstatOrNull(item.stagedDeleteDir) !== null &&
                  lstatOrNull(item.realSkillDir) === null
                ) {
                  try {
                    renameSync(item.stagedDeleteDir, item.realSkillDir);
                  } catch {
                    // Best-effort restore on failure.
                  }
                }
              }
              throw error;
            }

            // Phase 3 (post-commit): All targets are durably quarantined & hash-verified.
            // Permanent directory removal is strictly separated from rollback so a transient EPERM
            // on one quarantined dir never half-restores another target.
            for (const item of quarantined) {
              try {
                NodeFS.rmSync(item.stagedDeleteDir, { recursive: true, force: false });
              } catch {
                // Best-effort cleanup of already-quarantined hidden directory.
              }
            }

            const removedGlobalLocs: GlobalAgentSkillLocation[] = [];
            for (const item of quarantined) {
              if (item.plan.target.scope === "global") {
                removedGlobalLocs.push(item.plan.target.location);
              }
            }
            return removedGlobalLocs;
          },
          catch: (error) =>
            isAgentSkillError(error)
              ? error
              : new AgentSkillError({ code: "io_error", targetLabel, cause: error }),
        });
      }),
    );

    // Only prune catalog metadata when NO remaining skill in any location/scope shares this key.
    let hasRemainingPeerForKey = false;
    if (input.target.scope === "project") {
      for (const projLoc of ["agents", "claudeAgent"] as const) {
        const siblingRootResult = yield* resolveProjectSkillRoot(
          input.target.projectId,
          projLoc,
          targetLabel,
        ).pipe(Effect.result);
        if (siblingRootResult._tag === "Success") {
          const exists = yield* Effect.sync(() => {
            try {
              const checked = verifySafeRootAndFilePath({
                platform,
                rootDir: siblingRootResult.success.rootDir,
                boundaryDir: siblingRootResult.success.boundaryDir,
                slug: input.target.skillSlug,
                targetLabel,
                requireExistingRoot: true,
              });
              return checked.rootExists && lstatOrNull(checked.skillFile)?.isFile() === true;
            } catch {
              return false;
            }
          });
          if (exists) {
            hasRemainingPeerForKey = true;
            break;
          }
        }
      }
    } else {
      for (const loc of ALL_GLOBAL_LOCATIONS) {
        const root = resolveGlobalSkillRoot(loc);
        if (
          lstatOrNull(NodePath.join(root.rootDir, input.target.skillSlug, SKILL_FILENAME)) !== null
        ) {
          hasRemainingPeerForKey = true;
          break;
        }
      }
      if (!hasRemainingPeerForKey) {
        for (const loc of ["antigravity", "codex", "claudeAgent"] as const) {
          for (const builtinRoot of resolveBuiltinRoots(loc)) {
            if (
              lstatOrNull(
                NodePath.join(builtinRoot.rootDir, input.target.skillSlug, SKILL_FILENAME),
              ) !== null
            ) {
              hasRemainingPeerForKey = true;
              break;
            }
          }
          if (hasRemainingPeerForKey) break;
        }
      }
    }

    if (!hasRemainingPeerForKey) {
      const catalogKey = skillCatalogKeyForTarget(input.target);
      const nowMs = yield* Clock.currentTimeMillis;
      yield* withPathLock(
        "skills-catalog",
        Effect.sync(() => {
          try {
            const entries = readCatalogEntriesStrictSync();
            if (entries[catalogKey] !== undefined) {
              delete entries[catalogKey];
              writeCatalogEntriesSync(entries, nowMs);
            }
          } catch {
            // Never overwrite a corrupted catalog file during best-effort cleanup.
          }
        }),
      );
    }

    yield* Effect.forkDetach(triggerProviderRefreshBestEffort);
    return {
      target: input.target,
      deleted: true as const,
      ...(deletedLocations.length > 0 ? { deletedLocations } : {}),
    };
  });

  const updateCatalogMeta = Effect.fn("AgentSkillsService.updateCatalogMeta")(function* (
    input: UpdateAgentSkillCatalogMetaInput,
  ): Effect.fn.Return<UpdateAgentSkillCatalogMetaResult, AgentSkillError> {
    const targetLabel = formatTargetLabel(input.target);
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError((cause) => new AgentSkillError({ code: "io_error", cause })),
    );
    // Verify the referenced skill exists and archived projects remain read-only.
    // Built-in skills are explicitly allowed to store non-destructive catalog cards.
    const root = yield* resolveTargetRoot(input.target);
    if (input.target.scope === "project" && !root.writable) {
      return yield* new AgentSkillError({ code: "read_only", targetLabel });
    }
    yield* readSkillFileChecked({
      platform,
      root,
      target: input.target,
      settings,
    });

    const catalogKey = skillCatalogKeyForTarget(input.target);
    const nowMs = yield* Clock.currentTimeMillis;

    const saved = yield* withPathLock(
      "skills-catalog",
      Effect.gen(function* () {
        // Re-check archived project state inside the catalog lock.
        if (input.target.scope === "project") {
          const latestRoot = yield* resolveTargetRoot(input.target);
          if (!latestRoot.writable) {
            return yield* new AgentSkillError({ code: "read_only", targetLabel });
          }
        }
        return yield* Effect.try({
          try: () => {
            const entries = readCatalogEntriesStrictSync();
            const current = entries[catalogKey];
            if (
              input.expectedUpdatedAt !== undefined &&
              (current?.updatedAt ?? null) !== input.expectedUpdatedAt
            ) {
              throw new AgentSkillError({
                code: "conflict",
                targetLabel,
                detail: "Skill card was updated concurrently. Reload before saving.",
              });
            }
            if (input.clear === true) {
              delete entries[catalogKey];
              writeCatalogEntriesSync(entries, nowMs);
              return null;
            }
            const nextUpdatedAt = nextMonotonicCatalogUpdatedAt(current?.updatedAt, nowMs);
            const nextInputMeta: AgentSkillCatalogMeta =
              input.merge === true
                ? {
                    ...current,
                    ...input.meta,
                    autoGenerated: input.meta.autoGenerated ?? current?.autoGenerated ?? false,
                    updatedAt: nextUpdatedAt,
                  }
                : {
                    ...input.meta,
                    autoGenerated: input.meta.autoGenerated ?? false,
                    updatedAt: nextUpdatedAt,
                  };
            const sanitized = sanitizeCatalogMeta(nextInputMeta);
            if (sanitized === null) {
              delete entries[catalogKey];
            } else {
              entries[catalogKey] = sanitized;
            }
            writeCatalogEntriesSync(entries, nowMs);
            return sanitized;
          },
          catch: (error) =>
            isAgentSkillError(error)
              ? error
              : new AgentSkillError({
                  code: "io_error",
                  targetLabel: CATALOG_FILENAME,
                  cause: error,
                }),
        });
      }),
    );

    return {
      target: input.target,
      catalogKey,
      catalogMeta: saved,
    };
  });

  const describeLoadedSkill = Effect.fnUntraced(function* (input: {
    readonly summary: ManagedAgentSkillSummary;
    readonly content: string;
    readonly locale?: string | undefined;
    readonly existing?: AgentSkillCatalogMeta | undefined;
    readonly sourceUrl?: string | undefined;
    readonly nowIso: AgentSkillCatalogMeta["updatedAt"];
  }): Effect.fn.Return<AgentSkillCatalogMeta> {
    const heuristic = analyzeSkillForCatalogMeta({
      slug: input.summary.slug,
      name: input.summary.name,
      description: input.summary.description,
      content: input.content,
      locale: input.locale,
      sourceUrl: input.sourceUrl ?? input.existing?.sourceUrl,
      existingStarred: input.existing?.starred,
      updatedAt: input.nowIso,
    });
    if (!options?.describeWithAi) {
      return heuristic;
    }
    const aiResult = yield* options
      .describeWithAi({
        slug: input.summary.slug,
        name: input.summary.name,
        description: input.summary.description,
        content: input.content,
        locale: input.locale,
      })
      .pipe(Effect.orElseSucceed(() => null));
    if (!aiResult) {
      return heuristic;
    }
    return (
      sanitizeCatalogMeta({
        ...heuristic,
        ...aiResult,
        ...(input.existing?.starred ? { starred: true } : {}),
        ...((input.sourceUrl ?? input.existing?.sourceUrl)
          ? { sourceUrl: input.sourceUrl ?? input.existing?.sourceUrl }
          : {}),
        autoGenerated: true,
        updatedAt: input.nowIso,
      }) ?? heuristic
    );
  });

  const autoDescribeSkills = Effect.fn("AgentSkillsService.autoDescribeSkills")(function* (
    input: AutoDescribeAgentSkillsInput,
  ): Effect.fn.Return<AutoDescribeAgentSkillsResult, AgentSkillError> {
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError((cause) => new AgentSkillError({ code: "io_error", cause })),
    );
    const initialEntries = yield* Effect.try({
      try: () => readCatalogEntriesStrictSync(),
      catch: (error) =>
        isAgentSkillError(error)
          ? error
          : new AgentSkillError({ code: "io_error", targetLabel: CATALOG_FILENAME, cause: error }),
    });
    const seenKeys = new Set<string>();
    const pendingUpdates: Array<{
      readonly target: AgentSkillTarget;
      readonly skillId: string;
      readonly catalogKey: string;
      readonly catalogMeta: AgentSkillCatalogMeta;
    }> = [];
    let skippedCount = 0;

    const nowMs = yield* Clock.currentTimeMillis;
    const nowIso = DateTime.formatIso(DateTime.makeUnsafe(nowMs));

    for (const target of input.targets) {
      const catalogKey = skillCatalogKeyForTarget(target);
      if (seenKeys.has(catalogKey)) continue;
      seenKeys.add(catalogKey);

      const existing = initialEntries[catalogKey];
      if (!input.overwriteExisting && hasHumanCatalogDescription(existing)) {
        skippedCount += 1;
        continue;
      }

      const rootResult = yield* resolveTargetRoot(target).pipe(Effect.result);
      if (rootResult._tag === "Failure") {
        skippedCount += 1;
        continue;
      }
      // Archived project skills stay read-only; builtin skills remain allowed.
      if (target.scope === "project" && !rootResult.success.writable) {
        skippedCount += 1;
        continue;
      }
      const loadedResult = yield* readSkillFileChecked({
        platform,
        root: rootResult.success,
        target,
        settings,
        catalogEntries: initialEntries,
      }).pipe(Effect.result);
      if (loadedResult._tag === "Failure") {
        skippedCount += 1;
        continue;
      }

      const generated = yield* describeLoadedSkill({
        summary: loadedResult.success.summary,
        content: loadedResult.success.content,
        locale: input.locale,
        existing,
        nowIso,
      });
      const candidateMeta = input.overwriteExisting
        ? generated
        : mergeAutoDescribedCatalogMeta(existing, generated, nowIso);
      pendingUpdates.push({
        target,
        skillId: loadedResult.success.summary.id,
        catalogKey,
        catalogMeta: candidateMeta,
      });
    }

    const appliedUpdates: AutoDescribedAgentSkillItem[] = [];
    if (pendingUpdates.length > 0) {
      yield* withPathLock(
        "skills-catalog",
        Effect.gen(function* () {
          // Filter out any project archived while auto-describing.
          const writablePending: typeof pendingUpdates = [];
          for (const item of pendingUpdates) {
            if (item.target.scope === "project") {
              const latestRoot = yield* resolveTargetRoot(item.target).pipe(Effect.result);
              if (latestRoot._tag === "Failure" || !latestRoot.success.writable) {
                skippedCount += 1;
                continue;
              }
            }
            writablePending.push(item);
          }
          if (writablePending.length === 0) return;

          yield* Effect.try({
            try: () => {
              const entries = readCatalogEntriesStrictSync();
              let dirty = false;
              for (const item of writablePending) {
                const current = entries[item.catalogKey];
                if (!input.overwriteExisting && hasHumanCatalogDescription(current)) {
                  skippedCount += 1;
                  continue;
                }
                const nextUpdatedAt = nextMonotonicCatalogUpdatedAt(current?.updatedAt, nowMs);
                const finalMeta = input.overwriteExisting
                  ? {
                      ...item.catalogMeta,
                      ...(current?.starred ? { starred: true } : {}),
                      ...(current?.sourceUrl ? { sourceUrl: current.sourceUrl } : {}),
                      updatedAt: nextUpdatedAt,
                    }
                  : mergeAutoDescribedCatalogMeta(current, item.catalogMeta, nextUpdatedAt);
                entries[item.catalogKey] = finalMeta;
                dirty = true;
                appliedUpdates.push({
                  skillId: item.skillId,
                  catalogKey: item.catalogKey,
                  catalogMeta: finalMeta,
                });
              }
              if (dirty) {
                writeCatalogEntriesSync(entries, nowMs);
              }
            },
            catch: (error) =>
              isAgentSkillError(error)
                ? error
                : new AgentSkillError({
                    code: "io_error",
                    targetLabel: CATALOG_FILENAME,
                    cause: error,
                  }),
          });
        }),
      );
    }

    return {
      updated: appliedUpdates,
      skippedCount,
    };
  });

  const importSkill = Effect.fn("AgentSkillsService.importSkill")(function* (
    input: ImportAgentSkillInput,
  ): Effect.fn.Return<ImportAgentSkillResult, AgentSkillError> {
    let prepared: PreparedSkillImportPackage;
    switch (input.source.kind) {
      case "paste": {
        const content = input.source.content;
        prepared = yield* Effect.try({
          try: () => normalizePastedSkillMarkdown(content, input.skillSlug),
          catch: (error) =>
            isAgentSkillError(error)
              ? error
              : new AgentSkillError({ code: "invalid_import", cause: error }),
        });
        break;
      }
      case "files": {
        const files = input.source.files;
        prepared = yield* Effect.try({
          try: () =>
            prepareSkillImportFromBase64Files(files, {
              explicitSlug: input.skillSlug,
            }),
          catch: (error) =>
            isAgentSkillError(error)
              ? error
              : new AgentSkillError({ code: "invalid_import", cause: error }),
        });
        break;
      }
      case "zip": {
        const archiveBase64 = input.source.archiveBase64;
        const zipFileName = input.source.fileName;
        const archiveBytes = yield* Effect.try({
          try: () =>
            decodeStrictBase64(archiveBase64, {
              maxBytes: MAX_ARCHIVE_BASE64_BYTES,
              label: zipFileName ?? "archive.zip",
            }),
          catch: (error) =>
            isAgentSkillError(error)
              ? error
              : new AgentSkillError({ code: "invalid_import", cause: error }),
        });
        const fallbackFolder = zipFileName?.replace(/\.zip$/i, "");
        prepared = yield* extractSkillFilesFromZipBuffer(archiveBytes, {
          explicitSlug: input.skillSlug,
          fallbackFolderName: fallbackFolder,
        });
        break;
      }
      case "github": {
        prepared = yield* fetchGitHubSkillPackage(input.source.url, {
          explicitSlug: input.skillSlug,
          fetchImpl: options?.fetchImpl,
        });
        break;
      }
    }

    if (!isValidAgentSkillSlug(prepared.slug)) {
      return yield* new AgentSkillError({ code: "invalid_slug", targetLabel: prepared.slug });
    }

    const targets: Array<AgentSkillTarget> = [];
    if (input.scope === "global") {
      const requestedLocations =
        input.globalLocations && input.globalLocations.length > 0
          ? [...new Set(input.globalLocations)]
          : ALL_GLOBAL_LOCATIONS;
      for (const location of requestedLocations) {
        targets.push({ scope: "global", location, skillSlug: prepared.slug });
      }
    } else {
      if (!input.projectId) {
        return yield* new AgentSkillError({
          code: "invalid_import",
          detail: "Project ID is required when importing a project skill.",
        });
      }
      const location = input.projectLocation ?? "agents";
      const target: AgentSkillTarget = {
        scope: "project",
        projectId: input.projectId,
        location,
        skillSlug: prepared.slug,
      };
      const initialRoot = yield* resolveProjectSkillRoot(
        input.projectId,
        location,
        formatTargetLabel(target),
      );
      if (!initialRoot.writable) {
        return yield* new AgentSkillError({
          code: "read_only",
          targetLabel: formatTargetLabel(target),
        });
      }
      targets.push(target);
    }

    const overwriteExisting = input.overwriteExisting === true;
    const sortedTargets = [...targets].sort((a, b) =>
      formatSkillId(a).localeCompare(formatSkillId(b)),
    );

    const nowMs = yield* Clock.currentTimeMillis;
    const nowIso = DateTime.formatIso(DateTime.makeUnsafe(nowMs));

    const { importedSummaries, updatedPolicySettings } = yield* runWithAllLocks(
      sortedTargets.map((target) => formatSkillId(target)),
      Effect.gen(function* () {
        const settings = yield* serverSettings.getSettings.pipe(
          Effect.mapError((cause) => new AgentSkillError({ code: "io_error", cause })),
        );

        // Re-resolve roots inside the lock so an archived/deleted project is never written.
        const resolvedEntries: Array<{
          readonly target: AgentSkillTarget;
          readonly root: ResolvedSkillRoot;
          readonly targetLabel: string;
        }> = [];
        for (const target of sortedTargets) {
          const label = formatTargetLabel(target);
          const root = yield* resolveTargetRoot(target);
          if (!root.writable) {
            return yield* new AgentSkillError({ code: "read_only", targetLabel: label });
          }
          resolvedEntries.push({ target, root, targetLabel: label });
        }

        const newlyCreatedTargets: Array<{
          readonly root: ResolvedSkillRoot;
          readonly targetLabel: string;
        }> = [];

        // Refuse to overwrite an existing skill with a degraded SKILL.md-only GitHub fallback,
        // which would silently strip companion scripts or references.
        yield* Effect.try({
          try: () => {
            for (const entry of resolvedEntries) {
              const checked = verifySafeRootAndFilePath({
                platform,
                rootDir: entry.root.rootDir,
                boundaryDir: entry.root.boundaryDir,
                slug: prepared.slug,
                targetLabel: entry.targetLabel,
                requireExistingRoot: true,
              });
              const existedBefore = checked.rootExists && lstatOrNull(checked.skillDir) !== null;
              if (prepared.partialFallback === true && existedBefore) {
                throw new AgentSkillError({
                  code: "network_error",
                  targetLabel: entry.targetLabel,
                  detail:
                    "GitHub repository archive download failed; refused to overwrite an existing skill with SKILL.md-only fallback to preserve companion files.",
                });
              }
              if (!existedBefore) {
                newlyCreatedTargets.push({ root: entry.root, targetLabel: entry.targetLabel });
              }
            }
          },
          catch: (error) =>
            isAgentSkillError(error)
              ? error
              : new AgentSkillError({ code: "io_error", cause: error }),
        });

        yield* Effect.try({
          try: () =>
            commitSkillPackagesTransactionalSync(
              resolvedEntries.map((entry) => ({
                root: entry.root,
                slug: prepared.slug,
                files: prepared.files,
                targetLabel: entry.targetLabel,
                overwriteExisting,
              })),
              nowMs,
            ),
          catch: (error) =>
            isAgentSkillError(error)
              ? error
              : new AgentSkillError({ code: "io_error", cause: error }),
        });

        const loaded: ManagedAgentSkillSummary[] = [];
        for (const entry of resolvedEntries) {
          const read = yield* readSkillFileChecked({
            platform,
            root: entry.root,
            target: entry.target,
            settings,
          });
          loaded.push(read.summary);
        }

        // Persist initial standby/auto policy and roll back newly created directories inside the
        // same target locks so a concurrent import for the same slug cannot interleave and be
        // deleted by a failed rollback.
        let policySettings: ServerSettings | undefined;
        const lockedPrimarySummary = loaded[0]!;
        if (input.initialMode === "standby" || input.initialMode === "auto") {
          const aliasKeys = new Set<string>([
            normalizeSkillDisableKey(lockedPrimarySummary.slug),
            normalizeSkillDisableKey(lockedPrimarySummary.name),
          ]);
          const aliases = [
            lockedPrimarySummary.slug,
            ...(normalizeSkillDisableKey(lockedPrimarySummary.name) !==
            normalizeSkillDisableKey(lockedPrimarySummary.slug)
              ? [lockedPrimarySummary.name]
              : []),
          ];
          const computeInitialModePatch = (current: ServerSettings) => {
            const removeAliases = (list: ReadonlyArray<string> | undefined) =>
              (list ?? []).filter((entry) => !aliasKeys.has(normalizeSkillDisableKey(entry)));
            const addAliases = (list: ReadonlyArray<string> | undefined) => [
              ...removeAliases(list),
              ...aliases,
            ];
            if (input.initialMode === "standby") {
              return input.scope === "project" && input.projectId
                ? {
                    standbySkillsByProject: {
                      ...current.standbySkillsByProject,
                      [input.projectId]: addAliases(
                        current.standbySkillsByProject[input.projectId],
                      ),
                    },
                    disabledSkillsByProject: {
                      ...current.disabledSkillsByProject,
                      [input.projectId]: removeAliases(
                        current.disabledSkillsByProject[input.projectId],
                      ),
                    },
                    autoSkillsByProject: {
                      ...current.autoSkillsByProject,
                      [input.projectId]: removeAliases(
                        current.autoSkillsByProject[input.projectId],
                      ),
                    },
                  }
                : {
                    standbyGlobalSkillNames: addAliases(current.standbyGlobalSkillNames),
                    disabledGlobalSkillNames: removeAliases(current.disabledGlobalSkillNames),
                  };
            }
            return input.scope === "project" && input.projectId
              ? {
                  standbySkillsByProject: {
                    ...current.standbySkillsByProject,
                    [input.projectId]: removeAliases(
                      current.standbySkillsByProject[input.projectId],
                    ),
                  },
                  disabledSkillsByProject: {
                    ...current.disabledSkillsByProject,
                    [input.projectId]: removeAliases(
                      current.disabledSkillsByProject[input.projectId],
                    ),
                  },
                  ...(current.standbyGlobalSkillNames.some((entry) =>
                    aliasKeys.has(normalizeSkillDisableKey(entry)),
                  )
                    ? {
                        autoSkillsByProject: {
                          ...current.autoSkillsByProject,
                          [input.projectId]: addAliases(
                            current.autoSkillsByProject[input.projectId],
                          ),
                        },
                      }
                    : {}),
                }
              : {
                  standbyGlobalSkillNames: removeAliases(current.standbyGlobalSkillNames),
                  disabledGlobalSkillNames: removeAliases(current.disabledGlobalSkillNames),
                };
          };

          const applyPolicyEffect =
            typeof serverSettings.updateSettingsFromLatest === "function"
              ? serverSettings.updateSettingsFromLatest(computeInitialModePatch)
              : withPathLock(
                  "skills-policy",
                  serverSettings.getSettings.pipe(
                    Effect.flatMap((current) =>
                      serverSettings.updateSettings(computeInitialModePatch(current)),
                    ),
                  ),
                );

          const policyResult = yield* Effect.result(applyPolicyEffect);
          if (policyResult._tag === "Failure") {
            yield* Effect.sync(() => {
              for (const created of newlyCreatedTargets) {
                try {
                  const checked = verifySafeRootAndFilePath({
                    platform,
                    rootDir: created.root.rootDir,
                    boundaryDir: created.root.boundaryDir,
                    slug: prepared.slug,
                    targetLabel: created.targetLabel,
                    requireExistingRoot: true,
                  });
                  if (checked.rootExists && lstatOrNull(checked.skillDir) !== null) {
                    NodeFS.rmSync(checked.skillDir, { recursive: true, force: true });
                  }
                } catch {
                  // Best-effort cleanup of newly created directories.
                }
              }
            });
            return yield* new AgentSkillError({
              code: "io_error",
              targetLabel: "settings.json",
              detail: "Failed to persist initial skill activation mode policy.",
              cause: policyResult.failure,
            });
          }
          policySettings = policyResult.success;
        }

        return { importedSummaries: loaded, updatedPolicySettings: policySettings };
      }),
    );

    const primaryTarget = sortedTargets[0]!;
    const primarySummary = importedSummaries[0]!;
    let finalCatalogMeta: AgentSkillCatalogMeta | undefined = primarySummary.catalogMeta;

    if (input.autoDescribe !== false || input.catalogMeta !== undefined || prepared.sourceUrl) {
      const catalogKey = skillCatalogKeyForTarget(primaryTarget);
      const existingEntries = yield* Effect.sync(() => readCatalogEntriesBestEffortSync());
      const existingMeta = existingEntries[catalogKey];
      const generatedMeta =
        input.autoDescribe !== false
          ? yield* describeLoadedSkill({
              summary: primarySummary,
              content: prepared.skillMdContent,
              locale: input.locale,
              existing: existingMeta,
              sourceUrl: prepared.sourceUrl,
              nowIso,
            })
          : undefined;
      const savedMeta = yield* withPathLock(
        "skills-catalog",
        Effect.try({
          try: () => {
            const entries = readCatalogEntriesStrictSync();
            const current = entries[catalogKey];
            const nextUpdatedAt = nextMonotonicCatalogUpdatedAt(current?.updatedAt, nowMs);
            // When importing into an additional location without overwrite, merge auto-generated
            // fields non-destructively inside the lock so existing manual cards are never clobbered.
            const autoBase =
              generatedMeta !== undefined
                ? overwriteExisting
                  ? generatedMeta
                  : mergeAutoDescribedCatalogMeta(current, generatedMeta, nextUpdatedAt)
                : current;
            const mergedMeta = sanitizeCatalogMeta({
              ...autoBase,
              ...input.catalogMeta,
              ...(current?.starred ? { starred: true } : {}),
              ...(prepared.sourceUrl
                ? { sourceUrl: prepared.sourceUrl }
                : current?.sourceUrl
                  ? { sourceUrl: current.sourceUrl }
                  : {}),
              ...(input.catalogMeta !== undefined ? { autoGenerated: false } : {}),
              updatedAt: nextUpdatedAt,
            });
            if (mergedMeta === null) {
              return undefined;
            }
            entries[catalogKey] = mergedMeta;
            writeCatalogEntriesSync(entries, nowMs);
            return mergedMeta;
          },
          catch: (error) =>
            isAgentSkillError(error)
              ? error
              : new AgentSkillError({
                  code: "io_error",
                  targetLabel: CATALOG_FILENAME,
                  cause: error,
                }),
        }),
      ).pipe(Effect.orElseSucceed(() => undefined));
      if (savedMeta !== undefined) {
        finalCatalogMeta = savedMeta;
      }
    }

    yield* Effect.forkDetach(triggerProviderRefreshBestEffort);
    const enrichedSummaries = importedSummaries.map((summary) => {
      const withMeta =
        finalCatalogMeta !== undefined ? { ...summary, catalogMeta: finalCatalogMeta } : summary;
      if (!updatedPolicySettings) return withMeta;
      const nextGlobalMode = resolveGlobalSkillMode(
        updatedPolicySettings,
        withMeta.name,
        withMeta.slug,
      );
      return {
        ...withMeta,
        enabled: nextGlobalMode === "auto",
        globalMode: nextGlobalMode,
        disabledProjectIds: projectIdsMatchingSkill(
          updatedPolicySettings.disabledSkillsByProject,
          withMeta.name,
          withMeta.slug,
        ),
        standbyProjectIds: projectIdsMatchingSkill(
          updatedPolicySettings.standbySkillsByProject,
          withMeta.name,
          withMeta.slug,
        ),
        autoProjectIds: projectIdsMatchingSkill(
          updatedPolicySettings.autoSkillsByProject,
          withMeta.name,
          withMeta.slug,
        ),
      };
    });

    return {
      slug: prepared.slug,
      imported: enrichedSummaries,
      ...(finalCatalogMeta !== undefined ? { catalogMeta: finalCatalogMeta } : {}),
      importedFileCount: prepared.files.length,
      ...(prepared.partialFallback ? { partialFallback: true } : {}),
    };
  });

  const syncGlobalSkill = Effect.fn("AgentSkillsService.syncGlobalSkill")(function* (
    input: SyncGlobalAgentSkillInput,
  ): Effect.fn.Return<SyncGlobalAgentSkillResult, AgentSkillError> {
    if (!isValidAgentSkillSlug(input.skillSlug)) {
      return yield* new AgentSkillError({ code: "invalid_slug", targetLabel: input.skillSlug });
    }
    const sourceTarget: AgentSkillTarget = {
      scope: "global",
      location: input.sourceLocation,
      skillSlug: input.skillSlug,
    };
    const sourceLabel = formatTargetLabel(sourceTarget);
    const sourceRoot = resolveGlobalSkillRoot(input.sourceLocation);
    const requestedTargets = [...new Set(input.targetLocations)].filter(
      (loc) => loc !== input.sourceLocation,
    );
    const destEntries = requestedTargets.map((location) => {
      const target: AgentSkillTarget = {
        scope: "global",
        location,
        skillSlug: input.skillSlug,
      };
      return {
        location,
        target,
        label: formatTargetLabel(target),
        root: resolveGlobalSkillRoot(location),
      };
    });
    const overwriteExisting = input.overwriteExisting === true;
    const nowMs = yield* Clock.currentTimeMillis;

    const { synced, skippedLocations } = yield* runWithAllLocks(
      [formatSkillId(sourceTarget), ...destEntries.map((entry) => formatSkillId(entry.target))],
      Effect.gen(function* () {
        const settings = yield* serverSettings.getSettings.pipe(
          Effect.mapError((cause) => new AgentSkillError({ code: "io_error", cause })),
        );

        const sourceFiles = yield* Effect.try({
          try: () => {
            const checked = verifySafeRootAndFilePath({
              platform,
              rootDir: sourceRoot.rootDir,
              boundaryDir: sourceRoot.boundaryDir,
              slug: input.skillSlug,
              targetLabel: sourceLabel,
              requireExistingRoot: true,
            });
            if (!checked.rootExists || lstatOrNull(checked.skillFile)?.isFile() !== true) {
              throw new AgentSkillError({ code: "not_found", targetLabel: sourceLabel });
            }
            const files = readSkillDirectoryFilesSync(checked.skillDir, sourceLabel);
            const skillMdEntry = files.find((entry) => entry.relativePath === SKILL_FILENAME);
            if (!skillMdEntry) {
              throw new AgentSkillError({ code: "not_found", targetLabel: sourceLabel });
            }
            if (skillMdEntry.bytes.byteLength > AGENT_SKILL_MAX_BYTES) {
              throw new AgentSkillError({
                code: "too_large",
                targetLabel: sourceLabel,
                sizeBytes: skillMdEntry.bytes.byteLength,
                maxBytes: AGENT_SKILL_MAX_BYTES,
              });
            }
            const skillMdText = new TextDecoder("utf-8", { fatal: false }).decode(
              skillMdEntry.bytes,
            );
            if (skillMdText.trim().length === 0) {
              throw new AgentSkillError({
                code: "invalid_import",
                targetLabel: sourceLabel,
                detail: "Cannot sync a skill with an empty SKILL.md.",
              });
            }
            return files;
          },
          catch: (error) =>
            isAgentSkillError(error)
              ? error
              : new AgentSkillError({ code: "io_error", targetLabel: sourceLabel, cause: error }),
        });

        const skipped: GlobalAgentSkillLocation[] = [];
        const activeDestinations: typeof destEntries = [];

        yield* Effect.try({
          try: () => {
            for (const entry of destEntries) {
              const checked = verifySafeRootAndFilePath({
                platform,
                rootDir: entry.root.rootDir,
                boundaryDir: entry.root.boundaryDir,
                slug: input.skillSlug,
                targetLabel: entry.label,
                requireExistingRoot: false,
              });
              const existingDir = checked.rootExists ? lstatOrNull(checked.skillDir) : null;
              if (existingDir !== null) {
                if (existingDir.isSymbolicLink() || !existingDir.isDirectory()) {
                  throw new AgentSkillError({ code: "path_escape", targetLabel: entry.label });
                }
                if (!overwriteExisting) {
                  skipped.push(entry.location);
                  continue;
                }
              }
              activeDestinations.push(entry);
            }
          },
          catch: (error) =>
            isAgentSkillError(error)
              ? error
              : new AgentSkillError({ code: "io_error", cause: error }),
        });

        if (activeDestinations.length > 0) {
          yield* Effect.try({
            try: () =>
              commitSkillPackagesTransactionalSync(
                activeDestinations.map((entry) => ({
                  root: entry.root,
                  slug: input.skillSlug,
                  files: sourceFiles,
                  targetLabel: entry.label,
                  overwriteExisting,
                })),
                nowMs,
              ),
            catch: (error) =>
              isAgentSkillError(error)
                ? error
                : new AgentSkillError({ code: "io_error", cause: error }),
          });
        }

        const loaded: ManagedAgentSkillSummary[] = [];
        for (const entry of activeDestinations) {
          const read = yield* readSkillFileChecked({
            platform,
            root: entry.root,
            target: entry.target,
            settings,
          });
          loaded.push(read.summary);
        }

        return { synced: loaded, skippedLocations: skipped };
      }),
    );

    if (synced.length > 0) {
      yield* Effect.forkDetach(triggerProviderRefreshBestEffort);
    }

    return {
      synced,
      skippedLocations,
    };
  });

  const PROVIDERS_CONSUMING_DISABLED_SKILLS = new Set<string>(["codex", "claudeAgent", "opencode"]);
  const FRONTMATTER_HEAD_MAX_BYTES = 4096;
  const FRONTMATTER_CACHE_MAX_ENTRIES = 2000;

  const buildOnDemandStandbySkillContext = Effect.fn(
    "AgentSkillsService.buildOnDemandStandbySkillContext",
  )(function* (input: {
    readonly text: string | ReadonlyArray<string>;
    readonly projectId: ProjectId | null;
    readonly toolOverrides?: ThreadToolOverrides | undefined;
    readonly providerDriver?: ProviderDriverKind | undefined;
  }): Effect.fn.Return<string> {
    const rawTexts = typeof input.text === "string" ? [input.text] : input.text;
    const tokens: string[] = [];
    const seenRawTokens = new Set<string>();
    for (const part of rawTexts) {
      for (const token of extractInvokedSkillTokens(part)) {
        const key = token.toLowerCase();
        if (seenRawTokens.has(key)) continue;
        seenRawTokens.add(key);
        tokens.push(token);
      }
    }
    if (tokens.length === 0) {
      return "";
    }

    return yield* Effect.gen(function* () {
      const settings = yield* serverSettings.getSettings;
      const possibleStandbyKeys = new Set<string>();
      for (const name of settings.standbyGlobalSkillNames) {
        const key = normalizeSkillDisableKey(name);
        if (key.length > 0) possibleStandbyKeys.add(key);
      }
      if (input.projectId !== null) {
        for (const name of settings.standbySkillsByProject[input.projectId] ?? []) {
          const key = normalizeSkillDisableKey(name);
          if (key.length > 0) possibleStandbyKeys.add(key);
        }
      }
      if (possibleStandbyKeys.size === 0) {
        return "";
      }
      const possibleStandbySlugs = [...possibleStandbyKeys].filter((key) =>
        isValidAgentSkillSlug(key),
      );

      const projectDisabledSkills = resolveProjectSettings(settings, input.projectId).settings
        .disabledSkills;
      const threadOverrideByKey = new Map<string, boolean>();
      for (const [name, on] of Object.entries(input.toolOverrides?.skills ?? {})) {
        const key = normalizeSkillDisableKey(name);
        if (key.length > 0) {
          threadOverrideByKey.set(key, on);
        }
      }

      interface CandidateRoot {
        readonly root: ResolvedSkillRoot;
        readonly visibleProviders: ReadonlyArray<AgentSkillProvider>;
        readonly makeTarget: (slug: string) => AgentSkillTarget;
      }

      const orderTierForProvider = (
        tier: ReadonlyArray<CandidateRoot>,
      ): ReadonlyArray<CandidateRoot> => {
        const driver = input.providerDriver;
        if (!driver) return tier;
        const preferred: CandidateRoot[] = [];
        const rest: CandidateRoot[] = [];
        for (const entry of tier) {
          if (entry.visibleProviders.includes(driver as AgentSkillProvider)) {
            preferred.push(entry);
          } else {
            rest.push(entry);
          }
        }
        return [...preferred, ...rest];
      };

      const projectRoots: CandidateRoot[] = [];
      if (input.projectId !== null) {
        const project = yield* projectStore.get(input.projectId);
        if (Option.isSome(project) && project.value.deletedAt === null) {
          for (const location of ["agents", "claudeAgent"] as const) {
            const subDir =
              location === "agents"
                ? path.join(".agents", "skills")
                : path.join(".claude", "skills");
            const makeTarget = (skillSlug: string): AgentSkillTarget => ({
              scope: "project",
              projectId: project.value.projectId,
              location,
              skillSlug,
            });
            projectRoots.push({
              root: {
                rootDir: path.join(project.value.workspaceRoot, subDir),
                boundaryDir: project.value.workspaceRoot,
                displayPrefix: `${project.value.workspaceRoot}/${location === "agents" ? ".agents/skills" : ".claude/skills"}`,
                writable: project.value.archivedAt === null,
                projectId: project.value.projectId,
                projectTitle: project.value.title,
              },
              visibleProviders: visibleProvidersForTarget(makeTarget("probe")),
              makeTarget,
            });
          }
        }
      }

      const globalRoots: CandidateRoot[] = ALL_GLOBAL_LOCATIONS.map((location) => {
        const makeTarget = (skillSlug: string): AgentSkillTarget => ({
          scope: "global",
          location,
          skillSlug,
        });
        return {
          root: resolveGlobalSkillRoot(location),
          visibleProviders: visibleProvidersForTarget(makeTarget("probe")),
          makeTarget,
        };
      });

      const builtinRoots: CandidateRoot[] = [];
      for (const location of ["antigravity", "codex", "claudeAgent"] as const) {
        const makeTarget = (skillSlug: string): AgentSkillTarget => ({
          scope: "builtin",
          location,
          skillSlug,
        });
        for (const root of resolveBuiltinRoots(location)) {
          builtinRoots.push({
            root,
            visibleProviders: visibleProvidersForTarget(makeTarget("probe")),
            makeTarget,
          });
        }
      }

      // Strictly resolve project -> global -> builtin so a project skill matching by YAML
      // `name` always wins over a global skill matching by folder `slug`.
      const scopeTiers: ReadonlyArray<ReadonlyArray<CandidateRoot>> = [
        orderTierForProvider(projectRoots),
        orderTierForProvider(globalRoots),
        orderTierForProvider(builtinRoots),
      ].filter((tier) => tier.length > 0);

      interface IndexedSkillHeader {
        readonly candidate: CandidateRoot;
        readonly slug: string;
        readonly name: string;
        readonly displayPath: string;
      }

      const readHeaderSync = (
        candidate: CandidateRoot,
        slug: string,
      ): IndexedSkillHeader | null => {
        if (!isValidAgentSkillSlug(slug)) return null;
        try {
          const targetLabel = formatTargetLabel(candidate.makeTarget(slug));
          const checked = verifySafeRootAndFilePath({
            platform,
            rootDir: candidate.root.rootDir,
            boundaryDir: candidate.root.boundaryDir,
            slug,
            targetLabel,
            requireExistingRoot: true,
          });
          if (!checked.rootExists) return null;
          const stat = lstatOrNull(checked.skillFile);
          if (
            stat === null ||
            stat.isSymbolicLink() ||
            !stat.isFile() ||
            Number(stat.size) > AGENT_SKILL_MAX_BYTES
          ) {
            return null;
          }
          const cached = frontmatterNameCache.get(checked.skillFile);
          let resolvedName: string;
          if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
            resolvedName = cached.name;
          } else {
            options?.onStandbySkillFileAccess?.({ kind: "header", skillFile: checked.skillFile });
            const bytesToRead = Math.min(Number(stat.size), FRONTMATTER_HEAD_MAX_BYTES);
            let head = "";
            if (bytesToRead > 0) {
              const fd = NodeFS.openSync(checked.skillFile, "r");
              try {
                const buffer = Buffer.allocUnsafe(bytesToRead);
                const bytesRead = NodeFS.readSync(fd, buffer, 0, bytesToRead, 0);
                head = buffer.subarray(0, bytesRead).toString("utf8");
              } finally {
                NodeFS.closeSync(fd);
              }
            }
            resolvedName = parseSkillFrontmatter(head, slug).name;
            if (frontmatterNameCache.size >= FRONTMATTER_CACHE_MAX_ENTRIES) {
              const oldest = frontmatterNameCache.keys().next().value;
              if (oldest !== undefined) frontmatterNameCache.delete(oldest);
            }
            frontmatterNameCache.set(checked.skillFile, {
              mtimeMs: stat.mtimeMs,
              size: stat.size,
              name: resolvedName,
            });
          }
          return {
            candidate,
            slug,
            name: resolvedName,
            displayPath: `${candidate.root.displayPrefix}/${slug}/SKILL.md`,
          };
        } catch {
          return null;
        }
      };

      const readFullBodySync = (header: IndexedSkillHeader): string | null => {
        try {
          const targetLabel = formatTargetLabel(header.candidate.makeTarget(header.slug));
          const checked = verifySafeRootAndFilePath({
            platform,
            rootDir: header.candidate.root.rootDir,
            boundaryDir: header.candidate.root.boundaryDir,
            slug: header.slug,
            targetLabel,
            requireExistingRoot: true,
          });
          if (!checked.rootExists) return null;
          const stat = lstatOrNull(checked.skillFile);
          if (
            stat === null ||
            stat.isSymbolicLink() ||
            !stat.isFile() ||
            Number(stat.size) > AGENT_SKILL_MAX_BYTES
          ) {
            return null;
          }
          options?.onStandbySkillFileAccess?.({ kind: "body", skillFile: checked.skillFile });
          return NodeFS.readFileSync(checked.skillFile, "utf8");
        } catch {
          return null;
        }
      };

      const tierIndexCache = new Map<
        ReadonlyArray<CandidateRoot>,
        ReadonlyArray<IndexedSkillHeader>
      >();
      const scanTierHeadersSync = (
        tier: ReadonlyArray<CandidateRoot>,
      ): ReadonlyArray<IndexedSkillHeader> => {
        const cached = tierIndexCache.get(tier);
        if (cached !== undefined) return cached;
        const headers: IndexedSkillHeader[] = [];
        for (const candidate of tier) {
          let safeRoot: string | null = null;
          try {
            const checked = verifyRootWithinBoundarySync({
              platform,
              rootDir: candidate.root.rootDir,
              boundaryDir: candidate.root.boundaryDir,
              targetLabel: candidate.root.displayPrefix,
              requireExistingRoot: true,
            });
            safeRoot = checked.rootExists ? checked.realRoot : null;
          } catch {
            safeRoot = null;
          }
          if (safeRoot === null) continue;
          let slugs: string[] = [];
          try {
            slugs = NodeFS.readdirSync(safeRoot, { withFileTypes: true })
              .filter((entry) => entry.isDirectory() && isValidAgentSkillSlug(entry.name))
              .map((entry) => entry.name)
              .sort((a, b) => a.localeCompare(b));
          } catch {
            slugs = [];
          }
          for (const slug of slugs) {
            const header = readHeaderSync(candidate, slug);
            if (header !== null) headers.push(header);
          }
        }
        tierIndexCache.set(tier, headers);
        return headers;
      };

      const findInTierSync = (
        tier: ReadonlyArray<CandidateRoot>,
        tokenKey: string,
      ): {
        readonly match: IndexedSkillHeader;
        readonly visibleToActiveProvider: boolean;
      } | null => {
        const matches: IndexedSkillHeader[] = [];
        const addIfNew = (header: IndexedSkillHeader | null) => {
          if (header === null) return;
          if (
            !matches.some(
              (existing) =>
                existing.candidate === header.candidate && existing.slug === header.slug,
            )
          ) {
            matches.push(header);
          }
        };

        // 1. Direct slug match inside this tier.
        if (isValidAgentSkillSlug(tokenKey)) {
          for (const candidate of tier) {
            addIfNew(readHeaderSync(candidate, tokenKey));
          }
        }

        // 2. Narrow YAML name check across standby slugs only (O(|standby|), never full library).
        if (matches.length === 0) {
          for (const candidate of tier) {
            for (const standbySlug of possibleStandbySlugs) {
              const header = readHeaderSync(candidate, standbySlug);
              if (header !== null && normalizeSkillDisableKey(header.name) === tokenKey) {
                addIfNew(header);
              }
            }
          }
        }

        // 3. Only if the invoked token itself is listed in standby policy, scan this tier's
        // cached frontmatter index for a non-matching folder slug with YAML `name === tokenKey`.
        if (matches.length === 0 && possibleStandbyKeys.has(tokenKey)) {
          for (const header of scanTierHeadersSync(tier)) {
            if (
              normalizeSkillDisableKey(header.name) === tokenKey ||
              normalizeSkillDisableKey(header.slug) === tokenKey
            ) {
              addIfNew(header);
            }
          }
        }

        if (matches.length === 0) return null;
        const driver = input.providerDriver as AgentSkillProvider | undefined;
        const visibleToActiveProvider =
          driver !== undefined &&
          matches.some((entry) => entry.candidate.visibleProviders.includes(driver));
        return { match: matches[0]!, visibleToActiveProvider };
      };

      const resolvedPayloads: OnDemandStandbySkillPayload[] = [];
      const seenSkillKeys = new Set<string>();

      for (const token of tokens) {
        if (resolvedPayloads.length >= ON_DEMAND_SKILL_MAX_COUNT) break;
        const tokenKey = normalizeSkillDisableKey(token);
        const found = yield* Effect.sync(() => {
          for (const tier of scopeTiers) {
            const tierMatch = findInTierSync(tier, tokenKey);
            if (tierMatch !== null) return tierMatch;
          }
          return null;
        });

        if (found === null) continue;

        const { match, visibleToActiveProvider } = found;
        const nameKey = normalizeSkillDisableKey(match.name);
        const slugKey = normalizeSkillDisableKey(match.slug);
        if (seenSkillKeys.has(nameKey) || seenSkillKeys.has(slugKey)) continue;

        // Strictly expand ONLY skills whose effective policy mode is `standby`.
        const effectiveMode = resolveSkillActivationModeForSkill({
          settings,
          name: match.name,
          slug: match.slug,
          projectId: input.projectId,
        });
        if (effectiveMode !== "standby") continue;

        // Never bypass legacy project/env disabledSkills or explicit thread mutes.
        if (
          isSkillDisabled(projectDisabledSkills, match.name) ||
          isSkillDisabled(projectDisabledSkills, match.slug)
        ) {
          continue;
        }
        const threadOverride = threadOverrideByKey.get(nameKey) ?? threadOverrideByKey.get(slugKey);
        if (threadOverride === false) {
          continue;
        }
        // When a thread explicitly pins a standby skill on, skip redundant expansion only when
        // the active provider both discovers that skill and consumes `disabledSkills` natively.
        if (
          threadOverride === true &&
          (input.providerDriver === undefined ||
            (PROVIDERS_CONSUMING_DISABLED_SKILLS.has(input.providerDriver) &&
              visibleToActiveProvider))
        ) {
          continue;
        }

        const content = yield* Effect.sync(() => readFullBodySync(match));
        if (content === null) continue;

        seenSkillKeys.add(nameKey);
        seenSkillKeys.add(slugKey);
        resolvedPayloads.push({
          name: match.name,
          slug: match.slug,
          displayPath: match.displayPath,
          content,
        });
      }

      return formatOnDemandStandbySkillsContext(resolvedPayloads);
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("on-demand standby skill expansion skipped", {
          projectId: input.projectId,
          cause,
        }).pipe(Effect.as("")),
      ),
    );
  });

  return {
    listSkills,
    readSkill,
    writeSkill,
    deleteSkill,
    updateCatalogMeta,
    autoDescribeSkills,
    importSkill,
    syncGlobalSkill,
    buildOnDemandStandbySkillContext,
  };
});

export const layer = Layer.effect(AgentSkillsService, make());

export const layerWithOptions = (options: AgentSkillsServiceOptions) =>
  Layer.effect(AgentSkillsService, make(options));
