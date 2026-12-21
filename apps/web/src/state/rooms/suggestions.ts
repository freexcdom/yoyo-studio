import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { isDelegatedAppThread } from "@t3tools/contracts";

import { isRoomMemberAlias } from "./mentions";
import type { RoomCandidateThread, RoomMember } from "./types";

/**
 * Only live, top-level, non-settled user threads belong in the group-chat member picker and
 * one-click presets. Subagent / delegated tasks, workflow step threads, archived/deleted threads,
 * and settled threads are excluded so ephemeral child runs never clutter the BOT roster.
 */
export function isSelectableRoomCandidateThread(
  thread: Pick<
    EnvironmentThreadShell,
    | "lineage"
    | "delegatedFrom"
    | "workflowRun"
    | "deletedAt"
    | "archivedAt"
    | "settledOverride"
    | "settledAt"
  >,
): boolean {
  if (
    isDelegatedAppThread({
      lineage: thread.lineage,
      delegatedFrom: thread.delegatedFrom ?? undefined,
    })
  ) {
    return false;
  }
  if (thread.workflowRun != null) return false;
  if (thread.deletedAt !== null || thread.archivedAt !== null) return false;
  if (thread.settledOverride === "settled") return false;
  if (thread.settledOverride !== "active" && thread.settledAt !== null) return false;
  return true;
}

const MAX_ALIAS_CHARS = 12;
const MAX_SUGGESTIONS = 8;
const LEADING_TAG_RE = /^(?:【([^】]+)】|\[([^\]]+)\])\s*/u;
const PARENTHETICAL_SUFFIX_RE = /[（(][^）)]*[）)]/gu;
const VALID_ALIAS_CHAR_RE = /[\p{L}\p{N}\p{M}_-]/gu;
const HOST_ROLE_RE =
  /总控|项目经理|群主|主控|统筹|负责人|主管|lead|manager|host|orchestrator|architect|\bpm\b/iu;

export interface RoomPresetSuggestion {
  readonly id: string;
  readonly kind: "prefix" | "project";
  readonly label: string;
  readonly suggestedRoomName: string;
  readonly subtitle?: string;
  readonly candidates: readonly RoomCandidateThread[];
}

function sanitizeAliasFragment(raw: string): string {
  const withoutParens = raw.replace(PARENTHETICAL_SUFFIX_RE, "");
  const cleanPrimary = (withoutParens.match(VALID_ALIAS_CHAR_RE) ?? []).join("");
  if (cleanPrimary.length > 0) return cleanPrimary.slice(0, MAX_ALIAS_CHARS);
  const cleanFallback = (raw.match(VALID_ALIAS_CHAR_RE) ?? []).join("");
  return cleanFallback.slice(0, MAX_ALIAS_CHARS);
}

/**
 * Derives a unique `@alias` guaranteed to satisfy `isRoomMemberAlias`.
 */
export function deriveRoomMemberAlias(title: string, takenLowercase: ReadonlySet<string>): string {
  const stripped = title.replace(LEADING_TAG_RE, "").trim();
  const base = sanitizeAliasFragment(stripped) || sanitizeAliasFragment(title) || "成员";
  const safeBase = isRoomMemberAlias(base) ? base : `${base}角色`;
  let candidate = safeBase;
  let suffix = 2;
  while (takenLowercase.has(candidate.toLowerCase()) || !isRoomMemberAlias(candidate)) {
    const suffixText = String(suffix);
    candidate = `${safeBase.slice(0, Math.max(1, MAX_ALIAS_CHARS - suffixText.length))}${suffixText}`;
    suffix++;
  }
  return candidate;
}

export function pickRecommendedHostKey(members: readonly RoomMember[]): string | null {
  if (members.length === 0) return null;
  const preferred = members.find(
    (member) => HOST_ROLE_RE.test(member.alias) || HOST_ROLE_RE.test(member.fallbackTitle),
  );
  return (preferred ?? members[0])?.key ?? null;
}

function formatSuggestedGroupName(baseLabel: string): string {
  const trimmed = baseLabel.trim();
  if (!trimmed) return "AI群聊";
  return /群$|group$/iu.test(trimmed) ? trimmed : `${trimmed}群`;
}

function candidateSetSignature(candidates: readonly RoomCandidateThread[]): string {
  return candidates
    .map((candidate) => candidate.key)
    .toSorted()
    .join("\u0000");
}

/**
 * Recommends one-click groups from active (non-archived) candidate threads, grouped by
 * `【Tag】` / `[Tag]` title prefixes and by project title.
 */
export function deriveRoomPresetSuggestions(
  candidates: readonly RoomCandidateThread[],
): readonly RoomPresetSuggestion[] {
  const active = candidates.filter((candidate) => !candidate.archived);
  if (active.length < 2) return [];

  const byPrefix = new Map<string, { label: string; items: RoomCandidateThread[] }>();
  const byProject = new Map<string, { label: string; items: RoomCandidateThread[] }>();

  for (const candidate of active) {
    const tagMatch = LEADING_TAG_RE.exec(candidate.title.trim());
    const rawTag = (tagMatch?.[1] ?? tagMatch?.[2] ?? "").trim();
    if (rawTag.length > 0) {
      const normalizedTag = rawTag.toLowerCase();
      const group = byPrefix.get(normalizedTag);
      if (group) group.items.push(candidate);
      else byPrefix.set(normalizedTag, { label: rawTag, items: [candidate] });
    }

    const projectLabel = candidate.projectTitle.trim();
    if (projectLabel.length > 0) {
      const normalizedProject = projectLabel.toLowerCase();
      const group = byProject.get(normalizedProject);
      if (group) group.items.push(candidate);
      else byProject.set(normalizedProject, { label: projectLabel, items: [candidate] });
    }
  }

  const rawSuggestions: Array<RoomPresetSuggestion & { latestUpdatedAt: string }> = [];

  for (const [key, group] of byPrefix) {
    if (group.items.length < 2) continue;
    const projectNames = [
      ...new Set(group.items.map((item) => item.projectTitle.trim()).filter(Boolean)),
    ];
    rawSuggestions.push({
      id: `prefix:${key}`,
      kind: "prefix",
      label: group.label,
      suggestedRoomName: formatSuggestedGroupName(group.label),
      ...(projectNames.length === 1 ? { subtitle: projectNames[0]! } : {}),
      candidates: group.items,
      latestUpdatedAt: group.items.reduce(
        (latest, item) => (item.updatedAt > latest ? item.updatedAt : latest),
        "",
      ),
    });
  }

  for (const [key, group] of byProject) {
    if (group.items.length < 2) continue;
    rawSuggestions.push({
      id: `project:${key}`,
      kind: "project",
      label: group.label,
      suggestedRoomName: formatSuggestedGroupName(group.label),
      candidates: group.items,
      latestUpdatedAt: group.items.reduce(
        (latest, item) => (item.updatedAt > latest ? item.updatedAt : latest),
        "",
      ),
    });
  }

  // Prefer prefix groups when a prefix covers the exact same threads as a project.
  rawSuggestions.sort(
    (a, b) =>
      b.candidates.length - a.candidates.length ||
      Number(a.kind !== "prefix") - Number(b.kind !== "prefix") ||
      b.latestUpdatedAt.localeCompare(a.latestUpdatedAt),
  );

  const seenSignatures = new Set<string>();
  const deduped: RoomPresetSuggestion[] = [];
  for (const suggestion of rawSuggestions) {
    const signature = candidateSetSignature(suggestion.candidates);
    if (seenSignatures.has(signature)) continue;
    seenSignatures.add(signature);
    const { latestUpdatedAt: _latest, ...publicSuggestion } = suggestion;
    deduped.push(publicSuggestion);
    if (deduped.length >= MAX_SUGGESTIONS) break;
  }
  return deduped;
}
