import { ROLE_PROFILE_MAX_BYTES, RuntimeRequestId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  WORKTREE_DELEGATE_PROTOCOL_SECTION,
  appendWorktreeDelegateProtocol,
  derivePendingDecisionItems,
  extractWorktreeLabel,
  parseDelegateHandoffBrief,
  shouldRenderWorktreeHandoffCard,
} from "./worktreeDelegateHandoff";

const NOW = DateTime.makeUnsafe("2026-12-15T09:00:00.000Z");

describe("worktreeDelegateHandoff", () => {
  describe("parseDelegateHandoffBrief", () => {
    it("returns empty brief for null, undefined, or whitespace input", () => {
      expect(parseDelegateHandoffBrief(null)).toEqual({
        summary: null,
        decisions: [],
        hasExpandableDetails: false,
      });
      expect(parseDelegateHandoffBrief("   \n\t  ")).toEqual({
        summary: null,
        decisions: [],
        hasExpandableDetails: false,
      });
    });

    it("keeps short single-line summaries non-expandable", () => {
      expect(parseDelegateHandoffBrief("Final implementation report")).toEqual({
        summary: "Final implementation report",
        decisions: [],
        hasExpandableDetails: false,
      });
    });

    it("extracts conclusion summary, up to 3 decisions from structured headings and inline markers, and ignores code fences", () => {
      const report = [
        "## Summary",
        "Refactored the **checkout pipeline** into isolated `worktree` tasks with zero regressions.",
        "",
        "```md",
        "## Decisions Needed",
        "- Fake decision inside fenced code block",
        "```",
        "",
        "## Decisions Needed",
        "- Approve rollout of the new cache TTL from 5m to 15m",
        "- Confirm whether legacy webhook retries stay enabled",
        "- None",
        "- Pick target branch for cherry-pick",
        "- Fourth item should be capped out",
        "",
        "Needs decision: Fifth inline item should also stay capped",
      ].join("\n");

      const brief = parseDelegateHandoffBrief(report);
      expect(brief.summary).toBe(
        "Refactored the checkout pipeline into isolated worktree tasks with zero regressions.",
      );
      expect(brief.decisions).toEqual([
        "Approve rollout of the new cache TTL from 5m to 15m",
        "Confirm whether legacy webhook retries stay enabled",
        "Pick target branch for cherry-pick",
      ]);
      expect(brief.hasExpandableDetails).toBe(true);
    });

    it("extracts Chinese decision headings and inline markers", () => {
      const report = [
        "# 已完成 Wave 45C 前端改造",
        "",
        "## 待拍板",
        "1. 是否默认折叠超长执行日志",
        "2. 确认是否保留旧版单行样式兜底",
        "",
        "需要确认：审批态是否突出显示警告边框",
      ].join("\n");

      const brief = parseDelegateHandoffBrief(report);
      expect(brief.summary).toBe("已完成 Wave 45C 前端改造");
      expect(brief.decisions).toEqual([
        "是否默认折叠超长执行日志",
        "确认是否保留旧版单行样式兜底",
        "审批态是否突出显示警告边框",
      ]);
      expect(brief.hasExpandableDetails).toBe(true);
    });

    it("truncates overly long first-paragraph summaries to ~240 chars and marks expandable", () => {
      const longParagraph = "Verified ".repeat(45).trim();
      const brief = parseDelegateHandoffBrief(longParagraph);
      expect(brief.summary).not.toBeNull();
      expect(brief.summary!.length).toBeLessThanOrEqual(240);
      expect(brief.summary!.endsWith("…")).toBe(true);
      expect(brief.hasExpandableDetails).toBe(true);
    });
  });

  describe("extractWorktreeLabel", () => {
    it("prefers branch over worktreePath", () => {
      expect(extractWorktreeLabel("feat/wave-45c", "D:\\repo\\.worktrees\\wave-45c")).toBe(
        "feat/wave-45c",
      );
    });

    it("extracts trailing directory name from Windows and POSIX worktree paths when branch is absent", () => {
      expect(extractWorktreeLabel(null, "D:\\work\\yoyo-studio\\.worktrees\\wt-auth\\")).toBe(
        "wt-auth",
      );
      expect(extractWorktreeLabel("  ", "/Users/dev/worktrees/feature-billing/")).toBe(
        "feature-billing",
      );
      expect(extractWorktreeLabel(null, null)).toBeNull();
    });
  });

  describe("derivePendingDecisionItems", () => {
    it("maps real pendingRuntimeRequest kinds, userOnly requests, and actionable proposed plans", () => {
      expect(derivePendingDecisionItems(null)).toEqual([]);

      const approvalItems = derivePendingDecisionItems({
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make("req-cmd"),
          kind: "command",
          createdAt: NOW,
        },
        hasActionableProposedPlan: true,
      });
      expect(approvalItems).toEqual([
        {
          id: "runtime-request:req-cmd",
          kind: "runtime_request",
          label: "Command execution approval required",
        },
        {
          id: "proposed-plan",
          kind: "proposed_plan",
          label: "Proposed execution plan waiting for your review",
        },
      ]);

      const userInputItems = derivePendingDecisionItems({
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make("req-input"),
          kind: "user_input",
          createdAt: NOW,
        },
        hasActionableProposedPlan: false,
      });
      expect(userInputItems[0]?.label).toBe("Clarifying question waiting for your answer");

      const secretItems = derivePendingDecisionItems({
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make("req-secret"),
          kind: "mcp-elicitation",
          createdAt: NOW,
          userOnly: true,
        },
        hasActionableProposedPlan: false,
      });
      expect(secretItems[0]?.label).toBe(
        "Owner-only secret or confirmation waiting for your input",
      );
    });
  });

  describe("shouldRenderWorktreeHandoffCard", () => {
    it("keeps lightweight native subagents without worktree or pending decisions on the compact row", () => {
      expect(
        shouldRenderWorktreeHandoffCard({
          origin: "provider_native",
          childShell: {
            worktreePath: null,
            pendingRuntimeRequest: null,
            hasActionableProposedPlan: false,
            lastError: null,
          },
          result: "Quick grep finished",
        }),
      ).toBe(false);
    });

    it("enables card for isolated worktree tasks, live pending decisions, or delegated tasks with output/errors", () => {
      expect(
        shouldRenderWorktreeHandoffCard({
          origin: "provider_native",
          childShell: {
            worktreePath: "/tmp/wt-1",
            pendingRuntimeRequest: null,
            hasActionableProposedPlan: false,
            lastError: null,
          },
        }),
      ).toBe(true);

      expect(
        shouldRenderWorktreeHandoffCard({
          origin: "provider_native",
          childShell: {
            worktreePath: null,
            pendingRuntimeRequest: {
              id: RuntimeRequestId.make("req-1"),
              kind: "permission",
              createdAt: NOW,
            },
            hasActionableProposedPlan: false,
            lastError: null,
          },
        }),
      ).toBe(true);

      expect(
        shouldRenderWorktreeHandoffCard({
          origin: "delegated_task",
          childShell: null,
          result: "Completed refactor",
        }),
      ).toBe(true);

      expect(
        shouldRenderWorktreeHandoffCard({
          origin: "app_owned",
          childShell: null,
          result: null,
          error: "Build failed",
        }),
      ).toBe(true);

      expect(
        shouldRenderWorktreeHandoffCard({
          origin: "app_owned",
          childShell: null,
          result: null,
          error: null,
          decisions: [],
        }),
      ).toBe(false);
    });
  });

  describe("appendWorktreeDelegateProtocol", () => {
    it("appends protocol cleanly to empty or existing SOUL.md and stays idempotent on repeat", () => {
      const first = appendWorktreeDelegateProtocol(
        "# SOUL: Release Captain\n\n## Mission\n- Ship safely.",
      );
      expect(first.status).toBe("appended");
      expect(first.content).toContain("## Working Protocol");
      expect(first.content).toContain("worktree");
      expect(first.content).toContain("## Decisions Needed");

      const second = appendWorktreeDelegateProtocol(first.content);
      expect(second).toEqual({
        status: "already_present",
        content: first.content,
      });
    });

    it("appends even when starter template has a generic Working Protocol without worktree delegation, and detects Wave 45B protocol as already present", () => {
      const starterSoul = [
        "# SOUL: Standing Role",
        "",
        "## Working Protocol",
        "- Specify preferred verification steps and handoff format.",
      ].join("\n");
      const appended = appendWorktreeDelegateProtocol(starterSoul);
      expect(appended.status).toBe("appended");

      const wave45bSoul = [
        "# SOUL: Bug Triage",
        "",
        "## Working Protocol",
        "- Handle routine Q&A directly.",
        "- For heavy multi-file edits, delegate an isolated `worktree` background subtask.",
      ].join("\n");
      expect(appendWorktreeDelegateProtocol(wave45bSoul)).toEqual({
        status: "already_present",
        content: wave45bSoul,
      });
    });

    it("rejects appending when result would exceed ROLE_PROFILE_MAX_BYTES without mutating content", () => {
      const nearLimit = "A".repeat(
        ROLE_PROFILE_MAX_BYTES -
          new TextEncoder().encode(WORKTREE_DELEGATE_PROTOCOL_SECTION).byteLength +
          10,
      );
      const result = appendWorktreeDelegateProtocol(nearLimit);
      expect(result).toEqual({
        status: "too_large",
        content: nearLimit,
      });
    });

    it("detects Chinese Working Protocol / Collaboration Protocol headings with worktree delegation as already present", () => {
      const zhProtocol = [
        "# SOUL: 研发专员",
        "",
        "## 工作协议",
        "- 重度改动优先委派独立 worktree 后台子任务，主线程只汇报结论与待拍板项。",
      ].join("\n");
      expect(appendWorktreeDelegateProtocol(zhProtocol)).toEqual({
        status: "already_present",
        content: zhProtocol,
      });

      const zhCollab = [
        "# SOUL: 架构专员",
        "",
        "## 协作协议：主聊与委派",
        "- 复杂修改通过 worktree 子任务执行。",
      ].join("\n");
      expect(appendWorktreeDelegateProtocol(zhCollab)).toEqual({
        status: "already_present",
        content: zhCollab,
      });
    });
  });

  describe("truncation and Chinese empty-decision edge cases", () => {
    it("marks any truncated summary (e.g. 250 chars) as expandable so full report stays accessible", () => {
      const raw = `${"x".repeat(239)}DO NOT SHIP`;
      expect(raw.length).toBe(250);
      const brief = parseDelegateHandoffBrief(raw);
      expect(brief.summary).toBe(`${"x".repeat(239)}…`);
      expect(brief.summary).not.toContain("DO NOT SHIP");
      expect(brief.hasExpandableDetails).toBe(true);
    });

    it("marks omitted bold second lines and truncated decision tails (179-250 chars across prefixes) as expandable while keeping short single-line reports non-expandable", () => {
      // Short single-line stays clean with no expand toggle.
      expect(parseDelegateHandoffBrief("Checks passed.").hasExpandableDetails).toBe(false);

      // Bold second line omitted from summary MUST stay expandable so critical verdict is never hidden.
      const boldVerdict = parseDelegateHandoffBrief("检查通过\n**禁止发布**");
      expect(boldVerdict.summary).toBe("检查通过");
      expect(boldVerdict.hasExpandableDetails).toBe(true);

      // Sweep 179..250 char decision bodies across all 4 prefix shapes: whenever tail is truncated,
      // hasExpandableDetails MUST be true.
      const prefixes = [
        "## 待拍板\n- ",
        "待拍板：",
        "## Decisions Needed\n- ",
        "## Open Questions\n- ",
      ];
      for (const prefix of prefixes) {
        for (let len = 179; len <= 250; len += 1) {
          const tail = "禁止发布";
          const body = `${"甲".repeat(Math.max(0, len - tail.length))}${tail}`;
          const brief = parseDelegateHandoffBrief(`${prefix}${body}`);
          const tailVisibleInDecision = brief.decisions[0]?.includes(tail) ?? false;
          if (!tailVisibleInDecision) {
            expect(brief.hasExpandableDetails).toBe(true);
          }
        }
      }
    });

    it("filters Chinese empty decision placeholders with full-width punctuation or bold colon wrappers", () => {
      const zhSectionEmpty = ["## 核心结论", "全部门禁已通过。", "", "## 待拍板", "- 无。"].join(
        "\n",
      );
      expect(parseDelegateHandoffBrief(zhSectionEmpty).decisions).toEqual([]);

      const zhInlineBoldEmpty = ["全部门禁已通过。", "**待拍板：** 无"].join("\n");
      expect(parseDelegateHandoffBrief(zhInlineBoldEmpty).decisions).toEqual([]);

      const zhInlineBoldReal = ["全部门禁已通过。", "**待拍板：** 是否发布到正式环境？"].join("\n");
      expect(parseDelegateHandoffBrief(zhInlineBoldReal).decisions).toEqual([
        "是否发布到正式环境？",
      ]);

      // Heading-style decision lines carrying inline content must extract the payload instead of
      // silently dropping it, and non-label bold sentences containing "待确认" must stay expandable.
      const boldFullDecision = parseDelegateHandoffBrief("检查通过\n**待拍板：禁止发布**");
      expect(boldFullDecision.summary).toBe("检查通过");
      expect(boldFullDecision.decisions).toEqual(["禁止发布"]);

      const headingInlineDecision = parseDelegateHandoffBrief("检查通过\n## 待拍板：禁止发布");
      expect(headingInlineDecision.summary).toBe("检查通过");
      expect(headingInlineDecision.decisions).toEqual(["禁止发布"]);

      const boldSentenceWithKeyword = parseDelegateHandoffBrief(
        "检查通过\n**发布待确认，暂缓上线**",
      );
      expect(boldSentenceWithKeyword.summary).toBe("检查通过");
      expect(boldSentenceWithKeyword.hasExpandableDetails).toBe(true);

      // Empty placeholder inside heading-style inline decision stays filtered out.
      expect(parseDelegateHandoffBrief("检查通过\n**待拍板：无。**").decisions).toEqual([]);
      expect(parseDelegateHandoffBrief("检查通过\n## 待拍板：无").decisions).toEqual([]);
    });
  });
});
