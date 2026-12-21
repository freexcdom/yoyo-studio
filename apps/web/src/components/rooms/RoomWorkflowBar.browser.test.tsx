import "../../index.css";

import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import type { RoomWorkflowRunState } from "../../state/rooms/workflowEngine";
import { RoomWorkflowBar } from "./RoomWorkflowBar";

const FIXED_TIME = "2026-11-27T00:00:00.000Z";

function makeRun(overrides: Partial<RoomWorkflowRunState> = {}): RoomWorkflowRunState {
  return {
    workflowId: "wf-eng",
    workflowName: "Engineering Auto-Pipeline",
    escalationPolicy: "hybrid",
    status: "running",
    currentNodeIndex: 2,
    nodes: [
      { id: "n-race", kind: "race", label: "Architecture Race", memberKeys: ["pm", "dev"] },
      { id: "n-dev", kind: "handoff", label: "Implementation", memberKeys: ["dev"] },
      {
        id: "n-qa",
        kind: "review",
        label: "QA Review",
        memberKeys: ["qa"],
        rejectTargetMemberKey: "dev",
        maxRejectRounds: 3,
      },
      { id: "n-gate", kind: "human_gate", label: "Owner Sign-off", memberKeys: ["pm"] },
    ],
    originalPrompt: "Build sub-department workflow",
    rejectRoundsByNode: { "n-qa": 2 },
    tier1EscalatedNodes: ["n-qa"],
    outputsByNodeId: {},
    escalationBrief: null,
    events: [
      {
        id: "evt-tier1",
        kind: "tier1_escalated",
        detail: "Round 2: Auto-escalated to GPT-6.2-Sol (high)",
        at: FIXED_TIME,
      },
    ],
    ...overrides,
  };
}

it("renders nothing when cancelled and shows steps, round badge, tier-1 escalation, and controls when running or paused", async () => {
  const onPause = vi.fn();
  const onResume = vi.fn();
  const onSkip = vi.fn();
  const onCancel = vi.fn();

  await using screen = await render(
    <RoomWorkflowBar
      run={makeRun({ status: "cancelled" })}
      onPause={onPause}
      onResume={onResume}
      onSkip={onSkip}
      onCancel={onCancel}
    />,
  );
  expect(screen.container.childElementCount).toBe(0);

  await screen.rerender(
    <RoomWorkflowBar
      run={makeRun({ status: "running" })}
      onPause={onPause}
      onResume={onResume}
      onSkip={onSkip}
      onCancel={onCancel}
    />,
  );

  await expect.element(screen.getByText("Engineering Auto-Pipeline")).toBeVisible();
  await expect
    .element(screen.getByTestId("workflow-tier1-badge"))
    .toHaveTextContent("Round 2: Auto-escalated to GPT-6.2-Sol (high)");
  expect(screen.container.querySelector('[data-workflow-reject-badge="n-qa"]')?.textContent).toBe(
    "Round 2/3",
  );
  expect(
    screen.container
      .querySelector('[data-workflow-step="n-race"]')
      ?.getAttribute("data-step-state"),
  ).toBe("completed");
  expect(
    screen.container.querySelector('[data-workflow-step="n-qa"]')?.getAttribute("data-step-state"),
  ).toBe("current");

  await screen.getByTestId("workflow-pause").click();
  await screen.getByTestId("workflow-skip").click();
  await screen.getByTestId("workflow-stop").click();
  expect(onPause).toHaveBeenCalledTimes(1);
  expect(onSkip).toHaveBeenCalledTimes(1);
  expect(onCancel).toHaveBeenCalledTimes(1);

  await screen.rerender(
    <RoomWorkflowBar run={makeRun({ status: "paused" })} onResume={onResume} />,
  );
  await screen.getByTestId("workflow-resume").click();
  expect(onResume).toHaveBeenCalledTimes(1);
});

it("handles waiting_race_pick, waiting_human_gate, and waiting_escalation with compressed brief and all 4 rescue actions", async () => {
  const onOpenRaceBoard = vi.fn();
  const onSynthesizeRace = vi.fn();
  const onApproveHumanGate = vi.fn();
  const onEscalationAction = vi.fn();

  await using screen = await render(
    <RoomWorkflowBar
      run={makeRun({ status: "waiting_race_pick", currentNodeIndex: 0 })}
      onOpenRaceBoard={onOpenRaceBoard}
      onSynthesizeRace={onSynthesizeRace}
    />,
  );

  await expect.element(screen.getByTestId("workflow-race-banner")).toBeVisible();
  await screen.getByTestId("workflow-open-race").click();
  await screen.getByTestId("workflow-synthesize-race").click();
  expect(onOpenRaceBoard).toHaveBeenCalledTimes(1);
  expect(onSynthesizeRace).toHaveBeenCalledTimes(1);

  await screen.rerender(
    <RoomWorkflowBar
      run={makeRun({ status: "waiting_human_gate", currentNodeIndex: 3 })}
      onApproveHumanGate={onApproveHumanGate}
    />,
  );
  await expect.element(screen.getByTestId("workflow-human-gate-banner")).toBeVisible();
  await screen.getByTestId("workflow-approve-gate").click();
  expect(onApproveHumanGate).toHaveBeenCalledTimes(1);

  await screen.rerender(
    <RoomWorkflowBar
      run={makeRun({
        status: "waiting_escalation",
        currentNodeIndex: 2,
        escalationBrief: {
          failedMemberKey: "dev",
          reviewerMemberKey: "qa",
          rejectRound: 3,
          maxRejectRounds: 3,
          compressedBrief: "[Short-Context Rescue Brief · Round 3]\nGoal: Fix race deadlock",
          suggestedActions: ["opus_rescue", "flagship_race", "codex_max_retry", "manual_takeover"],
        },
      })}
      onEscalationAction={onEscalationAction}
    />,
  );

  await expect.element(screen.getByTestId("workflow-escalation-banner")).toBeVisible();
  expect(screen.container.querySelector('[data-testid="workflow-compressed-brief"]')).toBeNull();
  await screen.getByTestId("workflow-toggle-brief").click();
  const briefElement = screen.getByTestId("workflow-compressed-brief");
  await expect.element(briefElement).toBeVisible();
  expect(briefElement.element().textContent).toContain("Fix race deadlock");

  await expect
    .element(screen.getByTestId("workflow-escalation-opus_rescue"))
    .toHaveTextContent("Rescue with Opus 5.5 (short brief)");
  await expect
    .element(screen.getByTestId("workflow-escalation-flagship_race"))
    .toHaveTextContent("Run Flagship Race (GPT-6.3-Astra vs Neon)");

  await screen.getByTestId("workflow-escalation-opus_rescue").click();
  await screen.getByTestId("workflow-escalation-flagship_race").click();
  await screen.getByTestId("workflow-escalation-codex_max_retry").click();
  await screen.getByTestId("workflow-escalation-manual_takeover").click();

  expect(onEscalationAction.mock.calls).toEqual([
    ["opus_rescue"],
    ["flagship_race"],
    ["codex_max_retry"],
    ["manual_takeover"],
  ]);
});

it("supports step-by-step confirmation toggle and waiting_step_confirm banner actions", async () => {
  const onToggleStepByStep = vi.fn();
  const onContinueStep = vi.fn();

  await using screen = await render(
    <RoomWorkflowBar
      run={makeRun({
        status: "waiting_step_confirm",
        stepByStep: true,
        currentNodeIndex: 1,
        pendingStepAdvance: {
          nextNodeIndex: 2,
          nextNodeLabel: "QA Review",
          dispatchTargetMemberKeys: ["qa"],
          dispatchPrompt: "Review implementation",
          tier1EscalatedModel: null,
          isRejectRetry: false,
        },
      })}
      stepByStep
      onToggleStepByStep={onToggleStepByStep}
      onContinueStep={onContinueStep}
    />,
  );

  const stepToggle = screen.getByTestId("workflow-step-by-step-toggle");
  await expect.element(stepToggle).toBeVisible();
  expect(stepToggle.element().getAttribute("aria-pressed")).toBe("true");

  const banner = screen.getByTestId("workflow-step-confirm-banner");
  await expect.element(banner).toBeVisible();
  expect(banner.element().textContent).toContain("QA Review");

  await screen.getByTestId("workflow-continue-step").click();
  expect(onContinueStep).toHaveBeenCalledTimes(1);

  await screen.getByTestId("workflow-disable-step-and-run").click();
  expect(onToggleStepByStep).toHaveBeenCalledWith(false);
});

it("renders workflow board trigger and broken-chain retry banner for failed or interrupted steps", async () => {
  const onRetryCurrentStep = vi.fn();
  const onOpenWorkflowBoard = vi.fn();

  await using screen = await render(
    <RoomWorkflowBar
      run={makeRun({ status: "failed", currentNodeIndex: 2 })}
      handoffIssue={{
        kind: "failed",
        currentNodeIndex: 2,
        currentNodeLabel: "QA Review",
        failedAliases: ["QA"],
        reason:
          "Step QA Review failed (QA). Resume from this step without re-running finished stages.",
        canRetryCurrentStep: true,
      }}
      onRetryCurrentStep={onRetryCurrentStep}
      onOpenWorkflowBoard={onOpenWorkflowBoard}
    />,
  );

  await expect.element(screen.getByTestId("workflow-open-board")).toBeVisible();
  await expect.element(screen.getByTestId("workflow-broken-chain-banner")).toBeVisible();

  await screen.getByTestId("workflow-open-board").click();
  expect(onOpenWorkflowBoard).toHaveBeenCalledTimes(1);

  await screen.getByTestId("workflow-retry-current-step").click();
  expect(onRetryCurrentStep).toHaveBeenCalledTimes(1);
});
