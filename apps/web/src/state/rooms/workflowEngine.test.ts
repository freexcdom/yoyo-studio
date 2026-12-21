import { describe, expect, it } from "vite-plus/test";

import {
  advanceRoomWorkflowOnNodeOutput,
  approveWorkflowHumanGate,
  buildCompressedRescueBrief,
  buildRaceSynthesisPrompt,
  computeTier1Escalation,
  continueWorkflowAfterStepConfirm,
  parseReviewVerdict,
  resolveWorkflowRaceDecision,
  retryCurrentWorkflowStepState,
  startRoomWorkflowRun,
  type RoomWorkflowDefinition,
} from "./workflowEngine";

const SAMPLE_WORKFLOW: RoomWorkflowDefinition = {
  id: "wf-eng",
  name: "研发部自动流水线",
  budgetTier: "economy",
  escalationPolicy: "hybrid",
  nodes: [
    { id: "race", kind: "race", label: "关键方案赛马", memberKeys: ["pm", "dev"] },
    { id: "ui", kind: "handoff", label: "UI 设计", memberKeys: ["ui"] },
    { id: "dev", kind: "handoff", label: "工程落地", memberKeys: ["dev"] },
    {
      id: "qa",
      kind: "review",
      label: "QA 盲审",
      memberKeys: ["qa"],
      rejectTargetMemberKey: "dev",
      maxRejectRounds: 3,
    },
    { id: "gate", kind: "human_gate", label: "老板确认打包", memberKeys: ["pm"] },
  ],
};

describe("workflowEngine", () => {
  it("parses Approved vs Not approved verdicts cleanly in EN and ZH", () => {
    expect(parseReviewVerdict("**Approved**\nAll tests green.")).toBe("approved");
    expect(parseReviewVerdict("Status: **Approved** — ready to ship.")).toBe("approved");
    expect(parseReviewVerdict("**Not approved**\n- P1 bug")).toBe("rejected");
    expect(parseReviewVerdict("Status: not yet approved. The failing test is pending.")).toBe(
      "rejected",
    );
    expect(parseReviewVerdict("Cannot be approved until tests pass.")).toBe("rejected");
    expect(parseReviewVerdict("未通过：缺少回归测试")).toBe("rejected");
    expect(parseReviewVerdict("暂未通过审核")).toBe("rejected");
    expect(parseReviewVerdict("审核通过不了，回归测试仍失败。")).toBe("rejected");
    expect(parseReviewVerdict("审核通过，准予放行")).toBe("approved");
    expect(parseReviewVerdict("正在查看中")).toBe("inconclusive");
    expect(parseReviewVerdict("Waiting until approved by owner.")).toBe("inconclusive");
    expect(parseReviewVerdict("Approved? Still verifying edge cases.")).toBe("inconclusive");
    expect(parseReviewVerdict("Verdict: Approved, provided the failing test is fixed.")).toBe(
      "inconclusive",
    );
    expect(
      parseReviewVerdict("Verdict: Approved\nMust fix the failing regression test first."),
    ).toBe("inconclusive");
    expect(parseReviewVerdict("Verdict: Approved\n须先修复失败的回归测试。")).toBe("inconclusive");
    expect(
      parseReviewVerdict("Verdict: Approved\nDo not proceed with the workflow. CI is failing."),
    ).toBe("inconclusive");
    expect(parseReviewVerdict("Verdict: Approved\nCI did not pass.")).toBe("inconclusive");
    expect(parseReviewVerdict("Verdict: Approved\nTests didn't pass.")).toBe("inconclusive");
    expect(parseReviewVerdict("Verdict: Approved\nCI is red. Merging is prohibited.")).toBe(
      "inconclusive",
    );
    expect(parseReviewVerdict("Verdict: Approved\nAll tests passed?\nReady to ship?")).toBe(
      "inconclusive",
    );
    expect(parseReviewVerdict("Verdict: Approved\nCI 没过。")).toBe("inconclusive");
    expect(
      parseReviewVerdict("**Approved**\nAll 124 tests passed, 0 failed, no regressions."),
    ).toBe("approved");
    expect(parseReviewVerdict("审核通过前提是修好这个回归问题")).toBe("inconclusive");
  });

  it("runs race -> handoff -> review loop with Tier 1 quiet escalation on round 2 and Tier 2 circuit breaker on round 3", () => {
    let run = startRoomWorkflowRun(SAMPLE_WORKFLOW, "实现一键建队功能", "2026-11-27T05:00:00Z");
    expect(run.status).toBe("running");

    // 1. Race completes -> waits for user pick or synthesis
    let step = advanceRoomWorkflowOnNodeOutput(run, "两份方案已就绪");
    expect(step.state.status).toBe("waiting_race_pick");

    // 2. Resolve race -> auto handoff to UI
    step = resolveWorkflowRaceDecision(step.state, "采用融合方案");
    expect(step.state.status).toBe("running");
    expect(step.dispatchTargetMemberKeys).toEqual(["ui"]);

    // 3. UI completes -> auto handoff to Dev
    step = advanceRoomWorkflowOnNodeOutput(step.state, "UI 契约完成");
    expect(step.dispatchTargetMemberKeys).toEqual(["dev"]);

    // 4. Dev completes -> auto handoff to QA
    step = advanceRoomWorkflowOnNodeOutput(step.state, "代码与单测完成");
    expect(step.dispatchTargetMemberKeys).toEqual(["qa"]);

    // 5. QA rejects round 1 -> routes back to Dev without escalating yet
    step = advanceRoomWorkflowOnNodeOutput(step.state, "**Not approved**\nP2: 缺少空态处理", {
      targetModelSpec: {
        driverKind: "codex",
        model: "gpt-6.2-sol",
        effort: "medium",
        displayName: "GPT-6.2-Sol (medium)",
      },
    });
    expect(step.state.status).toBe("running");
    expect(step.dispatchTargetMemberKeys).toEqual(["dev"]);
    expect(step.tier1EscalatedModel).toBeNull();

    // Dev fixes -> back to QA
    step = advanceRoomWorkflowOnNodeOutput(step.state, "已补空态");
    expect(step.dispatchTargetMemberKeys).toEqual(["qa"]);

    // 6. QA rejects round 2 -> Tier 1 quiet auto-escalation (medium -> high)
    step = advanceRoomWorkflowOnNodeOutput(step.state, "**Not approved**\nP1: 并发竞态", {
      targetModelSpec: {
        driverKind: "codex",
        model: "gpt-6.2-sol",
        effort: "medium",
        displayName: "GPT-6.2-Sol (medium)",
      },
    });
    expect(step.state.status).toBe("running");
    expect(step.dispatchTargetMemberKeys).toEqual(["dev"]);
    expect(step.tier1EscalatedModel?.effort).toBe("high");
    expect(step.state.events.some((e) => e.kind === "tier1_escalated")).toBe(true);

    // Dev retries -> back to QA
    step = advanceRoomWorkflowOnNodeOutput(step.state, "再次修复并发");

    // 7. QA rejects round 3 -> circuit breaker pauses with compressed 1-page rescue brief
    step = advanceRoomWorkflowOnNodeOutput(step.state, "**Not approved**\nP1: 仍然竞态");
    expect(step.state.status).toBe("waiting_escalation");
    expect(step.state.escalationBrief?.rejectRound).toBe(3);
    expect(step.state.escalationBrief?.compressedBrief).toContain("Short-Context Rescue Brief");
    expect(step.state.escalationBrief?.suggestedActions).toContain("opus_rescue");
  });

  it("advances to human gate on QA Approved and completes on Boss approval", () => {
    const simpleWf: RoomWorkflowDefinition = {
      id: "wf-simple",
      name: "极速流程",
      budgetTier: "economy",
      escalationPolicy: "hybrid",
      nodes: [
        { id: "dev", kind: "handoff", label: "实现", memberKeys: ["dev"] },
        {
          id: "qa",
          kind: "review",
          label: "审核",
          memberKeys: ["qa"],
          rejectTargetMemberKey: "dev",
          maxRejectRounds: 3,
        },
        { id: "gate", kind: "human_gate", label: "老板拍板", memberKeys: ["pm"] },
      ],
    };
    const started = startRoomWorkflowRun(simpleWf, "修复快捷键");
    const toQa = advanceRoomWorkflowOnNodeOutput(started, "修完了");
    const toGate = advanceRoomWorkflowOnNodeOutput(toQa.state, "**Approved**\n无问题");
    expect(toGate.state.status).toBe("waiting_human_gate");

    const done = approveWorkflowHumanGate(toGate.state);
    expect(done.state.status).toBe("completed");
  });

  it("never auto-escalates into scarce Opus 5.5 in Tier 1 and compresses rescue brief", () => {
    const xhighSol = computeTier1Escalation({
      driverKind: "codex",
      model: "gpt-6.2-sol",
      effort: "xhigh",
      displayName: "GPT-6.2-Sol (xhigh)",
    });
    expect(xhighSol.upgraded).toBe(false);
    expect(xhighSol.nextModel.model).toBe("gpt-6.2-sol");

    const highAstra63 = computeTier1Escalation({
      driverKind: "codex",
      model: "gpt-6.3-astra",
      effort: "high",
      serviceTier: "default",
      displayName: "GPT-6.3-Astra (high)",
    });
    expect(highAstra63.upgraded).toBe(false);

    const highSol = computeTier1Escalation({
      driverKind: "codex",
      model: "gpt-6.2-sol",
      effort: "high",
      serviceTier: "priority",
      displayName: "GPT-6.2-Sol (high)",
    });
    expect(highSol.upgraded).toBe(true);
    expect(highSol.nextModel).toMatchObject({
      driverKind: "codex",
      model: "gpt-6.2-sol",
      effort: "xhigh",
      serviceTier: "default",
    });

    const highNeon = computeTier1Escalation({
      driverKind: "antigravity",
      model: "gemini-4-neon",
      effort: "high",
      displayName: "Gemini 4 Neon (high)",
    });
    expect(highNeon.upgraded).toBe(true);
    expect(highNeon.nextModel).toMatchObject({
      driverKind: "antigravity",
      model: "gemini-4-neon",
      effort: "xhigh",
    });
    expect(highNeon.nextModel.serviceTier).toBeUndefined();

    const xhighNeon = computeTier1Escalation({
      driverKind: "antigravity",
      model: "gemini-4-neon",
      effort: "xhigh",
      displayName: "Gemini 4 Neon (xhigh)",
    });
    expect(xhighNeon.upgraded).toBe(false);

    const medSol = computeTier1Escalation({
      driverKind: "codex",
      model: "gpt-6.2-sol",
      effort: "medium",
      displayName: "GPT-6.2-Sol (medium)",
    });
    expect(medSol.upgraded).toBe(true);
    expect(medSol.nextModel).toMatchObject({
      driverKind: "codex",
      model: "gpt-6.2-sol",
      effort: "high",
      serviceTier: "default",
    });

    const medSolPriority = computeTier1Escalation({
      driverKind: "codex",
      model: "gpt-6.2-sol",
      effort: "medium",
      serviceTier: "priority",
      displayName: "GPT-6.2-Sol (medium)",
    });
    expect(medSolPriority.upgraded).toBe(true);
    expect(medSolPriority.nextModel).toMatchObject({
      driverKind: "codex",
      model: "gpt-6.2-sol",
      effort: "high",
      serviceTier: "default",
    });

    const astraUp = computeTier1Escalation({
      driverKind: "codex",
      model: "gpt-6.2-astra",
      effort: "medium",
      serviceTier: "priority",
      displayName: "GPT-6.2-Astra (medium)",
    });
    expect(astraUp.upgraded).toBe(true);
    expect(astraUp.nextModel).toMatchObject({
      driverKind: "codex",
      model: "gpt-6.2-sol",
      effort: "high",
      serviceTier: "default",
    });

    const hydrogenUp = computeTier1Escalation({
      driverKind: "antigravity",
      model: "gemini-4-hydrogen",
      effort: "medium",
      displayName: "Gemini 4 Hydrogen",
    });
    expect(hydrogenUp.upgraded).toBe(true);
    expect(hydrogenUp.nextModel.serviceTier).toBeUndefined();

    const brief = buildCompressedRescueBrief({
      originalPrompt: "x".repeat(2_000),
      latestWorkOutput: "y".repeat(2_000),
      latestReviewFeedback: "z".repeat(2_000),
      rejectRound: 3,
    });
    expect(brief.length).toBeLessThanOrEqual(1_800);

    const synth = buildRaceSynthesisPrompt({
      originalPrompt: "设计二级部门",
      entries: [
        { alias: "Opus", text: "架构视角" },
        { alias: "Neon", text: "交互视角" },
      ],
    });
    expect(synth).toContain("@Opus");
    expect(synth).toContain("@Neon");
  });

  it("pauses for owner sign-off instead of auto-approving when review output is inconclusive", () => {
    const started = startRoomWorkflowRun(
      {
        id: "wf-review",
        name: "Review Gate",
        budgetTier: "economy",
        escalationPolicy: "hybrid",
        nodes: [
          { id: "dev", kind: "handoff", label: "Implement", memberKeys: ["dev"] },
          {
            id: "qa",
            kind: "review",
            label: "QA Audit",
            memberKeys: ["qa"],
            rejectTargetMemberKey: "dev",
            maxRejectRounds: 3,
          },
          { id: "ship", kind: "handoff", label: "Release", memberKeys: ["pm"] },
        ],
      },
      "Fix race bug",
    );
    const toQa = advanceRoomWorkflowOnNodeOutput(started, "Implemented fix");
    expect(toQa.dispatchTargetMemberKeys).toEqual(["qa"]);

    const inconclusive = advanceRoomWorkflowOnNodeOutput(
      toQa.state,
      "Still checking this. No verdict yet.",
    );
    expect(inconclusive.state.status).toBe("waiting_human_gate");
    expect(inconclusive.state.currentNodeIndex).toBe(1);
    expect(inconclusive.dispatchTargetMemberKeys).toEqual([]);
    expect(inconclusive.state.events.some((event) => event.kind === "approved")).toBe(false);

    // Owner can explicitly approve to proceed to Release.
    const approvedByOwner = approveWorkflowHumanGate(inconclusive.state);
    expect(approvedByOwner.state.status).toBe("running");
    expect(approvedByOwner.dispatchTargetMemberKeys).toEqual(["pm"]);
  });

  it("skips Tier-1 escalation announcement when the upgraded model is unavailable", () => {
    const started = startRoomWorkflowRun(
      {
        id: "wf-tier1",
        name: "Tier 1 Guard",
        budgetTier: "economy",
        escalationPolicy: "hybrid",
        nodes: [
          { id: "dev", kind: "handoff", label: "Implement", memberKeys: ["dev"] },
          {
            id: "qa",
            kind: "review",
            label: "QA Audit",
            memberKeys: ["qa"],
            rejectTargetMemberKey: "dev",
            maxRejectRounds: 3,
          },
        ],
      },
      "Fix layout",
    );
    const toQa1 = advanceRoomWorkflowOnNodeOutput(started, "Draft 1");
    const r1 = advanceRoomWorkflowOnNodeOutput(toQa1.state, "**Not approved**\nIssue 1");
    const toQa2 = advanceRoomWorkflowOnNodeOutput(r1.state, "Draft 2");
    const r2 = advanceRoomWorkflowOnNodeOutput(toQa2.state, "**Not approved**\nIssue 2", {
      targetModelSpec: {
        driverKind: "antigravity",
        model: "gemini-4-hydrogen",
        displayName: "Gemini 4 Hydrogen",
      },
      canUseEscalatedModel: () => false,
    });
    expect(r2.tier1EscalatedModel).toBeNull();
    expect(r2.state.events.some((event) => event.kind === "tier1_escalated")).toBe(false);
  });

  it("pauses after each intermediate node when stepByStep is enabled and resumes on confirmation", () => {
    const started = startRoomWorkflowRun(
      {
        id: "wf-step",
        name: "Step-by-step Pipeline",
        budgetTier: "economy",
        escalationPolicy: "hybrid",
        stepByStepDefault: true,
        nodes: [
          { id: "dev", kind: "handoff", label: "Implement", memberKeys: ["dev"] },
          {
            id: "qa",
            kind: "review",
            label: "QA Audit",
            memberKeys: ["qa"],
            rejectTargetMemberKey: "dev",
            maxRejectRounds: 3,
          },
          { id: "pm", kind: "handoff", label: "Deliver", memberKeys: ["pm"] },
        ],
      },
      "Ship Wave 9",
    );
    expect(started.stepByStep).toBe(true);

    // Step 0 finishes -> pauses at waiting_step_confirm before dispatching QA
    const pausedAfterDev = advanceRoomWorkflowOnNodeOutput(started, "Implemented everything");
    expect(pausedAfterDev.state.status).toBe("waiting_step_confirm");
    expect(pausedAfterDev.state.currentNodeIndex).toBe(0);
    expect(pausedAfterDev.dispatchTargetMemberKeys).toEqual([]);
    expect(pausedAfterDev.state.pendingStepAdvance).toMatchObject({
      nextNodeIndex: 1,
      nextNodeLabel: "QA Audit",
      dispatchTargetMemberKeys: ["qa"],
      isRejectRetry: false,
    });

    // Boss clicks Continue -> dispatches QA
    const resumedToQa = continueWorkflowAfterStepConfirm(pausedAfterDev.state);
    expect(resumedToQa.state.status).toBe("running");
    expect(resumedToQa.state.currentNodeIndex).toBe(1);
    expect(resumedToQa.state.pendingStepAdvance).toBeUndefined();
    expect(resumedToQa.dispatchTargetMemberKeys).toEqual(["qa"]);

    // QA rejects -> pauses at waiting_step_confirm before bouncing back to Dev
    const pausedReject = advanceRoomWorkflowOnNodeOutput(
      resumedToQa.state,
      "**Not approved**\nFix edge case",
    );
    expect(pausedReject.state.status).toBe("waiting_step_confirm");
    expect(pausedReject.state.pendingStepAdvance?.isRejectRetry).toBe(true);
    expect(pausedReject.state.pendingStepAdvance?.dispatchTargetMemberKeys).toEqual(["dev"]);

    // Turning stepByStep off mid-flight lets subsequent steps complete automatically
    const autoContinued = continueWorkflowAfterStepConfirm({
      ...pausedReject.state,
      stepByStep: false,
    });
    expect(autoContinued.state.status).toBe("running");
    const autoToQa = advanceRoomWorkflowOnNodeOutput(autoContinued.state, "Fixed edge case");
    expect(autoToQa.state.status).toBe("running");
    expect(autoToQa.dispatchTargetMemberKeys).toEqual(["qa"]);
    const autoToPm = advanceRoomWorkflowOnNodeOutput(autoToQa.state, "**Approved**");
    expect(autoToPm.state.status).toBe("running");
    expect(autoToPm.dispatchTargetMemberKeys).toEqual(["pm"]);
    const completed = advanceRoomWorkflowOnNodeOutput(autoToPm.state, "All shipped!");
    expect(completed.state.status).toBe("completed");
  });

  it("defers Tier-1 escalation recording during stepByStep pause and drops it if the escalated model disappears before continue", () => {
    const started = startRoomWorkflowRun(
      {
        id: "wf-step-tier1",
        name: "Step Tier-1 Guard",
        budgetTier: "balanced",
        escalationPolicy: "hybrid",
        stepByStepDefault: true,
        nodes: [
          { id: "dev", kind: "handoff", label: "Implement", memberKeys: ["dev"] },
          {
            id: "qa",
            kind: "review",
            label: "QA Audit",
            memberKeys: ["qa"],
            rejectTargetMemberKey: "dev",
            maxRejectRounds: 3,
          },
        ],
      },
      "Fix race bug",
    );
    const highSpec = {
      driverKind: "codex" as const,
      model: "gpt-6.2-sol",
      effort: "high" as const,
      serviceTier: "default" as const,
      displayName: "GPT-6.2-Sol (high)",
    };

    const p1 = advanceRoomWorkflowOnNodeOutput(started, "Draft 1");
    const c1 = continueWorkflowAfterStepConfirm(p1.state);
    const r1 = advanceRoomWorkflowOnNodeOutput(c1.state, "**Not approved**\nRound 1", {
      targetModelSpec: highSpec,
    });
    const c2 = continueWorkflowAfterStepConfirm(r1.state);
    const p2 = advanceRoomWorkflowOnNodeOutput(c2.state, "Draft 2");
    const c3 = continueWorkflowAfterStepConfirm(p2.state);

    // Round 2 reject pauses at waiting_step_confirm: must NOT record tier1_escalated yet!
    const r2 = advanceRoomWorkflowOnNodeOutput(c3.state, "**Not approved**\nRound 2", {
      targetModelSpec: highSpec,
      canUseEscalatedModel: () => true,
    });
    expect(r2.state.status).toBe("waiting_step_confirm");
    expect(r2.state.pendingStepAdvance?.tier1EscalatedModel?.effort).toBe("xhigh");
    expect(r2.state.tier1EscalatedNodes).toEqual([]);
    expect(r2.state.events.some((event) => event.kind === "tier1_escalated")).toBe(false);

    // Case A: xhigh disappears before Boss clicks Continue -> no escalation event, null model override
    const resumedUnavailable = continueWorkflowAfterStepConfirm(r2.state, undefined, undefined, {
      canUseEscalatedModel: () => false,
    });
    expect(resumedUnavailable.tier1EscalatedModel).toBeNull();
    expect(resumedUnavailable.state.tier1EscalatedNodes).toEqual([]);
    expect(resumedUnavailable.state.events.some((event) => event.kind === "tier1_escalated")).toBe(
      false,
    );

    // Case B: xhigh stays available when Boss clicks Continue -> records event & escalates
    const resumedAvailable = continueWorkflowAfterStepConfirm(r2.state, undefined, undefined, {
      canUseEscalatedModel: () => true,
    });
    expect(resumedAvailable.tier1EscalatedModel?.effort).toBe("xhigh");
    expect(resumedAvailable.state.tier1EscalatedNodes).toEqual(["qa"]);
    expect(resumedAvailable.state.events.some((event) => event.kind === "tier1_escalated")).toBe(
      true,
    );
  });

  it("retries the current step from failed or waiting_escalation while preserving prior outputs", () => {
    const started = startRoomWorkflowRun(SAMPLE_WORKFLOW, "Build workflow board");
    const afterRace = advanceRoomWorkflowOnNodeOutput(started, "Proposal A");
    const toUi = resolveWorkflowRaceDecision(afterRace.state, "Picked Proposal A");
    const toDev = advanceRoomWorkflowOnNodeOutput(toUi.state, "UI layout approved");
    const toQa = advanceRoomWorkflowOnNodeOutput(toDev.state, "Dev implemented board");

    const failedAtQa = {
      ...toQa.state,
      status: "failed" as const,
    };

    const retried = retryCurrentWorkflowStepState(failedAtQa, "2026-12-15T01:00:00.000Z");
    expect(retried).not.toBeNull();
    expect(retried?.state.status).toBe("running");
    expect(retried?.state.currentNodeIndex).toBe(toQa.state.currentNodeIndex);
    expect(retried?.state.outputsByNodeId).toEqual(toQa.state.outputsByNodeId);
    expect(retried?.dispatchTargetMemberKeys).toEqual(["qa"]);
    expect(retried?.dispatchPrompt).toContain("Dev implemented board");
    expect(retried?.state.events.length).toBe(failedAtQa.events.length + 1);
    expect(retried?.state.events.at(-1)?.kind).toBe("handoff");

    // Completed or cancelled workflows cannot be retried.
    expect(retryCurrentWorkflowStepState({ ...toQa.state, status: "completed" })).toBeNull();
    expect(retryCurrentWorkflowStepState({ ...toQa.state, status: "cancelled" })).toBeNull();
  });
});
