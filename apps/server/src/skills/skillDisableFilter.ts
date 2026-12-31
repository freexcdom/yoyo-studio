import type {
  AgentSkillActivationMode,
  ProjectId,
  ServerProvider,
  ServerProviderSkill,
  ServerSettings,
} from "@t3tools/contracts";
import { isSameOrInsideProjectPath } from "@t3tools/shared/path";

export interface SkillFilterProjectRecord {
  readonly projectId: ProjectId;
  readonly workspaceRoot: string;
  readonly deletedAt?: unknown;
}

export type SkillPolicySettings = Pick<
  ServerSettings,
  "disabledGlobalSkillNames" | "disabledSkillsByProject"
> &
  Partial<
    Pick<
      ServerSettings,
      "standbyGlobalSkillNames" | "standbySkillsByProject" | "autoSkillsByProject"
    >
  >;

export function normalizeSkillDisableKey(name: string): string {
  return name.trim().toLowerCase();
}

function listMatchesAnyKey(
  entries: ReadonlyArray<string> | undefined,
  keys: ReadonlySet<string>,
): boolean {
  if (!entries || entries.length === 0 || keys.size === 0) return false;
  return entries.some((entry) => {
    const key = normalizeSkillDisableKey(entry);
    return key.length > 0 && keys.has(key);
  });
}

function collectSkillCandidateKeys(input: {
  readonly name: string;
  readonly slug?: string | null | undefined;
  readonly paths?: ReadonlyArray<string> | undefined;
}): ReadonlySet<string> {
  const keys = new Set<string>();
  const nameKey = normalizeSkillDisableKey(input.name);
  if (nameKey.length > 0) keys.add(nameKey);
  if (input.slug) {
    const slugKey = normalizeSkillDisableKey(input.slug);
    if (slugKey.length > 0) keys.add(slugKey);
  }
  if (input.paths) {
    for (const pathValue of input.paths) {
      const folderSlug = extractSkillFolderSlug(pathValue);
      if (!folderSlug) continue;
      const slugKey = normalizeSkillDisableKey(folderSlug);
      if (slugKey.length > 0) keys.add(slugKey);
    }
  }
  return keys;
}

/**
 * Resolves a skill's 3-state mode (`auto` | `standby` | `disabled`).
 * Precedence: global disabled > project disabled/standby/auto > global standby > auto.
 */
export function resolveSkillActivationModeForSkill(input: {
  readonly settings: SkillPolicySettings;
  readonly name: string;
  readonly slug?: string | null | undefined;
  readonly paths?: ReadonlyArray<string> | undefined;
  readonly projectId: ProjectId | null;
}): AgentSkillActivationMode {
  const keys = collectSkillCandidateKeys(input);
  if (keys.size === 0) return "auto";
  if (listMatchesAnyKey(input.settings.disabledGlobalSkillNames, keys)) {
    return "disabled";
  }
  if (input.projectId !== null) {
    if (listMatchesAnyKey(input.settings.disabledSkillsByProject[input.projectId], keys)) {
      return "disabled";
    }
    if (listMatchesAnyKey(input.settings.standbySkillsByProject?.[input.projectId], keys)) {
      return "standby";
    }
    if (listMatchesAnyKey(input.settings.autoSkillsByProject?.[input.projectId], keys)) {
      return "auto";
    }
  }
  if (listMatchesAnyKey(input.settings.standbyGlobalSkillNames, keys)) {
    return "standby";
  }
  return "auto";
}

/**
 * Computes the deduplicated list of skill names/slugs suppressed from auto-loaded provider catalogs
 * by Skills Panel policy (`disabled` + `standby`, minus skills promoted back to `auto` for the
 * active project).
 */
export function resolvePolicyDisabledSkills(
  settings: SkillPolicySettings,
  projectId: ProjectId | null,
): ReadonlyArray<string> {
  const seen = new Set<string>();
  const result: string[] = [];
  const append = (entries: ReadonlyArray<string> | undefined, skipKeys?: ReadonlySet<string>) => {
    if (!entries) return;
    for (const raw of entries) {
      const trimmed = raw.trim();
      const key = normalizeSkillDisableKey(trimmed);
      if (key.length === 0 || seen.has(key) || skipKeys?.has(key)) continue;
      seen.add(key);
      result.push(trimmed);
    }
  };
  append(settings.disabledGlobalSkillNames);
  if (projectId !== null) {
    append(settings.disabledSkillsByProject[projectId]);
    append(settings.standbySkillsByProject?.[projectId]);
    const projectAutoKeys = new Set(
      (settings.autoSkillsByProject?.[projectId] ?? [])
        .map(normalizeSkillDisableKey)
        .filter((key) => key.length > 0),
    );
    append(settings.standbyGlobalSkillNames, projectAutoKeys);
  } else {
    append(settings.standbyGlobalSkillNames);
  }
  return result;
}

/**
 * Merges base disabled skills (from project/settings `disabledSkills`) with Skills Panel
 * global and per-project disable/standby policy so session suppression and UI stay 100% unified.
 */
export function resolveEffectiveDisabledSkills(
  baseDisabledSkills: ReadonlyArray<string>,
  settings: SkillPolicySettings,
  projectId: ProjectId | null,
): ReadonlyArray<string> {
  const policyDisabled = resolvePolicyDisabledSkills(settings, projectId);
  if (policyDisabled.length === 0) {
    return baseDisabledSkills;
  }
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const raw of [...baseDisabledSkills, ...policyDisabled]) {
    const trimmed = raw.trim();
    const key = normalizeSkillDisableKey(trimmed);
    if (key.length === 0 || seen.has(key)) continue;
    seen.add(key);
    merged.push(trimmed);
  }
  return merged;
}

function sameStringArray(
  left: ReadonlyArray<string> | undefined,
  right: ReadonlyArray<string> | undefined,
): boolean {
  const l = left ?? [];
  const r = right ?? [];
  if (l.length !== r.length) return false;
  for (let i = 0; i < l.length; i += 1) {
    if (l[i] !== r[i]) return false;
  }
  return true;
}

function sameProjectSkillRecord(
  left: Readonly<Record<string, ReadonlyArray<string>>> | undefined,
  right: Readonly<Record<string, ReadonlyArray<string>>> | undefined,
): boolean {
  const l = left ?? {};
  const r = right ?? {};
  const leftKeys = Object.keys(l);
  const rightKeys = Object.keys(r);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    if (!Object.hasOwn(r, key) || !sameStringArray(l[key], r[key])) {
      return false;
    }
  }
  return true;
}

export function sameSkillDisableSettings(
  left: SkillPolicySettings,
  right: SkillPolicySettings,
): boolean {
  return (
    sameStringArray(left.disabledGlobalSkillNames, right.disabledGlobalSkillNames) &&
    sameStringArray(left.standbyGlobalSkillNames, right.standbyGlobalSkillNames) &&
    sameProjectSkillRecord(left.disabledSkillsByProject, right.disabledSkillsByProject) &&
    sameProjectSkillRecord(left.standbySkillsByProject, right.standbySkillsByProject) &&
    sameProjectSkillRecord(left.autoSkillsByProject, right.autoSkillsByProject)
  );
}

export function hasAnySkillPolicySettings(settings: SkillPolicySettings): boolean {
  return (
    settings.disabledGlobalSkillNames.length > 0 ||
    (settings.standbyGlobalSkillNames?.length ?? 0) > 0 ||
    Object.keys(settings.disabledSkillsByProject).length > 0 ||
    Object.keys(settings.standbySkillsByProject ?? {}).length > 0 ||
    Object.keys(settings.autoSkillsByProject ?? {}).length > 0
  );
}

export function extractSkillFolderSlug(skillPath: string): string | null {
  const normalized = skillPath.replace(/\\/g, "/").replace(/\/+$/, "");
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length < 2) return null;
  const fileName = parts.at(-1)?.toLowerCase();
  if (fileName === "skill.md") {
    return parts.at(-2) ?? null;
  }
  return null;
}

export function isSkillMatchedByDisabledList(
  skill: Pick<ServerProviderSkill, "name" | "path">,
  disabledSkills: ReadonlyArray<string>,
): boolean {
  if (disabledSkills.length === 0) return false;
  const nameKey = normalizeSkillDisableKey(skill.name);
  const folderSlug = extractSkillFolderSlug(skill.path);
  const slugKey = folderSlug !== null ? normalizeSkillDisableKey(folderSlug) : null;
  return disabledSkills.some((entry) => {
    const key = normalizeSkillDisableKey(entry);
    return key.length > 0 && (key === nameKey || (slugKey !== null && key === slugKey));
  });
}

/**
 * Expands any disabled skill entry that matches a discovered skill's directory slug OR native
 * frontmatter name so BOTH the native `name` and folder `slug` are included in session suppression
 * lists (Codex `skills.config`, Claude `skillOverrides`, OpenCode deny rules) and completion menus.
 */
export function expandDisabledSkillAliases(
  disabledSkills: ReadonlyArray<string>,
  providers: ReadonlyArray<Pick<ServerProvider, "skills" | "workspaceSnapshots">> | undefined,
  cwd?: string | null | undefined,
): ReadonlyArray<string> {
  if (disabledSkills.length === 0 || !providers || providers.length === 0) {
    return disabledSkills;
  }

  const initialKeys = new Set<string>();
  const seenOutput = new Set<string>();
  const expanded: string[] = [];
  const append = (raw: string | null | undefined) => {
    if (!raw) return;
    const trimmed = raw.trim();
    const key = normalizeSkillDisableKey(trimmed);
    if (key.length === 0 || seenOutput.has(key)) return;
    seenOutput.add(key);
    expanded.push(trimmed);
  };

  for (const entry of disabledSkills) {
    const key = normalizeSkillDisableKey(entry);
    if (key.length > 0) {
      initialKeys.add(key);
    }
    append(entry);
  }

  const normalizedCwd = cwd?.trim() || null;
  const candidateLists: Array<ReadonlyArray<ServerProviderSkill>> = [];
  for (const provider of providers) {
    candidateLists.push(provider.skills);
    if (provider.workspaceSnapshots) {
      for (const workspace of provider.workspaceSnapshots) {
        if (normalizedCwd === null || workspace.cwd === normalizedCwd) {
          candidateLists.push(workspace.skills);
        }
      }
    }
  }

  // Match strictly against the immutable initialKeys set so newly added aliases never cascade
  // into unrelated skills that happen to share a folder slug or name with another skill.
  for (const list of candidateLists) {
    for (const skill of list) {
      const nameKey = normalizeSkillDisableKey(skill.name);
      const folderSlug = extractSkillFolderSlug(skill.path);
      const slugKey = folderSlug !== null ? normalizeSkillDisableKey(folderSlug) : null;
      if (initialKeys.has(nameKey) || (slugKey !== null && initialKeys.has(slugKey))) {
        append(skill.name);
        append(folderSlug);
      }
    }
  }

  return expanded;
}

function resolveProjectIdForSkillCwd(input: {
  readonly projects: ReadonlyArray<SkillFilterProjectRecord>;
  readonly cwd?: string | null | undefined;
}): ProjectId | null {
  const cwd = input.cwd?.trim();
  if (!cwd) return null;
  let bestProject: SkillFilterProjectRecord | null = null;
  for (const project of input.projects) {
    if (project.deletedAt != null) continue;
    if (!project.workspaceRoot) continue;
    if (!isSameOrInsideProjectPath(project.workspaceRoot, cwd)) continue;
    if (bestProject === null || project.workspaceRoot.length > bestProject.workspaceRoot.length) {
      bestProject = project;
    }
  }
  return bestProject?.projectId ?? null;
}

/**
 * Matches a workspace `cwd` to its most specific registered project and returns
 * the normalized names of skills suppressed (disabled or standby) for that project.
 */
export function resolveDisabledSkillNamesForCwd(input: {
  readonly settings: SkillPolicySettings;
  readonly projects: ReadonlyArray<SkillFilterProjectRecord>;
  readonly cwd?: string | null | undefined;
}): ReadonlySet<string> {
  const projectId = resolveProjectIdForSkillCwd({
    projects: input.projects,
    cwd: input.cwd,
  });
  const suppressed = resolvePolicyDisabledSkills(input.settings, projectId);
  const disabled = new Set<string>();
  for (const name of suppressed) {
    const key = normalizeSkillDisableKey(name);
    if (key.length > 0) disabled.add(key);
  }
  return disabled;
}

export function applySkillDisablePolicyToSkills(
  skills: ReadonlyArray<ServerProviderSkill>,
  disabledNames: ReadonlySet<string> | undefined,
): ReadonlyArray<ServerProviderSkill> {
  if (!disabledNames || disabledNames.size === 0 || skills.length === 0) {
    return skills;
  }

  const normalizedDisabled = new Set<string>();
  for (const name of disabledNames) {
    const key = normalizeSkillDisableKey(name);
    if (key.length > 0) normalizedDisabled.add(key);
  }
  if (normalizedDisabled.size === 0) {
    return skills;
  }

  let changed = false;
  const next = skills.map((skill) => {
    const byName = normalizedDisabled.has(normalizeSkillDisableKey(skill.name));
    const folderSlug = extractSkillFolderSlug(skill.path);
    const bySlug =
      folderSlug !== null && normalizedDisabled.has(normalizeSkillDisableKey(folderSlug));
    if ((byName || bySlug) && skill.enabled !== false) {
      changed = true;
      return { ...skill, enabled: false, disabledByPolicy: true };
    }
    return skill;
  });

  return changed ? next : skills;
}

function applySkillPolicyModesToSkills(
  skills: ReadonlyArray<ServerProviderSkill>,
  settings: SkillPolicySettings,
  projectId: ProjectId | null,
): ReadonlyArray<ServerProviderSkill> {
  if (skills.length === 0 || !hasAnySkillPolicySettings(settings)) {
    return skills;
  }

  let changed = false;
  const next = skills.map((skill) => {
    if (!skill.enabled && skill.disabledByPolicy !== true) {
      return skill;
    }
    const mode = resolveSkillActivationModeForSkill({
      settings,
      name: skill.name,
      paths: [skill.path],
      projectId,
    });
    if (mode === "auto") {
      if (skill.enabled && skill.standbyByPolicy !== true) {
        return skill;
      }
      changed = true;
      const { standbyByPolicy: _removedStandby, ...rest } = skill;
      return { ...rest, enabled: true };
    }
    if (mode === "standby") {
      if (!skill.enabled && skill.disabledByPolicy === true && skill.standbyByPolicy === true) {
        return skill;
      }
      changed = true;
      return { ...skill, enabled: false, disabledByPolicy: true, standbyByPolicy: true };
    }
    if (!skill.enabled && skill.disabledByPolicy === true && skill.standbyByPolicy !== true) {
      return skill;
    }
    changed = true;
    const { standbyByPolicy: _removedStandby, ...rest } = skill;
    return { ...rest, enabled: false, disabledByPolicy: true };
  });

  return changed ? next : skills;
}

export function applySkillDisablePolicyToProviderSnapshot(input: {
  readonly provider: ServerProvider;
  readonly settings: SkillPolicySettings;
  readonly projects: ReadonlyArray<SkillFilterProjectRecord>;
}): ServerProvider {
  const { provider, settings, projects } = input;
  const nextTopSkills = applySkillPolicyModesToSkills(provider.skills, settings, null);

  let workspaceSnapshotsChanged = false;
  const nextWorkspaceSnapshots = provider.workspaceSnapshots?.map((workspace) => {
    const projectId = resolveProjectIdForSkillCwd({ projects, cwd: workspace.cwd });
    const filtered = applySkillPolicyModesToSkills(workspace.skills, settings, projectId);
    if (filtered !== workspace.skills) {
      workspaceSnapshotsChanged = true;
      return { ...workspace, skills: filtered };
    }
    return workspace;
  });

  if (nextTopSkills === provider.skills && !workspaceSnapshotsChanged) {
    return provider;
  }

  return {
    ...provider,
    skills: nextTopSkills,
    ...(nextWorkspaceSnapshots ? { workspaceSnapshots: nextWorkspaceSnapshots } : {}),
  };
}
