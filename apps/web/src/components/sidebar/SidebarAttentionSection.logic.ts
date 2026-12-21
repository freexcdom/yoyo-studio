import { scopedProjectKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import type { RunId } from "@t3tools/contracts";

import type {
  AgentIslandAttentionItem,
  AgentIslandCompletedItem,
  AgentIslandRunningItem,
  AgentIslandSummary,
} from "../island/agentIslandLogic";

export function taskProjectKey(item: Pick<AgentIslandAttentionItem, "threadRef" | "projectId">) {
  return scopedProjectKey({
    environmentId: item.threadRef.environmentId,
    projectId: item.projectId,
  });
}

export function projectTitlesByKey(
  projects: ReadonlyArray<Pick<EnvironmentProject, "environmentId" | "id" | "title">>,
) {
  return new Map(
    projects.map(({ environmentId, id: projectId, title }) => [
      scopedProjectKey({ environmentId, projectId }),
      title,
    ]),
  );
}

interface TaskProjectGroup {
  readonly key: string;
  readonly running: AgentIslandRunningItem[];
  readonly completed: AgentIslandCompletedItem[];
}

export function groupProjectTasks({
  runningItems,
  completedUnreadItems,
}: Pick<AgentIslandSummary, "runningItems" | "completedUnreadItems">): TaskProjectGroup[] {
  const groups = new Map<string, TaskProjectGroup>();
  function groupFor(item: AgentIslandRunningItem | AgentIslandCompletedItem) {
    const key = taskProjectKey(item);
    const existing = groups.get(key);
    if (existing) return existing;
    const group: TaskProjectGroup = { key, running: [], completed: [] };
    groups.set(key, group);
    return group;
  }

  for (const item of runningItems) groupFor(item).running.push(item);
  for (const item of completedUnreadItems) groupFor(item).completed.push(item);
  return [...groups.values()];
}

export type CompletedReviewTier = "urgent" | "review" | "glance";
export type CompletedReviewReason =
  | "failed"
  | "plan"
  | "changes"
  | "question"
  | "detailed"
  | "quick";

export interface CompletedReviewPriority {
  readonly tier: CompletedReviewTier;
  readonly reason: CompletedReviewReason;
  readonly changedFileCount: number;
}

const FENCED_CODE_BLOCK_RE = /```[\s\S]*?```/g;
const INLINE_LINK_RE = /\[([^\]]+)\]\([^)]+\)/g;
const INLINE_MARKDOWN_RE = /[`*_~>#]/g;
const LEADING_LIST_MARKER_RE = /^(?:[-*+•]|\d+[.)])\s+/;
const DETAILED_REPLY_MIN_CHARS = 360;
const QUESTION_TAIL_WINDOW = 200;

function stripMarkdownToPlainText(markdown: string): string {
  return markdown
    .replace(FENCED_CODE_BLOCK_RE, " ")
    .replace(INLINE_LINK_RE, "$1")
    .replace(/\r\n/g, "\n");
}

export interface VisibleTurnItemTextInput {
  readonly item: {
    readonly type: string;
    readonly runId?: RunId | null | undefined;
    readonly text?: string | null | undefined;
  };
}

export function extractLatestCompletedAssistantText(
  visibleTurnItems: ReadonlyArray<VisibleTurnItemTextInput>,
  runId: RunId | null | undefined,
): string | null {
  let latestFallback: string | null = null;
  for (let index = visibleTurnItems.length - 1; index >= 0; index -= 1) {
    const entry = visibleTurnItems[index]?.item;
    if (!entry || entry.type !== "assistant_message") continue;
    const text = entry.text?.trim();
    if (!text) continue;
    if (runId && entry.runId === runId) return entry.text ?? null;
    if (!runId && latestFallback === null) latestFallback = entry.text ?? null;
  }
  return latestFallback;
}

export function extractCompletedSummaryPreview(
  markdown: string | null | undefined,
  maxLength = 72,
): string | null {
  if (!markdown) return null;
  const plain = stripMarkdownToPlainText(markdown);
  for (const rawLine of plain.split("\n")) {
    const cleaned = rawLine
      .trim()
      .replace(LEADING_LIST_MARKER_RE, "")
      .replace(INLINE_MARKDOWN_RE, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!cleaned || /^[-=]{3,}$/.test(cleaned)) continue;
    if (cleaned.length <= maxLength) return cleaned;
    return `${cleaned.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`;
  }
  return null;
}

interface CheckpointFileCountInput {
  readonly runId: RunId;
  readonly files: ReadonlyArray<unknown>;
  readonly filesTotal?: { readonly count: number } | undefined;
  readonly repositories?:
    | ReadonlyArray<{
        readonly files: ReadonlyArray<unknown>;
        readonly filesTotal?: { readonly count: number } | undefined;
      }>
    | undefined;
}

export function summarizeCheckpointChangedFiles(
  checkpoints: ReadonlyArray<CheckpointFileCountInput>,
  runId: RunId | null | undefined,
): number {
  if (!runId || checkpoints.length === 0) return 0;
  let total = 0;
  for (const checkpoint of checkpoints) {
    if (checkpoint.runId !== runId) continue;
    if (checkpoint.repositories && checkpoint.repositories.length > 0) {
      for (const repo of checkpoint.repositories) {
        total += repo.filesTotal?.count ?? repo.files.length;
      }
    } else {
      total += checkpoint.filesTotal?.count ?? checkpoint.files.length;
    }
  }
  return total;
}

function endsWithQuestionPrompt(markdown: string): boolean {
  const plain = stripMarkdownToPlainText(markdown).trim();
  if (!plain) return false;
  const tail = plain.slice(-QUESTION_TAIL_WINDOW);
  return /[?？]/.test(tail);
}

export function classifyCompletedReviewPriority(input: {
  readonly failed: boolean;
  readonly hasActionableProposedPlan?: boolean | undefined;
  readonly changedFileCount: number;
  readonly assistantText: string | null | undefined;
}): CompletedReviewPriority {
  if (input.failed) {
    return { tier: "urgent", reason: "failed", changedFileCount: input.changedFileCount };
  }
  if (input.hasActionableProposedPlan) {
    return { tier: "review", reason: "plan", changedFileCount: input.changedFileCount };
  }
  if (input.changedFileCount > 0) {
    return { tier: "review", reason: "changes", changedFileCount: input.changedFileCount };
  }
  const text = input.assistantText?.trim() ?? "";
  if (text && endsWithQuestionPrompt(text)) {
    return { tier: "review", reason: "question", changedFileCount: 0 };
  }
  if (text.length >= DETAILED_REPLY_MIN_CHARS) {
    return { tier: "review", reason: "detailed", changedFileCount: 0 };
  }
  return { tier: "glance", reason: "quick", changedFileCount: 0 };
}

function completedItemBaseRank(
  item: Pick<AgentIslandCompletedItem, "failed" | "hasActionableProposedPlan">,
): number {
  if (item.failed) return 0;
  if (item.hasActionableProposedPlan) return 1;
  return 2;
}

export function sortCompletedTasksByPriority(
  items: ReadonlyArray<AgentIslandCompletedItem>,
): AgentIslandCompletedItem[] {
  return [...items].sort(
    (left, right) => completedItemBaseRank(left) - completedItemBaseRank(right),
  );
}

export function nextVisitedTimestampForCompletion(completedAt: string): string {
  const completedMs = Date.parse(completedAt);
  if (Number.isFinite(completedMs)) {
    return new Date(completedMs).toISOString();
  }
  return new Date().toISOString();
}
