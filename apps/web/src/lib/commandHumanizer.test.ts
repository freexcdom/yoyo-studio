import { describe, expect, it } from "vite-plus/test";
import {
  formatStepDurationMs,
  humanizeToolActivities,
  humanizeToolActivity,
  summarizeHumanizedSteps,
  type HumanizableToolActivity,
} from "./commandHumanizer";

function makeEntry(overrides: Partial<HumanizableToolActivity> = {}): HumanizableToolActivity {
  return {
    id: "work-1",
    createdAt: "2026-11-28T10:00:00.000Z",
    label: "Ran command",
    tone: "tool",
    toolLifecycleStatus: "completed",
    itemType: "command_execution",
    ...overrides,
  };
}

describe("commandHumanizer", () => {
  it("translates common developer CLI commands into plain-language step cards", () => {
    const cases = [
      {
        command: String.raw`.\node_modules\.bin\vp.cmd test run apps/web/src/lib/replyStyle.test.ts`,
        category: "test",
        iconKey: "flask",
        title: "Run tests",
      },
      {
        command: 'bash -lc "cd apps/web && vp run typecheck"',
        category: "typecheck",
        iconKey: "shield-check",
        title: "Check types",
      },
      {
        command: "vp fmt --write",
        category: "format",
        iconKey: "align-left",
        title: "Format code",
      },
      {
        command: "vp lint && vp run knip:check",
        category: "lint",
        iconKey: "list-checks",
        title: "Lint code",
      },
      {
        command: "pnpm run build:desktop",
        category: "build",
        iconKey: "package",
        title: "Build project",
      },
      {
        command: "pnpm install",
        category: "install",
        iconKey: "download",
        title: "Install dependencies",
      },
      {
        command: "git status -s && git diff --stat",
        category: "git-read",
        iconKey: "git-branch",
        title: "Check Git status",
      },
      {
        command: 'git add -A && git commit -m "feat: wave 9"',
        category: "git-write",
        iconKey: "git-commit",
        title: "Update Git changes",
      },
      {
        command: 'rg "buildRoomPromptForMember" apps/web/src',
        category: "search-code",
        iconKey: "search",
        title: "Search codebase",
      },
    ] as const;

    for (const testCase of cases) {
      const step = humanizeToolActivity(makeEntry({ command: testCase.command }));
      expect(step.category).toBe(testCase.category);
      expect(step.iconKey).toBe(testCase.iconKey);
      expect(step.title).toBe(testCase.title);
      expect(step.rawCommand).toBe(testCase.command);
      expect(step.hasRawDetails).toBe(true);
    }
  });

  it("tracks running/failed status, duration, changed files, and reasoning coordination", () => {
    const runningTest = humanizeToolActivity(
      makeEntry({
        id: "run-1",
        command: "vp test run foo.test.ts",
        toolLifecycleStatus: "inProgress",
        createdAt: "2026-11-28T10:00:00.000Z",
      }),
      { nowMs: Date.parse("2026-11-28T10:00:04.200Z") },
    );
    expect(runningTest.status).toBe("running");
    expect(runningTest.title).toBe("Running tests");
    expect(runningTest.durationMs).toBe(4_200);
    expect(runningTest.formattedDuration).toBe("4.2s");

    const fileEdit = humanizeToolActivity(
      makeEntry({
        id: "edit-1",
        itemType: "file_change",
        changedFiles: ["/repo/apps/web/src/a.ts", "/repo/apps/web/src/b.ts"],
        completedAt: "2026-11-28T10:00:02.000Z",
      }),
      { workspaceRoot: "/repo" },
    );
    expect(fileEdit.category).toBe("edit-file");
    expect(fileEdit.outputCount).toBe(2);
    expect(fileEdit.outputSummary).toBe("2 files changed");
    expect(fileEdit.subtitle).toBe("repo/apps/web/src/a.ts +1");
    expect(fileEdit.formattedDuration).toBe("2.0s");

    const reasoning = humanizeToolActivity(
      makeEntry({
        id: "think-1",
        itemType: "reasoning",
        tone: "thinking",
        detail: "Analyzing architecture...",
      }),
    );
    expect(reasoning.isReasoning).toBe(true);
    expect(reasoning.category).toBe("thinking");

    const failed = humanizeToolActivity(
      makeEntry({
        id: "fail-1",
        command: "vp run typecheck",
        toolLifecycleStatus: "failed",
        detail: "TS2322 error",
      }),
    );
    expect(failed.status).toBe("failed");

    const steps = humanizeToolActivities(
      [runningTest, fileEdit, reasoning, failed].map((step) =>
        makeEntry({
          id: step.id,
          ...(step.rawCommand ? { command: step.rawCommand } : {}),
          itemType: step.isReasoning
            ? "reasoning"
            : step.category === "edit-file"
              ? "file_change"
              : "command_execution",
          tone: step.isReasoning ? "thinking" : "tool",
          toolLifecycleStatus:
            step.status === "running"
              ? "inProgress"
              : step.status === "failed"
                ? "failed"
                : "completed",
          ...(step.category === "edit-file" ? { changedFiles: ["a.ts", "b.ts"] } : {}),
          durationMs: step.durationMs,
        }),
      ),
    );
    const rollup = summarizeHumanizedSteps(steps);
    expect(rollup.total).toBe(3); // excludes reasoning from step count
    expect(rollup.runningCount).toBe(1);
    expect(rollup.failedCount).toBe(1);
    expect(rollup.totalOutputCount).toBe(2);
    expect(rollup.activeStepTitle).toBe("Running tests");
  });

  it("formats durations cleanly across millisecond, second, minute, and hour scales", () => {
    expect(formatStepDurationMs(null)).toBeNull();
    expect(formatStepDurationMs(40)).toBe("<0.1s");
    expect(formatStepDurationMs(450)).toBe("0.5s");
    expect(formatStepDurationMs(12_400)).toBe("12s");
    expect(formatStepDurationMs(84_000)).toBe("1m 24s");
    expect(formatStepDurationMs(3_660_000)).toBe("1h 1m");
  });
});
