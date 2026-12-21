import type {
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

export function normalizeSkillDisableKey(name: string): string {
  return name.trim().toLowerCase();
}

/**
 * Computes the deduplicated list of skill names/slugs disabled by Skills Panel policy
 * (`disabledGlobalSkillNames` + optional `disabledSkillsByProject[projectId]`).
 */
export function resolvePolicyDisabledSkills(
  settings: Pick<ServerSettings, "disabledGlobalSkillNames" | "disabledSkillsByProject">,
  projectId: ProjectId | null,
): ReadonlyArray<string> {
  const seen = new Set<string>();
  const result: string[] = [];
  const append = (entries: ReadonlyArray<string> | undefined) => {
    if (!entries) return;
    for (const raw of entries) {
      const trimmed = raw.trim();
      const key = normalizeSkillDisableKey(trimmed);
      if (key.length === 0 || seen.has(key)) continue;
      seen.add(key);
      result.push(trimmed);
    }
  };
  append(settings.disabledGlobalSkillNames);
  if (projectId !== null) {
    append(settings.disabledSkillsByProject[projectId]);
  }
  return result;
}

/**
 * Merges base disabled skills (from project/settings `disabledSkills`) with Skills Panel
 * global and per-project disable policy so session suppression and UI stay 100% unified.
 */
export function resolveEffectiveDisabledSkills(
  baseDisabledSkills: ReadonlyArray<string>,
  settings: Pick<ServerSettings, "disabledGlobalSkillNames" | "disabledSkillsByProject">,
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

export function sameSkillDisableSettings(
  left: Pick<ServerSettings, "disabledGlobalSkillNames" | "disabledSkillsByProject">,
  right: Pick<ServerSettings, "disabledGlobalSkillNames" | "disabledSkillsByProject">,
): boolean {
  if (left.disabledGlobalSkillNames.length !== right.disabledGlobalSkillNames.length) {
    return false;
  }
  for (let i = 0; i < left.disabledGlobalSkillNames.length; i += 1) {
    if (left.disabledGlobalSkillNames[i] !== right.disabledGlobalSkillNames[i]) {
      return false;
    }
  }
  const leftKeys = Object.keys(left.disabledSkillsByProject);
  const rightKeys = Object.keys(right.disabledSkillsByProject);
  if (leftKeys.length !== rightKeys.length) {
    return false;
  }
  for (const key of leftKeys) {
    const leftList = left.disabledSkillsByProject[key as ProjectId];
    const rightList = right.disabledSkillsByProject[key as ProjectId];
    if (!leftList || !rightList || leftList.length !== rightList.length) {
      return false;
    }
    for (let i = 0; i < leftList.length; i += 1) {
      if (leftList[i] !== rightList[i]) {
        return false;
      }
    }
  }
  return true;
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

/**
 * Matches a workspace `cwd` to its most specific registered project and returns
 * the union of globally disabled skills and that project's disabled skills.
 */
export function resolveDisabledSkillNamesForCwd(input: {
  readonly settings: Pick<ServerSettings, "disabledGlobalSkillNames" | "disabledSkillsByProject">;
  readonly projects: ReadonlyArray<SkillFilterProjectRecord>;
  readonly cwd?: string | null | undefined;
}): ReadonlySet<string> {
  const disabled = new Set<string>();
  for (const name of input.settings.disabledGlobalSkillNames) {
    const key = normalizeSkillDisableKey(name);
    if (key.length > 0) disabled.add(key);
  }

  const cwd = input.cwd?.trim();
  if (cwd && cwd.length > 0) {
    let bestProject: SkillFilterProjectRecord | null = null;
    for (const project of input.projects) {
      if (project.deletedAt != null) continue;
      if (!project.workspaceRoot) continue;
      if (!isSameOrInsideProjectPath(project.workspaceRoot, cwd)) continue;
      if (bestProject === null || project.workspaceRoot.length > bestProject.workspaceRoot.length) {
        bestProject = project;
      }
    }
    if (bestProject) {
      const projectDisabled = input.settings.disabledSkillsByProject[bestProject.projectId];
      if (projectDisabled) {
        for (const name of projectDisabled) {
          const key = normalizeSkillDisableKey(name);
          if (key.length > 0) disabled.add(key);
        }
      }
    }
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

export function applySkillDisablePolicyToProviderSnapshot(input: {
  readonly provider: ServerProvider;
  readonly settings: Pick<ServerSettings, "disabledGlobalSkillNames" | "disabledSkillsByProject">;
  readonly projects: ReadonlyArray<SkillFilterProjectRecord>;
}): ServerProvider {
  const { provider, settings, projects } = input;
  const globalDisabled = resolveDisabledSkillNamesForCwd({ settings, projects, cwd: null });
  const nextTopSkills = applySkillDisablePolicyToSkills(provider.skills, globalDisabled);

  let workspaceSnapshotsChanged = false;
  const nextWorkspaceSnapshots = provider.workspaceSnapshots?.map((workspace) => {
    const cwdDisabled = resolveDisabledSkillNamesForCwd({
      settings,
      projects,
      cwd: workspace.cwd,
    });
    const filtered = applySkillDisablePolicyToSkills(workspace.skills, cwdDisabled);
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
