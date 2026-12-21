import {
  AgentRuleError,
  ProjectId,
  type GlobalAgentRuleSummary,
  type ProjectAgentRuleGroup,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  computeGlobalRuleConsistency,
  defaultSyncTargetsForSource,
  exceedsAgentRuleMaxBytes,
  filterProjectRuleGroups,
  formatGlobalAgentRuleTargetLabel,
  formatGlobalCoordinateLabel,
  formatRuleSize,
  parseAgentRuleError,
  resolveInitialAgentRuleTarget,
} from "./agentRulesLogic";

const makeGlobal = (
  overrides: Partial<GlobalAgentRuleSummary> & Pick<GlobalAgentRuleSummary, "provider" | "file">,
): GlobalAgentRuleSummary => ({
  displayPath: `~/.${overrides.provider}/${overrides.file}`,
  exists: true,
  sizeBytes: 120,
  lineCount: 6,
  updatedAt: "2026-12-01T10:00:00.000Z",
  contentHash: "hash-a",
  ...overrides,
});

describe("agentRulesLogic", () => {
  it("computes consistency across Codex, Antigravity, and Claude Code global rules", () => {
    const globalRules: GlobalAgentRuleSummary[] = [
      makeGlobal({ provider: "codex", file: "AGENTS.md", contentHash: "hash-same" }),
      makeGlobal({ provider: "antigravity", file: "AGENTS.md", contentHash: "hash-same" }),
      makeGlobal({ provider: "claudeAgent", file: "CLAUDE.md", contentHash: "hash-diff" }),
    ];

    const result = computeGlobalRuleConsistency(globalRules, [
      { provider: "codex", file: "AGENTS.md" },
      { provider: "antigravity", file: "AGENTS.md" },
      { provider: "claudeAgent", file: "CLAUDE.md" },
    ]);

    expect(result.referenceKey).toBe("codex/AGENTS.md");
    expect(result.statusByKey.get("codex/AGENTS.md")).toBe("synced");
    expect(result.statusByKey.get("antigravity/AGENTS.md")).toBe("synced");
    expect(result.statusByKey.get("claudeAgent/CLAUDE.md")).toBe("differs");
  });

  it("marks single existing global rule as configured and missing rules as missing", () => {
    const globalRules: GlobalAgentRuleSummary[] = [
      makeGlobal({ provider: "codex", file: "AGENTS.md", exists: false, contentHash: null }),
      makeGlobal({ provider: "antigravity", file: "AGENTS.md", contentHash: "hash-only" }),
      makeGlobal({ provider: "claudeAgent", file: "CLAUDE.md", exists: false, contentHash: null }),
    ];

    const result = computeGlobalRuleConsistency(globalRules, [
      { provider: "codex", file: "AGENTS.md" },
      { provider: "antigravity", file: "AGENTS.md" },
      { provider: "claudeAgent", file: "CLAUDE.md" },
    ]);

    expect(result.statusByKey.get("codex/AGENTS.md")).toBe("missing");
    expect(result.statusByKey.get("antigravity/AGENTS.md")).toBe("configured");
    expect(result.statusByKey.get("claudeAgent/CLAUDE.md")).toBe("missing");
  });

  it("filters projects by title or workspace path and resolves requested project targets", () => {
    const projA = ProjectId.make("proj-a");
    const projB = ProjectId.make("proj-b");
    const groups: ProjectAgentRuleGroup[] = [
      {
        projectId: projA,
        projectTitle: "T3 Code",
        workspaceRoot: "/work/t3code",
        archived: false,
        files: [],
      },
      {
        projectId: projB,
        projectTitle: "Mobile App",
        workspaceRoot: "/repos/ios-client",
        archived: false,
        files: [],
      },
    ];

    expect(filterProjectRuleGroups(groups, "ios").map((group) => group.projectId)).toEqual([projB]);
    expect(filterProjectRuleGroups(groups, "t3").map((group) => group.projectId)).toEqual([projA]);
    expect(
      resolveInitialAgentRuleTarget({
        globalRules: [],
        projectRules: groups,
        requestedProjectId: projB,
        requestedFile: "CLAUDE.md",
      }),
    ).toEqual({
      scope: "project",
      projectId: projB,
      file: "CLAUDE.md",
    });
  });

  it("parses AgentRuleError instances and plain serialized error payloads", () => {
    const tagged = new AgentRuleError({
      code: "sync-overwrite-blocked",
      conflictingTargets: ["claudeAgent/CLAUDE.md"],
    });
    expect(parseAgentRuleError(tagged)).toMatchObject({
      code: "sync-overwrite-blocked",
      conflictingTargets: ["claudeAgent/CLAUDE.md"],
    });

    expect(
      parseAgentRuleError({
        cause: {
          _tag: "AgentRuleError",
          code: "conflict",
          targetLabel: "codex/AGENTS.md",
        },
      }),
    ).toMatchObject({
      code: "conflict",
      targetLabel: "codex/AGENTS.md",
    });

    const partialSyncError = new AgentRuleError({
      code: "io-failed",
      targetLabel: "claudeAgent/CLAUDE.md",
      syncedTargets: [{ scope: "global", provider: "antigravity", file: "AGENTS.md" }],
      failedTargets: [{ scope: "global", provider: "claudeAgent", file: "CLAUDE.md" }],
    });
    expect(parseAgentRuleError(partialSyncError)).toMatchObject({
      code: "io-failed",
      targetLabel: "claudeAgent/CLAUDE.md",
      syncedTargets: [{ scope: "global", provider: "antigravity", file: "AGENTS.md" }],
      failedTargets: [{ scope: "global", provider: "claudeAgent", file: "CLAUDE.md" }],
    });

    expect(
      parseAgentRuleError({
        cause: {
          _tag: "AgentRuleError",
          code: "io-failed",
          syncedTargets: [
            { scope: "global", provider: "antigravity", file: "AGENTS.md" },
            { scope: "global", provider: "unknown", file: "AGENTS.md" },
          ],
          failedTargets: [{ scope: "global", provider: "claudeAgent", file: "CLAUDE.md" }],
        },
      }),
    ).toMatchObject({
      code: "io-failed",
      syncedTargets: [{ scope: "global", provider: "antigravity", file: "AGENTS.md" }],
      failedTargets: [{ scope: "global", provider: "claudeAgent", file: "CLAUDE.md" }],
    });

    expect(formatGlobalCoordinateLabel("claudeAgent/CLAUDE.md")).toBe("Claude Code · CLAUDE.md");
    expect(formatGlobalAgentRuleTargetLabel({ provider: "antigravity", file: "AGENTS.md" })).toBe(
      "Antigravity (AGENTS.md)",
    );
    expect(formatGlobalAgentRuleTargetLabel({ provider: "claudeAgent", file: "CLAUDE.md" })).toBe(
      "Claude Code (CLAUDE.md)",
    );
    expect(formatRuleSize(512)).toBe("512 B");
    expect(formatRuleSize(2048)).toBe("2.0 KB");
    expect(exceedsAgentRuleMaxBytes("short")).toBe(false);
    expect(defaultSyncTargetsForSource({ provider: "codex", file: "AGENTS.md" })).toEqual([
      { provider: "antigravity", file: "AGENTS.md" },
      { provider: "claudeAgent", file: "CLAUDE.md" },
    ]);
  });
});
