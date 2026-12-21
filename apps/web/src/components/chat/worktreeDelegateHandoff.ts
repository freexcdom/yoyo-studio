import {
  ROLE_PROFILE_MAX_BYTES,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import { msg } from "gt-react";

import { m, type MessageResolver } from "~/i18n/messages";

const SUMMARY_MAX_CHARS = 240;
const DECISION_ITEM_MAX_CHARS = 180;
const MAX_HANDOFF_DECISIONS = 3;
const EXPANDABLE_EXTRA_CHARS = 24;

export function truncateDelegateSummary(text: string): string {
  return truncateText(text, SUMMARY_MAX_CHARS);
}

const utf8Encoder = new TextEncoder();

export const WORKTREE_DELEGATE_PROTOCOL_SECTION = [
  "## Working Protocol",
  "- Handle routine Q&A, quick diagnostics, and priority decisions directly in this main thread with concise, evidence-backed answers.",
  "- For heavy multi-file edits or risky verification runs, delegate an isolated `worktree` background subtask so the main checkout stays clean.",
  "- Close every run with a structured brief: key conclusions, files/checks verified, and a `## Decisions Needed` section for any explicit decision items waiting on the owner.",
].join("\n");

export interface DelegateHandoffBrief {
  readonly summary: string | null;
  readonly decisions: readonly string[];
  readonly hasExpandableDetails: boolean;
}

export interface WorktreePendingDecisionItem {
  readonly id: string;
  readonly kind: "runtime_request" | "proposed_plan";
  readonly label: string;
}

export type WorktreeDelegateOrigin = OrchestrationV2Subagent["origin"] | "delegated_task";

export type WorktreeHandoffChildShell = Pick<
  OrchestrationV2ThreadShell,
  | "branch"
  | "worktreePath"
  | "pendingRuntimeRequest"
  | "hasActionableProposedPlan"
  | "linkedPullRequest"
  | "branchPullRequest"
  | "lastError"
>;

export interface WorktreeHandoffCardEligibilityInput {
  readonly origin: WorktreeDelegateOrigin;
  readonly childShell:
    | Pick<
        OrchestrationV2ThreadShell,
        "worktreePath" | "pendingRuntimeRequest" | "hasActionableProposedPlan" | "lastError"
      >
    | null
    | undefined;
  readonly result?: string | null | undefined;
  readonly error?: string | null | undefined;
  readonly decisions?: readonly string[] | undefined;
}

export type AppendWorktreeDelegateProtocolResult =
  | { readonly status: "appended"; readonly content: string }
  | { readonly status: "already_present"; readonly content: string }
  | { readonly status: "too_large"; readonly content: string };

const GENERIC_SUMMARY_HEADING_RE =
  /^(?:summary|conclusion|conclusions|overview|result|results|report|brief|handoff|tl;dr|摘要|结论|总结|核心结论|汇报|概述)$/i;

const DECISION_HEADING_RE =
  /^(?:decisions?\s+needed|pending\s+decisions?|open\s+questions?|needs?\s+(?:decision|confirmation|approval|input)|awaiting\s+(?:decision|confirmation|approval)|待拍板(?:事项)?|待确认(?:事项)?|待审批(?:事项)?|需要确认(?:事项)?|需要拍板(?:事项)?|待决策(?:事项)?)\s*[:：]?$/i;

const INLINE_DECISION_RE =
  /^(?:[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)?(?:\*\*|__)?(?:needs?\s+decision|decision\s+needed|needs?\s+confirmation|open\s+question|待拍板|待确认|需要确认|需要拍板)(?:\*\*|__)?\s*[:：]\s*(?:\*\*|__)?\s*(.+)$/i;

const EMPTY_DECISION_PLACEHOLDER_RE =
  /^(?:none|n\/a|na|nil|no\s+decisions?(?:\s+needed)?|nothing|无|暂无|没有|无待拍板(?:事项)?|无需确认)$/i;

const TRAILING_DECISION_PUNCTUATION_RE = /^[\s*`_~]+|[\s.。!！;；,，、*`_~]+$/g;

const HEADING_LINE_RE = /^(#{1,6})\s+(.+?)\s*#*$/;
const BOLD_HEADING_LINE_RE = /^\*\*([^*]+?)\*\*\s*[:：]?$/;
const LIST_PREFIX_RE = /^(?:[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+|>\s*)/;
const HORIZONTAL_RULE_RE = /^(?:[-*_]\s*){3,}$/;
const FENCE_RE = /^(`{3,}|~{3,})/;

function cleanInlineMarkdown(text: string): string {
  return text
    .replaceAll(/\*\*(.+?)\*\*/g, "$1")
    .replaceAll(/__(.+?)__/g, "$1")
    .replaceAll(/`([^`]+)`/g, "$1")
    .replaceAll(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replaceAll(/\s+/g, " ")
    .trim();
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const slice = text.slice(0, maxChars - 1).trimEnd();
  const lastSpace = slice.lastIndexOf(" ");
  if (lastSpace >= Math.floor(maxChars * 0.65)) {
    return `${slice.slice(0, lastSpace).trimEnd()}…`;
  }
  return `${slice}…`;
}

function parseHeadingText(line: string): { readonly level: number; readonly text: string } | null {
  const mdMatch = HEADING_LINE_RE.exec(line);
  if (mdMatch) {
    return { level: mdMatch[1]!.length, text: cleanInlineMarkdown(mdMatch[2]!) };
  }
  const boldMatch = BOLD_HEADING_LINE_RE.exec(line);
  if (boldMatch) {
    return { level: 6, text: cleanInlineMarkdown(boldMatch[1]!) };
  }
  return null;
}

function pushDecision(
  target: string[],
  seen: Set<string>,
  rawCandidate: string,
): { readonly truncated: boolean; readonly overflowed: boolean } {
  const cleaned = cleanInlineMarkdown(rawCandidate.replace(LIST_PREFIX_RE, ""));
  const placeholderProbe = cleaned.replace(TRAILING_DECISION_PUNCTUATION_RE, "");
  if (placeholderProbe.length === 0 || EMPTY_DECISION_PLACEHOLDER_RE.test(placeholderProbe)) {
    return { truncated: false, overflowed: false };
  }
  const normalizedKey = cleaned.toLowerCase();
  if (seen.has(normalizedKey)) {
    return { truncated: false, overflowed: false };
  }
  if (target.length >= MAX_HANDOFF_DECISIONS) {
    return { truncated: false, overflowed: true };
  }
  seen.add(normalizedKey);
  const truncated = cleaned.length > DECISION_ITEM_MAX_CHARS;
  target.push(truncateText(cleaned, DECISION_ITEM_MAX_CHARS));
  return { truncated, overflowed: false };
}

export function parseDelegateHandoffBrief(
  rawText: string | null | undefined,
): DelegateHandoffBrief {
  const normalized = rawText?.replaceAll("\r\n", "\n").trim() ?? "";
  if (normalized.length === 0) {
    return { summary: null, decisions: [], hasExpandableDetails: false };
  }

  const lines = normalized.split("\n");
  const decisions: string[] = [];
  const seenDecisions = new Set<string>();
  const summaryLines: string[] = [];

  let inFence = false;
  let hasFence = false;
  let inDecisionSection = false;
  let decisionSectionLevel = 0;
  let summaryDone = false;
  let nonEmptyLineCount = 0;
  let hadTruncatedDecision = false;
  let hadOverflowDecision = false;
  let hadOmittedContentLine = false;
  const meaningfulContentLines: string[] = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.length > 0) {
      nonEmptyLineCount += 1;
    }

    if (FENCE_RE.test(trimmed)) {
      inFence = !inFence;
      hasFence = true;
      if (summaryLines.length > 0) {
        summaryDone = true;
      }
      continue;
    }
    if (inFence) continue;

    if (trimmed.length === 0) {
      if (summaryLines.length > 0) {
        summaryDone = true;
      }
      continue;
    }

    if (HORIZONTAL_RULE_RE.test(trimmed)) {
      if (inDecisionSection) {
        inDecisionSection = false;
      }
      if (summaryLines.length > 0) {
        summaryDone = true;
      }
      continue;
    }

    const heading = parseHeadingText(trimmed);
    if (heading !== null) {
      if (DECISION_HEADING_RE.test(heading.text)) {
        inDecisionSection = true;
        decisionSectionLevel = heading.level;
        if (summaryLines.length > 0) {
          summaryDone = true;
        }
        continue;
      }
      const inlineHeadingDecision = INLINE_DECISION_RE.exec(heading.text);
      if (inlineHeadingDecision) {
        const outcome = pushDecision(decisions, seenDecisions, inlineHeadingDecision[1]!);
        if (outcome.truncated) hadTruncatedDecision = true;
        if (outcome.overflowed) hadOverflowDecision = true;
        const cleanedPayload = cleanInlineMarkdown(inlineHeadingDecision[1]!);
        const placeholderProbe = cleanedPayload.replace(TRAILING_DECISION_PUNCTUATION_RE, "");
        if (placeholderProbe.length > 0 && !EMPTY_DECISION_PLACEHOLDER_RE.test(placeholderProbe)) {
          meaningfulContentLines.push(cleanedPayload);
        }
        if (summaryLines.length > 0) {
          summaryDone = true;
        }
        continue;
      }
      if (inDecisionSection && heading.level <= decisionSectionLevel) {
        inDecisionSection = false;
      }
      const isGenericHeading = GENERIC_SUMMARY_HEADING_RE.test(heading.text);
      if (!isGenericHeading && heading.text.length > 0) {
        meaningfulContentLines.push(heading.text);
      }
      if (!summaryDone) {
        if (summaryLines.length > 0) {
          summaryDone = true;
          if (!isGenericHeading && heading.text.length > 0) {
            hadOmittedContentLine = true;
          }
        } else if (!isGenericHeading && heading.text.length > 0) {
          summaryLines.push(heading.text);
        }
      } else if (!isGenericHeading && heading.text.length > 0) {
        hadOmittedContentLine = true;
      }
      continue;
    }

    const inlineDecision = INLINE_DECISION_RE.exec(trimmed);
    if (inlineDecision) {
      const outcome = pushDecision(decisions, seenDecisions, inlineDecision[1]!);
      if (outcome.truncated) hadTruncatedDecision = true;
      if (outcome.overflowed) hadOverflowDecision = true;
      const cleanedPayload = cleanInlineMarkdown(inlineDecision[1]!);
      const placeholderProbe = cleanedPayload.replace(TRAILING_DECISION_PUNCTUATION_RE, "");
      if (placeholderProbe.length > 0 && !EMPTY_DECISION_PLACEHOLDER_RE.test(placeholderProbe)) {
        meaningfulContentLines.push(cleanedPayload);
      }
      if (summaryLines.length > 0) {
        summaryDone = true;
      }
      continue;
    }

    if (inDecisionSection) {
      const outcome = pushDecision(decisions, seenDecisions, trimmed);
      if (outcome.truncated) hadTruncatedDecision = true;
      if (outcome.overflowed) hadOverflowDecision = true;
      const cleanedItem = cleanInlineMarkdown(trimmed.replace(LIST_PREFIX_RE, ""));
      const placeholderProbe = cleanedItem.replace(TRAILING_DECISION_PUNCTUATION_RE, "");
      if (placeholderProbe.length > 0 && !EMPTY_DECISION_PLACEHOLDER_RE.test(placeholderProbe)) {
        meaningfulContentLines.push(cleanedItem);
      }
      continue;
    }

    const cleanedBody = cleanInlineMarkdown(trimmed.replace(LIST_PREFIX_RE, ""));
    if (cleanedBody.length > 0) {
      meaningfulContentLines.push(cleanedBody);
    }
    if (!summaryDone) {
      if (cleanedBody.length > 0) {
        summaryLines.push(cleanedBody);
      }
    } else if (cleanedBody.length > 0) {
      hadOmittedContentLine = true;
    }
  }

  const rawSummary =
    summaryLines.length > 0
      ? summaryLines.join(" ")
      : decisions.length > 0
        ? decisions[0]!
        : cleanInlineMarkdown(normalized.replace(/^#{1,6}\s+/gm, ""));

  const wasTruncated = rawSummary.length > SUMMARY_MAX_CHARS;
  const summary = rawSummary.length > 0 ? truncateText(rawSummary, SUMMARY_MAX_CHARS) : null;
  // Completeness invariant: every meaningful content line in the report must appear as an
  // exact displayed unit (never substring-matched, so "不回滚" never masks omitted "回滚").
  const visibleCollapsedUnits = new Set<string>(decisions);
  if (summary !== null) {
    visibleCollapsedUnits.add(summary);
    if (!wasTruncated) {
      for (const line of summaryLines) {
        visibleCollapsedUnits.add(line);
      }
    }
  }
  const hasUnshownMeaningfulLine = meaningfulContentLines.some(
    (line) => !visibleCollapsedUnits.has(line),
  );
  const hasMultipleParagraphs = /\n\s*\n/.test(normalized);
  const hasExpandableDetails =
    summary !== null &&
    (wasTruncated ||
      hadTruncatedDecision ||
      hadOverflowDecision ||
      hadOmittedContentLine ||
      hasUnshownMeaningfulLine ||
      normalized.length > summary.length + EXPANDABLE_EXTRA_CHARS ||
      hasMultipleParagraphs ||
      hasFence ||
      nonEmptyLineCount > 2);

  return {
    summary,
    decisions,
    hasExpandableDetails,
  };
}

export function extractWorktreeLabel(
  branch: string | null | undefined,
  worktreePath: string | null | undefined,
): string | null {
  const trimmedBranch = branch?.trim();
  if (trimmedBranch && trimmedBranch.length > 0) {
    return trimmedBranch;
  }
  const trimmedPath = worktreePath?.trim();
  if (!trimmedPath || trimmedPath.length === 0) {
    return null;
  }
  const withoutTrailingSlash = trimmedPath.replace(/[/\\]+$/, "");
  if (withoutTrailingSlash.length === 0) {
    return trimmedPath;
  }
  const segments = withoutTrailingSlash.split(/[/\\]+/).filter((segment) => segment.length > 0);
  const lastSegment = segments.at(-1);
  return lastSegment ?? trimmedPath;
}

const RUNTIME_REQUEST_LABELS = {
  userOnlyAuthRefresh: msg("Sign-in or credential refresh waiting for your confirmation"),
  userOnlySecret: msg("Owner-only secret or confirmation waiting for your input"),
  command: msg("Command execution approval required"),
  fileChange: msg("File edit approval required"),
  fileRead: msg("File access approval required"),
  permission: msg("Permission approval required"),
  userInput: msg("Clarifying question waiting for your answer"),
  mcpElicitation: msg("Tool confirmation waiting for your input"),
  dynamicToolCall: msg("Tool call approval required"),
  authRefresh: msg("Authentication refresh required"),
  proposedPlan: msg("Proposed execution plan waiting for your review"),
} as const;

export function derivePendingDecisionItems(
  childShell:
    | Pick<OrchestrationV2ThreadShell, "pendingRuntimeRequest" | "hasActionableProposedPlan">
    | null
    | undefined,
  resolve: MessageResolver = m,
): readonly WorktreePendingDecisionItem[] {
  if (childShell == null) return [];
  const items: WorktreePendingDecisionItem[] = [];

  const pendingRequest = childShell.pendingRuntimeRequest;
  if (pendingRequest !== null) {
    let messageKey: string;
    if (pendingRequest.userOnly === true) {
      messageKey =
        pendingRequest.kind === "auth_refresh"
          ? RUNTIME_REQUEST_LABELS.userOnlyAuthRefresh
          : RUNTIME_REQUEST_LABELS.userOnlySecret;
    } else {
      switch (pendingRequest.kind) {
        case "command":
          messageKey = RUNTIME_REQUEST_LABELS.command;
          break;
        case "file-change":
          messageKey = RUNTIME_REQUEST_LABELS.fileChange;
          break;
        case "file-read":
          messageKey = RUNTIME_REQUEST_LABELS.fileRead;
          break;
        case "permission":
          messageKey = RUNTIME_REQUEST_LABELS.permission;
          break;
        case "user_input":
          messageKey = RUNTIME_REQUEST_LABELS.userInput;
          break;
        case "mcp-elicitation":
          messageKey = RUNTIME_REQUEST_LABELS.mcpElicitation;
          break;
        case "dynamic_tool_call":
          messageKey = RUNTIME_REQUEST_LABELS.dynamicToolCall;
          break;
        case "auth_refresh":
          messageKey = RUNTIME_REQUEST_LABELS.authRefresh;
          break;
      }
    }
    items.push({
      id: `runtime-request:${pendingRequest.id}`,
      kind: "runtime_request",
      label: resolve(messageKey),
    });
  }

  if (childShell.hasActionableProposedPlan === true) {
    items.push({
      id: "proposed-plan",
      kind: "proposed_plan",
      label: resolve(RUNTIME_REQUEST_LABELS.proposedPlan),
    });
  }

  return items;
}

export function shouldRenderWorktreeHandoffCard(
  input: WorktreeHandoffCardEligibilityInput,
): boolean {
  const { childShell, origin } = input;
  if (childShell?.worktreePath != null && childShell.worktreePath.trim().length > 0) {
    return true;
  }
  if (
    childShell != null &&
    (childShell.pendingRuntimeRequest !== null || childShell.hasActionableProposedPlan === true)
  ) {
    return true;
  }
  const isDelegated = origin === "app_owned" || origin === "delegated_task";
  if (!isDelegated) {
    return false;
  }
  const hasResult = (input.result?.trim().length ?? 0) > 0;
  const hasError =
    (input.error?.trim().length ?? 0) > 0 || (childShell?.lastError?.trim().length ?? 0) > 0;
  const hasDecisions = (input.decisions?.length ?? 0) > 0;
  return hasResult || hasError || hasDecisions;
}

export function scopeChildShellForSubagent(
  childShell: WorktreeHandoffChildShell | null | undefined,
  ownsLiveShellState: boolean,
): WorktreeHandoffChildShell | null {
  if (childShell == null) return null;
  if (ownsLiveShellState) return childShell;
  return {
    ...childShell,
    pendingRuntimeRequest: null,
    hasActionableProposedPlan: false,
    lastError: null,
  };
}

const WORKING_PROTOCOL_HEADING_RE =
  /^(#{1,6})\s+(?:working\s+protocol(?:\b|$)|(?:工作协议|协作协议)(?:$|\s|[:：—–\-(（]))/i;
const WORKTREE_DELEGATION_KEYWORD_RE = /\bworktree\b/i;
const DELEGATION_INTENT_RE =
  /(?:\b(?:delegate|delegat\w*|subtask|background|handoff|decisions?\s+needed)\b|委派|子任务|待拍板)/i;

function hasWorktreeDelegateProtocol(currentSoul: string): boolean {
  const normalized = currentSoul.replaceAll("\r\n", "\n");
  if (normalized.includes(WORKTREE_DELEGATE_PROTOCOL_SECTION)) {
    return true;
  }
  const lines = normalized.split("\n");
  let inProtocolSection = false;
  let sectionLevel = 0;
  let sectionBody = "";

  for (const line of lines) {
    const trimmed = line.trim();
    const protocolMatch = WORKING_PROTOCOL_HEADING_RE.exec(trimmed);
    if (protocolMatch) {
      inProtocolSection = true;
      sectionLevel = protocolMatch[1]!.length;
      continue;
    }
    if (inProtocolSection) {
      const headingMatch = HEADING_LINE_RE.exec(trimmed);
      if (headingMatch && headingMatch[1]!.length <= sectionLevel) {
        if (
          WORKTREE_DELEGATION_KEYWORD_RE.test(sectionBody) &&
          DELEGATION_INTENT_RE.test(sectionBody)
        ) {
          return true;
        }
        inProtocolSection = false;
        sectionBody = "";
        continue;
      }
      sectionBody += `\n${trimmed}`;
    }
  }

  return (
    inProtocolSection &&
    WORKTREE_DELEGATION_KEYWORD_RE.test(sectionBody) &&
    DELEGATION_INTENT_RE.test(sectionBody)
  );
}

export function appendWorktreeDelegateProtocol(
  currentSoul: string,
): AppendWorktreeDelegateProtocolResult {
  if (hasWorktreeDelegateProtocol(currentSoul)) {
    return { status: "already_present", content: currentSoul };
  }

  const trimmed = currentSoul.trimEnd();
  const nextContent =
    trimmed.length === 0
      ? `${WORKTREE_DELEGATE_PROTOCOL_SECTION}\n`
      : `${trimmed}\n\n${WORKTREE_DELEGATE_PROTOCOL_SECTION}\n`;

  if (utf8Encoder.encode(nextContent).byteLength > ROLE_PROFILE_MAX_BYTES) {
    return { status: "too_large", content: currentSoul };
  }

  return { status: "appended", content: nextContent };
}
