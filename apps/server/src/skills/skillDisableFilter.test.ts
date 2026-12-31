import { describe, expect, it } from "vite-plus/test";
import {
  DEFAULT_SERVER_SETTINGS,
  IsoDateTime,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderSkill,
} from "@t3tools/contracts";

import {
  applySkillDisablePolicyToProviderSnapshot,
  applySkillDisablePolicyToSkills,
  expandDisabledSkillAliases,
  isSkillMatchedByDisabledList,
  resolveDisabledSkillNamesForCwd,
  resolveEffectiveDisabledSkills,
  resolvePolicyDisabledSkills,
  sameSkillDisableSettings,
} from "./skillDisableFilter.ts";

const engProjectId = ProjectId.make("proj-eng");
const subProjectId = ProjectId.make("proj-eng-sub");
const writingProjectId = ProjectId.make("proj-writing");

const projects = [
  {
    projectId: engProjectId,
    workspaceRoot: "/repos/engineering",
    deletedAt: null,
  },
  {
    projectId: subProjectId,
    workspaceRoot: "/repos/engineering/packages/app",
    deletedAt: null,
  },
  {
    projectId: writingProjectId,
    workspaceRoot: "/repos/writing",
    deletedAt: null,
  },
  {
    projectId: ProjectId.make("proj-deleted"),
    workspaceRoot: "/repos/engineering",
    deletedAt: IsoDateTime.make("2026-11-01T00:00:00.000Z"),
  },
];

const makeSkill = (name: string, path: string, enabled = true): ServerProviderSkill => ({
  name,
  path,
  enabled,
});

const makeProvider = (
  driver: "codex" | "claudeAgent" | "antigravity",
  skills: ReadonlyArray<ServerProviderSkill>,
  workspaceSnapshots: ServerProvider["workspaceSnapshots"],
): ServerProvider => ({
  instanceId: ProviderInstanceId.make(driver),
  driver: ProviderDriverKind.make(driver),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: IsoDateTime.make("2026-12-01T00:00:00.000Z"),
  models: [],
  slashCommands: [],
  skills,
  ...(workspaceSnapshots ? { workspaceSnapshots } : {}),
});

describe("skillDisableFilter", () => {
  it("resolves global + deepest matching project cwd disabled skills while ignoring deleted projects", () => {
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      disabledGlobalSkillNames: ["Global-Blocked"],
      disabledSkillsByProject: {
        [engProjectId]: ["demo-blog-writer"],
        [subProjectId]: ["demo-scene-illustrator"],
        [writingProjectId]: ["test-t3-app"],
      },
    };

    expect(Array.from(resolveDisabledSkillNamesForCwd({ settings, projects, cwd: null }))).toEqual([
      "global-blocked",
    ]);

    expect(
      Array.from(
        resolveDisabledSkillNamesForCwd({
          settings,
          projects,
          cwd: "/repos/engineering/src",
        }),
      ),
    ).toEqual(["global-blocked", "demo-blog-writer"]);

    // Deepest nested project root wins over parent project root.
    expect(
      Array.from(
        resolveDisabledSkillNamesForCwd({
          settings,
          projects,
          cwd: "/repos/engineering/packages/app/src",
        }),
      ),
    ).toEqual(["global-blocked", "demo-scene-illustrator"]);

    expect(
      Array.from(
        resolveDisabledSkillNamesForCwd({
          settings,
          projects,
          cwd: "/repos/writing/drafts",
        }),
      ),
    ).toEqual(["global-blocked", "test-t3-app"]);
  });

  it("matches by frontmatter skill name OR skill directory slug without mutating inputs", () => {
    const rawSkills: ReadonlyArray<ServerProviderSkill> = [
      makeSkill("Demo Blog Writer", "/home/user/.gemini/config/skills/demo-blog-writer/SKILL.md"),
      makeSkill("human-writing", "/home/user/.claude/skills/human-writing/SKILL.md"),
      makeSkill("test-t3-app", "/repos/engineering/.agents/skills/test-t3-app/SKILL.md"),
    ];

    const filtered = applySkillDisablePolicyToSkills(
      rawSkills,
      new Set(["demo-blog-writer", "HUMAN-WRITING"]),
    );

    expect(filtered.map((s) => [s.name, s.enabled])).toEqual([
      ["Demo Blog Writer", false],
      ["human-writing", false],
      ["test-t3-app", true],
    ]);
    // Original raw probe snapshot remains untouched so re-enabling works immediately.
    expect(rawSkills.every((s) => s.enabled === true)).toBe(true);
  });

  it("filters top-level and per-workspace skills across Codex, Claude, and Antigravity snapshots", () => {
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      disabledGlobalSkillNames: ["demo-article-writer"],
      disabledSkillsByProject: {
        [engProjectId]: ["demo-blog-writer"],
      },
    };

    const sharedSkills: ReadonlyArray<ServerProviderSkill> = [
      makeSkill("demo-article-writer", "/home/.gemini/config/skills/demo-article-writer/SKILL.md"),
      makeSkill("demo-blog-writer", "/home/.gemini/config/skills/demo-blog-writer/SKILL.md"),
      makeSkill("test-t3-app", "/repos/engineering/.agents/skills/test-t3-app/SKILL.md"),
    ];

    for (const driver of ["codex", "claudeAgent", "antigravity"] as const) {
      const provider = makeProvider(driver, sharedSkills, [
        {
          cwd: "/repos/engineering",
          checkedAt: IsoDateTime.make("2026-12-01T00:00:00.000Z"),
          slashCommands: [],
          skills: sharedSkills,
        },
        {
          cwd: "/repos/writing",
          checkedAt: IsoDateTime.make("2026-12-01T00:00:00.000Z"),
          slashCommands: [],
          skills: sharedSkills,
        },
      ]);

      const filtered = applySkillDisablePolicyToProviderSnapshot({
        provider,
        settings,
        projects,
      });

      // Top-level skills only get global disable.
      expect(filtered.skills.map((s) => [s.name, s.enabled])).toEqual([
        ["demo-article-writer", false],
        ["demo-blog-writer", true],
        ["test-t3-app", true],
      ]);

      // Engineering workspace gets global + project disable.
      expect(filtered.workspaceSnapshots?.[0]?.skills.map((s) => [s.name, s.enabled])).toEqual([
        ["demo-article-writer", false],
        ["demo-blog-writer", false],
        ["test-t3-app", true],
      ]);

      // Writing workspace keeps demo-blog-writer enabled.
      expect(filtered.workspaceSnapshots?.[1]?.skills.map((s) => [s.name, s.enabled])).toEqual([
        ["demo-article-writer", false],
        ["demo-blog-writer", true],
        ["test-t3-app", true],
      ]);
    }
  });

  it("compares skill disable settings structurally", () => {
    const a = {
      disabledGlobalSkillNames: ["alpha", "beta"],
      disabledSkillsByProject: { [engProjectId]: ["gamma"] },
    };
    const b = {
      disabledGlobalSkillNames: ["alpha", "beta"],
      disabledSkillsByProject: { [engProjectId]: ["gamma"] },
    };
    const c = {
      disabledGlobalSkillNames: ["alpha"],
      disabledSkillsByProject: { [engProjectId]: ["gamma"] },
    };
    const d = {
      disabledGlobalSkillNames: ["alpha", "beta"],
      disabledSkillsByProject: { [engProjectId]: ["delta"] },
    };

    expect(sameSkillDisableSettings(a, b)).toBe(true);
    expect(sameSkillDisableSettings(a, c)).toBe(false);
    expect(sameSkillDisableSettings(a, d)).toBe(false);
  });

  it("merges global, per-project, and base disabled skills case-insensitively without duplicates", () => {
    const settings = {
      disabledGlobalSkillNames: ["Demo-Article-Writer", "human-writing"],
      disabledSkillsByProject: {
        [engProjectId]: ["demo-blog-writer", "HUMAN-WRITING"],
      },
    };
    expect(resolvePolicyDisabledSkills(settings, engProjectId)).toEqual([
      "Demo-Article-Writer",
      "human-writing",
      "demo-blog-writer",
    ]);
    expect(
      resolveEffectiveDisabledSkills(["grill-me", "demo-article-writer"], settings, engProjectId),
    ).toEqual(["grill-me", "demo-article-writer", "human-writing", "demo-blog-writer"]);
  });

  it("expands folder-slug and frontmatter-name aliases symmetrically for provider suppression", () => {
    const provider = makeProvider(
      "codex",
      [makeSkill("report", "/home/user/.codex/skills/report-v2/SKILL.md", false)],
      [
        {
          cwd: "/repos/engineering",
          checkedAt: IsoDateTime.make("2026-12-01T00:00:00.000Z"),
          slashCommands: [],
          skills: [makeSkill("report", "/repos/engineering/.agents/skills/report-v2/SKILL.md")],
        },
      ],
    );

    expect(
      isSkillMatchedByDisabledList(
        { name: "report", path: "/repos/engineering/.agents/skills/report-v2/SKILL.md" },
        ["report-v2"],
      ),
    ).toBe(true);
    expect(expandDisabledSkillAliases(["report-v2"], [provider], "/repos/engineering")).toEqual([
      "report-v2",
      "report",
    ]);
    expect(expandDisabledSkillAliases(["report"], [provider], "/repos/engineering")).toEqual([
      "report",
      "report-v2",
    ]);
  });

  it("does not cascade newly expanded aliases onto unrelated skills regardless of skill order", () => {
    const chainSkills: ReadonlyArray<ServerProviderSkill> = [
      makeSkill("report", "/home/user/.codex/skills/report-v2/SKILL.md"),
      makeSkill("deploy", "/home/user/.codex/skills/report/SKILL.md"),
      makeSkill("docs", "/home/user/.codex/skills/deploy/SKILL.md"),
    ];

    const forwardProvider = makeProvider("codex", chainSkills, undefined);
    const reverseProvider = makeProvider("codex", [...chainSkills].reverse(), undefined);

    expect(expandDisabledSkillAliases(["report-v2"], [forwardProvider])).toEqual([
      "report-v2",
      "report",
    ]);
    expect(expandDisabledSkillAliases(["report-v2"], [reverseProvider])).toEqual([
      "report-v2",
      "report",
    ]);
  });

  it("marks disabledByPolicy only when transitioning an enabled skill to false, never on provider-native disables", () => {
    const rawProvider = makeProvider(
      "claudeAgent",
      [
        makeSkill(
          "native-off-report",
          "/home/user/.claude/skills/native-off-report/SKILL.md",
          false,
        ),
        makeSkill(
          "policy-off-report",
          "/home/user/.claude/skills/policy-off-report/SKILL.md",
          true,
        ),
        makeSkill("keep-on", "/home/user/.claude/skills/keep-on/SKILL.md", true),
      ],
      undefined,
    );

    const filtered = applySkillDisablePolicyToProviderSnapshot({
      provider: rawProvider,
      settings: {
        disabledGlobalSkillNames: ["native-off-report", "policy-off-report"],
        disabledSkillsByProject: {},
      },
      projects: [],
    });

    expect(filtered.skills).toEqual([
      expect.objectContaining({ name: "native-off-report", enabled: false }),
      expect.objectContaining({
        name: "policy-off-report",
        enabled: false,
        disabledByPolicy: true,
      }),
      expect.objectContaining({ name: "keep-on", enabled: true }),
    ]);
    expect(filtered.skills[0]?.disabledByPolicy).toBeUndefined();
    expect(filtered.skills[2]?.disabledByPolicy).toBeUndefined();
  });

  it("resolves 3-state auto/standby/disabled precedence and marks standby skills with standbyByPolicy", () => {
    const projectWriting = ProjectId.make("project-writing");
    const projectCode = ProjectId.make("project-code");
    const projects = [
      { projectId: projectWriting, workspaceRoot: "/work/writing", deletedAt: null },
      { projectId: projectCode, workspaceRoot: "/work/code", deletedAt: null },
    ];
    const settings = {
      disabledGlobalSkillNames: ["hard-off"],
      standbyGlobalSkillNames: ["writer-skill", "research-skill"],
      disabledSkillsByProject: { [projectCode]: ["research-skill"] },
      standbySkillsByProject: { [projectWriting]: ["code-skill"] },
      autoSkillsByProject: { [projectWriting]: ["writer-skill", "hard-off"] },
    };

    const rawProvider = makeProvider(
      "codex",
      [
        makeSkill("hard-off", "/home/user/.codex/skills/hard-off/SKILL.md", true),
        makeSkill("writer-skill", "/home/user/.codex/skills/writer-skill/SKILL.md", true),
        makeSkill("research-skill", "/home/user/.codex/skills/research-skill/SKILL.md", true),
        makeSkill("code-skill", "/home/user/.codex/skills/code-skill/SKILL.md", true),
      ],
      [
        {
          cwd: "/work/writing",
          checkedAt: IsoDateTime.make("2026-12-01T00:00:00.000Z"),
          slashCommands: [],
          skills: [
            makeSkill("hard-off", "/home/user/.codex/skills/hard-off/SKILL.md", true),
            makeSkill("writer-skill", "/home/user/.codex/skills/writer-skill/SKILL.md", true),
            makeSkill("research-skill", "/home/user/.codex/skills/research-skill/SKILL.md", true),
            makeSkill("code-skill", "/home/user/.codex/skills/code-skill/SKILL.md", true),
          ],
        },
        {
          cwd: "/work/code",
          checkedAt: IsoDateTime.make("2026-12-01T00:00:00.000Z"),
          slashCommands: [],
          skills: [
            makeSkill("writer-skill", "/home/user/.codex/skills/writer-skill/SKILL.md", true),
            makeSkill("research-skill", "/home/user/.codex/skills/research-skill/SKILL.md", true),
            makeSkill("code-skill", "/home/user/.codex/skills/code-skill/SKILL.md", true),
          ],
        },
      ],
    );

    const filtered = applySkillDisablePolicyToProviderSnapshot({
      provider: rawProvider,
      settings,
      projects,
    });

    // Global snapshot: writer-skill & research-skill are standby; hard-off is disabled; code-skill is auto.
    expect(filtered.skills.find((s) => s.name === "writer-skill")).toMatchObject({
      enabled: false,
      disabledByPolicy: true,
      standbyByPolicy: true,
    });
    expect(filtered.skills.find((s) => s.name === "hard-off")?.standbyByPolicy).toBeUndefined();
    expect(filtered.skills.find((s) => s.name === "code-skill")?.enabled).toBe(true);

    // Writing project: writer-skill promoted to auto; hard-off STILL disabled (global hard-off wins);
    // code-skill demoted to standby; research-skill inherits global standby.
    const writingSkills = filtered.workspaceSnapshots?.[0]?.skills ?? [];
    expect(writingSkills.find((s) => s.name === "writer-skill")).toMatchObject({ enabled: true });
    expect(writingSkills.find((s) => s.name === "writer-skill")?.standbyByPolicy).toBeUndefined();
    expect(writingSkills.find((s) => s.name === "hard-off")).toMatchObject({
      enabled: false,
      disabledByPolicy: true,
    });
    expect(writingSkills.find((s) => s.name === "hard-off")?.standbyByPolicy).toBeUndefined();
    expect(writingSkills.find((s) => s.name === "code-skill")).toMatchObject({
      enabled: false,
      disabledByPolicy: true,
      standbyByPolicy: true,
    });
    expect(writingSkills.find((s) => s.name === "research-skill")).toMatchObject({
      enabled: false,
      disabledByPolicy: true,
      standbyByPolicy: true,
    });

    // Code project: research-skill explicitly disabled (not standby); writer-skill inherits standby.
    const codeSkills = filtered.workspaceSnapshots?.[1]?.skills ?? [];
    expect(codeSkills.find((s) => s.name === "research-skill")).toMatchObject({
      enabled: false,
      disabledByPolicy: true,
    });
    expect(codeSkills.find((s) => s.name === "research-skill")?.standbyByPolicy).toBeUndefined();
    expect(codeSkills.find((s) => s.name === "writer-skill")).toMatchObject({
      enabled: false,
      disabledByPolicy: true,
      standbyByPolicy: true,
    });
  });
});
