import {
  type ComputeModeModelSlot,
  type ComputeModeProfiles,
  type ComputeModeProfilesPatch,
  type DisabledSkills,
  type DisabledSkillsProjectOverride,
  type McpServerConfig,
  type McpServerProjectOverrides,
  type McpServers,
  type ModelSelection,
  PROJECT_FILE_BACKED_SETTINGS,
  PROJECT_SCOPED_SERVER_SETTING_KEYS,
  type ProjectFileBackedSettingKey,
  type ProjectId,
  type ProjectScopedServerSettingKey,
  type ProjectSettingsOverrides,
  resolveProjectProviderInstanceEnabled,
  resolveTextGenerationSelectionEnabled,
  type ResolvedServerSettings,
  type ServerSettings,
  type T3ProjectFile,
  type ThreadEnvMode,
  type WorktreeCleanupRules,
} from "@t3tools/contracts";
import { readCustomModelEntries } from "./model.ts";
import { normalizeProjectPathForComparison } from "./path.ts";
import {
  fallbackTextGenerationModelSelection,
  sanitizeProjectComputeModeProfiles,
} from "./serverSettings.ts";

export type ProjectSettingSource = "environment" | "project" | "t3.json";

export type ProjectSettingSources = Readonly<
  Record<ProjectScopedServerSettingKey, ProjectSettingSource>
>;

export interface ResolvedProjectSettings<Settings extends ServerSettings = ServerSettings> {
  readonly settings: Settings;
  readonly sources: ProjectSettingSources;
  readonly overrides: ProjectSettingsOverrides;
}

const EMPTY_OVERRIDES: ProjectSettingsOverrides = {};

const ENVIRONMENT_SOURCES: ProjectSettingSources = Object.fromEntries(
  PROJECT_SCOPED_SERVER_SETTING_KEYS.map((key) => [key, "environment"]),
) as Record<ProjectScopedServerSettingKey, ProjectSettingSource>;

export function hasProjectSettingsOverrides(
  settings: Pick<ServerSettings, "projectSettingsOverrides">,
): boolean {
  for (const entry of Object.values(settings.projectSettingsOverrides)) {
    // Forward-compatible decoding can leave a present undefined, which is not an override.
    if (Object.values(entry).some((value) => value !== undefined)) return true;
  }
  return false;
}

/** Legacy aggregate fields apply only until folded into overrides, so stale values cannot undo later resets. */
export interface LegacyProjectSettingsFields {
  readonly defaultModelSelection?: ModelSelection | null | undefined;
  readonly defaultThreadEnvMode?: ThreadEnvMode | null | undefined;
}

export function resolveProjectSettings(
  settings: ServerSettings,
  projectId: ProjectId | null,
  project?: LegacyProjectSettingsFields | null,
): ResolvedProjectSettings;
export function resolveProjectSettings(
  settings: ServerSettings,
  projectId: ProjectId | null,
  project: LegacyProjectSettingsFields | null | undefined,
  projectFile: T3ProjectFile | null,
): ResolvedProjectSettings<ResolvedServerSettings>;
export function resolveProjectSettings(
  settings: ServerSettings,
  projectId: ProjectId | null,
  project?: LegacyProjectSettingsFields | null,
  projectFile?: T3ProjectFile | null,
): ResolvedProjectSettings {
  const resolved = resolveProjectOverrides(settings, projectId, project);
  return projectFile === undefined ? resolved : applyProjectFile(resolved, projectFile);
}

function applyProjectFile(
  resolved: ResolvedProjectSettings,
  projectFile: T3ProjectFile | null,
): ResolvedProjectSettings {
  let effective: Record<string, unknown> | null = null;
  let sources: Record<ProjectScopedServerSettingKey, ProjectSettingSource> | null = null;
  for (const key of Object.keys(PROJECT_FILE_BACKED_SETTINGS) as ProjectFileBackedSettingKey[]) {
    if (resolved.settings[key] !== null) continue;
    const { value, source } = resolveProjectFileBackedSetting(key, null, projectFile);
    effective ??= { ...resolved.settings };
    sources ??= { ...resolved.sources };
    effective[key] = value;
    sources[key] = source;
  }
  return effective === null || sources === null
    ? resolved
    : { ...resolved, settings: effective as ServerSettings, sources };
}

export function resolveProjectFileBackedSetting<K extends ProjectFileBackedSettingKey>(
  key: K,
  setting: ServerSettings[K],
  projectFile: T3ProjectFile | null,
): { value: ResolvedServerSettings[K]; source: ProjectSettingSource } {
  if (setting !== null) {
    return { value: setting as ResolvedServerSettings[K], source: "environment" };
  }
  const { field, builtIn } = PROJECT_FILE_BACKED_SETTINGS[key];
  const fromFile = projectFile?.[field] as ResolvedServerSettings[K] | undefined;
  return fromFile === undefined
    ? { value: builtIn as ResolvedServerSettings[K], source: "environment" }
    : { value: fromFile, source: "t3.json" };
}

function resolveProjectOverrides(
  settings: ServerSettings,
  projectId: ProjectId | null,
  project?: LegacyProjectSettingsFields | null,
): ResolvedProjectSettings {
  const stored = projectId === null ? undefined : settings.projectSettingsOverrides[projectId];
  const overrides: ProjectSettingsOverrides =
    project == null || settings.projectSettingsFolded
      ? (stored ?? EMPTY_OVERRIDES)
      : {
          ...(project.defaultModelSelection != null
            ? { defaultModelSelection: project.defaultModelSelection }
            : {}),
          ...(project.defaultThreadEnvMode != null
            ? { defaultThreadEnvMode: project.defaultThreadEnvMode }
            : {}),
          ...stored,
        };
  if (Object.keys(overrides).length === 0) {
    return { settings, sources: ENVIRONMENT_SOURCES, overrides: EMPTY_OVERRIDES };
  }
  const sources: Record<ProjectScopedServerSettingKey, ProjectSettingSource> = {
    ...ENVIRONMENT_SOURCES,
  };
  const effective: Record<string, unknown> = { ...settings };
  for (const key of PROJECT_SCOPED_SERVER_SETTING_KEYS) {
    if (!Object.hasOwn(overrides, key)) continue;
    const value = overrides[key];
    // Forward-compatible decoding can leave a present undefined, which is not an override.
    if (value === undefined) continue;
    // Sparse per-name overrides: the project adds to and switches the
    // environment's entries instead of replacing the whole value, so a server
    // or skill added to the environment later still reaches the project.
    if (key === "mcpServers") {
      effective[key] = mergeProjectMcpServers(settings.mcpServers, overrides.mcpServers);
      sources[key] = "project";
      continue;
    }
    if (key === "disabledSkills") {
      effective[key] = mergeProjectDisabledSkills(
        settings.disabledSkills,
        overrides.disabledSkills,
      );
      sources[key] = "project";
      continue;
    }
    if (key === "computeModeProfiles") {
      const sanitized = sanitizeProjectComputeModeProfiles(overrides.computeModeProfiles);
      if (sanitized !== undefined) {
        effective[key] = mergeProjectComputeModeProfiles(settings.computeModeProfiles, sanitized);
        sources[key] = "project";
      }
      continue;
    }
    if (
      (key === "textGenerationModelSelection" || key === "defaultModelSelection") &&
      value !== undefined &&
      value !== null &&
      !(
        key === "textGenerationModelSelection"
          ? resolveTextGenerationSelectionEnabled
          : resolveProjectProviderInstanceEnabled
      )(settings, projectId, (value as ModelSelection).instanceId)
    ) {
      continue;
    }
    // Clients resolve a hidden model to the catalog's first visible one, so a
    // hidden project default would silently pick a model nobody chose.
    // Custom models stay visible even when listed as hidden, as in the clients.
    if (key === "defaultModelSelection" && value !== null) {
      const { instanceId, model } = value as ModelSelection;
      const config = settings.providerInstances[instanceId]?.config as
        | { customModels?: unknown }
        | undefined;
      if (
        settings.providerModelPreferences?.[instanceId]?.hiddenModels.includes(model) &&
        !readCustomModelEntries(config?.customModels).some((entry) => entry.slug === model)
      ) {
        continue;
      }
    }
    effective[key] = value;
    sources[key] = "project";
  }
  const textGeneration = effective.textGenerationModelSelection as ModelSelection;
  if (!resolveTextGenerationSelectionEnabled(settings, projectId, textGeneration.instanceId)) {
    const fallback = fallbackTextGenerationModelSelection(
      settings.providerInstances,
      (instanceId) => resolveProjectProviderInstanceEnabled(settings, projectId, instanceId),
      { defaultModelSelection: effective.defaultModelSelection as ModelSelection | null },
    );
    if (fallback !== null) effective.textGenerationModelSelection = fallback;
  }
  return { settings: effective as ServerSettings, sources, overrides };
}

/**
 * The environment's servers with a project's entries applied by name: an
 * entry with a transport adds or replaces a server, one without only switches
 * the inherited server. A switch for a server the environment no longer has
 * is dropped.
 */
function mergeProjectMcpServers(
  environment: McpServers,
  project: McpServerProjectOverrides | undefined,
): McpServers {
  if (project === undefined) return environment;
  const merged: Record<string, McpServerConfig> = { ...environment };
  for (const [name, entry] of Object.entries(project)) {
    if (entry.transport !== undefined) {
      merged[name] = { enabled: entry.enabled, transport: entry.transport };
      continue;
    }
    const inherited = Object.hasOwn(environment, name) ? environment[name] : undefined;
    if (inherited !== undefined) merged[name] = { ...inherited, enabled: entry.enabled };
  }
  return merged as McpServers;
}

/**
 * The environment's disabled skills with a project's per-name switches
 * applied. Names match ignoring case, as agents and the composer match them.
 */
export function mergeProjectDisabledSkills(
  environment: DisabledSkills,
  project: DisabledSkillsProjectOverride | undefined,
): DisabledSkills {
  if (project === undefined) return environment;
  const disabled = new Map(environment.map((name) => [name.toLowerCase(), name]));
  for (const [name, off] of Object.entries(project)) {
    if (off) disabled.set(name.toLowerCase(), disabled.get(name.toLowerCase()) ?? name);
    else disabled.delete(name.toLowerCase());
  }
  return [...disabled.values()].sort();
}

function sanitizeComputeModeSlotOverride(
  slot: ComputeModeModelSlot | undefined,
): ComputeModeModelSlot | undefined {
  if (slot === undefined) return undefined;
  const model = slot.model.trim();
  if (model.length === 0) return undefined;
  const providerInstanceId = slot.providerInstanceId?.trim();
  const effort = slot.effort?.trim();
  return {
    ...(providerInstanceId ? { providerInstanceId } : {}),
    model,
    ...(effort ? { effort } : {}),
  };
}

/**
 * Merges a project's sparse compute-mode profile overrides over the environment's profiles per
 * mode and slot, so an unoverridden slot or mode continues following the environment.
 */
function mergeProjectComputeModeProfiles(
  environment: ComputeModeProfiles,
  project: ComputeModeProfiles | undefined,
): ComputeModeProfiles {
  const sanitized = sanitizeProjectComputeModeProfiles(project);
  if (sanitized === undefined) return environment;
  const next: {
    mixed?: NonNullable<ComputeModeProfiles["mixed"]>;
    google_only?: NonNullable<ComputeModeProfiles["google_only"]>;
    codex_only?: NonNullable<ComputeModeProfiles["codex_only"]>;
  } = {};
  const envMixed = environment.mixed;
  const projMixed = sanitized.mixed;
  if (projMixed !== undefined) {
    const primary = projMixed.primary ?? envMixed?.primary;
    const engineering =
      projMixed.engineering !== undefined ? projMixed.engineering : envMixed?.engineering;
    const review = projMixed.review ?? envMixed?.review;
    next.mixed = {
      ...(primary !== undefined ? { primary } : {}),
      ...(engineering !== undefined ? { engineering } : {}),
      ...(review !== undefined ? { review } : {}),
    };
  } else if (envMixed !== undefined) {
    next.mixed = envMixed;
  }
  for (const mode of ["google_only", "codex_only"] as const) {
    const envEntry = environment[mode];
    const projEntry = sanitized[mode];
    if (projEntry !== undefined) {
      const primary = projEntry.primary ?? envEntry?.primary;
      const review = projEntry.review ?? envEntry?.review;
      next[mode] = {
        ...(primary !== undefined ? { primary } : {}),
        ...(review !== undefined ? { review } : {}),
      };
    } else if (envEntry !== undefined) {
      next[mode] = envEntry;
    }
  }
  return next;
}

/** Applies a partial per-mode patch (with `null` clearing one mode's override) to project overrides. */
export function applyProjectComputeModeProfilesPatch(
  current: ComputeModeProfiles | undefined,
  patch: ComputeModeProfilesPatch,
): ComputeModeProfiles | undefined {
  const base = sanitizeProjectComputeModeProfiles(current) ?? {};
  const next: {
    mixed?: NonNullable<ComputeModeProfiles["mixed"]>;
    google_only?: NonNullable<ComputeModeProfiles["google_only"]>;
    codex_only?: NonNullable<ComputeModeProfiles["codex_only"]>;
  } = {
    ...(base.mixed !== undefined ? { mixed: base.mixed } : {}),
    ...(base.google_only !== undefined ? { google_only: base.google_only } : {}),
    ...(base.codex_only !== undefined ? { codex_only: base.codex_only } : {}),
  };
  for (const mode of ["mixed", "google_only", "codex_only"] as const) {
    if (!(mode in patch)) continue;
    const entry = patch[mode];
    if (entry === undefined) continue;
    if (entry === null) {
      delete next[mode];
      continue;
    }
    const existing = next[mode];
    const primary =
      "primary" in entry ? sanitizeComputeModeSlotOverride(entry.primary) : existing?.primary;
    const review =
      "review" in entry ? sanitizeComputeModeSlotOverride(entry.review) : existing?.review;
    if (mode === "mixed") {
      const mixedExisting = next.mixed;
      const engineering =
        "engineering" in entry
          ? entry.engineering === null
            ? null
            : entry.engineering === undefined
              ? mixedExisting?.engineering
              : sanitizeComputeModeSlotOverride(entry.engineering)
          : mixedExisting?.engineering;
      const cleaned = {
        ...(primary !== undefined ? { primary } : {}),
        ...(engineering !== undefined ? { engineering } : {}),
        ...(review !== undefined ? { review } : {}),
      };
      if (Object.keys(cleaned).length > 0) {
        next.mixed = cleaned;
      } else {
        delete next.mixed;
      }
      continue;
    }
    const cleaned = {
      ...(primary !== undefined ? { primary } : {}),
      ...(review !== undefined ? { review } : {}),
    };
    if (Object.keys(cleaned).length > 0) {
      next[mode] = cleaned;
    } else {
      delete next[mode];
    }
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

/** New name-only projects use their checkout until the first thread, even when the default is worktree. */
export function resolveNewThreadEnvMode(input: {
  readonly projectSettings: ResolvedProjectSettings<ResolvedServerSettings>;
  readonly workspaceRoot: string | null;
  readonly newProjectsRoot: string | null | undefined;
  readonly projectHasThreads: boolean;
}): ThreadEnvMode {
  const configured = input.projectSettings.settings.defaultThreadEnvMode;
  if (
    configured === "local" ||
    input.projectHasThreads ||
    input.projectSettings.sources.defaultThreadEnvMode !== "environment" ||
    input.workspaceRoot === null ||
    input.newProjectsRoot == null
  ) {
    return configured;
  }
  const root = normalizeProjectPathForComparison(input.newProjectsRoot);
  const folder = normalizeProjectPathForComparison(input.workspaceRoot);
  const separator = root.includes("\\") ? "\\" : "/";
  const prefix = root.endsWith(separator) ? root : `${root}${separator}`;
  const isNewProjectFolder =
    folder.startsWith(prefix) &&
    folder.length > prefix.length &&
    !folder.slice(prefix.length).includes(separator);
  return isNewProjectFolder ? "local" : configured;
}

/** Worktree mode needs a repository: the project folder, or a folder the project tracks. */
export function resolveSendEnvMode(input: {
  readonly requestedEnvMode: ThreadEnvMode;
  readonly isGitRepo: boolean;
  readonly tracksGitRepositories?: boolean;
}): ThreadEnvMode {
  return input.isGitRepo || input.tracksGitRepositories === true ? input.requestedEnvMode : "local";
}

export function clearProjectSettingsOverrides(
  settings: Pick<ServerSettings, "projectSettingsOverrides">,
  projectId: ProjectId,
  keys: readonly ProjectScopedServerSettingKey[],
): ProjectSettingsOverrides | null {
  const current = settings.projectSettingsOverrides[projectId];
  if (current === undefined) return null;
  const next = { ...current };
  for (const key of keys) delete next[key];
  return Object.keys(next).length === 0 ? null : next;
}

export function resolveWorktreeCleanup(
  settings: ServerSettings,
  projectId: ProjectId | null,
): WorktreeCleanupRules {
  const policy = resolveProjectSettings(settings, projectId).settings.worktreeCleanup;
  if (policy?.mode === "custom") return policy.rules;
  if (policy?.mode === "off")
    return {
      worktreeKeepWhen: settings.storageCleanup.worktreeKeepWhen,
      worktreeAfterDays: null,
      worktreeSettledAfterDays: null,
      worktreeOnMerge: false,
      worktreeOnDelete: false,
      worktreeUnchanged: false,
    };
  const {
    worktreeKeepWhen,
    worktreeAfterDays,
    worktreeSettledAfterDays,
    worktreeOnMerge,
    worktreeOnDelete,
    worktreeUnchanged,
  } = settings.storageCleanup;
  return {
    worktreeKeepWhen,
    worktreeAfterDays,
    worktreeSettledAfterDays,
    worktreeOnMerge,
    worktreeOnDelete,
    worktreeUnchanged,
  };
}
