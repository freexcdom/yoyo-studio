import type { ReplyStyleMode } from "@t3tools/contracts/settings";

export const REPLY_STYLE_MODES = ["standard", "plain", "boss"] as const;

const REPLY_STYLE_TAG = "t3_reply_style";
const SLASH_COMMAND_PATTERN = /^\/[^\s/]+(?:\s|$)/u;
const LITERAL_ENVELOPE_GUARD = "\u2060";

const SINGLE_THREAD_INSTRUCTIONS: Readonly<Record<Exclude<ReplyStyleMode, "standard">, string>> = {
  plain: [
    "[Reply Style: Plain & Token-Saving]",
    "Explain in plain, everyday language. Put the direct conclusion first, minimize jargon, avoid pasting large unrelated code blocks, and keep the reply concise.",
  ].join("\n"),
  boss: [
    "[Reply Style: Boss Summary]",
    "Reply in plain language with only: (1) 1-3 sentence bottom-line conclusion, (2) key risks or blockers if any, and (3) clear concrete options/decisions needed. Put code and lengthy details into files rather than pasting them into chat.",
  ].join("\n"),
};

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

// Match only the exact canonical envelope emitted by `applyReplyStyleInstruction` anchored at
// the end of the string, so literal `<t3_reply_style>` tags written by the user are never stripped
// or matched across intervening prose.
const TRAILING_CANONICAL_ENVELOPES: readonly {
  readonly mode: Exclude<ReplyStyleMode, "standard">;
  readonly pattern: RegExp;
}[] = (["plain", "boss"] as const).map((mode) => {
  const bodyPattern = SINGLE_THREAD_INSTRUCTIONS[mode]
    .split("\n")
    .map(escapeRegExp)
    .join(String.raw`\r?\n`);
  return {
    mode,
    pattern: new RegExp(
      String.raw`(?:\r?\n\r?\n|^)<${REPLY_STYLE_TAG} mode="${mode}">\r?\n${bodyPattern}\r?\n<\/${REPLY_STYLE_TAG}>\s*$`,
      "u",
    ),
  };
});

function matchTrailingCanonicalEnvelope(
  text: string,
): { readonly mode: Exclude<ReplyStyleMode, "standard">; readonly index: number } | null {
  if (!text.includes(`</${REPLY_STYLE_TAG}>`)) return null;
  for (const entry of TRAILING_CANONICAL_ENVELOPES) {
    const match = entry.pattern.exec(text);
    if (match) {
      return { mode: entry.mode, index: match.index };
    }
  }
  return null;
}

function stripTrailingLiteralGuards(text: string): {
  readonly body: string;
  readonly guardCount: number;
} {
  let end = text.length;
  while (end > 0 && text[end - 1] === LITERAL_ENVELOPE_GUARD) {
    end -= 1;
  }
  return { body: text.slice(0, end), guardCount: text.length - end };
}

const ROOM_GUIDANCE_LINES: Readonly<Record<Exclude<ReplyStyleMode, "standard">, string>> = {
  plain:
    "回复风格要求（说人话·精简省 Token）：用大白话先讲结论，少堆砌术语，不贴大段无关源码，言简意赅。",
  boss: "回复风格要求（老板摘要版）：仅用 1～3 句大白话给出结论 + 关键风险点 + 明确选项，代码和长细节落文件，不要在群聊里刷屏贴长源码。",
};

export function buildReplyStylePromptInstruction(mode: ReplyStyleMode): string | null {
  if (mode === "standard") return null;
  return SINGLE_THREAD_INSTRUCTIONS[mode];
}

export function buildRoomReplyStyleGuidance(mode: ReplyStyleMode): string | null {
  if (mode === "standard") return null;
  return ROOM_GUIDANCE_LINES[mode];
}

export function stripReplyStyleInstruction(text: string): string {
  const { body, guardCount } = stripTrailingLiteralGuards(text);
  const match = matchTrailingCanonicalEnvelope(body);
  if (!match) return text;
  if (guardCount > 0) {
    // One guard was appended by `applyReplyStyleInstruction` to protect a user-authored
    // literal canonical envelope from being stripped on display.
    return text.slice(0, -1);
  }
  return body.slice(0, match.index);
}

export function extractReplyStyleMode(text: string): ReplyStyleMode | null {
  const { body, guardCount } = stripTrailingLiteralGuards(text);
  if (guardCount > 0) return null;
  const match = matchTrailingCanonicalEnvelope(body);
  return match ? match.mode : null;
}

/**
 * Appends a hidden reply-style envelope for providers while leaving slash commands
 * and standard mode untouched. If user text literally ends with a canonical envelope
 * in standard/slash mode, appends a bijective zero-width guard so display strips the
 * guard rather than the user's pasted content.
 */
export function applyReplyStyleInstruction(text: string, mode: ReplyStyleMode): string {
  const trimmed = text.trim();
  if (mode === "standard" || trimmed.length === 0 || SLASH_COMMAND_PATTERN.test(trimmed)) {
    const { body } = stripTrailingLiteralGuards(text);
    return matchTrailingCanonicalEnvelope(body) ? `${text}${LITERAL_ENVELOPE_GUARD}` : text;
  }
  const instruction = SINGLE_THREAD_INSTRUCTIONS[mode];
  return `${text}\n\n<${REPLY_STYLE_TAG} mode="${mode}">\n${instruction}\n</${REPLY_STYLE_TAG}>`;
}
