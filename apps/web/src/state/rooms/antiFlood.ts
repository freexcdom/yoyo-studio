import {
  getClientSettings,
  persistClientSettingsPatch,
  useClientSettings,
} from "../../hooks/useSettings";
import { extractArtifactsFromMarkdown } from "../../lib/artifactWall";
import { formatStepDurationMs } from "../../lib/commandHumanizer";
import { truncateText } from "./mentions";
import type {
  RoomAssistantMessage,
  RoomDeliveryRecord,
  RoomTimelineMessage,
  RoomUserMessage,
} from "./types";
import { parseReviewVerdict } from "./workflowEngine";

export type RoomMessageRoleTier =
  | "final_delivery"
  | "race_result"
  | "decision_required"
  | "workflow_process"
  | "streaming";

export interface RoomAssistantAntiFloodMeta {
  readonly messageId: string;
  readonly tier: RoomMessageRoleTier;
  readonly isWorkflowMessage: boolean;
  readonly collapsibleByDefault: boolean;
  readonly collapsed: boolean;
  readonly stageLabel: string | null;
  readonly stageIndex: number | null;
  readonly totalStages: number | null;
  readonly durationMs: number | null;
  readonly formattedDuration: string | null;
  readonly oneLineSummary: string;
  readonly artifactCount: number;
  readonly isReviewRejected: boolean;
}

export interface ParsedWorkflowStepTag {
  readonly kind: string | null;
  readonly nodeIndex: number;
  readonly eventCount: number;
}

export interface ClassifyRoomAntiFloodOptions {
  readonly compactWorkflowView?: boolean | undefined;
  readonly expandedMessageIds?: ReadonlySet<string> | undefined;
  readonly minCharsToFold?: number | undefined;
  readonly minLinesToFold?: number | undefined;
}

const DEFAULT_MIN_CHARS_TO_FOLD = 120;
const DEFAULT_MIN_LINES_TO_FOLD = 3;
const DEFAULT_SUMMARY_MAX_CHARS = 110;

export function getRoomCompactWorkflowView(): boolean {
  return getClientSettings().roomCompactWorkflowView;
}

export function useRoomCompactWorkflowView(): boolean {
  return useClientSettings((settings) => settings.roomCompactWorkflowView);
}

export function setRoomCompactWorkflowView(enabled: boolean): Promise<void> {
  return persistClientSettingsPatch({ roomCompactWorkflowView: enabled });
}

export function parseWorkflowStepNodeIndex(
  workflowStepTag: string | undefined,
): ParsedWorkflowStepTag | null {
  if (!workflowStepTag) return null;
  const typed = /^wf:([a-z_]+):(\d+):(\d+)$/u.exec(workflowStepTag);
  if (typed) {
    return {
      kind: typed[1]!,
      nodeIndex: Number(typed[2]),
      eventCount: Number(typed[3]),
    };
  }
  const legacy = /^wf:(\d+):(\d+)$/u.exec(workflowStepTag);
  if (legacy) {
    return {
      kind: null,
      nodeIndex: Number(legacy[1]),
      eventCount: Number(legacy[2]),
    };
  }
  return null;
}

export function extractOneLineHumanSummary(
  text: string,
  maxChars = DEFAULT_SUMMARY_MAX_CHARS,
): string {
  const withoutCodeFences = text.replace(/```[\s\S]*?```/gu, "\n");
  for (const rawLine of withoutCodeFences.split(/\r?\n/u)) {
    const cleaned = rawLine
      .trim()
      .replace(/^#{1,6}\s+/u, "")
      .replace(/^>\s+/u, "")
      .replace(/^(?:[-*+]|\d+\.)\s+/u, "")
      .replace(/\*{1,2}([^*]+)\*{1,2}/gu, "$1")
      .replace(/`([^`]+)`/gu, "$1")
      .replace(/\s+/gu, " ")
      .trim();
    if (!cleaned) continue;
    if (/^[-=_*]{3,}$/u.test(cleaned)) continue;
    if (/^\[(?:Auto-Handoff|Auto-Review|Auto-Fix|Workflow Stage)\b[^\]]*\]$/iu.test(cleaned)) {
      continue;
    }
    return truncateText(cleaned, maxChars);
  }
  const fallback = text.replace(/\s+/gu, " ").trim();
  return truncateText(fallback, maxChars);
}

function computeDeliveryDurationMs(delivery: RoomDeliveryRecord | undefined): number | null {
  if (!delivery?.startedAt) return null;
  const startMs = Date.parse(delivery.startedAt);
  const endMs = Date.parse(delivery.completedAt ?? delivery.updatedAt);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) {
    return null;
  }
  return Math.round(endMs - startMs);
}

function countConcreteArtifactsInMessage(message: RoomAssistantMessage): number {
  const items = extractArtifactsFromMarkdown({
    text: message.text,
    createdAt: message.createdAt,
    sourceMessageId: message.id,
    sourceRole: "assistant",
    sourceAlias: message.alias,
    sourceMemberKey: message.memberKey,
    environmentId: message.ref.environmentId,
    threadId: message.ref.threadId,
  });
  return items.filter((item) => item.kind !== "report").length;
}

function findMatchingDelivery(
  user: RoomUserMessage,
  message: RoomAssistantMessage,
): RoomDeliveryRecord | undefined {
  return (
    user.deliveries.find(
      (delivery) => delivery.memberKey === message.memberKey && delivery.runId === message.runId,
    ) ?? user.deliveries.findLast((delivery) => delivery.memberKey === message.memberKey)
  );
}

export function classifyRoomTimelineAntiFlood(
  timeline: readonly RoomTimelineMessage[],
  options?: ClassifyRoomAntiFloodOptions,
): ReadonlyMap<string, RoomAssistantAntiFloodMeta> {
  const compactWorkflowView = options?.compactWorkflowView ?? true;
  const expandedMessageIds = options?.expandedMessageIds;
  const minCharsToFold = options?.minCharsToFold ?? DEFAULT_MIN_CHARS_TO_FOLD;
  const minLinesToFold = options?.minLinesToFold ?? DEFAULT_MIN_LINES_TO_FOLD;

  const userById = new Map<string, RoomUserMessage>();
  const latestDeliveryStepTagByUserId = new Map<string, string>();
  for (const entry of timeline) {
    if (entry.kind !== "user") continue;
    userById.set(entry.id, entry);
    if (entry.workflowRun) {
      const lastWorkflowDelivery = entry.deliveries.findLast(
        (delivery) => delivery.workflowStepTag !== undefined,
      );
      if (lastWorkflowDelivery?.workflowStepTag) {
        latestDeliveryStepTagByUserId.set(entry.id, lastWorkflowDelivery.workflowStepTag);
      }
    }
  }

  const result = new Map<string, RoomAssistantAntiFloodMeta>();

  for (const entry of timeline) {
    if (entry.kind !== "assistant") continue;
    const summary = extractOneLineHumanSummary(entry.text);
    const parentUser =
      !entry.fromStandaloneThread && entry.triggerUserMessageId
        ? userById.get(entry.triggerUserMessageId)
        : undefined;
    const workflowRun = parentUser?.workflowRun;

    if (entry.streaming) {
      result.set(entry.id, {
        messageId: entry.id,
        tier: "streaming",
        isWorkflowMessage: workflowRun !== undefined,
        collapsibleByDefault: false,
        collapsed: false,
        stageLabel: workflowRun?.nodes[workflowRun.currentNodeIndex]?.label ?? null,
        stageIndex: workflowRun ? workflowRun.currentNodeIndex : null,
        totalStages: workflowRun ? workflowRun.nodes.length : null,
        durationMs: null,
        formattedDuration: null,
        oneLineSummary: summary,
        artifactCount: 0,
        isReviewRejected: false,
      });
      continue;
    }

    if (!parentUser || !workflowRun) {
      result.set(entry.id, {
        messageId: entry.id,
        tier: "final_delivery",
        isWorkflowMessage: false,
        collapsibleByDefault: false,
        collapsed: false,
        stageLabel: null,
        stageIndex: null,
        totalStages: null,
        durationMs: null,
        formattedDuration: null,
        oneLineSummary: summary,
        artifactCount: countConcreteArtifactsInMessage(entry),
        isReviewRejected: false,
      });
      continue;
    }

    const delivery = findMatchingDelivery(parentUser, entry);
    const parsedStep = parseWorkflowStepNodeIndex(delivery?.workflowStepTag);
    const stageIndex = parsedStep?.nodeIndex ?? null;
    const stageNode = stageIndex !== null ? workflowRun.nodes[stageIndex] : undefined;
    const stageLabel = stageNode?.label ?? null;
    const durationMs = computeDeliveryDurationMs(delivery);
    const formattedDuration = formatStepDurationMs(durationMs);
    const artifactCount = countConcreteArtifactsInMessage(entry);
    const isReviewRejected =
      stageNode?.kind === "review" && parseReviewVerdict(entry.text) === "rejected";
    const latestStepTag = latestDeliveryStepTagByUserId.get(parentUser.id);
    const isLatestStepInWorkflow =
      delivery?.workflowStepTag !== undefined && delivery.workflowStepTag === latestStepTag;

    let tier: RoomMessageRoleTier = "workflow_process";
    if (parsedStep?.kind === "race" || stageNode?.kind === "race") {
      tier = "race_result";
    } else if (
      (workflowRun.status === "waiting_escalation" ||
        workflowRun.status === "waiting_human_gate" ||
        workflowRun.status === "waiting_step_confirm") &&
      isLatestStepInWorkflow
    ) {
      tier = "decision_required";
    } else if (workflowRun.status === "completed" && isLatestStepInWorkflow) {
      tier = "final_delivery";
    }

    const trimmed = entry.text.trim();
    const lineCount = trimmed.length === 0 ? 0 : trimmed.split(/\r?\n/u).length;
    const isSubstantial = trimmed.length >= minCharsToFold || lineCount >= minLinesToFold;
    const collapsibleByDefault = tier === "workflow_process" && isSubstantial;
    const collapsed =
      compactWorkflowView && collapsibleByDefault && !(expandedMessageIds?.has(entry.id) ?? false);

    result.set(entry.id, {
      messageId: entry.id,
      tier,
      isWorkflowMessage: true,
      collapsibleByDefault,
      collapsed,
      stageLabel,
      stageIndex,
      totalStages: workflowRun.nodes.length,
      durationMs,
      formattedDuration,
      oneLineSummary: summary,
      artifactCount,
      isReviewRejected,
    });
  }

  return result;
}

export function countCollapsibleWorkflowMessages(
  metaByMessageId: ReadonlyMap<string, RoomAssistantAntiFloodMeta>,
): { readonly collapsibleCount: number; readonly collapsedCount: number } {
  let collapsibleCount = 0;
  let collapsedCount = 0;
  for (const meta of metaByMessageId.values()) {
    if (meta.collapsibleByDefault) collapsibleCount += 1;
    if (meta.collapsed) collapsedCount += 1;
  }
  return { collapsibleCount, collapsedCount };
}
