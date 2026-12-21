import {
  AGENT_SKILL_MAX_BYTES,
  isValidAgentSkillSlug,
  type AgentSkillErrorCode,
  type AgentSkillLocation,
  type AgentSkillProvider,
  type AgentSkillScope,
  type AgentSkillTarget,
  type ManagedAgentSkillSummary,
  type ProjectId,
} from "@t3tools/contracts";
import { msg } from "gt-react";

export const CATALOG_TOKEN_WARNING_THRESHOLD = 1_500;

export type AgentSkillScopeFilter = "all" | AgentSkillScope;

const utf8Encoder = new TextEncoder();

export function utf8SkillByteLength(content: string): number {
  return utf8Encoder.encode(content).byteLength;
}

export function exceedsAgentSkillMaxBytes(content: string): boolean {
  return utf8SkillByteLength(content) > AGENT_SKILL_MAX_BYTES;
}

export function normalizeSkillSlugInput(raw: string): string {
  const lowered = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/[-_]+$/, "");
  return lowered.slice(0, 64);
}

export function buildSkillMarkdownTemplate(input: {
  readonly slug: string;
  readonly name: string;
  readonly description: string;
}): string {
  const displayName = input.name.trim() || input.slug;
  const description = input.description.trim() || `Instructions for ${displayName}.`;
  const escapedName = JSON.stringify(displayName);
  const escapedDesc = JSON.stringify(description);
  return [
    "---",
    `name: ${escapedName}`,
    `description: ${escapedDesc}`,
    "---",
    "",
    `# ${displayName}`,
    "",
    description,
    "",
    "## When to use",
    "",
    "- Describe when agents should activate this skill.",
    "",
    "## Instructions",
    "",
    "1. Add clear, actionable steps here.",
    "",
  ].join("\n");
}

export function agentSkillTargetFromSummary(skill: ManagedAgentSkillSummary): AgentSkillTarget {
  if (skill.scope === "global") {
    return {
      scope: "global",
      location:
        skill.location === "codex" || skill.location === "claudeAgent"
          ? skill.location
          : "antigravity",
      skillSlug: skill.slug,
    };
  }
  if (skill.scope === "project" && skill.projectId) {
    return {
      scope: "project",
      projectId: skill.projectId,
      location: skill.location === "claudeAgent" ? "claudeAgent" : "agents",
      skillSlug: skill.slug,
    };
  }
  return {
    scope: "builtin",
    location:
      skill.location === "codex" || skill.location === "claudeAgent"
        ? skill.location
        : "antigravity",
    skillSlug: skill.slug,
  };
}

export function filterManagedSkills(
  skills: ReadonlyArray<ManagedAgentSkillSummary>,
  options: {
    readonly scopeFilter?: AgentSkillScopeFilter;
    readonly projectIdFilter?: ProjectId | null;
    readonly query: string;
  },
): ReadonlyArray<ManagedAgentSkillSummary> {
  const scopeFilter = options.scopeFilter ?? "all";
  const q = options.query.trim().toLowerCase();
  return skills.filter((skill) => {
    if (scopeFilter !== "all" && skill.scope !== scopeFilter) {
      return false;
    }
    if (options.projectIdFilter) {
      // When focusing a specific project, show that project's skills plus global/builtin skills
      // so the user can configure per-project visibility overrides directly.
      if (skill.scope === "project" && skill.projectId !== options.projectIdFilter) {
        return false;
      }
    }
    if (q.length === 0) return true;
    return (
      skill.name.toLowerCase().includes(q) ||
      skill.displayName.toLowerCase().includes(q) ||
      skill.slug.toLowerCase().includes(q) ||
      skill.description.toLowerCase().includes(q) ||
      skill.displayPath.toLowerCase().includes(q) ||
      (skill.projectTitle?.toLowerCase().includes(q) ?? false)
    );
  });
}

export function isSkillActiveInView(
  skill: Pick<ManagedAgentSkillSummary, "enabled" | "disabledProjectIds">,
  projectIdFilter: ProjectId | null = null,
): boolean {
  return (
    skill.enabled &&
    (projectIdFilter === null || !skill.disabledProjectIds.includes(projectIdFilter))
  );
}

export interface ManagedSkillGroup {
  readonly scope: AgentSkillScope;
  readonly skills: ReadonlyArray<ManagedAgentSkillSummary>;
}

const SKILL_GROUP_ORDER: ReadonlyArray<AgentSkillScope> = ["project", "global", "builtin"];

export function groupManagedSkillsForView(
  skills: ReadonlyArray<ManagedAgentSkillSummary>,
  projectIdFilter: ProjectId | null = null,
): ReadonlyArray<ManagedSkillGroup> {
  const buckets: Record<AgentSkillScope, ManagedAgentSkillSummary[]> = {
    project: [],
    global: [],
    builtin: [],
  };

  for (const skill of skills) {
    buckets[skill.scope].push(skill);
  }

  return SKILL_GROUP_ORDER.map((scope) => ({
    scope,
    skills: buckets[scope].toSorted(
      (a, b) =>
        (isSkillActiveInView(a, projectIdFilter) ? 0 : 1) -
        (isSkillActiveInView(b, projectIdFilter) ? 0 : 1),
    ),
  }));
}

export interface SkillCatalogStats {
  readonly total: number;
  readonly globalCount: number;
  readonly projectCount: number;
  readonly builtinCount: number;
  readonly enabledCount: number;
  readonly totalCatalogTokens: number;
  readonly enabledCatalogTokens: number;
  readonly isTokenBudgetHigh: boolean;
}

export function computeSkillCatalogStats(
  skills: ReadonlyArray<ManagedAgentSkillSummary>,
  options?: { readonly projectIdFilter?: ProjectId | null },
): SkillCatalogStats {
  const projectIdFilter = options?.projectIdFilter ?? null;
  let total = 0;
  let globalCount = 0;
  let projectCount = 0;
  let builtinCount = 0;
  let enabledCount = 0;
  let totalCatalogTokens = 0;
  let enabledCatalogTokens = 0;

  for (const skill of skills) {
    if (
      projectIdFilter !== null &&
      skill.scope === "project" &&
      skill.projectId !== projectIdFilter
    ) {
      continue;
    }

    total += 1;
    if (skill.scope === "global") globalCount += 1;
    else if (skill.scope === "project") projectCount += 1;
    else builtinCount += 1;

    totalCatalogTokens += skill.estimatedCatalogTokens;
    if (isSkillActiveInView(skill, projectIdFilter)) {
      enabledCount += 1;
      enabledCatalogTokens += skill.estimatedCatalogTokens;
    }
  }

  return {
    total,
    globalCount,
    projectCount,
    builtinCount,
    enabledCount,
    totalCatalogTokens,
    enabledCatalogTokens,
    isTokenBudgetHigh: enabledCatalogTokens >= CATALOG_TOKEN_WARNING_THRESHOLD,
  };
}

function normalizeSkillKey(value: string): string {
  return value.trim().toLowerCase();
}

function skillDisableAliases(
  skill: Pick<ManagedAgentSkillSummary, "name" | "slug">,
): ReadonlyArray<string> {
  const aliases: string[] = [];
  const slug = skill.slug.trim();
  const name = skill.name.trim();
  if (slug.length > 0) aliases.push(slug);
  if (name.length > 0 && normalizeSkillKey(name) !== normalizeSkillKey(slug)) {
    aliases.push(name);
  }
  return aliases;
}

export function toggleGlobalSkillDisabled(
  currentDisabled: ReadonlyArray<string>,
  skill: Pick<ManagedAgentSkillSummary, "name" | "slug">,
  nextEnabled: boolean,
): ReadonlyArray<string> {
  const nameKey = normalizeSkillKey(skill.name);
  const slugKey = normalizeSkillKey(skill.slug);
  const filtered = currentDisabled.filter((entry) => {
    const key = normalizeSkillKey(entry);
    return key !== nameKey && key !== slugKey;
  });
  if (nextEnabled) {
    return filtered;
  }
  const aliases = skillDisableAliases(skill);
  return aliases.length > 0 ? [...filtered, ...aliases] : filtered;
}

export function toggleProjectSkillDisabled(
  currentByProject: Readonly<Record<string, ReadonlyArray<string>>>,
  projectId: ProjectId,
  skill: Pick<ManagedAgentSkillSummary, "name" | "slug">,
  nextEnabledInProject: boolean,
): Record<ProjectId, ReadonlyArray<string>> {
  const nameKey = normalizeSkillKey(skill.name);
  const slugKey = normalizeSkillKey(skill.slug);
  const next: Record<string, ReadonlyArray<string>> = {};
  for (const [id, entries] of Object.entries(currentByProject)) {
    if (id !== projectId && entries.length > 0) {
      next[id] = [...entries];
    }
  }

  const existingForProject = currentByProject[projectId] ?? [];
  const filtered = existingForProject.filter((entry) => {
    const key = normalizeSkillKey(entry);
    return key !== nameKey && key !== slugKey;
  });

  if (nextEnabledInProject) {
    if (filtered.length > 0) {
      next[projectId] = filtered;
    }
  } else {
    const aliases = skillDisableAliases(skill);
    next[projectId] = aliases.length > 0 ? [...filtered, ...aliases] : filtered;
  }

  return next as Record<ProjectId, ReadonlyArray<string>>;
}

export function findProjectConflictingGlobalSkillIds(
  skills: ReadonlyArray<
    Pick<ManagedAgentSkillSummary, "id" | "scope" | "projectId" | "name" | "slug">
  >,
  projectId: ProjectId,
): ReadonlySet<string> {
  const projectSkillKeys = new Set<string>();
  for (const skill of skills) {
    if (skill.scope === "project" && skill.projectId === projectId) {
      const nameKey = normalizeSkillKey(skill.name);
      const slugKey = normalizeSkillKey(skill.slug);
      if (nameKey.length > 0) projectSkillKeys.add(nameKey);
      if (slugKey.length > 0) projectSkillKeys.add(slugKey);
    }
  }
  const conflictingIds = new Set<string>();
  if (projectSkillKeys.size === 0) {
    return conflictingIds;
  }
  for (const skill of skills) {
    if (skill.scope !== "global") continue;
    if (
      projectSkillKeys.has(normalizeSkillKey(skill.name)) ||
      projectSkillKeys.has(normalizeSkillKey(skill.slug))
    ) {
      conflictingIds.add(skill.id);
    }
  }
  return conflictingIds;
}

export interface BulkProjectGlobalSkillsResult {
  readonly nextByProject: Record<ProjectId, ReadonlyArray<string>>;
  readonly skippedConflictingCount: number;
}

export function setProjectGlobalSkillsDisabled(
  currentByProject: Readonly<Record<string, ReadonlyArray<string>>>,
  currentDisabledGlobal: ReadonlyArray<string>,
  projectId: ProjectId,
  skills: ReadonlyArray<
    Pick<ManagedAgentSkillSummary, "id" | "scope" | "projectId" | "name" | "slug">
  >,
  nextEnabledInProject: boolean,
): BulkProjectGlobalSkillsResult {
  const globalDisabledKeys = new Set(currentDisabledGlobal.map(normalizeSkillKey));
  const conflictingIds = findProjectConflictingGlobalSkillIds(skills, projectId);
  const existingForProject = currentByProject[projectId] ?? [];
  const existingForProjectKeys = new Set(existingForProject.map(normalizeSkillKey));

  const globalSkills = skills.filter((skill) => skill.scope === "global");
  let skippedConflictingCount = 0;
  const targetSkills: Array<
    Pick<ManagedAgentSkillSummary, "id" | "scope" | "projectId" | "name" | "slug">
  > = [];

  for (const skill of globalSkills) {
    const nameKey = normalizeSkillKey(skill.name);
    const slugKey = normalizeSkillKey(skill.slug);
    const isGloballyDisabled = globalDisabledKeys.has(nameKey) || globalDisabledKeys.has(slugKey);
    const isConflicting = conflictingIds.has(skill.id);

    if (nextEnabledInProject) {
      const isDisabledInProject =
        existingForProjectKeys.has(nameKey) || existingForProjectKeys.has(slugKey);
      if (isConflicting) {
        if (isDisabledInProject) {
          skippedConflictingCount += 1;
        }
        continue;
      }
      targetSkills.push(skill);
    } else {
      if (isGloballyDisabled) {
        continue;
      }
      if (isConflicting) {
        skippedConflictingCount += 1;
        continue;
      }
      targetSkills.push(skill);
    }
  }

  const next: Record<string, ReadonlyArray<string>> = {};
  for (const [id, entries] of Object.entries(currentByProject)) {
    if (id !== projectId && entries.length > 0) {
      next[id] = [...entries];
    }
  }

  const targetKeys = new Set<string>();
  for (const skill of targetSkills) {
    targetKeys.add(normalizeSkillKey(skill.name));
    targetKeys.add(normalizeSkillKey(skill.slug));
  }

  const filtered = existingForProject.filter((entry) => !targetKeys.has(normalizeSkillKey(entry)));

  if (nextEnabledInProject) {
    if (filtered.length > 0) {
      next[projectId] = filtered;
    }
    return {
      nextByProject: next as Record<ProjectId, ReadonlyArray<string>>,
      skippedConflictingCount,
    };
  }

  const seen = new Set(filtered.map(normalizeSkillKey));
  const merged = [...filtered];
  for (const skill of targetSkills) {
    for (const alias of skillDisableAliases(skill)) {
      const key = normalizeSkillKey(alias);
      if (key.length > 0 && !seen.has(key)) {
        seen.add(key);
        merged.push(alias);
      }
    }
  }

  if (merged.length > 0) {
    next[projectId] = merged;
  }

  return {
    nextByProject: next as Record<ProjectId, ReadonlyArray<string>>,
    skippedConflictingCount,
  };
}

export function agentSkillLocationPathPreview(
  scope: "global" | "project",
  location: AgentSkillLocation,
  slug: string,
): string {
  const folder = slug || "<slug>";
  switch (location) {
    case "antigravity":
      return `~/.gemini/config/skills/${folder}/SKILL.md`;
    case "claudeAgent":
      return scope === "global"
        ? `~/.claude/skills/${folder}/SKILL.md`
        : `.claude/skills/${folder}/SKILL.md`;
    case "codex":
      return `~/.codex/skills/${folder}/SKILL.md`;
    case "agents":
      return `.agents/skills/${folder}/SKILL.md`;
  }
}

export function agentSkillProviderLabel(provider: AgentSkillProvider): string {
  switch (provider) {
    case "codex":
      return "Codex";
    case "claudeAgent":
      return "Claude";
    case "antigravity":
      return "Antigravity";
  }
}

export function agentSkillLocationLabel(location: AgentSkillLocation): string {
  switch (location) {
    case "antigravity":
      return msg("Antigravity (~/.gemini/config/skills)");
    case "claudeAgent":
      return msg("Claude (.claude/skills)");
    case "codex":
      return msg("Codex (~/.codex/skills)");
    case "agents":
      return msg("Shared project (.agents/skills)");
  }
}

export function isSkillSlugValidForCreate(rawName: string): {
  readonly slug: string;
  readonly valid: boolean;
} {
  const slug = normalizeSkillSlugInput(rawName);
  return {
    slug,
    valid: isValidAgentSkillSlug(slug),
  };
}

export interface ParsedAgentSkillError {
  readonly code: AgentSkillErrorCode | null;
  readonly message: string;
}

const KNOWN_SKILL_ERROR_CODES = new Set<AgentSkillErrorCode>([
  "invalid_slug",
  "path_escape",
  "read_only",
  "conflict",
  "too_large",
  "not_found",
  "io_error",
]);

export function parseAgentSkillError(error: unknown): ParsedAgentSkillError {
  if (typeof error === "object" && error !== null) {
    const record = error as { readonly code?: unknown; readonly message?: unknown };
    const code =
      typeof record.code === "string" &&
      KNOWN_SKILL_ERROR_CODES.has(record.code as AgentSkillErrorCode)
        ? (record.code as AgentSkillErrorCode)
        : null;
    const message =
      typeof record.message === "string" && record.message.trim().length > 0
        ? record.message
        : String(error);
    return { code, message };
  }
  return { code: null, message: String(error) };
}
