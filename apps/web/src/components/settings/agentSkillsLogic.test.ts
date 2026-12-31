import { describe, expect, it } from "vite-plus/test";
import { IsoDateTime, ProjectId, type ManagedAgentSkillSummary } from "@t3tools/contracts";

import {
  CATALOG_TOKEN_WARNING_THRESHOLD,
  agentSkillLocationPathPreview,
  buildSkillMarkdownTemplate,
  collectSkillCategoryFacets,
  computeSkillCatalogStats,
  filterManagedSkills,
  findProjectConflictingGlobalSkillIds,
  groupManagedSkillsForView,
  isSkillActiveInView,
  isSkillMissingHumanCard,
  isSkillModeOverriddenInProject,
  isSkillSlugValidForCreate,
  mergeManagedSkillsForDisplay,
  normalizeSkillSlugInput,
  parseAgentSkillError,
  resolveEffectiveSkillMode,
  resolveSkillCategory,
  resolveSkillGlobalMode,
  resolveSkillHumanSummary,
  resolveSkillHumanTitle,
  setGlobalSkillMode,
  setProjectGlobalSkillsDisabled,
  setProjectGlobalSkillsMode,
  setProjectSkillMode,
  toggleGlobalSkillDisabled,
  toggleProjectSkillDisabled,
} from "./agentSkillsLogic";

const projEng = ProjectId.make("proj-eng");
const projWriting = ProjectId.make("proj-writing");

const sampleSkills: ReadonlyArray<ManagedAgentSkillSummary> = [
  {
    id: "global:antigravity:human-writing",
    slug: "human-writing",
    name: "human-writing",
    displayName: "Human Writing",
    description: "Editorial writing guide for Chinese articles.",
    scope: "global",
    location: "antigravity",
    visibleProviders: ["antigravity"],
    displayPath: "~/.gemini/config/skills/human-writing/SKILL.md",
    writable: true,
    enabled: true,
    disabledProjectIds: [projEng],
    estimatedCatalogTokens: 900,
    sizeBytes: 1200,
    lineCount: 40,
    updatedAt: IsoDateTime.make("2026-12-01T00:00:00.000Z"),
    contentHash: "hash-1",
  },
  {
    id: "project:proj-eng:agents:test-t3-app",
    slug: "test-t3-app",
    name: "test-t3-app",
    displayName: "Test T3 App",
    description: "Browser QA verification skill.",
    scope: "project",
    location: "agents",
    visibleProviders: ["codex", "antigravity"],
    displayPath: "/repo/.agents/skills/test-t3-app/SKILL.md",
    projectId: projEng,
    projectTitle: "T3 Code",
    writable: true,
    enabled: true,
    disabledProjectIds: [],
    estimatedCatalogTokens: 700,
    sizeBytes: 900,
    lineCount: 25,
    updatedAt: IsoDateTime.make("2026-12-01T00:00:00.000Z"),
    contentHash: "hash-2",
  },
  {
    id: "builtin:antigravity:run-workflow",
    slug: "run-workflow",
    name: "run-workflow",
    displayName: "Run Workflow",
    description: "Built-in workflow orchestration reference.",
    scope: "builtin",
    location: "antigravity",
    visibleProviders: ["antigravity"],
    displayPath: "builtin/skills/run-workflow/SKILL.md",
    writable: false,
    enabled: false,
    disabledProjectIds: [],
    estimatedCatalogTokens: 400,
    sizeBytes: 600,
    lineCount: 20,
    updatedAt: IsoDateTime.make("2026-12-01T00:00:00.000Z"),
    contentHash: "hash-3",
  },
];

describe("agentSkillsLogic", () => {
  it("normalizes user names into safe skill slugs", () => {
    expect(normalizeSkillSlugInput("  My Release Checklist!  ")).toBe("my-release-checklist");
    expect(normalizeSkillSlugInput("---Valid_Name 2---")).toBe("valid_name-2");
    expect(isSkillSlugValidForCreate("Deploy Helper")).toEqual({
      slug: "deploy-helper",
      valid: true,
    });
    expect(isSkillSlugValidForCreate("!!!")).toEqual({
      slug: "",
      valid: false,
    });
  });

  it("builds valid YAML frontmatter SKILL.md templates", () => {
    const template = buildSkillMarkdownTemplate({
      slug: "release-check",
      name: "Release Check",
      description: "Verify tags and tests before shipping.",
    });
    expect(template).toContain('name: "Release Check"');
    expect(template).toContain('description: "Verify tags and tests before shipping."');
    expect(template).toContain("# Release Check");
  });

  it("filters skills by scope, project focus, and search query", () => {
    expect(
      filterManagedSkills(sampleSkills, { scopeFilter: "global", query: "" }).map((s) => s.slug),
    ).toEqual(["human-writing"]);
    expect(
      filterManagedSkills(sampleSkills, { scopeFilter: "builtin", query: "" }).map((s) => s.slug),
    ).toEqual(["run-workflow"]);
    expect(
      filterManagedSkills(sampleSkills, {
        scopeFilter: "all",
        projectIdFilter: projWriting,
        query: "",
      }).map((s) => s.slug),
    ).toEqual(["human-writing", "run-workflow"]);
    expect(
      filterManagedSkills(sampleSkills, { scopeFilter: "all", query: "browser qa" }).map(
        (s) => s.slug,
      ),
    ).toEqual(["test-t3-app"]);
  });

  it("computes catalog token totals for overall and project-scoped views", () => {
    const stats = computeSkillCatalogStats(sampleSkills);
    expect(stats).toEqual({
      total: 3,
      globalCount: 1,
      projectCount: 1,
      builtinCount: 1,
      enabledCount: 2,
      autoCount: 2,
      standbyCount: 0,
      disabledCount: 1,
      standbySavedTokens: 0,
      totalCatalogTokens: 2_000,
      enabledCatalogTokens: 1_600,
      isTokenBudgetHigh: 1_600 >= CATALOG_TOKEN_WARNING_THRESHOLD,
    });

    // In projEng view, human-writing is blocked in projEng, so only test-t3-app (700 tok) is active.
    const engStats = computeSkillCatalogStats(sampleSkills, { projectIdFilter: projEng });
    expect(engStats).toEqual({
      total: 3,
      globalCount: 1,
      projectCount: 1,
      builtinCount: 1,
      enabledCount: 1,
      autoCount: 1,
      standbyCount: 0,
      disabledCount: 2,
      standbySavedTokens: 0,
      totalCatalogTokens: 2_000,
      enabledCatalogTokens: 700,
      isTokenBudgetHigh: false,
    });

    // In projWriting view, projEng's test-t3-app is excluded; human-writing (900 tok) is active.
    const writingStats = computeSkillCatalogStats(sampleSkills, { projectIdFilter: projWriting });
    expect(writingStats).toEqual({
      total: 2,
      globalCount: 1,
      projectCount: 0,
      builtinCount: 1,
      enabledCount: 1,
      autoCount: 1,
      standbyCount: 0,
      disabledCount: 1,
      standbySavedTokens: 0,
      totalCatalogTokens: 1_300,
      enabledCatalogTokens: 900,
      isTokenBudgetHigh: false,
    });
  });

  it("toggles global and per-project disabled lists immutably, records slug+name aliases, and prunes empty entries", () => {
    const skill = { name: "report", slug: "report-v2" };

    const disabledGlobal = toggleGlobalSkillDisabled([], skill, false);
    expect(disabledGlobal).toEqual(["report-v2", "report"]);

    const reEnabledGlobal = toggleGlobalSkillDisabled(
      ["report-v2", "REPORT", "other"],
      skill,
      true,
    );
    expect(reEnabledGlobal).toEqual(["other"]);

    const projectBlocked = toggleProjectSkillDisabled({}, projEng, skill, false);
    expect(projectBlocked).toEqual({ [projEng]: ["report-v2", "report"] });

    const projectRestored = toggleProjectSkillDisabled(
      { [projEng]: ["report-v2", "report"], [projWriting]: ["keep-me"] },
      projEng,
      skill,
      true,
    );
    expect(projectRestored).toEqual({ [projWriting]: ["keep-me"] });
  });

  it("groups skills into project, global, builtin order and sinks inactive skills to the bottom of each group", () => {
    const skills: ReadonlyArray<ManagedAgentSkillSummary> = [
      {
        ...sampleSkills[0]!,
        id: "global:antigravity:disabled-global",
        slug: "disabled-global",
        name: "disabled-global",
        displayName: "Disabled Global",
        enabled: false,
        disabledProjectIds: [],
      },
      {
        ...sampleSkills[0]!,
        id: "global:antigravity:blocked-in-eng",
        slug: "blocked-in-eng",
        name: "blocked-in-eng",
        displayName: "Blocked In Eng",
        enabled: true,
        disabledProjectIds: [projEng],
      },
      {
        ...sampleSkills[0]!,
        id: "global:antigravity:active-global",
        slug: "active-global",
        name: "active-global",
        displayName: "Active Global",
        enabled: true,
        disabledProjectIds: [],
      },
      sampleSkills[1]!,
      sampleSkills[2]!,
    ];

    const globalGroups = groupManagedSkillsForView(skills, null);
    expect(globalGroups.map((g) => g.scope)).toEqual(["project", "global", "builtin"]);
    expect(globalGroups[1]!.skills.map((s) => s.slug)).toEqual([
      "blocked-in-eng",
      "active-global",
      "disabled-global",
    ]);

    const engGroups = groupManagedSkillsForView(skills, projEng);
    expect(engGroups[1]!.skills.map((s) => s.slug)).toEqual([
      "active-global",
      "disabled-global",
      "blocked-in-eng",
    ]);
    expect(isSkillActiveInView(skills[1]!, null)).toBe(true);
    expect(isSkillActiveInView(skills[1]!, projEng)).toBe(false);
  });

  it("bulk disables and restores global skills using latest disabledGlobalSkillNames instead of stale skill.enabled", () => {
    const skills: ReadonlyArray<ManagedAgentSkillSummary> = [
      {
        ...sampleSkills[0]!,
        id: "global:antigravity:alpha",
        slug: "alpha",
        name: "Alpha Skill",
        // Stale snapshot says disabled, but latest queue disabledGlobalSkillNames no longer blocks it.
        enabled: false,
      },
      {
        ...sampleSkills[0]!,
        id: "global:antigravity:beta",
        slug: "beta",
        name: "beta",
        enabled: true,
      },
      sampleSkills[1]!,
      sampleSkills[2]!,
    ];

    const disabledAll = setProjectGlobalSkillsDisabled(
      {
        [projEng]: ["run-workflow"],
        [projWriting]: ["alpha"],
      },
      ["beta"],
      projEng,
      skills,
      false,
    );
    expect(disabledAll).toEqual({
      nextByProject: {
        [projWriting]: ["alpha"],
        [projEng]: ["run-workflow", "alpha", "Alpha Skill"],
      },
      skippedConflictingCount: 0,
    });

    const restoredAll = setProjectGlobalSkillsDisabled(
      disabledAll.nextByProject,
      ["beta"],
      projEng,
      skills,
      true,
    );
    expect(restoredAll).toEqual({
      nextByProject: {
        [projWriting]: ["alpha"],
        [projEng]: ["run-workflow"],
      },
      skippedConflictingCount: 0,
    });

    const prunedWhenEmpty = setProjectGlobalSkillsDisabled(
      { [projEng]: ["alpha", "Alpha Skill"] },
      [],
      projEng,
      skills,
      true,
    );
    expect(prunedWhenEmpty).toEqual({
      nextByProject: {},
      skippedConflictingCount: 0,
    });
  });

  it("skips global skills whose name or slug collides with the target project's exclusive skills during bulk toggles", () => {
    const skills: ReadonlyArray<ManagedAgentSkillSummary> = [
      {
        ...sampleSkills[0]!,
        id: "global:antigravity:review",
        slug: "review",
        name: "Review",
        enabled: true,
      },
      {
        ...sampleSkills[0]!,
        id: "global:antigravity:human-writing",
        slug: "human-writing",
        name: "human-writing",
        enabled: true,
      },
      {
        ...sampleSkills[1]!,
        id: `project:${projEng}:agents:review`,
        slug: "review",
        name: "review",
        projectId: projEng,
        projectTitle: "T3 Code",
      },
      {
        ...sampleSkills[1]!,
        id: `project:${projWriting}:agents:human-writing`,
        slug: "human-writing",
        name: "human-writing",
        projectId: projWriting,
        projectTitle: "Blog Studio",
      },
    ];

    expect(findProjectConflictingGlobalSkillIds(skills, projEng)).toEqual(
      new Set(["global:antigravity:review"]),
    );
    expect(findProjectConflictingGlobalSkillIds(skills, projWriting)).toEqual(
      new Set(["global:antigravity:human-writing"]),
    );

    // Disable all global skills in projEng: skips colliding "review", disables "human-writing".
    const disabledEng = setProjectGlobalSkillsDisabled({}, [], projEng, skills, false);
    expect(disabledEng).toEqual({
      nextByProject: { [projEng]: ["human-writing"] },
      skippedConflictingCount: 1,
    });

    // Restore all global skills in projEng when "review" is NOT disabled in projEng -> skippedCount = 0.
    const restoredClean = setProjectGlobalSkillsDisabled(
      { [projEng]: ["human-writing"] },
      [],
      projEng,
      skills,
      true,
    );
    expect(restoredClean).toEqual({
      nextByProject: {},
      skippedConflictingCount: 0,
    });

    // Restore all global skills in projEng when project's "review" IS disabled -> keeps "review" and reports skipped = 1.
    const restoredKeepingProjectOverride = setProjectGlobalSkillsDisabled(
      { [projEng]: ["human-writing", "review"] },
      [],
      projEng,
      skills,
      true,
    );
    expect(restoredKeepingProjectOverride).toEqual({
      nextByProject: { [projEng]: ["review"] },
      skippedConflictingCount: 1,
    });
  });

  it("formats target path previews for global and project locations", () => {
    expect(agentSkillLocationPathPreview("global", "antigravity", "release-check")).toBe(
      "~/.gemini/config/skills/release-check/SKILL.md",
    );
    expect(agentSkillLocationPathPreview("global", "claudeAgent", "release-check")).toBe(
      "~/.claude/skills/release-check/SKILL.md",
    );
    expect(agentSkillLocationPathPreview("project", "claudeAgent", "release-check")).toBe(
      ".claude/skills/release-check/SKILL.md",
    );
    expect(agentSkillLocationPathPreview("project", "agents", "")).toBe(
      ".agents/skills/<slug>/SKILL.md",
    );
  });

  it("parses structured AgentSkillError objects cleanly", () => {
    expect(parseAgentSkillError({ code: "conflict", message: "Changed on disk" })).toEqual({
      code: "conflict",
      message: "Changed on disk",
    });
    expect(parseAgentSkillError({ code: "invalid_import", message: "Missing SKILL.md" })).toEqual({
      code: "invalid_import",
      message: "Missing SKILL.md",
    });
    expect(parseAgentSkillError(new Error("Boom"))).toEqual({
      code: null,
      message: "Boom",
    });
  });

  it("deduplicates synced global skills, tracks missing engines, computes category facets, and searches/sorts by human cards", () => {
    const syncedSkills: ReadonlyArray<ManagedAgentSkillSummary> = [
      {
        ...sampleSkills[0]!,
        id: "global:codex:human-writing",
        location: "codex",
        visibleProviders: ["codex"],
        companionFileCount: 3,
        catalogMeta: {
          title: "自然写作助手",
          summary: "把技术文章改写得更自然流畅。",
          whenToUse: "写长文或改稿时使用",
          category: "writing",
          tags: ["写作", "润色"],
          starred: true,
        },
      },
      {
        ...sampleSkills[0]!,
        id: "global:antigravity:human-writing",
        location: "antigravity",
        visibleProviders: ["antigravity"],
        companionFileCount: 3,
        catalogMeta: {
          title: "自然写作助手",
          summary: "把技术文章改写得更自然流畅。",
          whenToUse: "写长文或改稿时使用",
          category: "writing",
          tags: ["写作", "润色"],
          starred: true,
        },
      },
      {
        ...sampleSkills[0]!,
        id: "global:antigravity:release-helper",
        slug: "release-helper",
        name: "release-helper",
        displayName: "Release Helper",
        description: "Verify release checklist.",
        location: "antigravity",
        visibleProviders: ["antigravity"],
        catalogMeta: {
          summary: "发版前核对清单",
          category: "custom-ops",
        },
      },
      sampleSkills[1]!,
    ];

    const merged = mergeManagedSkillsForDisplay(syncedSkills);
    expect(merged).toHaveLength(3);
    const writingMerged = merged.find((item) => item.primary.slug === "human-writing");
    expect(writingMerged?.primary.location).toBe("antigravity");
    expect(writingMerged?.syncedGlobalLocations).toEqual(["antigravity", "codex"]);
    expect(writingMerged?.missingGlobalLocations).toEqual(["claudeAgent"]);
    expect(writingMerged?.companionFileCount).toBe(3);

    expect(resolveSkillHumanTitle(writingMerged!.primary)).toBe("自然写作助手");
    expect(resolveSkillHumanSummary(writingMerged!.primary)).toBe("把技术文章改写得更自然流畅。");
    expect(resolveSkillCategory(writingMerged!.primary)).toBe("writing");
    expect(isSkillMissingHumanCard(writingMerged!.primary)).toBe(false);
    expect(isSkillMissingHumanCard(sampleSkills[1]!)).toBe(true);

    const primaries = merged.map((item) => item.primary);
    const facets = collectSkillCategoryFacets(primaries);
    expect(facets.total).toBe(3);
    expect(facets.starredCount).toBe(1);
    expect(facets.categories.map((c) => c.key)).toEqual(["writing", "other", "custom-ops"]);

    expect(filterManagedSkills(primaries, { query: "润色" }).map((s) => s.slug)).toEqual([
      "human-writing",
    ]);
    expect(
      filterManagedSkills(primaries, { query: "", categoryFilter: "starred" }).map((s) => s.slug),
    ).toEqual(["human-writing"]);
    expect(
      filterManagedSkills(primaries, { query: "", categoryFilter: "custom-ops" }).map(
        (s) => s.slug,
      ),
    ).toEqual(["release-helper"]);

    // Starred skill sorts above non-starred active skill in its group.
    const groups = groupManagedSkillsForView(primaries, null);
    expect(groups[1]!.skills.map((s) => s.slug)).toEqual(["human-writing", "release-helper"]);
  });

  it("keeps diverged same-slug global skills separate and marks diverged engines without overwriting", () => {
    const diverged: ReadonlyArray<ManagedAgentSkillSummary> = [
      {
        ...sampleSkills[0]!,
        id: "global:antigravity:shared-name",
        slug: "shared-name",
        location: "antigravity",
        contentHash: "hash-ag-v1",
      },
      {
        ...sampleSkills[0]!,
        id: "global:codex:shared-name",
        slug: "shared-name",
        location: "codex",
        visibleProviders: ["codex"],
        contentHash: "hash-codex-different",
      },
    ];

    const merged = mergeManagedSkillsForDisplay(diverged);
    expect(merged).toHaveLength(2);
    const agItem = merged.find((item) => item.primary.location === "antigravity");
    const codexItem = merged.find((item) => item.primary.location === "codex");
    expect(agItem?.syncedGlobalLocations).toEqual(["antigravity"]);
    expect(agItem?.divergedGlobalLocations).toEqual(["codex"]);
    expect(agItem?.missingGlobalLocations).toEqual(["claudeAgent"]);
    expect(codexItem?.syncedGlobalLocations).toEqual(["codex"]);
    expect(codexItem?.divergedGlobalLocations).toEqual(["antigravity"]);
    expect(codexItem?.missingGlobalLocations).toEqual(["claudeAgent"]);
  });

  it("supports 3-state auto/standby/disabled mode transitions, project promotions, and standby token accounting", () => {
    const standbyGlobalSkill: ManagedAgentSkillSummary = {
      ...sampleSkills[0]!,
      id: "global:antigravity:writer-pro",
      slug: "writer-pro",
      name: "Writer Pro",
      enabled: false,
      globalMode: "standby",
      disabledProjectIds: [],
      standbyProjectIds: [],
      autoProjectIds: [projWriting],
      estimatedCatalogTokens: 420,
    };

    expect(resolveSkillGlobalMode(standbyGlobalSkill)).toBe("standby");
    expect(resolveEffectiveSkillMode(standbyGlobalSkill, null)).toBe("standby");
    expect(resolveEffectiveSkillMode(standbyGlobalSkill, projEng)).toBe("standby");
    expect(resolveEffectiveSkillMode(standbyGlobalSkill, projWriting)).toBe("auto");
    expect(isSkillModeOverriddenInProject(standbyGlobalSkill, projWriting)).toBe(true);
    expect(isSkillModeOverriddenInProject(standbyGlobalSkill, projEng)).toBe(false);

    const globalStats = computeSkillCatalogStats([standbyGlobalSkill], { projectIdFilter: null });
    expect(globalStats.autoCount).toBe(0);
    expect(globalStats.standbyCount).toBe(1);
    expect(globalStats.enabledCatalogTokens).toBe(0);
    expect(globalStats.standbySavedTokens).toBe(420);

    const writingStats = computeSkillCatalogStats([standbyGlobalSkill], {
      projectIdFilter: projWriting,
    });
    expect(writingStats.autoCount).toBe(1);
    expect(writingStats.standbyCount).toBe(0);
    expect(writingStats.enabledCatalogTokens).toBe(420);
    expect(writingStats.standbySavedTokens).toBe(0);

    const toStandby = setGlobalSkillMode(
      { disabledGlobal: ["writer-pro", "Writer Pro"], standbyGlobal: [] },
      standbyGlobalSkill,
      "standby",
    );
    expect(toStandby.nextDisabledGlobal).toEqual([]);
    expect(toStandby.nextStandbyGlobal).toEqual(["writer-pro", "Writer Pro"]);

    const promoted = setProjectSkillMode(
      {
        disabledGlobal: [],
        standbyGlobal: ["writer-pro", "Writer Pro"],
        disabledByProject: {},
        standbyByProject: {},
        autoByProject: {},
      },
      projWriting,
      standbyGlobalSkill,
      "auto",
    );
    expect(promoted.nextAutoByProject).toEqual({
      [projWriting]: ["writer-pro", "Writer Pro"],
    });

    const backToStandby = setProjectSkillMode(
      {
        disabledGlobal: [],
        standbyGlobal: ["writer-pro", "Writer Pro"],
        disabledByProject: promoted.nextDisabledByProject,
        standbyByProject: promoted.nextStandbyByProject,
        autoByProject: promoted.nextAutoByProject,
      },
      projWriting,
      standbyGlobalSkill,
      "standby",
    );
    expect(backToStandby.nextAutoByProject).toEqual({});
    expect(backToStandby.nextStandbyByProject).toEqual({});

    const collidingGlobal: ManagedAgentSkillSummary = {
      ...sampleSkills[0]!,
      id: "global:antigravity:test-t3-app",
      slug: "test-t3-app",
      name: "test-t3-app",
      enabled: true,
      globalMode: "auto",
    };
    const bulkStandby = setProjectGlobalSkillsMode(
      {
        disabledGlobal: [],
        standbyGlobal: [],
        disabledByProject: {},
        standbyByProject: {},
        autoByProject: {},
      },
      projEng,
      [sampleSkills[0]!, collidingGlobal, sampleSkills[1]!],
      "standby",
    );
    expect(bulkStandby.skippedConflictingCount).toBe(1);
    expect(bulkStandby.nextStandbyByProject[projEng]).toContain("human-writing");
    expect(bulkStandby.nextStandbyByProject[projEng]).not.toContain("test-t3-app");

    // Project-exclusive skill shadowed by standbyGlobalSkillNames can still be promoted to auto.
    const projectOnlyWriter: ManagedAgentSkillSummary = {
      ...sampleSkills[1]!,
      id: "project:proj-eng:agents:writer",
      scope: "project",
      projectId: projEng,
      slug: "writer",
      name: "writer",
      enabled: false,
      globalMode: "standby",
    };
    const promotedProjectOnly = setProjectSkillMode(
      {
        disabledGlobal: [],
        standbyGlobal: ["writer"],
        disabledByProject: {},
        standbyByProject: {},
        autoByProject: {},
      },
      projEng,
      projectOnlyWriter,
      "auto",
    );
    expect(promotedProjectOnly.nextAutoByProject).toEqual({
      [projEng]: ["writer"],
    });
  });
});
