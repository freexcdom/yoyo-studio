import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import {
  classifyCompletedReviewPriority,
  extractCompletedSummaryPreview,
  extractLatestCompletedAssistantText,
  groupProjectTasks,
  nextVisitedTimestampForCompletion,
  projectTitlesByKey,
  sortCompletedTasksByPriority,
  summarizeCheckpointChangedFiles,
  taskProjectKey,
} from "./SidebarAttentionSection.logic";

const local = EnvironmentId.make("local");
const remote = EnvironmentId.make("remote");
const sharedProjectId = ProjectId.make("shared");
const completedOnlyProjectId = ProjectId.make("completed-only");
const timestamp = "2026-11-24T00:00:00.000Z";

function item(environmentId: EnvironmentId, id: string, projectId = sharedProjectId) {
  const threadRef = scopeThreadRef(environmentId, ThreadId.make(id));
  return { key: scopedThreadKey(threadRef), threadRef, projectId, title: id };
}

it("preserves running and completed order within project groups scoped to their environments", () => {
  const localRunning = { ...item(local, "run-local"), startedAt: timestamp };
  const remoteRunning = { ...item(remote, "run-remote"), startedAt: timestamp };
  const localRunningOlder = { ...item(local, "run-older"), startedAt: null };
  const remoteDone = { ...item(remote, "done-remote"), completedAt: timestamp, failed: false };
  const localDone = { ...item(local, "done-local"), completedAt: timestamp, failed: false };
  const localFailed = { ...item(local, "failed-local"), completedAt: timestamp, failed: true };
  const completedOnly = {
    ...item(local, "done-only", completedOnlyProjectId),
    completedAt: timestamp,
    failed: false,
  };
  const titles = projectTitlesByKey([
    { environmentId: local, id: sharedProjectId, title: "Local project" },
    { environmentId: remote, id: sharedProjectId, title: "Remote project" },
  ]);

  const groups = groupProjectTasks({
    runningItems: [localRunning, remoteRunning, localRunningOlder],
    completedUnreadItems: [completedOnly, remoteDone, localDone, localFailed],
  });

  expect(groups).toEqual([
    {
      key: taskProjectKey(localRunning),
      running: [localRunning, localRunningOlder],
      completed: [localDone, localFailed],
    },
    {
      key: taskProjectKey(remoteRunning),
      running: [remoteRunning],
      completed: [remoteDone],
    },
    { key: taskProjectKey(completedOnly), running: [], completed: [completedOnly] },
  ]);
  expect(groups.map(({ key }) => titles.get(key))).toEqual([
    "Local project",
    "Remote project",
    undefined,
  ]);
});

it("extracts the latest assistant reply for the matching run from visible turn items", () => {
  const runA = RunId.make("run-a");
  const runB = RunId.make("run-b");
  const items = [
    { item: { type: "assistant_message", runId: runA, text: "Earlier run reply." } },
    { item: { type: "tool_call", runId: runB, text: "ignored" } },
    { item: { type: "assistant_message", runId: runB, text: "First chunk of run B." } },
    { item: { type: "assistant_message", runId: runB, text: "Final reply for run B?" } },
  ];
  expect(extractLatestCompletedAssistantText(items, runB)).toBe("Final reply for run B?");
  expect(extractLatestCompletedAssistantText(items, runA)).toBe("Earlier run reply.");
  expect(extractLatestCompletedAssistantText(items, RunId.make("run-c"))).toBeNull();
  expect(extractLatestCompletedAssistantText(items, null)).toBe("Final reply for run B?");
});

it("extracts a clean one-line preview from assistant markdown", () => {
  expect(extractCompletedSummaryPreview(null)).toBeNull();
  expect(
    extractCompletedSummaryPreview(
      "```ts\nconst x = 1;\n```\n\n## **Summary**\n- [Done](https://x) all checks",
    ),
  ).toBe("Summary");
  expect(
    extractCompletedSummaryPreview(
      "- Fixed the **sidebar** jump in [Sidebar.tsx](file:///a.ts)",
      40,
    ),
  ).toBe("Fixed the sidebar jump in Sidebar.tsx");
  const longText = "a".repeat(100);
  expect(extractCompletedSummaryPreview(longText, 20)).toBe(`${"a".repeat(19)}…`);
});

it("counts changed files only for the matching run checkpoint", () => {
  const runA = RunId.make("run-a");
  const runB = RunId.make("run-b");
  const checkpoints = [
    {
      runId: runA,
      files: [{ path: "a.ts", kind: "modified", additions: 1, deletions: 0 }],
    },
    {
      runId: runB,
      files: [{ path: "b.ts", kind: "modified", additions: 2, deletions: 1 }],
      filesTotal: { count: 4, additions: 20, deletions: 5 },
    },
  ];
  expect(summarizeCheckpointChangedFiles(checkpoints, runA)).toBe(1);
  expect(summarizeCheckpointChangedFiles(checkpoints, runB)).toBe(4);
  expect(summarizeCheckpointChangedFiles(checkpoints, null)).toBe(0);
});

it("classifies completed tasks into urgent, review, and glance tiers", () => {
  expect(
    classifyCompletedReviewPriority({
      failed: true,
      changedFileCount: 3,
      assistantText: "Build failed",
    }),
  ).toEqual({ tier: "urgent", reason: "failed", changedFileCount: 3 });

  expect(
    classifyCompletedReviewPriority({
      failed: false,
      hasActionableProposedPlan: true,
      changedFileCount: 0,
      assistantText: "Plan ready",
    }),
  ).toEqual({ tier: "review", reason: "plan", changedFileCount: 0 });

  expect(
    classifyCompletedReviewPriority({
      failed: false,
      changedFileCount: 2,
      assistantText: "Updated two files.",
    }),
  ).toEqual({ tier: "review", reason: "changes", changedFileCount: 2 });

  expect(
    classifyCompletedReviewPriority({
      failed: false,
      changedFileCount: 0,
      assistantText: "Should we deploy this tonight？",
    }),
  ).toEqual({ tier: "review", reason: "question", changedFileCount: 0 });

  expect(
    classifyCompletedReviewPriority({
      failed: false,
      changedFileCount: 0,
      assistantText: "详细报告内容".repeat(70),
    }),
  ).toEqual({ tier: "review", reason: "detailed", changedFileCount: 0 });

  expect(
    classifyCompletedReviewPriority({
      failed: false,
      changedFileCount: 0,
      assistantText: "Done.",
    }),
  ).toEqual({ tier: "glance", reason: "quick", changedFileCount: 0 });
});

it("sorts failed and plan completions above quick completions and advances visited timestamp", () => {
  const quick = { ...item(local, "quick"), completedAt: timestamp, failed: false };
  const plan = {
    ...item(local, "plan"),
    completedAt: timestamp,
    failed: false,
    hasActionableProposedPlan: true,
  };
  const failed = { ...item(local, "failed"), completedAt: timestamp, failed: true };
  expect(sortCompletedTasksByPriority([quick, plan, failed]).map((entry) => entry.title)).toEqual([
    "failed",
    "plan",
    "quick",
  ]);
  // Uses the exact server completion boundary so a fast client clock never swallows newer server runs.
  expect(nextVisitedTimestampForCompletion("2026-11-24T00:05:00.000Z")).toBe(
    "2026-11-24T00:05:00.000Z",
  );
});
