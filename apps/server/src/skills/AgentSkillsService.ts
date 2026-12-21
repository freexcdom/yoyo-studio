// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  AGENT_SKILL_MAX_BYTES,
  AgentSkillError,
  estimateAgentSkillCatalogTokens,
  isValidAgentSkillSlug,
  type AgentSkillProvider,
  type AgentSkillTarget,
  type BuiltinAgentSkillLocation,
  type DeleteAgentSkillInput,
  type DeleteAgentSkillResult,
  type GlobalAgentSkillLocation,
  type ListAgentSkillsInput,
  type ListAgentSkillsResult,
  type ManagedAgentSkillProjectSummary,
  type ManagedAgentSkillSummary,
  type ProjectAgentSkillLocation,
  type ProjectId,
  type ReadAgentSkillInput,
  type ReadAgentSkillResult,
  type ServerSettings,
  type WriteAgentSkillInput,
  type WriteAgentSkillResult,
} from "@t3tools/contracts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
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
import { normalizeSkillDisableKey } from "./skillDisableFilter.ts";

const utf8Encoder = new TextEncoder();
const SKILL_FILENAME = "SKILL.md";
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

function isSkillDisabledGlobally(
  settings: Pick<ServerSettings, "disabledGlobalSkillNames">,
  name: string,
  slug: string,
): boolean {
  const nameKey = normalizeSkillDisableKey(name);
  const slugKey = normalizeSkillDisableKey(slug);
  return settings.disabledGlobalSkillNames.some((entry) => {
    const key = normalizeSkillDisableKey(entry);
    return key === nameKey || key === slugKey;
  });
}

function disabledProjectIdsForSkill(
  settings: Pick<ServerSettings, "disabledSkillsByProject">,
  name: string,
  slug: string,
): ReadonlyArray<ProjectId> {
  const nameKey = normalizeSkillDisableKey(name);
  const slugKey = normalizeSkillDisableKey(slug);
  const ids: ProjectId[] = [];
  for (const [projectId, entries] of Object.entries(settings.disabledSkillsByProject)) {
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
  }
>()("t3/skills/AgentSkillsService") {}

interface ResolvedSkillRoot {
  readonly rootDir: string;
  readonly displayPrefix: string;
  readonly writable: boolean;
  readonly projectId?: ProjectId;
  readonly projectTitle?: string;
}

export interface AgentSkillsServiceOptions {
  /** Optional explicit builtin roots for deterministic testing or custom deployments. */
  readonly builtinRoots?: Partial<Record<BuiltinAgentSkillLocation, ReadonlyArray<string>>>;
  /** Optional sync rename override for deterministic concurrency and retry testing. */
  readonly renameSync?: (oldPath: string, newPath: string) => void;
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
  const renameSync = options?.renameSync ?? NodeFS.renameSync;
  let stagingNonce = 0;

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
      displayPrefix: `${project.workspaceRoot}/${location === "agents" ? ".agents/skills" : ".claude/skills"}`,
      writable: project.archivedAt === null,
      projectId: project.projectId,
      projectTitle: project.title,
    };
  });

  const verifySafeRootAndFilePath = (input: {
    readonly platform: NodeJS.Platform;
    readonly rootDir: string;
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
    const resolvedRoot = NodePath.resolve(input.rootDir);

    // Walk ancestors from resolvedRoot up to nearest existing ancestor to reject symlinked root segments.
    let cursor = resolvedRoot;
    const missingTail: string[] = [];
    while (true) {
      const stat = lstatOrNull(cursor);
      if (stat !== null) {
        if (stat.isSymbolicLink()) {
          throw new AgentSkillError({ code: "path_escape", targetLabel: input.targetLabel });
        }
        if (!stat.isDirectory()) {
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
      return {
        realRoot: resolvedRoot,
        skillDir: NodePath.join(resolvedRoot, input.slug),
        skillFile: NodePath.join(resolvedRoot, input.slug, SKILL_FILENAME),
        rootExists: false,
      };
    }

    const realAnchor = NodeFS.realpathSync(cursor);
    const realRoot =
      missingTail.length > 0 ? NodePath.join(realAnchor, ...missingTail) : realAnchor;
    const skillDir = NodePath.join(realRoot, input.slug);
    const skillFile = NodePath.join(skillDir, SKILL_FILENAME);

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
    const globallyDisabled = isSkillDisabledGlobally(
      input.settings,
      meta.name,
      input.target.skillSlug,
    );
    const disabledProjectIds = disabledProjectIdsForSkill(
      input.settings,
      meta.name,
      input.target.skillSlug,
    );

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
      enabled: !globallyDisabled,
      disabledProjectIds,
      estimatedCatalogTokens: estimateAgentSkillCatalogTokens(meta.name, meta.description),
      sizeBytes: fileInfo.sizeBytes,
      lineCount: countLines(fileInfo.content),
      updatedAt: fileInfo.updatedAt,
      contentHash,
    };

    return { summary, content: fileInfo.content };
  });

  const scanRootForSummaries = Effect.fnUntraced(function* (input: {
    readonly platform: NodeJS.Platform;
    readonly root: ResolvedSkillRoot;
    readonly makeTarget: (slug: string) => AgentSkillTarget;
    readonly settings: ServerSettings;
  }): Effect.fn.Return<ReadonlyArray<ManagedAgentSkillSummary>> {
    const rootStat = yield* Effect.sync(() => {
      try {
        return lstatOrNull(input.root.rootDir);
      } catch {
        return null;
      }
    });
    if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      return [];
    }

    const slugs = yield* Effect.sync(() => {
      try {
        return NodeFS.readdirSync(input.root.rootDir, { withFileTypes: true })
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

    // 1. Global skills across all 3 engines
    for (const location of ["antigravity", "claudeAgent", "codex"] as const) {
      const root = resolveGlobalSkillRoot(location);
      const found = yield* scanRootForSummaries({
        platform,
        root,
        makeTarget: (skillSlug) => ({ scope: "global", location, skillSlug }),
        settings,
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
        });
        appendUnique(found);
      }
    }

    let totalCatalogTokens = 0;
    let enabledCatalogTokens = 0;
    for (const skill of skills) {
      totalCatalogTokens += skill.estimatedCatalogTokens;
      if (skill.enabled) {
        enabledCatalogTokens += skill.estimatedCatalogTokens;
      }
    }

    return {
      skills,
      projects: projectSummaries,
      totalCatalogTokens,
      enabledCatalogTokens,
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
      targetLabel: string,
    ): Effect.fn.Return<ResolvedSkillRoot, AgentSkillError> {
      const latestRoot = yield* resolveTargetRoot(target);
      if (!latestRoot.writable) {
        return yield* new AgentSkillError({ code: "read_only", targetLabel });
      }
      return latestRoot;
    });

    yield* assertProjectStillWritable(input.target, targetLabel);

    const lockKey = formatSkillId(input.target);
    const writtenSummary = yield* withPathLock(
      lockKey,
      Effect.gen(function* () {
        const settings = yield* serverSettings.getSettings.pipe(
          Effect.mapError((cause) => new AgentSkillError({ code: "io_error", cause })),
        );
        const nowMs = yield* Clock.currentTimeMillis;
        // Re-check project archive/existence state immediately before committing to disk.
        const latestRoot = yield* assertProjectStillWritable(input.target, targetLabel);

        // Read existing version, verify optimistic lock, stage temp file, and re-verify disk hash
        // inside every rename retry attempt immediately before renameSync.
        return yield* Effect.try({
          try: () => {
            const checked = verifySafeRootAndFilePath({
              platform,
              rootDir: latestRoot.rootDir,
              slug: input.target.skillSlug,
              targetLabel,
              requireExistingRoot: false,
            });

            const initialStat = checked.rootExists ? lstatOrNull(checked.skillFile) : null;
            let expectedExistingHash: string | null = null;
            if (initialStat !== null) {
              if (initialStat.isSymbolicLink() || !initialStat.isFile()) {
                throw new AgentSkillError({ code: "path_escape", targetLabel });
              }
              const existingSize = Number(initialStat.size);
              if (existingSize > AGENT_SKILL_MAX_BYTES) {
                throw new AgentSkillError({
                  code: "too_large",
                  targetLabel,
                  sizeBytes: existingSize,
                  maxBytes: AGENT_SKILL_MAX_BYTES,
                });
              }
              const existingContent = NodeFS.readFileSync(checked.skillFile, "utf8");
              expectedExistingHash = computeContentHashSync(existingContent);
            } else if (input.createIfMissing === false) {
              throw new AgentSkillError({ code: "not_found", targetLabel });
            }

            if (input.expectedHash !== undefined && expectedExistingHash !== input.expectedHash) {
              throw new AgentSkillError({ code: "conflict", targetLabel });
            }

            NodeFS.mkdirSync(checked.realRoot, { recursive: true, mode: 0o700 });
            const rootStatAfter = lstatOrNull(checked.realRoot);
            if (!rootStatAfter || rootStatAfter.isSymbolicLink() || !rootStatAfter.isDirectory()) {
              throw new AgentSkillError({ code: "path_escape", targetLabel });
            }
            const verifiedRoot = NodeFS.realpathSync(checked.realRoot);

            const skillDir = NodePath.join(verifiedRoot, input.target.skillSlug);
            if (!isStrictlyInsideRoot(platform, verifiedRoot, skillDir)) {
              throw new AgentSkillError({ code: "path_escape", targetLabel });
            }
            const existingDirStat = lstatOrNull(skillDir);
            if (existingDirStat === null) {
              NodeFS.mkdirSync(skillDir, { mode: 0o700 });
            } else if (existingDirStat.isSymbolicLink() || !existingDirStat.isDirectory()) {
              throw new AgentSkillError({ code: "path_escape", targetLabel });
            }
            const verifiedSkillDir = NodeFS.realpathSync(skillDir);
            if (!isStrictlyInsideRoot(platform, verifiedRoot, verifiedSkillDir)) {
              throw new AgentSkillError({ code: "path_escape", targetLabel });
            }
            const dirIdentity = NodeFS.lstatSync(verifiedSkillDir, { bigint: true });

            const finalPath = NodePath.join(verifiedSkillDir, SKILL_FILENAME);
            const existingFileStat = lstatOrNull(finalPath);
            if (
              existingFileStat !== null &&
              (existingFileStat.isSymbolicLink() || !existingFileStat.isFile())
            ) {
              throw new AgentSkillError({ code: "path_escape", targetLabel });
            }

            stagingNonce += 1;
            const tempPath = NodePath.join(
              verifiedSkillDir,
              `.${SKILL_FILENAME}.${process.pid}.${nowMs}.${stagingNonce}.tmp`,
            );
            const openFlags =
              NodeFS.constants.O_WRONLY |
              NodeFS.constants.O_CREAT |
              NodeFS.constants.O_EXCL |
              (typeof NodeFS.constants.O_NOFOLLOW === "number" ? NodeFS.constants.O_NOFOLLOW : 0);

            let fd: number | null = null;
            let tempCreated = false;
            let tempIdentity: { readonly dev: bigint; readonly ino: bigint } | null = null;
            let renamed = false;
            try {
              fd = NodeFS.openSync(tempPath, openFlags, 0o600);
              tempCreated = true;
              const tempStat = NodeFS.fstatSync(fd, { bigint: true });
              tempIdentity = { dev: tempStat.dev, ino: tempStat.ino };
              NodeFS.writeFileSync(fd, input.content, "utf8");
              NodeFS.fsyncSync(fd);
              NodeFS.closeSync(fd);
              fd = null;

              let attempt = 0;
              while (true) {
                // Re-verify directory identity, temp file identity, and latest disk version
                // on every retry attempt immediately before renameSync.
                const dirCheck = lstatOrNull(verifiedSkillDir);
                if (
                  !dirCheck ||
                  dirCheck.isSymbolicLink() ||
                  dirCheck.dev !== dirIdentity.dev ||
                  dirCheck.ino !== dirIdentity.ino
                ) {
                  throw new AgentSkillError({ code: "path_escape", targetLabel });
                }
                const tempCheck = lstatOrNull(tempPath);
                if (
                  !tempCheck ||
                  tempCheck.isSymbolicLink() ||
                  tempCheck.dev !== tempIdentity.dev ||
                  tempCheck.ino !== tempIdentity.ino
                ) {
                  throw new AgentSkillError({ code: "path_escape", targetLabel });
                }
                const targetCheck = lstatOrNull(finalPath);
                if (
                  targetCheck !== null &&
                  (targetCheck.isSymbolicLink() || !targetCheck.isFile())
                ) {
                  throw new AgentSkillError({ code: "path_escape", targetLabel });
                }
                const latestDiskHash =
                  targetCheck === null
                    ? null
                    : computeContentHashSync(NodeFS.readFileSync(finalPath, "utf8"));
                if (
                  (input.expectedHash !== undefined && latestDiskHash !== input.expectedHash) ||
                  latestDiskHash !== expectedExistingHash
                ) {
                  throw new AgentSkillError({ code: "conflict", targetLabel });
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
                  // ignore close errors during cleanup
                }
              }
              if (tempCreated && !renamed && tempIdentity !== null) {
                try {
                  const dirCheck = lstatOrNull(verifiedSkillDir);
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
                  // ignore cleanup errors
                }
              }
            }

            const finalStat = lstatOrNull(finalPath);
            if (!finalStat || finalStat.isSymbolicLink() || !finalStat.isFile()) {
              throw new AgentSkillError({ code: "io_error", targetLabel });
            }
            const meta = parseSkillFrontmatter(input.content, input.target.skillSlug);
            const globallyDisabled = isSkillDisabledGlobally(
              settings,
              meta.name,
              input.target.skillSlug,
            );
            const disabledProjectIds = disabledProjectIdsForSkill(
              settings,
              meta.name,
              input.target.skillSlug,
            );
            const summary: ManagedAgentSkillSummary = {
              id: formatSkillId(input.target),
              slug: input.target.skillSlug,
              name: meta.name,
              displayName: meta.displayName,
              description: meta.description,
              scope: input.target.scope,
              location: input.target.location,
              visibleProviders: visibleProvidersForTarget(input.target),
              displayPath: `${latestRoot.displayPrefix}/${input.target.skillSlug}/${SKILL_FILENAME}`,
              ...(latestRoot.projectId !== undefined ? { projectId: latestRoot.projectId } : {}),
              ...(latestRoot.projectTitle !== undefined
                ? { projectTitle: latestRoot.projectTitle }
                : {}),
              writable: latestRoot.writable,
              enabled: !globallyDisabled,
              disabledProjectIds,
              estimatedCatalogTokens: estimateAgentSkillCatalogTokens(meta.name, meta.description),
              sizeBytes: Number(finalStat.size),
              lineCount: countLines(input.content),
              updatedAt: DateTime.formatIso(DateTime.makeUnsafe(Number(finalStat.mtimeMs))),
              contentHash: computeContentHashSync(input.content),
            };
            return summary;
          },
          catch: (error) =>
            isAgentSkillError(error)
              ? error
              : new AgentSkillError({ code: "io_error", targetLabel, cause: error }),
        });
      }),
    );

    yield* Effect.forkDetach(triggerProviderRefreshBestEffort);
    return {
      target: input.target,
      summary: writtenSummary,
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

    const lockKey = formatSkillId(input.target);
    yield* withPathLock(
      lockKey,
      Effect.gen(function* () {
        const nowMs = yield* Clock.currentTimeMillis;
        // Re-check project archive/existence state immediately before committing deletion.
        const latestRoot = yield* resolveTargetRoot(input.target);
        if (!latestRoot.writable) {
          return yield* new AgentSkillError({ code: "read_only", targetLabel });
        }

        yield* Effect.try({
          try: () => {
            const checked = verifySafeRootAndFilePath({
              platform,
              rootDir: latestRoot.rootDir,
              slug: input.target.skillSlug,
              targetLabel,
              requireExistingRoot: true,
            });
            if (!checked.rootExists) {
              throw new AgentSkillError({ code: "not_found", targetLabel });
            }
            const dirStat = lstatOrNull(checked.skillDir);
            if (dirStat === null) {
              throw new AgentSkillError({ code: "not_found", targetLabel });
            }
            if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
              throw new AgentSkillError({ code: "path_escape", targetLabel });
            }
            const fileStat = lstatOrNull(checked.skillFile);
            if (fileStat === null) {
              throw new AgentSkillError({ code: "not_found", targetLabel });
            }
            if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
              throw new AgentSkillError({ code: "path_escape", targetLabel });
            }
            const currentSize = Number(fileStat.size);
            if (currentSize > AGENT_SKILL_MAX_BYTES) {
              throw new AgentSkillError({
                code: "too_large",
                targetLabel,
                sizeBytes: currentSize,
                maxBytes: AGENT_SKILL_MAX_BYTES,
              });
            }
            const currentContent = NodeFS.readFileSync(checked.skillFile, "utf8");
            const currentHash = computeContentHashSync(currentContent);
            const expectedStagedHash = input.expectedHash ?? currentHash;
            if (input.expectedHash !== undefined && currentHash !== input.expectedHash) {
              throw new AgentSkillError({ code: "conflict", targetLabel });
            }

            const realRoot = NodeFS.realpathSync(checked.realRoot);
            const realSkillDir = NodeFS.realpathSync(checked.skillDir);
            if (!isStrictlyInsideRoot(platform, realRoot, realSkillDir)) {
              throw new AgentSkillError({ code: "path_escape", targetLabel });
            }

            // Atomically quarantine the skill directory onto the same volume, then verify the
            // isolated SKILL.md hash before deleting; restore atomically if modified externally.
            stagingNonce += 1;
            const stagedDeleteDir = NodePath.join(
              realRoot,
              `.t3-skill-delete-${process.pid}-${nowMs}-${stagingNonce}`,
            );
            renameSync(realSkillDir, stagedDeleteDir);

            let restoredOrDeleted = false;
            try {
              const stagedSkillFile = NodePath.join(stagedDeleteDir, SKILL_FILENAME);
              const stagedStat = lstatOrNull(stagedSkillFile);
              if (!stagedStat || stagedStat.isSymbolicLink() || !stagedStat.isFile()) {
                if (lstatOrNull(realSkillDir) === null) {
                  renameSync(stagedDeleteDir, realSkillDir);
                  restoredOrDeleted = true;
                }
                throw new AgentSkillError({ code: "conflict", targetLabel });
              }
              const stagedContent = NodeFS.readFileSync(stagedSkillFile, "utf8");
              const stagedHash = computeContentHashSync(stagedContent);
              if (stagedHash !== expectedStagedHash) {
                if (lstatOrNull(realSkillDir) === null) {
                  renameSync(stagedDeleteDir, realSkillDir);
                  restoredOrDeleted = true;
                }
                throw new AgentSkillError({ code: "conflict", targetLabel });
              }
              NodeFS.rmSync(stagedDeleteDir, { recursive: true, force: false });
              restoredOrDeleted = true;
            } catch (error) {
              if (!restoredOrDeleted && lstatOrNull(realSkillDir) === null) {
                try {
                  renameSync(stagedDeleteDir, realSkillDir);
                } catch {
                  // Best-effort restore on unexpected error.
                }
              }
              throw error;
            }
          },
          catch: (error) =>
            isAgentSkillError(error)
              ? error
              : new AgentSkillError({ code: "io_error", targetLabel, cause: error }),
        });
      }),
    );

    yield* Effect.forkDetach(triggerProviderRefreshBestEffort);
    return {
      target: input.target,
      deleted: true as const,
    };
  });

  return {
    listSkills,
    readSkill,
    writeSkill,
    deleteSkill,
  };
});

export const layer = Layer.effect(AgentSkillsService, make());

export const layerWithOptions = (options: AgentSkillsServiceOptions) =>
  Layer.effect(AgentSkillsService, make(options));
