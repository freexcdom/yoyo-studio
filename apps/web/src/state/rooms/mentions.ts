import type { ReplyStyleMode } from "@t3tools/contracts/settings";
import { buildRoomReplyStyleGuidance } from "@t3tools/shared/replyStyle";
import type {
  ChatRoom,
  MentionParseResult,
  RoomMember,
  RoomMessageAttachment,
  RoomReplyReference,
  RoomTimelineMessage,
} from "./types";

const ALIAS_CHARACTERS = /[\p{L}\p{N}\p{M}_-]+/gu;
const EMAIL_ADDRESS = /[\p{L}\p{N}\p{M}._%+-]+@[\p{L}\p{N}\p{M}-]+(?:\.[\p{L}\p{N}\p{M}-]+)+/gu;
const MENTION = /@([\p{L}\p{N}\p{M}_-]+)/gu;
const BROADCAST_ALIASES = new Set(["all", "所有人"]);
const MAX_ALIAS_LENGTH = 16;
const MAX_RECENT_MESSAGES = 8;
const MAX_SUMMARY_CHARS = 240;
const DEFAULT_CONTEXT_CHARS = 1_600;

export function isRoomMemberAlias(alias: string): boolean {
  return /^(?:[\p{L}\p{N}\p{M}_-]+)$/u.test(alias) && !BROADCAST_ALIASES.has(alias.toLowerCase());
}

function defaultRouteResult(
  members: readonly Pick<RoomMember, "key" | "alias">[],
  defaultOwnerKey: string | null,
): MentionParseResult {
  const owner = members.find((member) => member.key === defaultOwnerKey);
  return {
    targetMemberKeys: owner ? [owner.key] : members.length === 1 ? [members[0]!.key] : [],
    unknownAliases: [],
    broadcastAll: false,
    routedToDefaultOwner: owner !== undefined,
  };
}

export function parseRoomMentions(
  text: string,
  members: readonly Pick<RoomMember, "key" | "alias">[],
  defaultOwnerKey: string | null,
): MentionParseResult {
  if (!text.includes("@")) {
    return defaultRouteResult(members, defaultOwnerKey);
  }

  const sanitized = text.replace(EMAIL_ADDRESS, " ");
  const matches = [...sanitized.matchAll(MENTION)];
  if (matches.length === 0) {
    return defaultRouteResult(members, defaultOwnerKey);
  }

  const byAlias = new Map(members.map((member) => [member.alias.toLowerCase(), member.key]));
  const targets = new Set<string>();
  const unknownAliases = new Map<string, string>();
  let broadcastAll = false;
  for (const match of matches) {
    const alias = match[1]!;
    const normalized = alias.toLowerCase();
    if (BROADCAST_ALIASES.has(normalized)) {
      broadcastAll = true;
      for (const member of members) targets.add(member.key);
      continue;
    }
    const key = byAlias.get(normalized);
    if (key !== undefined) targets.add(key);
    else if (!unknownAliases.has(normalized)) unknownAliases.set(normalized, alias);
  }

  return {
    targetMemberKeys: [...targets],
    unknownAliases: [...unknownAliases.values()],
    broadcastAll,
    routedToDefaultOwner: false,
  };
}

export function truncateText(text: string, limit: number): string {
  if (limit <= 0) return "";
  if (text.length <= limit) return text;
  const end = limit - 1;
  const lastCodeUnit = text.charCodeAt(end - 1);
  const safeEnd = lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff ? end - 1 : end;
  return text.slice(0, safeEnd) + "…";
}

function summarizeAttachments(
  attachments: readonly Pick<RoomMessageAttachment, "type" | "name">[] | undefined,
): string {
  if (!attachments || attachments.length === 0) return "";
  return `[附件: ${attachments.map((item) => item.name).join(", ")}]`;
}

export function buildRoomPromptForMember({
  room,
  member,
  userText,
  attachments,
  replyTo,
  recentMessages,
  maxContextChars = DEFAULT_CONTEXT_CHARS,
  replyStyleMode = "standard",
}: {
  readonly room: Pick<ChatRoom, "name">;
  readonly member: Pick<RoomMember, "alias" | "charter">;
  readonly userText: string;
  readonly attachments?: readonly Pick<RoomMessageAttachment, "type" | "name">[];
  readonly replyTo?: RoomReplyReference | null;
  readonly recentMessages: readonly RoomTimelineMessage[];
  readonly maxContextChars?: number;
  readonly replyStyleMode?: ReplyStyleMode;
}): string {
  const summaries: string[] = [];
  let remaining = Math.max(0, Math.floor(maxContextChars));
  for (let index = recentMessages.length - 1; index >= 0; index--) {
    if (remaining === 0 || summaries.length === MAX_RECENT_MESSAGES) break;
    const message = recentMessages[index]!;
    if (message.kind === "assistant" && message.streaming) continue;
    const baseText = message.text.replace(/\s+/gu, " ").trim();
    const attachmentTag = message.kind === "user" ? summarizeAttachments(message.attachments) : "";
    const text = [baseText, attachmentTag].filter(Boolean).join(" ").trim();
    if (text.length === 0) continue;
    if (summaries.length > 0) remaining--;
    if (remaining === 0) break;
    const speaker = message.kind === "user" ? "用户" : "@" + message.alias;
    const summary = truncateText(speaker + "：" + text, Math.min(MAX_SUMMARY_CHARS, remaining));
    summaries.push(summary);
    remaining -= summary.length;
  }

  const quoteLines =
    replyTo && replyTo.excerpt.trim().length > 0
      ? [
          "用户引用了" +
            (replyTo.kind === "assistant" && replyTo.alias ? " @" + replyTo.alias : "之前") +
            "的消息",
          truncateText(replyTo.excerpt.replace(/\s+/gu, " ").trim(), MAX_SUMMARY_CHARS),
        ]
      : [];

  const attachmentLines =
    attachments && attachments.length > 0
      ? ["本轮附带文件：" + attachments.map((item) => item.name).join("、")]
      : [];

  const body =
    userText.trim().length > 0 ? userText : "请查看本轮附带的图片/文件并结合上下文回复。";

  const charterLines =
    member.charter && member.charter.trim().length > 0
      ? ["角色职责：" + truncateText(member.charter.trim(), 320)]
      : [];

  const replyStyleGuidance = buildRoomReplyStyleGuidance(replyStyleMode);
  const replyStyleLines = replyStyleGuidance ? [replyStyleGuidance] : [];

  return [
    "你正在「" + room.name + "」群聊中以 @" + member.alias + " 的身份回答用户。",
    ...charterLines,
    ...replyStyleLines,
    ...(summaries.length > 0 ? ["最近的群聊消息摘要", ...summaries.reverse()] : []),
    ...quoteLines,
    ...attachmentLines,
    "用户本轮发言",
    body,
  ].join("\n");
}

export function suggestMemberAlias(title: string, existingAliases: Iterable<string>): string {
  const cleanTitle = title
    .trim()
    .replace(/^(?:(?:【[^】]*】|\[[^\]]*\]|（[^）]*）|\([^)]*\))\s*)+/u, "");
  const stem = (cleanTitle.match(ALIAS_CHARACTERS) ?? []).join("");
  const characters = Array.from(isRoomMemberAlias(stem) ? stem : "成员").slice(0, MAX_ALIAS_LENGTH);
  const used = new Set(Array.from(existingAliases, (alias) => alias.toLowerCase()));
  const base = characters.join("");
  if (!used.has(base.toLowerCase())) return base;

  for (let number = 2; ; number++) {
    const suffix = "-" + number;
    const candidate = characters.slice(0, MAX_ALIAS_LENGTH - suffix.length).join("") + suffix;
    if (!used.has(candidate.toLowerCase())) return candidate;
  }
}
