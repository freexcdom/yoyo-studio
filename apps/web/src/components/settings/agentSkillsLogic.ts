import {
  AGENT_SKILL_BUILTIN_CATEGORIES,
  AGENT_SKILL_MAX_BYTES,
  isValidAgentSkillSlug,
  type AgentSkillActivationMode,
  type AgentSkillBuiltinCategory,
  type AgentSkillErrorCode,
  type AgentSkillLocation,
  type AgentSkillProvider,
  type AgentSkillScope,
  type AgentSkillTarget,
  type GlobalAgentSkillLocation,
  type ManagedAgentSkillSummary,
  type ProjectId,
} from "@t3tools/contracts";
import { msg } from "gt-react";

export const CATALOG_TOKEN_WARNING_THRESHOLD = 1_500;
export const ALL_GLOBAL_SKILL_LOCATIONS: ReadonlyArray<GlobalAgentSkillLocation> = [
  "antigravity",
  "codex",
  "claudeAgent",
];

export type AgentSkillScopeFilter = "all" | AgentSkillScope;
export type AgentSkillCategoryFilter = "all" | "starred" | string;

export function resolveSkillHumanTitle(skill: ManagedAgentSkillSummary): string {
  const custom = skill.catalogMeta?.title?.trim();
  return custom && custom.length > 0 ? custom : skill.displayName;
}

export function resolveSkillHumanSummary(skill: ManagedAgentSkillSummary): string {
  const custom = skill.catalogMeta?.summary?.trim();
  return custom && custom.length > 0 ? custom : skill.description;
}

export function resolveSkillCategory(skill: ManagedAgentSkillSummary): string {
  const cat = skill.catalogMeta?.category?.trim();
  return cat && cat.length > 0 ? cat : "other";
}

export function isSkillMissingHumanCard(skill: ManagedAgentSkillSummary): boolean {
  return !skill.catalogMeta?.summary?.trim() || !skill.catalogMeta?.category?.trim();
}

export function agentSkillCategoryLabel(category: string) {
  switch (category as AgentSkillBuiltinCategory) {
    case "writing":
      return msg("Writing", { $context: "skill category" });
    case "media":
      return msg("Video & Design", { $context: "skill category" });
    case "coding":
      return msg("Coding & Dev", { $context: "skill category" });
    case "research":
      return msg("Research & Browser", { $context: "skill category" });
    case "productivity":
      return msg("Workflow & Productivity", { $context: "skill category" });
    case "ops":
      return msg("Release & Ops", { $context: "skill category" });
    case "other":
      return msg("Other", { $context: "skill category" });
    default:
      return null;
  }
}

export interface MergedManagedSkillItem {
  readonly key: string;
  readonly primary: ManagedAgentSkillSummary;
  readonly variants: ReadonlyArray<ManagedAgentSkillSummary>;
  readonly syncedGlobalLocations: ReadonlyArray<GlobalAgentSkillLocation>;
  readonly divergedGlobalLocations: ReadonlyArray<GlobalAgentSkillLocation>;
  readonly missingGlobalLocations: ReadonlyArray<GlobalAgentSkillLocation>;
  readonly visibleProviders: ReadonlyArray<AgentSkillProvider>;
  readonly companionFileCount: number;
}

const GLOBAL_LOCATION_PRIORITY: Readonly<Record<GlobalAgentSkillLocation, number>> = {
  antigravity: 0,
  codex: 1,
  claudeAgent: 2,
};

/**
 * Collapses truly identical global skills (same folder slug, non-null contentHash, and same
 * companionFileCount) across Antigravity / Codex / Claude into a single visual item.
 * Same-slug global skills whose content has diverged remain distinct rows and expose
 * `divergedGlobalLocations` so saves/deletes never silently overwrite an independent skill.
 */
export function mergeManagedSkillsForDisplay(
  skills: ReadonlyArray<ManagedAgentSkillSummary>,
): ReadonlyArray<MergedManagedSkillItem> {
  const globalBySlug = new Map<string, ManagedAgentSkillSummary[]>();
  const nonGlobalItems: MergedManagedSkillItem[] = [];

  for (const skill of skills) {
    if (skill.scope === "global") {
      const slugKey = skill.slug.toLowerCase();
      const bucket = globalBySlug.get(slugKey);
      if (bucket) {
        bucket.push(skill);
      } else {
        globalBySlug.set(slugKey, [skill]);
      }
    } else {
      nonGlobalItems.push({
        key: skill.id,
        primary: skill,
        variants: [skill],
        syncedGlobalLocations: [],
        divergedGlobalLocations: [],
        missingGlobalLocations: [],
        visibleProviders: skill.visibleProviders,
        companionFileCount: skill.companionFileCount ?? 0,
      });
    }
  }

  const mergedGlobals: MergedManagedSkillItem[] = [];
  for (const [slugKey, slugVariants] of globalBySlug) {
    const allSlugLocations = new Set<GlobalAgentSkillLocation>(
      slugVariants
        .map((item) => item.location)
        .filter(
          (loc): loc is GlobalAgentSkillLocation =>
            loc === "antigravity" || loc === "codex" || loc === "claudeAgent",
        ),
    );

    // Group only variants with identical non-null contentHash and companion file count.
    const equivalenceGroups = new Map<string, ManagedAgentSkillSummary[]>();
    for (const variant of slugVariants) {
      const eqKey =
        variant.contentHash !== null
          ? `${variant.contentHash}::${variant.companionFileCount ?? 0}`
          : `unhashed::${variant.id}`;
      const group = equivalenceGroups.get(eqKey);
      if (group) {
        group.push(variant);
      } else {
        equivalenceGroups.set(eqKey, [variant]);
      }
    }

    const isMultiGroup = equivalenceGroups.size > 1;
    let groupIndex = 0;
    for (const variants of equivalenceGroups.values()) {
      const sorted = [...variants].sort((a, b) => {
        const rankA =
          GLOBAL_LOCATION_PRIORITY[a.location as GlobalAgentSkillLocation] ??
          Number.MAX_SAFE_INTEGER;
        const rankB =
          GLOBAL_LOCATION_PRIORITY[b.location as GlobalAgentSkillLocation] ??
          Number.MAX_SAFE_INTEGER;
        return rankA - rankB;
      });
      const primary = sorted[0]!;
      const syncedLocations = sorted
        .map((item) => item.location)
        .filter(
          (loc): loc is GlobalAgentSkillLocation =>
            loc === "antigravity" || loc === "codex" || loc === "claudeAgent",
        );
      const syncedSet = new Set(syncedLocations);
      const divergedGlobalLocations = ALL_GLOBAL_SKILL_LOCATIONS.filter(
        (loc) => !syncedSet.has(loc) && allSlugLocations.has(loc),
      );
      const missingGlobalLocations = ALL_GLOBAL_SKILL_LOCATIONS.filter(
        (loc) => !allSlugLocations.has(loc),
      );
      const providerSet = new Set<AgentSkillProvider>();
      let maxCompanion = 0;
      for (const variant of sorted) {
        for (const provider of variant.visibleProviders) {
          providerSet.add(provider);
        }
        maxCompanion = Math.max(maxCompanion, variant.companionFileCount ?? 0);
      }
      mergedGlobals.push({
        key: isMultiGroup ? `global-diverged:${slugKey}:${groupIndex}` : `global-merged:${slugKey}`,
        primary,
        variants: sorted,
        syncedGlobalLocations: syncedLocations,
        divergedGlobalLocations,
        missingGlobalLocations,
        visibleProviders: ALL_GLOBAL_SKILL_LOCATIONS.filter((p) => providerSet.has(p)),
        companionFileCount: maxCompanion,
      });
      groupIndex += 1;
    }
  }

  return [...nonGlobalItems, ...mergedGlobals];
}

export function buildSyncGlobalExpectedHashes(
  merged: MergedManagedSkillItem,
  primaryExpectedHash: string | null,
): Partial<Record<GlobalAgentSkillLocation, string | null>> {
  const map: Partial<Record<GlobalAgentSkillLocation, string | null>> = {};
  for (const variant of merged.variants) {
    if (
      variant.location === "antigravity" ||
      variant.location === "codex" ||
      variant.location === "claudeAgent"
    ) {
      map[variant.location] =
        variant.id === merged.primary.id
          ? primaryExpectedHash
          : (variant.contentHash ?? primaryExpectedHash);
    }
  }
  return map;
}

export interface SkillCategoryFacet {
  readonly key: string;
  readonly count: number;
  readonly isBuiltin: boolean;
}

export function collectSkillCategoryFacets(
  skills: ReadonlyArray<ManagedAgentSkillSummary>,
  projectIdFilter: ProjectId | null = null,
): {
  readonly total: number;
  readonly starredCount: number;
  readonly categories: ReadonlyArray<SkillCategoryFacet>;
} {
  const counts = new Map<string, number>();
  let total = 0;
  let starredCount = 0;
  for (const skill of skills) {
    if (
      projectIdFilter !== null &&
      skill.scope === "project" &&
      skill.projectId !== projectIdFilter
    ) {
      continue;
    }
    total += 1;
    if (skill.catalogMeta?.starred === true) starredCount += 1;
    const cat = resolveSkillCategory(skill);
    counts.set(cat, (counts.get(cat) ?? 0) + 1);
  }

  const builtinSet = new Set<string>(AGENT_SKILL_BUILTIN_CATEGORIES);
  const categories: SkillCategoryFacet[] = [];
  for (const cat of AGENT_SKILL_BUILTIN_CATEGORIES) {
    const count = counts.get(cat) ?? 0;
    if (count > 0) {
      categories.push({ key: cat, count, isBuiltin: true });
    }
  }
  const customCats = [...counts.keys()]
    .filter((cat) => !builtinSet.has(cat))
    .sort((a, b) => a.localeCompare(b));
  for (const cat of customCats) {
    categories.push({ key: cat, count: counts.get(cat) ?? 0, isBuiltin: false });
  }
  return { total, starredCount, categories };
}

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
    readonly categoryFilter?: AgentSkillCategoryFilter;
    readonly query: string;
  },
): ReadonlyArray<ManagedAgentSkillSummary> {
  const scopeFilter = options.scopeFilter ?? "all";
  const categoryFilter = options.categoryFilter ?? "all";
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
    if (categoryFilter === "starred") {
      if (skill.catalogMeta?.starred !== true) return false;
    } else if (categoryFilter !== "all") {
      if (resolveSkillCategory(skill) !== categoryFilter) return false;
    }
    if (q.length === 0) return true;
    const meta = skill.catalogMeta;
    return (
      skill.name.toLowerCase().includes(q) ||
      skill.displayName.toLowerCase().includes(q) ||
      skill.slug.toLowerCase().includes(q) ||
      skill.description.toLowerCase().includes(q) ||
      skill.displayPath.toLowerCase().includes(q) ||
      (skill.projectTitle?.toLowerCase().includes(q) ?? false) ||
      (meta?.title?.toLowerCase().includes(q) ?? false) ||
      (meta?.summary?.toLowerCase().includes(q) ?? false) ||
      (meta?.whenToUse?.toLowerCase().includes(q) ?? false) ||
      (meta?.category?.toLowerCase().includes(q) ?? false) ||
      (meta?.tags?.some((tag) => tag.toLowerCase().includes(q)) ?? false)
    );
  });
}

export function resolveSkillGlobalMode(
  skill: Pick<ManagedAgentSkillSummary, "enabled" | "globalMode">,
): AgentSkillActivationMode {
  return skill.globalMode ?? (skill.enabled ? "auto" : "disabled");
}

export function resolveEffectiveSkillMode(
  skill: Pick<
    ManagedAgentSkillSummary,
    "enabled" | "globalMode" | "disabledProjectIds" | "standbyProjectIds" | "autoProjectIds"
  >,
  projectIdFilter: ProjectId | null = null,
): AgentSkillActivationMode {
  const globalMode = resolveSkillGlobalMode(skill);
  if (globalMode === "disabled") return "disabled";
  if (projectIdFilter === null) return globalMode;
  if (skill.disabledProjectIds.includes(projectIdFilter)) return "disabled";
  if (skill.standbyProjectIds?.includes(projectIdFilter)) return "standby";
  if (skill.autoProjectIds?.includes(projectIdFilter)) return "auto";
  return globalMode;
}

export function isSkillModeOverriddenInProject(
  skill: Pick<
    ManagedAgentSkillSummary,
    "disabledProjectIds" | "standbyProjectIds" | "autoProjectIds"
  >,
  projectId: ProjectId,
): boolean {
  return (
    skill.disabledProjectIds.includes(projectId) ||
    (skill.standbyProjectIds?.includes(projectId) ?? false) ||
    (skill.autoProjectIds?.includes(projectId) ?? false)
  );
}

export function isSkillActiveInView(
  skill: Pick<
    ManagedAgentSkillSummary,
    "enabled" | "globalMode" | "disabledProjectIds" | "standbyProjectIds" | "autoProjectIds"
  >,
  projectIdFilter: ProjectId | null = null,
): boolean {
  return resolveEffectiveSkillMode(skill, projectIdFilter) === "auto";
}

export interface ManagedSkillGroup {
  readonly scope: AgentSkillScope;
  readonly skills: ReadonlyArray<ManagedAgentSkillSummary>;
}

const SKILL_GROUP_ORDER: ReadonlyArray<AgentSkillScope> = ["project", "global", "builtin"];

const SKILL_MODE_SORT_ORDER: Readonly<Record<AgentSkillActivationMode, number>> = {
  auto: 0,
  standby: 1,
  disabled: 2,
};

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
    skills: buckets[scope].toSorted((a, b) => {
      const starDiff =
        (a.catalogMeta?.starred === true ? 0 : 1) - (b.catalogMeta?.starred === true ? 0 : 1);
      if (starDiff !== 0) return starDiff;
      return (
        SKILL_MODE_SORT_ORDER[resolveEffectiveSkillMode(a, projectIdFilter)] -
        SKILL_MODE_SORT_ORDER[resolveEffectiveSkillMode(b, projectIdFilter)]
      );
    }),
  }));
}

export interface SkillCatalogStats {
  readonly total: number;
  readonly globalCount: number;
  readonly projectCount: number;
  readonly builtinCount: number;
  readonly enabledCount: number;
  readonly autoCount: number;
  readonly standbyCount: number;
  readonly disabledCount: number;
  readonly totalCatalogTokens: number;
  readonly enabledCatalogTokens: number;
  readonly standbySavedTokens: number;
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
  let autoCount = 0;
  let standbyCount = 0;
  let disabledCount = 0;
  let totalCatalogTokens = 0;
  let enabledCatalogTokens = 0;
  let standbySavedTokens = 0;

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
    const mode = resolveEffectiveSkillMode(skill, projectIdFilter);
    if (mode === "auto") {
      autoCount += 1;
      enabledCatalogTokens += skill.estimatedCatalogTokens;
    } else if (mode === "standby") {
      standbyCount += 1;
      standbySavedTokens += skill.estimatedCatalogTokens;
    } else {
      disabledCount += 1;
    }
  }

  return {
    total,
    globalCount,
    projectCount,
    builtinCount,
    enabledCount: autoCount,
    autoCount,
    standbyCount,
    disabledCount,
    totalCatalogTokens,
    enabledCatalogTokens,
    standbySavedTokens,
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

export interface SkillPolicySettingsSnapshot {
  readonly disabledGlobal: ReadonlyArray<string>;
  readonly standbyGlobal: ReadonlyArray<string>;
  readonly disabledByProject: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly standbyByProject: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly autoByProject: Readonly<Record<string, ReadonlyArray<string>>>;
}

function removeSkillKeysFromList(
  list: ReadonlyArray<string>,
  keys: ReadonlySet<string>,
): ReadonlyArray<string> {
  return list.filter((entry) => !keys.has(normalizeSkillKey(entry)));
}

function replaceProjectSkillList(
  map: Readonly<Record<string, ReadonlyArray<string>>>,
  projectId: ProjectId,
  nextEntries: ReadonlyArray<string>,
): Record<ProjectId, ReadonlyArray<string>> {
  const next: Record<string, ReadonlyArray<string>> = {};
  for (const [id, entries] of Object.entries(map)) {
    if (id !== projectId && entries.length > 0) {
      next[id] = [...entries];
    }
  }
  if (nextEntries.length > 0) {
    next[projectId] = [...nextEntries];
  }
  return next as Record<ProjectId, ReadonlyArray<string>>;
}

function appendUniqueSkillAliases(
  base: ReadonlyArray<string>,
  aliases: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const seen = new Set(base.map(normalizeSkillKey));
  const merged = [...base];
  for (const alias of aliases) {
    const key = normalizeSkillKey(alias);
    if (key.length > 0 && !seen.has(key)) {
      seen.add(key);
      merged.push(alias);
    }
  }
  return merged;
}

export function setGlobalSkillMode(
  current: Pick<SkillPolicySettingsSnapshot, "disabledGlobal" | "standbyGlobal">,
  skill: Pick<ManagedAgentSkillSummary, "name" | "slug">,
  nextMode: AgentSkillActivationMode,
): {
  readonly nextDisabledGlobal: ReadonlyArray<string>;
  readonly nextStandbyGlobal: ReadonlyArray<string>;
} {
  const keys = new Set([normalizeSkillKey(skill.name), normalizeSkillKey(skill.slug)]);
  const cleanedDisabled = removeSkillKeysFromList(current.disabledGlobal, keys);
  const cleanedStandby = removeSkillKeysFromList(current.standbyGlobal, keys);
  const aliases = skillDisableAliases(skill);

  if (nextMode === "disabled") {
    return {
      nextDisabledGlobal: appendUniqueSkillAliases(cleanedDisabled, aliases),
      nextStandbyGlobal: cleanedStandby,
    };
  }
  if (nextMode === "standby") {
    return {
      nextDisabledGlobal: cleanedDisabled,
      nextStandbyGlobal: appendUniqueSkillAliases(cleanedStandby, aliases),
    };
  }
  return {
    nextDisabledGlobal: cleanedDisabled,
    nextStandbyGlobal: cleanedStandby,
  };
}

export function setProjectSkillMode(
  current: SkillPolicySettingsSnapshot,
  projectId: ProjectId,
  skill: Pick<ManagedAgentSkillSummary, "name" | "slug" | "scope">,
  nextMode: AgentSkillActivationMode | "inherit",
): {
  readonly nextDisabledByProject: Record<ProjectId, ReadonlyArray<string>>;
  readonly nextStandbyByProject: Record<ProjectId, ReadonlyArray<string>>;
  readonly nextAutoByProject: Record<ProjectId, ReadonlyArray<string>>;
} {
  const keys = new Set([normalizeSkillKey(skill.name), normalizeSkillKey(skill.slug)]);
  const cleanedDisabled = removeSkillKeysFromList(current.disabledByProject[projectId] ?? [], keys);
  const cleanedStandby = removeSkillKeysFromList(current.standbyByProject[projectId] ?? [], keys);
  const cleanedAuto = removeSkillKeysFromList(current.autoByProject[projectId] ?? [], keys);
  const aliases = skillDisableAliases(skill);

  const standbyGlobalKeys = new Set(current.standbyGlobal.map(normalizeSkillKey));
  const isGloballyStandby =
    standbyGlobalKeys.has(normalizeSkillKey(skill.name)) ||
    standbyGlobalKeys.has(normalizeSkillKey(skill.slug));

  if (nextMode === "inherit") {
    return {
      nextDisabledByProject: replaceProjectSkillList(
        current.disabledByProject,
        projectId,
        cleanedDisabled,
      ),
      nextStandbyByProject: replaceProjectSkillList(
        current.standbyByProject,
        projectId,
        cleanedStandby,
      ),
      nextAutoByProject: replaceProjectSkillList(current.autoByProject, projectId, cleanedAuto),
    };
  }

  if (nextMode === "disabled") {
    return {
      nextDisabledByProject: replaceProjectSkillList(
        current.disabledByProject,
        projectId,
        appendUniqueSkillAliases(cleanedDisabled, aliases),
      ),
      nextStandbyByProject: replaceProjectSkillList(
        current.standbyByProject,
        projectId,
        cleanedStandby,
      ),
      nextAutoByProject: replaceProjectSkillList(current.autoByProject, projectId, cleanedAuto),
    };
  }

  if (nextMode === "standby") {
    // If already standby globally, simply clear project overrides so it inherits cleanly.
    const nextStandbyEntries = isGloballyStandby
      ? cleanedStandby
      : appendUniqueSkillAliases(cleanedStandby, aliases);
    return {
      nextDisabledByProject: replaceProjectSkillList(
        current.disabledByProject,
        projectId,
        cleanedDisabled,
      ),
      nextStandbyByProject: replaceProjectSkillList(
        current.standbyByProject,
        projectId,
        nextStandbyEntries,
      ),
      nextAutoByProject: replaceProjectSkillList(current.autoByProject, projectId, cleanedAuto),
    };
  }

  // nextMode === "auto": if globally standby, pin in autoByProject; otherwise clear project overrides.
  const nextAutoEntries = isGloballyStandby
    ? appendUniqueSkillAliases(cleanedAuto, aliases)
    : cleanedAuto;
  return {
    nextDisabledByProject: replaceProjectSkillList(
      current.disabledByProject,
      projectId,
      cleanedDisabled,
    ),
    nextStandbyByProject: replaceProjectSkillList(
      current.standbyByProject,
      projectId,
      cleanedStandby,
    ),
    nextAutoByProject: replaceProjectSkillList(current.autoByProject, projectId, nextAutoEntries),
  };
}

export interface BulkProjectGlobalSkillsModeResult {
  readonly nextDisabledByProject: Record<ProjectId, ReadonlyArray<string>>;
  readonly nextStandbyByProject: Record<ProjectId, ReadonlyArray<string>>;
  readonly nextAutoByProject: Record<ProjectId, ReadonlyArray<string>>;
  readonly skippedConflictingCount: number;
}

export function setProjectGlobalSkillsMode(
  current: SkillPolicySettingsSnapshot,
  projectId: ProjectId,
  skills: ReadonlyArray<
    Pick<ManagedAgentSkillSummary, "id" | "scope" | "projectId" | "name" | "slug">
  >,
  nextMode: AgentSkillActivationMode | "inherit",
): BulkProjectGlobalSkillsModeResult {
  const globalDisabledKeys = new Set(current.disabledGlobal.map(normalizeSkillKey));
  const conflictingIds = findProjectConflictingGlobalSkillIds(skills, projectId);
  const globalSkills = skills.filter((skill) => skill.scope === "global");

  let state: SkillPolicySettingsSnapshot = current;
  let skippedConflictingCount = 0;

  for (const skill of globalSkills) {
    const nameKey = normalizeSkillKey(skill.name);
    const slugKey = normalizeSkillKey(skill.slug);
    const isGloballyDisabled = globalDisabledKeys.has(nameKey) || globalDisabledKeys.has(slugKey);
    if (isGloballyDisabled && nextMode !== "inherit") {
      continue;
    }
    if (conflictingIds.has(skill.id)) {
      const hasAnyProjectEntry =
        (state.disabledByProject[projectId] ?? []).some(
          (entry) => normalizeSkillKey(entry) === nameKey || normalizeSkillKey(entry) === slugKey,
        ) ||
        (state.standbyByProject[projectId] ?? []).some(
          (entry) => normalizeSkillKey(entry) === nameKey || normalizeSkillKey(entry) === slugKey,
        ) ||
        (state.autoByProject[projectId] ?? []).some(
          (entry) => normalizeSkillKey(entry) === nameKey || normalizeSkillKey(entry) === slugKey,
        );
      if (nextMode !== "inherit" || hasAnyProjectEntry) {
        skippedConflictingCount += 1;
      }
      continue;
    }
    const updated = setProjectSkillMode(state, projectId, skill, nextMode);
    state = {
      disabledGlobal: current.disabledGlobal,
      standbyGlobal: current.standbyGlobal,
      disabledByProject: updated.nextDisabledByProject,
      standbyByProject: updated.nextStandbyByProject,
      autoByProject: updated.nextAutoByProject,
    };
  }

  return {
    nextDisabledByProject: state.disabledByProject as Record<ProjectId, ReadonlyArray<string>>,
    nextStandbyByProject: state.standbyByProject as Record<ProjectId, ReadonlyArray<string>>,
    nextAutoByProject: state.autoByProject as Record<ProjectId, ReadonlyArray<string>>,
    skippedConflictingCount,
  };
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
  "invalid_import",
  "network_error",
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
