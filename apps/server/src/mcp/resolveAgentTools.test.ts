import {
  DEFAULT_SERVER_SETTINGS,
  IsoDateTime,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import { withThreadToolOverride } from "@t3tools/shared/agentTools";
import { describe, expect, it } from "vite-plus/test";

import { listAgentTools, resolveAgentTools } from "./resolveAgentTools.ts";
import { applySkillDisablePolicyToProviderSnapshot } from "../skills/skillDisableFilter.ts";

const projectId = ProjectId.make("project-a");
const claude = ProviderInstanceId.make("claudeAgent");
const codex = ProviderInstanceId.make("codex");

const skill = (name: string, enabled = true) => ({ name, path: `/skills/${name}`, enabled });
const provider = (
  instanceId: ProviderInstanceId,
  skills: ReturnType<typeof skill>[],
): ServerProvider => ({ instanceId, skills }) as unknown as ServerProvider;

const settings = {
  ...DEFAULT_SERVER_SETTINGS,
  mcpServers: {
    github: {
      enabled: false,
      transport: { type: "http", url: "https://api.example.com/mcp", headers: [] },
    },
    docs: {
      enabled: true,
      transport: { type: "stdio", command: "node", args: ["docs.mjs"], env: [] },
    },
  },
  disabledSkills: ["grill-me"],
  projectSettingsOverrides: {
    [projectId]: {
      mcpServers: {
        tracker: {
          enabled: true,
          transport: { type: "stdio", command: "tracker-mcp", args: [], env: [] },
        },
      },
    },
  },
} satisfies ServerSettings;

describe("listAgentTools", () => {
  it("shows the thread's switches next to what settings give", () => {
    const overrides = { mcpServers: { github: true, docs: false }, skills: { "grill-me": true } };
    const listed = listAgentTools({
      settings,
      projectId,
      overrides,
      providers: [
        provider(claude, [skill("grill-me"), skill("Review"), skill("off-in-provider", false)]),
        provider(codex, [skill("review")]),
      ],
    });

    expect(listed.mcpServers).toEqual([
      {
        name: "docs",
        summary: "node docs.mjs",
        definedBy: "settings",
        settingsEnabled: true,
        enabled: false,
      },
      {
        name: "github",
        summary: "https://api.example.com/mcp",
        definedBy: "settings",
        settingsEnabled: false,
        enabled: true,
      },
      {
        name: "tracker",
        summary: "tracker-mcp",
        definedBy: "project",
        settingsEnabled: true,
        enabled: true,
      },
    ]);
    // Skills are one row per name across providers; one a provider turned off is not offered.
    expect(listed.skills).toEqual([
      { name: "grill-me", providers: [claude], settingsEnabled: false, enabled: true },
      { name: "Review", providers: [claude, codex], settingsEnabled: true, enabled: true },
    ]);
    // Sessions get the same answer the list shows.
    expect(
      resolveAgentTools(settings, projectId, overrides).servers.map((server) => server.name),
    ).toEqual(["github", "tracker"]);
  });

  it("lists a provider's skills for the thread's folder when it scanned one, as the composer does", () => {
    const claudeInFolder = {
      ...provider(claude, [skill("machine-only")]),
      workspaceSnapshots: [{ cwd: "/work", skills: [skill("lint")] }],
    } as unknown as ServerProvider;
    const listed = (cwd: string | undefined) =>
      listAgentTools({
        settings,
        projectId: null,
        overrides: undefined,
        providers: [claudeInFolder],
        cwd,
      }).skills.map((row) => row.name);
    expect(listed("/work")).toEqual(["lint"]);
    expect(listed("/elsewhere")).toEqual(["machine-only"]);
  });

  it("independently redacts stored HTTP MCP URL credentials in tools.list summaries while preserving env refs", () => {
    const withUrls = {
      ...DEFAULT_SERVER_SETTINGS,
      mcpServers: {
        "hand-edited": {
          enabled: true,
          transport: {
            type: "http",
            url: "https://user:pass@api.example.com/mcp?api_key=sk-stored&region=us",
            headers: [],
          },
        },
        "env-ref": {
          enabled: true,
          transport: {
            type: "http",
            url: "https://api.example.com/mcp?api_key=${MY_API_KEY}&region=us",
            headers: [],
          },
        },
      },
    } satisfies ServerSettings;

    const listed = listAgentTools({
      settings: withUrls,
      projectId: null,
      overrides: undefined,
      providers: [],
    });

    expect(listed.mcpServers).toEqual([
      {
        name: "env-ref",
        summary: "https://api.example.com/mcp?api_key=${MY_API_KEY}&region=us",
        definedBy: "settings",
        settingsEnabled: true,
        enabled: true,
      },
      {
        name: "hand-edited",
        summary: "https://api.example.com/mcp?api_key=[REDACTED]&region=us",
        definedBy: "settings",
        settingsEnabled: true,
        enabled: true,
      },
    ]);
  });

  it("merges global and per-project Skills Panel disables into resolveAgentTools fingerprints and listAgentTools", () => {
    const engProject = ProjectId.make("proj-eng");
    const writingProject = ProjectId.make("proj-writing");
    const baseSettings = DEFAULT_SERVER_SETTINGS;
    const withPolicy: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      disabledGlobalSkillNames: ["demo-article-writer"],
      disabledSkillsByProject: {
        [engProject]: ["demo-blog-writer"],
      },
    };

    const baseline = resolveAgentTools(baseSettings, engProject);
    const engResolved = resolveAgentTools(withPolicy, engProject);
    const writingResolved = resolveAgentTools(withPolicy, writingProject);

    expect(engResolved.disabledSkills).toEqual(["demo-article-writer", "demo-blog-writer"]);
    expect(engResolved.fingerprint).not.toBe(baseline.fingerprint);
    expect(writingResolved.disabledSkills).toEqual(["demo-article-writer"]);
    expect(writingResolved.fingerprint).not.toBe(engResolved.fingerprint);

    const providerWithSkills: ServerProvider = {
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: IsoDateTime.make("2026-12-01T00:00:00.000Z"),
      models: [],
      slashCommands: [],
      skills: [
        {
          name: "demo-blog-writer",
          path: "/skills/demo-blog-writer/SKILL.md",
          enabled: true,
        },
        { name: "test-t3-app", path: "/skills/test-t3-app/SKILL.md", enabled: true },
      ],
    };

    const engListed = listAgentTools({
      settings: withPolicy,
      projectId: engProject,
      overrides: undefined,
      providers: [providerWithSkills],
    });
    expect(
      engListed.skills.map((s) => ({
        name: s.name,
        settingsEnabled: s.settingsEnabled,
        enabled: s.enabled,
      })),
    ).toEqual([
      { name: "demo-blog-writer", settingsEnabled: false, enabled: false },
      { name: "test-t3-app", settingsEnabled: true, enabled: true },
    ]);

    const writingListed = listAgentTools({
      settings: withPolicy,
      projectId: writingProject,
      overrides: undefined,
      providers: [providerWithSkills],
    });
    expect(writingListed.skills.find((s) => s.name === "demo-blog-writer")?.enabled).toBe(true);
  });

  it("expands folder-slug disables to native provider skill names and retains T3-policy-disabled skills in listAgentTools", () => {
    const engProject = ProjectId.make("project-eng-alias");
    const policySettings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      disabledSkillsByProject: {
        [engProject]: ["report-v2"],
      },
    };
    const filteredProvider: ServerProvider = {
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-12-01T00:00:00.000Z" as IsoDateTime,
      models: [],
      slashCommands: [],
      // ProviderRegistry already marked the T3-policy-disabled skill as enabled: false,
      // alongside a provider-native disabled skill that is not in T3 policy.
      skills: [
        {
          name: "report",
          path: "/home/user/.codex/skills/report-v2/SKILL.md",
          enabled: false,
          disabledByPolicy: true,
        },
        {
          name: "native-disabled",
          path: "/home/user/.codex/skills/native-disabled/SKILL.md",
          enabled: false,
        },
        {
          name: "deploy",
          path: "/home/user/.codex/skills/deploy/SKILL.md",
          enabled: true,
        },
      ],
    };

    const resolved = resolveAgentTools(policySettings, engProject, undefined, {
      providers: [filteredProvider],
    });
    expect(resolved.disabledSkills).toEqual(["report", "report-v2"]);
    expect(resolved.fingerprint).not.toBe(
      resolveAgentTools(DEFAULT_SERVER_SETTINGS, engProject, undefined, {
        providers: [filteredProvider],
      }).fingerprint,
    );

    // listAgentTools must still surface the T3-policy-disabled skill as disabled so users can inspect
    // or override it, while continuing to omit provider-native disabled skills.
    const listed = listAgentTools({
      settings: policySettings,
      projectId: engProject,
      overrides: undefined,
      providers: [filteredProvider],
    });
    expect(
      listed.skills.map((s) => ({
        name: s.name,
        settingsEnabled: s.settingsEnabled,
        enabled: s.enabled,
      })),
    ).toEqual([
      { name: "deploy", settingsEnabled: true, enabled: true },
      { name: "report", settingsEnabled: false, enabled: false },
    ]);
  });

  it("clears both native name and folder-slug aliases when a thread explicitly re-enables a skill across global, project, and slug-only disables", () => {
    const engProject = ProjectId.make("project-eng-reenable");
    const provider: ServerProvider = {
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-12-01T00:00:00.000Z" as IsoDateTime,
      models: [],
      slashCommands: [],
      skills: [
        {
          name: "report",
          path: "/home/user/.codex/skills/report-v2/SKILL.md",
          enabled: false,
          disabledByPolicy: true,
        },
        {
          name: "keep-off",
          path: "/home/user/.codex/skills/keep-off/SKILL.md",
          enabled: false,
          disabledByPolicy: true,
        },
      ],
    };

    const scenarios: ReadonlyArray<{ readonly label: string; readonly settings: ServerSettings }> =
      [
        {
          label: "global disable (slug + name)",
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            disabledGlobalSkillNames: ["report-v2", "report", "keep-off"],
          },
        },
        {
          label: "project disable (slug + name)",
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            disabledSkillsByProject: { [engProject]: ["report-v2", "report", "keep-off"] },
          },
        },
        {
          label: "slug-only project disable",
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            disabledSkillsByProject: { [engProject]: ["report-v2", "keep-off"] },
          },
        },
      ];

    const reEnableOverrides = withThreadToolOverride(undefined, "skills", "report", true, false);
    for (const scenario of scenarios) {
      const resolved = resolveAgentTools(scenario.settings, engProject, reEnableOverrides, {
        providers: [provider],
      });
      expect(resolved.disabledSkills, scenario.label).toEqual(["keep-off"]);

      const listed = listAgentTools({
        settings: scenario.settings,
        projectId: engProject,
        overrides: reEnableOverrides,
        providers: [provider],
      });
      expect(
        listed.skills.map((s) => ({
          name: s.name,
          settingsEnabled: s.settingsEnabled,
          enabled: s.enabled,
        })),
        scenario.label,
      ).toEqual([
        { name: "keep-off", settingsEnabled: false, enabled: false },
        { name: "report", settingsEnabled: false, enabled: true },
      ]);
    }
  });

  it("does not cascade folder-slug disables onto unrelated skills in forward or reverse order", () => {
    const engProject = ProjectId.make("project-eng-no-cascade");
    const settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      disabledSkillsByProject: {
        [engProject]: ["report-v2"],
      },
    };
    const chainSkills: ServerProvider["skills"] = [
      { name: "report", path: "/home/user/.codex/skills/report-v2/SKILL.md", enabled: true },
      { name: "deploy", path: "/home/user/.codex/skills/report/SKILL.md", enabled: true },
      { name: "docs", path: "/home/user/.codex/skills/deploy/SKILL.md", enabled: true },
    ];

    for (const orderedSkills of [chainSkills, [...chainSkills].reverse()]) {
      const provider: ServerProvider = {
        instanceId: ProviderInstanceId.make("codex"),
        driver: ProviderDriverKind.make("codex"),
        enabled: true,
        installed: true,
        version: "1.0.0",
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "2026-12-01T00:00:00.000Z" as IsoDateTime,
        models: [],
        slashCommands: [],
        skills: orderedSkills,
      };

      const resolved = resolveAgentTools(settings, engProject, undefined, {
        providers: [provider],
      });
      expect(resolved.disabledSkills).toEqual(["report", "report-v2"]);

      const listed = listAgentTools({
        settings,
        projectId: engProject,
        overrides: undefined,
        providers: [provider],
      });
      expect(
        listed.skills.map((s) => ({
          name: s.name,
          settingsEnabled: s.settingsEnabled,
          enabled: s.enabled,
        })),
      ).toEqual([
        { name: "deploy", settingsEnabled: true, enabled: true },
        { name: "docs", settingsEnabled: true, enabled: true },
        { name: "report", settingsEnabled: false, enabled: false },
      ]);
    }
  });

  it("prioritizes explicit native-name thread overrides over another skill's colliding folder slug", () => {
    const engProject = ProjectId.make("project-eng-override-precedence");
    const policySettings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      disabledSkillsByProject: {
        [engProject]: ["report-v2"],
      },
    };
    const collidingProvider: ServerProvider = {
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-12-01T00:00:00.000Z" as IsoDateTime,
      models: [],
      slashCommands: [],
      skills: [
        {
          name: "report",
          path: "/home/user/.codex/skills/report-v2/SKILL.md",
          enabled: false,
          disabledByPolicy: true,
        },
        { name: "deploy", path: "/home/user/.codex/skills/report/SKILL.md", enabled: true },
      ],
    };
    const overrides = { skills: { report: true, deploy: false } };

    const listed = listAgentTools({
      settings: policySettings,
      projectId: engProject,
      overrides,
      providers: [collidingProvider],
    });
    expect(
      listed.skills.map((s) => ({
        name: s.name,
        settingsEnabled: s.settingsEnabled,
        enabled: s.enabled,
      })),
    ).toEqual([
      { name: "deploy", settingsEnabled: true, enabled: false },
      { name: "report", settingsEnabled: false, enabled: true },
    ]);

    const resolved = resolveAgentTools(policySettings, engProject, overrides, {
      providers: [collidingProvider],
    });
    expect(resolved.disabledSkills).toEqual(["deploy"]);

    const nonCollidingProvider: ServerProvider = {
      ...collidingProvider,
      skills: [
        {
          name: "report",
          path: "/home/user/.codex/skills/report-v2/SKILL.md",
          enabled: false,
          disabledByPolicy: true,
        },
        { name: "deploy", path: "/home/user/.codex/skills/deployment/SKILL.md", enabled: true },
      ],
    };
    expect(
      resolveAgentTools(policySettings, engProject, overrides, {
        providers: [nonCollidingProvider],
      }).disabledSkills,
    ).toEqual(["deploy", "deployment"]);
  });

  it("aggregates paths for same-named skills across providers independent of provider ordering", () => {
    const engProject = ProjectId.make("project-eng-provider-order");
    const policySettings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      disabledSkillsByProject: {
        [engProject]: ["report-v2"],
      },
    };
    const claudeProvider: ServerProvider = {
      instanceId: claude,
      driver: ProviderDriverKind.make("claudeAgent"),
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-12-01T00:00:00.000Z" as IsoDateTime,
      models: [],
      slashCommands: [],
      skills: [{ name: "report", path: "/home/user/.claude/skills/local/SKILL.md", enabled: true }],
    };
    const codexProvider: ServerProvider = {
      instanceId: codex,
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-12-01T00:00:00.000Z" as IsoDateTime,
      models: [],
      slashCommands: [],
      skills: [
        {
          name: "report",
          path: "/home/user/.codex/skills/report-v2/SKILL.md",
          enabled: false,
          disabledByPolicy: true,
        },
      ],
    };

    for (const providers of [
      [claudeProvider, codexProvider],
      [codexProvider, claudeProvider],
    ]) {
      const listed = listAgentTools({
        settings: policySettings,
        projectId: engProject,
        overrides: undefined,
        providers,
      });
      expect(
        listed.skills.map((s) => ({
          name: s.name,
          settingsEnabled: s.settingsEnabled,
          enabled: s.enabled,
        })),
      ).toEqual([{ name: "report", settingsEnabled: false, enabled: false }]);

      const resolved = resolveAgentTools(policySettings, engProject, undefined, { providers });
      expect(resolved.disabledSkills).toEqual(["report", "report-v2"]);
    }
  });

  it("keeps provider-native disabled skills hidden across T3 project disable round-trips even when thread overrides set report=true", () => {
    const engProject = ProjectId.make("project-eng-native-overlap");
    const projects = [{ projectId: engProject, workspaceRoot: "/work/eng" }];
    const threadOverrides = { skills: { report: true } };

    const makeClaudeRaw = (nativeEnabled: boolean): ServerProvider => ({
      instanceId: claude,
      driver: ProviderDriverKind.make("claudeAgent"),
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-12-01T00:00:00.000Z" as IsoDateTime,
      models: [],
      slashCommands: [],
      skills: [
        {
          name: "report",
          path: "/work/eng/.claude/skills/report/SKILL.md",
          enabled: nativeEnabled,
        },
      ],
      workspaceSnapshots: [
        {
          cwd: "/work/eng",
          checkedAt: "2026-12-01T00:00:00.000Z" as IsoDateTime,
          slashCommands: [],
          skills: [
            {
              name: "report",
              path: "/work/eng/.claude/skills/report/SKILL.md",
              enabled: nativeEnabled,
            },
          ],
        },
      ],
    });

    const roundTripSettings: ReadonlyArray<ServerSettings> = [
      DEFAULT_SERVER_SETTINGS,
      { ...DEFAULT_SERVER_SETTINGS, disabledSkillsByProject: { [engProject]: ["report"] } },
      DEFAULT_SERVER_SETTINGS,
    ];

    // Native-disabled skill must stay hidden across all 3 steps (off -> project-disabled -> restored).
    const nativeOffRaw = makeClaudeRaw(false);
    for (const stepSettings of roundTripSettings) {
      const filtered = applySkillDisablePolicyToProviderSnapshot({
        provider: nativeOffRaw,
        settings: stepSettings,
        projects,
      });
      const listed = listAgentTools({
        settings: stepSettings,
        projectId: engProject,
        overrides: threadOverrides,
        providers: [filtered],
        cwd: "/work/eng",
      });
      expect(listed.skills).toEqual([]);
    }

    // Control: natively enabled skill turned off only by T3 project policy CAN be re-enabled by thread override.
    const nativeOnRaw = makeClaudeRaw(true);
    const step2Settings = roundTripSettings[1]!;
    const filteredControl = applySkillDisablePolicyToProviderSnapshot({
      provider: nativeOnRaw,
      settings: step2Settings,
      projects,
    });
    expect(
      listAgentTools({
        settings: step2Settings,
        projectId: engProject,
        overrides: threadOverrides,
        providers: [filteredControl],
        cwd: "/work/eng",
      }).skills.map((s) => ({
        name: s.name,
        settingsEnabled: s.settingsEnabled,
        enabled: s.enabled,
      })),
    ).toEqual([{ name: "report", settingsEnabled: false, enabled: true }]);
  });
});
