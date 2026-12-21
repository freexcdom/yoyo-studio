import {
  EnvironmentId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { SideThreadsOpenContext } from "../../hooks/useSideThreadTrigger";
import { environmentThreadDetails, environmentThreadShells } from "../../state/threads";
import { V2LifecycleRow } from "./V2LifecycleRow";

const ENV_ID = EnvironmentId.make("env-handoff-test");
const PARENT_THREAD_ID = ThreadId.make("thread-parent");
const CHILD_THREAD_ID = ThreadId.make("thread-worktree-child");
const PROJECT_ID = ProjectId.make("project-1");
const NOW = DateTime.makeUnsafe("2026-12-15T09:00:00.000Z");

function makeSubagentItem(
  overrides?: Partial<Extract<OrchestrationV2TurnItem, { readonly type: "subagent" }>>,
): Extract<OrchestrationV2TurnItem, { readonly type: "subagent" }> {
  return {
    id: TurnItemId.make("item-subagent-1"),
    threadId: PARENT_THREAD_ID,
    runId: null,
    nodeId: NodeId.make("node-subagent-1"),
    type: "subagent",
    subagentId: NodeId.make("subagent-1"),
    origin: "app_owned",
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    childThreadId: CHILD_THREAD_ID,
    title: "Refactor checkout pipeline",
    status: "completed",
    result: "Finished pipeline refactor.",
    progress: undefined,
    startedAt: NOW,
    completedAt: NOW,
    updatedAt: NOW,
    ...overrides,
  } as Extract<OrchestrationV2TurnItem, { readonly type: "subagent" }>;
}

function makeChildShell(overrides?: Partial<OrchestrationV2ThreadShell>) {
  const source = {
    branch: "feat/wave-45c-worktree",
    worktreePath: "D:\\work\\yoyo-studio\\.worktrees\\wave-45c",
    pendingRuntimeRequest: null,
    hasActionableProposedPlan: false,
    linkedPullRequest: null,
    branchPullRequest: null,
    lastError: null,
    ...overrides,
  } as OrchestrationV2ThreadShell;
  return {
    environmentId: ENV_ID,
    id: CHILD_THREAD_ID,
    projectId: PROJECT_ID,
    title: "Refactor checkout pipeline",
    source,
  };
}

describe("WorktreeDelegateHandoffCard", () => {
  it("renders worktree branch, PR badge, highlighted pending decisions, collapsible full report, and one-click review CTA", async () => {
    const detailedReport = [
      "## Summary",
      "Migrated checkout retries to an isolated worktree worker with unit and browser coverage.",
      "",
      "## Verification",
      "- typecheck: green",
      "- browser tests: green",
      "",
      "## Decisions Needed",
      "- Confirm whether to enable 15m TTL in production",
      "- Decide if legacy queue fallback should stay for 1 release",
    ].join("\n");

    using _threadSpy = vi
      .spyOn(environmentThreadDetails, "threadAtom")
      .mockReturnValue(Atom.make(null) as never);
    using _shellSpy = vi.spyOn(environmentThreadShells, "threadShellAtom").mockReturnValue(
      Atom.make(
        makeChildShell({
          pendingRuntimeRequest: {
            id: RuntimeRequestId.make("req-cmd-1"),
            kind: "command",
            createdAt: NOW,
          },
          hasActionableProposedPlan: true,
          linkedPullRequest: {
            projectId: PROJECT_ID,
            repository: "yoyo/t3code",
            number: 452 as never,
            url: "https://github.com/yoyo/t3code/pull/452",
          },
        }),
      ) as never,
    );

    const onOpenThread = vi.fn();
    await using screen = await render(
      <V2LifecycleRow
        item={makeSubagentItem({ result: detailedReport })}
        environmentId={ENV_ID}
        runs={[]}
        onOpenThread={onOpenThread}
      />,
    );

    await expect.element(screen.getByTestId("worktree-delegate-handoff-card")).toBeVisible();
    await expect
      .element(screen.getByTestId("worktree-handoff-status"))
      .toHaveTextContent("Needs decision");
    await expect
      .element(screen.getByTestId("worktree-handoff-branch"))
      .toHaveTextContent("feat/wave-45c-worktree");
    await expect.element(screen.getByTestId("worktree-handoff-pr")).toHaveTextContent("PR #452");

    // Highlighted decisions merge live shell decisions + parsed decisions, capped at 3 items.
    const decisionsBox = screen.getByTestId("worktree-handoff-decisions");
    await expect.element(decisionsBox).toBeVisible();
    expect(decisionsBox.element().querySelectorAll("li")).toHaveLength(3);
    expect(decisionsBox.element().textContent).toContain("Command execution approval required");
    expect(decisionsBox.element().textContent).toContain(
      "Proposed execution plan waiting for your review",
    );
    expect(decisionsBox.element().textContent).toContain(
      "Confirm whether to enable 15m TTL in production",
    );

    // Summary is concise and full details start collapsed.
    await expect
      .element(screen.getByTestId("worktree-handoff-summary"))
      .toHaveTextContent(
        "Migrated checkout retries to an isolated worktree worker with unit and browser coverage.",
      );
    expect(screen.getByTestId("worktree-handoff-details").query()).toBeNull();

    // Expanding shows full report; collapsing hides it again.
    const toggleButton = screen.getByTestId("worktree-handoff-toggle-details");
    await expect.element(toggleButton).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(toggleButton);
    await expect.element(toggleButton).toHaveAttribute("aria-expanded", "true");
    const detailsPanel = screen.getByTestId("worktree-handoff-details");
    await expect.element(detailsPanel).toBeVisible();
    expect(detailsPanel.element().textContent).toContain("- typecheck: green");
    await userEvent.click(toggleButton);
    expect(screen.getByTestId("worktree-handoff-details").query()).toBeNull();

    // Clicking "Review & decide" opens the child thread via SideThreadTrigger semantics.
    const openButton = screen.getByTestId("worktree-handoff-open-thread");
    await expect.element(openButton).toHaveTextContent("Review & decide");
    await expect
      .element(openButton)
      .toHaveAttribute("aria-label", "Open Refactor checkout pipeline");
    await userEvent.click(openButton);
    expect(onOpenThread).toHaveBeenCalledWith(CHILD_THREAD_ID, undefined, "primary");
  });

  it("hides open CTA in read-only context while keeping worktree metadata and expandable details browsable", async () => {
    const detailedReport = [
      "## Summary",
      "Prepared migration checklist in an isolated worktree.",
      "",
      "## Notes",
      "- Verified zero schema changes",
      "- Ready for owner review",
    ].join("\n");

    using _threadSpy = vi
      .spyOn(environmentThreadDetails, "threadAtom")
      .mockReturnValue(Atom.make(null) as never);
    using _shellSpy = vi.spyOn(environmentThreadShells, "threadShellAtom").mockReturnValue(
      Atom.make(
        makeChildShell({
          branch: null,
          worktreePath: "D:\\work\\yoyo-studio\\.worktrees\\wt-readonly-check",
        }),
      ) as never,
    );

    await using screen = await render(
      <SideThreadsOpenContext value={false}>
        <V2LifecycleRow
          item={makeSubagentItem({ result: detailedReport })}
          environmentId={ENV_ID}
          runs={[]}
          onOpenThread={vi.fn()}
        />
      </SideThreadsOpenContext>,
    );

    await expect.element(screen.getByTestId("worktree-delegate-handoff-card")).toBeVisible();
    await expect
      .element(screen.getByTestId("worktree-handoff-branch"))
      .toHaveTextContent("wt-readonly-check");
    expect(screen.getByTestId("worktree-handoff-open-thread").query()).toBeNull();

    await userEvent.click(screen.getByTestId("worktree-handoff-toggle-details"));
    const detailsPanel = screen.getByTestId("worktree-handoff-details");
    await expect.element(detailsPanel).toBeVisible();
    expect(detailsPanel.element().textContent).toContain("Verified zero schema changes");
  });

  it("surfaces shell lastError on failed delegations and preserves compact single-line rendering for lightweight native subagents", async () => {
    using _threadSpy = vi
      .spyOn(environmentThreadDetails, "threadAtom")
      .mockReturnValue(Atom.make(null) as never);
    using _shellSpy = vi.spyOn(environmentThreadShells, "threadShellAtom").mockReturnValue(
      Atom.make(
        makeChildShell({
          branch: null,
          worktreePath: null,
          lastError: "Vitest failed with exit code 1",
        }),
      ) as never,
    );

    await using failedScreen = await render(
      <V2LifecycleRow
        item={makeSubagentItem({
          status: "failed",
          result: null,
        })}
        environmentId={ENV_ID}
        runs={[]}
        onOpenThread={vi.fn()}
      />,
    );

    await expect.element(failedScreen.getByTestId("worktree-delegate-handoff-card")).toBeVisible();
    await expect
      .element(failedScreen.getByTestId("worktree-handoff-status"))
      .toHaveTextContent("Failed");
    await expect
      .element(failedScreen.getByTestId("worktree-handoff-summary"))
      .toHaveTextContent("Vitest failed with exit code 1");
    await expect
      .element(failedScreen.getByTestId("worktree-handoff-open-thread"))
      .toHaveTextContent("Open thread");

    _shellSpy.mockReturnValue(
      Atom.make(
        makeChildShell({
          branch: null,
          worktreePath: null,
          pendingRuntimeRequest: null,
          hasActionableProposedPlan: false,
          lastError: null,
        }),
      ) as never,
    );

    await using nativeScreen = await render(
      <V2LifecycleRow
        item={makeSubagentItem({
          origin: "provider_native",
          title: "Quick grep helper",
          status: "completed",
          result: "Found 3 matching references",
        })}
        environmentId={ENV_ID}
        runs={[]}
        onOpenThread={vi.fn()}
      />,
    );

    expect(nativeScreen.getByTestId("worktree-delegate-handoff-card").query()).toBeNull();
    await expect
      .element(nativeScreen.getByRole("button", { name: "Open Quick grep helper" }))
      .toBeVisible();
  });

  it("isolates live decisions and task results when multiple tasks reuse the same child thread, and truncates long errors with an expand toggle", async () => {
    const taskOneId = NodeId.make("sub-task-1");
    const taskTwoId = NodeId.make("sub-task-2");
    const taskOneUpdated = DateTime.makeUnsafe("2026-04-16T00:01:00.000Z");
    const taskTwoUpdated = DateTime.makeUnsafe("2026-04-16T00:02:00.000Z");

    // 1. Reused child thread: task 1 completed, task 2 waiting with pending command approval.
    using _threadSpy = vi.spyOn(environmentThreadDetails, "threadAtom").mockReturnValue(
      Atom.make({
        projection: {
          subagents: [
            {
              id: taskOneId,
              childThreadId: CHILD_THREAD_ID,
              status: "completed",
              result: "Task one report A",
              startedAt: taskOneUpdated,
              completedAt: taskOneUpdated,
              updatedAt: taskOneUpdated,
            },
            {
              id: taskTwoId,
              childThreadId: CHILD_THREAD_ID,
              status: "waiting",
              result: null,
              progress: "Waiting for approval",
              startedAt: taskTwoUpdated,
              completedAt: null,
              updatedAt: taskTwoUpdated,
            },
          ],
        },
      }) as never,
    );
    using _shellSpy = vi.spyOn(environmentThreadShells, "threadShellAtom").mockReturnValue(
      Atom.make(
        makeChildShell({
          pendingRuntimeRequest: {
            id: RuntimeRequestId.make("req-cmd-2"),
            kind: "command",
            createdAt: taskTwoUpdated,
          },
          lastError: null,
        }),
      ) as never,
    );

    await using reusedScreen = await render(
      <div>
        <div data-testid="card-one">
          <V2LifecycleRow
            item={makeSubagentItem({
              id: TurnItemId.make("item-1"),
              subagentId: taskOneId,
              title: "First task",
              status: "completed",
              result: "Task one report A",
            })}
            environmentId={ENV_ID}
            runs={[]}
            onOpenThread={vi.fn()}
          />
        </div>
        <div data-testid="card-two">
          <V2LifecycleRow
            item={makeSubagentItem({
              id: TurnItemId.make("item-2"),
              subagentId: taskTwoId,
              title: "Second task",
              status: "waiting",
              result: null,
              progress: "Waiting for approval",
            })}
            environmentId={ENV_ID}
            runs={[]}
            onOpenThread={vi.fn()}
          />
        </div>
      </div>,
    );

    // Only task 2 gets the live "Needs decision" approval callout; task 1 stays Completed.
    const cardOne = reusedScreen.getByTestId("card-one");
    const cardTwo = reusedScreen.getByTestId("card-two");
    await expect
      .element(cardOne.getByTestId("worktree-handoff-status"))
      .toHaveTextContent("Completed");
    expect(cardOne.getByTestId("worktree-handoff-decisions").query()).toBeNull();
    await expect
      .element(cardTwo.getByTestId("worktree-handoff-status"))
      .toHaveTextContent("Needs decision");
    await expect.element(cardTwo.getByTestId("worktree-handoff-decisions")).toBeVisible();
    expect(cardTwo.getByTestId("worktree-handoff-decisions").element().textContent).toContain(
      "Command execution approval required",
    );

    // 2. Two failed tasks on the same child thread keep distinct results A and B (B's lastError does not overwrite A).
    _threadSpy.mockReturnValue(
      Atom.make({
        projection: {
          subagents: [
            {
              id: taskOneId,
              childThreadId: CHILD_THREAD_ID,
              status: "failed",
              result: "Failure A",
              startedAt: taskOneUpdated,
              completedAt: taskOneUpdated,
              updatedAt: taskOneUpdated,
            },
            {
              id: taskTwoId,
              childThreadId: CHILD_THREAD_ID,
              status: "failed",
              result: "Failure B",
              startedAt: taskTwoUpdated,
              completedAt: taskTwoUpdated,
              updatedAt: taskTwoUpdated,
            },
          ],
        },
      }) as never,
    );
    _shellSpy.mockReturnValue(
      Atom.make(
        makeChildShell({
          pendingRuntimeRequest: null,
          lastError: "Failure B",
        }),
      ) as never,
    );

    await using failedPairScreen = await render(
      <div>
        <div data-testid="fail-one">
          <V2LifecycleRow
            item={makeSubagentItem({
              id: TurnItemId.make("item-fail-1"),
              subagentId: taskOneId,
              title: "Failed A",
              status: "failed",
              result: "Failure A",
            })}
            environmentId={ENV_ID}
            runs={[]}
            onOpenThread={vi.fn()}
          />
        </div>
        <div data-testid="fail-two">
          <V2LifecycleRow
            item={makeSubagentItem({
              id: TurnItemId.make("item-fail-2"),
              subagentId: taskTwoId,
              title: "Failed B",
              status: "failed",
              result: "Failure B",
            })}
            environmentId={ENV_ID}
            runs={[]}
            onOpenThread={vi.fn()}
          />
        </div>
      </div>,
    );
    await expect
      .element(failedPairScreen.getByTestId("fail-one").getByTestId("worktree-handoff-summary"))
      .toHaveTextContent("Failure A");
    await expect
      .element(failedPairScreen.getByTestId("fail-two").getByTestId("worktree-handoff-summary"))
      .toHaveTextContent("Failure B");

    // 3. Long 3000-char lastError (with null result) truncates cleanly in collapsed summary and expands full text.
    const longError = `${"E".repeat(2980)} TAIL_MARKER_3000`;
    _threadSpy.mockReturnValue(Atom.make(null) as never);
    _shellSpy.mockReturnValue(
      Atom.make(
        makeChildShell({
          pendingRuntimeRequest: null,
          lastError: longError,
        }),
      ) as never,
    );

    await using longErrorScreen = await render(
      <V2LifecycleRow
        item={makeSubagentItem({
          status: "failed",
          result: null,
        })}
        environmentId={ENV_ID}
        runs={[]}
        onOpenThread={vi.fn()}
      />,
    );
    const collapsedSummary = longErrorScreen
      .getByTestId("worktree-handoff-summary")
      .element().textContent;
    expect(collapsedSummary?.length ?? 0).toBeLessThanOrEqual(240);
    expect(collapsedSummary).not.toContain("TAIL_MARKER_3000");

    await userEvent.click(longErrorScreen.getByTestId("worktree-handoff-toggle-details"));
    const expandedDetails = longErrorScreen
      .getByTestId("worktree-handoff-details")
      .element().textContent;
    expect(expandedDetails).toContain("TAIL_MARKER_3000");

    // 4. Read-only (open=null) omitted bold line & truncated decision tail BOTH expose full report verbatim.
    const boldLineReport = "检查通过\n**禁止发布**";
    await using boldReadonlyScreen = await render(
      <SideThreadsOpenContext value={false}>
        <V2LifecycleRow
          item={makeSubagentItem({ status: "completed", result: boldLineReport })}
          environmentId={ENV_ID}
          runs={[]}
          onOpenThread={vi.fn()}
        />
      </SideThreadsOpenContext>,
    );
    await userEvent.click(boldReadonlyScreen.getByTestId("worktree-handoff-toggle-details"));
    expect(boldReadonlyScreen.getByTestId("worktree-handoff-details").element().textContent).toBe(
      boldLineReport,
    );

    const truncatedDecisionReport = `## 待拍板\n- ${"甲".repeat(179)}禁止发布`;
    await using decisionReadonlyScreen = await render(
      <SideThreadsOpenContext value={false}>
        <V2LifecycleRow
          item={makeSubagentItem({ status: "completed", result: truncatedDecisionReport })}
          environmentId={ENV_ID}
          runs={[]}
          onOpenThread={vi.fn()}
        />
      </SideThreadsOpenContext>,
    );
    await userEvent.click(decisionReadonlyScreen.getByTestId("worktree-handoff-toggle-details"));
    expect(
      decisionReadonlyScreen.getByTestId("worktree-handoff-details").element().textContent,
    ).toBe(truncatedDecisionReport);

    // 5. Read-only (open=null) heading/bold decision lines carrying inline content & bold sentences
    // containing decision keywords never silently drop conclusions.
    const inlineBoldDecisionReport = "检查通过\n**待拍板：禁止发布**";
    await using inlineBoldScreen = await render(
      <SideThreadsOpenContext value={false}>
        <V2LifecycleRow
          item={makeSubagentItem({ status: "completed", result: inlineBoldDecisionReport })}
          environmentId={ENV_ID}
          runs={[]}
          onOpenThread={vi.fn()}
        />
      </SideThreadsOpenContext>,
    );
    await expect.element(inlineBoldScreen.getByTestId("worktree-handoff-decisions")).toBeVisible();
    expect(
      inlineBoldScreen.getByTestId("worktree-handoff-decisions").element().textContent,
    ).toContain("禁止发布");

    const inlineHeadingDecisionReport = "检查通过\n## 待拍板：禁止发布";
    await using inlineHeadingScreen = await render(
      <SideThreadsOpenContext value={false}>
        <V2LifecycleRow
          item={makeSubagentItem({ status: "completed", result: inlineHeadingDecisionReport })}
          environmentId={ENV_ID}
          runs={[]}
          onOpenThread={vi.fn()}
        />
      </SideThreadsOpenContext>,
    );
    await expect
      .element(inlineHeadingScreen.getByTestId("worktree-handoff-decisions"))
      .toBeVisible();
    expect(
      inlineHeadingScreen.getByTestId("worktree-handoff-decisions").element().textContent,
    ).toContain("禁止发布");

    const boldKeywordSentenceReport = "检查通过\n**发布待确认，暂缓上线**";
    await using boldKeywordScreen = await render(
      <SideThreadsOpenContext value={false}>
        <V2LifecycleRow
          item={makeSubagentItem({ status: "completed", result: boldKeywordSentenceReport })}
          environmentId={ENV_ID}
          runs={[]}
          onOpenThread={vi.fn()}
        />
      </SideThreadsOpenContext>,
    );
    await userEvent.click(boldKeywordScreen.getByTestId("worktree-handoff-toggle-details"));
    expect(boldKeywordScreen.getByTestId("worktree-handoff-details").element().textContent).toBe(
      boldKeywordSentenceReport,
    );

    // 6. Read-only (open=null) live decisions crowding out parsed decisions (0 -> 1 -> 2 -> 1):
    // whenever live items push a parsed decision past the 3-item cap, Show full report MUST appear.
    for (const twoDecisionReport of [
      "待拍板：允许灰度\n待拍板：禁止全量",
      "**待拍板：允许灰度**\n## 待拍板：禁止全量",
    ]) {
      const shellAtom = Atom.make(
        makeChildShell({
          pendingRuntimeRequest: null,
          hasActionableProposedPlan: false,
          lastError: null,
        }),
      );
      _shellSpy.mockReturnValue(shellAtom as never);
      await using crowdScreen = await render(
        <SideThreadsOpenContext value={false}>
          <V2LifecycleRow
            item={makeSubagentItem({ status: "completed", result: twoDecisionReport })}
            environmentId={ENV_ID}
            runs={[]}
            onOpenThread={vi.fn()}
          />
        </SideThreadsOpenContext>,
      );

      // 0 live items: both parsed decisions visible.
      expect(crowdScreen.getByTestId("worktree-handoff-decisions").element().textContent).toContain(
        "禁止全量",
      );

      // 1 live item (command): 3 total -> both parsed decisions still visible.
      _shellSpy.mockReturnValue(
        Atom.make(
          makeChildShell({
            pendingRuntimeRequest: {
              id: RuntimeRequestId.make("req-crowd-1"),
              kind: "command",
              createdAt: taskTwoUpdated,
            },
            hasActionableProposedPlan: false,
            lastError: null,
          }),
        ) as never,
      );
      await crowdScreen.rerender(
        <SideThreadsOpenContext value={false}>
          <V2LifecycleRow
            item={makeSubagentItem({ status: "completed", result: twoDecisionReport })}
            environmentId={ENV_ID}
            runs={[]}
            onOpenThread={vi.fn()}
          />
        </SideThreadsOpenContext>,
      );
      expect(crowdScreen.getByTestId("worktree-handoff-decisions").element().textContent).toContain(
        "禁止全量",
      );

      // 2 live items (command + plan): "禁止全量" bumped past 3-item cap -> MUST expose expand toggle.
      _shellSpy.mockReturnValue(
        Atom.make(
          makeChildShell({
            pendingRuntimeRequest: {
              id: RuntimeRequestId.make("req-crowd-1"),
              kind: "command",
              createdAt: taskTwoUpdated,
            },
            hasActionableProposedPlan: true,
            lastError: null,
          }),
        ) as never,
      );
      await crowdScreen.rerender(
        <SideThreadsOpenContext value={false}>
          <V2LifecycleRow
            item={makeSubagentItem({ status: "completed", result: twoDecisionReport })}
            environmentId={ENV_ID}
            runs={[]}
            onOpenThread={vi.fn()}
          />
        </SideThreadsOpenContext>,
      );
      expect(
        crowdScreen.getByTestId("worktree-handoff-decisions").element().textContent,
      ).not.toContain("禁止全量");
      await userEvent.click(crowdScreen.getByTestId("worktree-handoff-toggle-details"));
      expect(crowdScreen.getByTestId("worktree-handoff-details").element().textContent).toBe(
        twoDecisionReport,
      );

      // Back to 1 live item (plan only): "禁止全量" reappears directly in decisions list.
      _shellSpy.mockReturnValue(
        Atom.make(
          makeChildShell({
            pendingRuntimeRequest: null,
            hasActionableProposedPlan: true,
            lastError: null,
          }),
        ) as never,
      );
      await crowdScreen.rerender(
        <SideThreadsOpenContext value={false}>
          <V2LifecycleRow
            item={makeSubagentItem({ status: "completed", result: twoDecisionReport })}
            environmentId={ENV_ID}
            runs={[]}
            onOpenThread={vi.fn()}
          />
        </SideThreadsOpenContext>,
      );
      expect(crowdScreen.getByTestId("worktree-handoff-decisions").element().textContent).toContain(
        "禁止全量",
      );
    }

    // 7. Substring-overlapping antonym decisions ("不回滚" vs "回滚", "不发布" vs "发布") and
    // running progress ("not approved") masking result ("approved") MUST still expose full report.
    const readDecisionListItems = (container: Element) =>
      Array.from(container.querySelectorAll("li")).map((item) => item.textContent?.trim() ?? "");

    for (const [antonymReport, maskedDecision] of [
      ["待拍板：不回滚\n待拍板：回滚", "回滚"],
      ["**待拍板：不发布**\n## 待拍板：发布", "发布"],
    ] as const) {
      _shellSpy.mockReturnValue(
        Atom.make(
          makeChildShell({
            pendingRuntimeRequest: {
              id: RuntimeRequestId.make("req-antonym-1"),
              kind: "command",
              createdAt: taskTwoUpdated,
            },
            hasActionableProposedPlan: true,
            lastError: null,
          }),
        ) as never,
      );
      await using antonymScreen = await render(
        <SideThreadsOpenContext value={false}>
          <V2LifecycleRow
            item={makeSubagentItem({ status: "completed", result: antonymReport })}
            environmentId={ENV_ID}
            runs={[]}
            onOpenThread={vi.fn()}
          />
        </SideThreadsOpenContext>,
      );

      const items = readDecisionListItems(
        antonymScreen.getByTestId("worktree-handoff-decisions").element(),
      );
      expect(items).not.toContain(maskedDecision);
      await userEvent.click(antonymScreen.getByTestId("worktree-handoff-toggle-details"));
      expect(antonymScreen.getByTestId("worktree-handoff-details").element().textContent).toBe(
        antonymReport,
      );
    }

    _shellSpy.mockReturnValue(
      Atom.make(
        makeChildShell({
          pendingRuntimeRequest: null,
          hasActionableProposedPlan: false,
          lastError: null,
        }),
      ) as never,
    );
    await using progressMaskScreen = await render(
      <SideThreadsOpenContext value={false}>
        <V2LifecycleRow
          item={makeSubagentItem({
            status: "running",
            progress: "not approved",
            result: "approved",
          })}
          environmentId={ENV_ID}
          runs={[]}
          onOpenThread={vi.fn()}
        />
      </SideThreadsOpenContext>,
    );
    expect(progressMaskScreen.getByTestId("worktree-handoff-summary").element().textContent).toBe(
      "not approved",
    );
    await userEvent.click(progressMaskScreen.getByTestId("worktree-handoff-toggle-details"));
    expect(progressMaskScreen.getByTestId("worktree-handoff-details").element().textContent).toBe(
      "approved",
    );
  });
});
