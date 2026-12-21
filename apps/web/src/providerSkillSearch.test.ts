import { describe, expect, it } from "vite-plus/test";

import {
  IsoDateTime,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderSkill,
} from "@t3tools/contracts";
import {
  getProviderSkillsForSlashMenu,
  resolveProviderSkillsForCwd,
} from "@t3tools/client-runtime/providerSkills";

import { searchProviderSkills } from "./providerSkillSearch";

function makeSkill(input: Partial<ServerProviderSkill> & Pick<ServerProviderSkill, "name">) {
  return {
    path: `/tmp/${input.name}/SKILL.md`,
    enabled: true,
    ...input,
  } satisfies ServerProviderSkill;
}

describe("searchProviderSkills", () => {
  // regression: #12098 unicode currency symbols must work as skill aliases
  it.each(["$", "€", "£", "¥", "₹", "₩", "₿", "𑿝"])(
    "searches skills with a %s prefix",
    (prefix) => {
      const skill = makeSkill({ name: "review" });
      expect(searchProviderSkills([skill], `${prefix}review`)).toEqual([skill]);
    },
  );

  it("uses fuzzy ranking for abbreviated queries", () => {
    const skills = [
      makeSkill({ name: "gh-fix-ci", displayName: "Gh Fix Ci" }),
      makeSkill({ name: "github", displayName: "Github" }),
      makeSkill({ name: "agent-browser", displayName: "Agent Browser" }),
    ];

    expect(searchProviderSkills(skills, "gfc").map((skill) => skill.name)).toEqual(["gh-fix-ci"]);
  });

  it("returns the first enabled definition for each skill name", () => {
    const skills = [
      makeSkill({ name: "branch-audit", path: "/Users/matt/.codex/skills/branch-audit/SKILL.md" }),
      makeSkill({ name: "browser" }),
      makeSkill({ name: "branch-audit", path: "/Users/matt/.agents/skills/branch-audit/SKILL.md" }),
    ];

    expect(searchProviderSkills(skills, "").map((skill) => skill.path)).toEqual([
      "/Users/matt/.codex/skills/branch-audit/SKILL.md",
      "/tmp/browser/SKILL.md",
    ]);
  });

  it("aligns Web $ and / skill completions with cross-provider disables and thread overrides", () => {
    const projectId = ProjectId.make("proj-web-menu");
    const settings = {
      disabledGlobalSkillNames: [],
      disabledSkillsByProject: { [projectId]: ["report-v2"] },
    };
    const makeProvider = (
      id: string,
      driver: "claudeAgent" | "codex",
      skills: ServerProvider["skills"],
    ): ServerProvider => ({
      instanceId: ProviderInstanceId.make(id),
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
      workspaceSnapshots: [],
    });
    const claude = makeProvider("claudeAgent", "claudeAgent", [
      makeSkill({ name: "report", path: "/home/user/.claude/skills/report/SKILL.md" }),
    ]);
    const codex = makeProvider("codex", "codex", [
      makeSkill({
        name: "report",
        path: "/home/user/.codex/skills/report-v2/SKILL.md",
        enabled: false,
        disabledByPolicy: true,
      }),
      makeSkill({ name: "deploy", path: "/home/user/.codex/skills/report/SKILL.md" }),
      makeSkill({
        name: "native-off",
        path: "/home/user/.codex/skills/native-off/SKILL.md",
        enabled: false,
      }),
      makeSkill({
        name: "agent-only",
        path: "/home/user/.codex/skills/agent-only/SKILL.md",
        userInvocable: false,
      }),
    ]);

    const providers = [claude, codex];
    const claudeNoOverride = resolveProviderSkillsForCwd(claude, "/work/eng", {
      settings,
      projectId,
      providers,
    });
    expect(searchProviderSkills(claudeNoOverride, "$rep")).toEqual([]);
    expect(getProviderSkillsForSlashMenu(claudeNoOverride, true)).toEqual([]);

    const codexMixed = resolveProviderSkillsForCwd(codex, "/work/eng", {
      settings,
      projectId,
      providers,
      toolOverrides: {
        skills: { report: true, deploy: false, "native-off": true, "agent-only": true },
      },
    });
    expect(searchProviderSkills(codexMixed, "$dep")).toEqual([]);
    expect(searchProviderSkills(codexMixed, "$rep").map((s) => s.name)).toEqual(["report"]);
    expect(getProviderSkillsForSlashMenu(codexMixed, true).map((s) => s.name)).toEqual(["report"]);

    const codexReEnable = resolveProviderSkillsForCwd(codex, "/work/eng", {
      settings,
      projectId,
      providers,
      toolOverrides: { skills: { report: true } },
    });
    expect(searchProviderSkills(codexReEnable, "$rep").map((s) => s.name)).toEqual(["report"]);
    expect(getProviderSkillsForSlashMenu(codexReEnable, true).map((s) => s.name)).toEqual([
      "report",
      "deploy",
    ]);

    // Overlap round-trip: natively disabled Claude report (no disabledByPolicy) stays hidden across
    // none -> project disable report -> un-disable report even when thread override sets report=true.
    const nativeOffClaude = makeProvider("claudeAgent", "claudeAgent", [
      makeSkill({
        name: "report",
        path: "/work/eng/.claude/skills/report/SKILL.md",
        enabled: false,
      }),
    ]);
    for (const stepSettings of [
      { disabledGlobalSkillNames: [], disabledSkillsByProject: {} },
      { disabledGlobalSkillNames: [], disabledSkillsByProject: { [projectId]: ["report"] } },
      { disabledGlobalSkillNames: [], disabledSkillsByProject: {} },
    ]) {
      const resolved = resolveProviderSkillsForCwd(nativeOffClaude, "/work/eng", {
        settings: stepSettings,
        projectId,
        providers: [nativeOffClaude],
        toolOverrides: { skills: { report: true } },
      });
      expect(searchProviderSkills(resolved, "$rep")).toEqual([]);
      expect(getProviderSkillsForSlashMenu(resolved, true)).toEqual([]);
    }
  });
});
