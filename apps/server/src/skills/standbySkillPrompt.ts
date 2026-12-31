import { markdownLinkExclusionRanges } from "@t3tools/shared/composerContextReferences";

export const ON_DEMAND_SKILL_MAX_COUNT = 5;
export const ON_DEMAND_SKILL_MAX_TOTAL_BYTES = 64 * 1024;
const MAX_CANDIDATE_TOKENS = 20;

const INVOKED_SKILL_TOKEN_REGEX =
  /(^|[\s([{\u3000-\u303f\uff00-\uffef])\p{Sc}(?![0-9][0-9_]*(?:[kKmMbBtT]|[eE][0-9]+)?(?:\s|$))(?=[a-zA-Z0-9:_-]*[a-zA-Z])([a-zA-Z0-9][a-zA-Z0-9:_-]{0,63})(?=$|[\s,.;:!?)\]}，。；：！？、】【（）\u4e00-\u9fff])/gu;

const utf8Encoder = new TextEncoder();

function isInsideRanges(
  offset: number,
  ranges: ReadonlyArray<{ readonly start: number; readonly end: number }>,
): boolean {
  for (const range of ranges) {
    if (offset >= range.start && offset < range.end) {
      return true;
    }
  }
  return false;
}

/**
 * Extracts unique `$skill` invocation tokens from a user prompt while skipping
 * Markdown code blocks, inline code spans, links, and currency literals.
 */
export function extractInvokedSkillTokens(text: string): ReadonlyArray<string> {
  if (!text || !/[\p{Sc}]/u.test(text)) {
    return [];
  }
  const excludedRanges = markdownLinkExclusionRanges(text);
  const seen = new Set<string>();
  const tokens: string[] = [];
  for (const match of text.matchAll(INVOKED_SKILL_TOKEN_REGEX)) {
    const leading = match[1] ?? "";
    const token = match[2] ?? "";
    if (!token) continue;
    const dollarOffset = (match.index ?? 0) + leading.length;
    if (isInsideRanges(dollarOffset, excludedRanges)) {
      continue;
    }
    const key = token.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tokens.push(token);
    if (tokens.length >= MAX_CANDIDATE_TOKENS) break;
  }
  return tokens;
}

function escapeXmlAttr(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll(/\r|\n/g, " ");
}

export function escapeOnDemandSkillXml(text: string): string {
  return text.replace(/<(?=\/?on_demand_skills?\b)/gi, "&lt;");
}

function truncateUtf8(
  text: string,
  maxBytes: number,
): { readonly text: string; readonly truncated: boolean } {
  if (maxBytes <= 0) return { text: "", truncated: text.length > 0 };
  if (utf8Encoder.encode(text).byteLength <= maxBytes) {
    return { text, truncated: false };
  }
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (utf8Encoder.encode(text.slice(0, mid)).byteLength <= maxBytes) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  let cut = low;
  if (cut > 0) {
    const code = text.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      cut -= 1;
    }
  }
  return { text: text.slice(0, cut).trimEnd(), truncated: true };
}

export interface OnDemandStandbySkillPayload {
  readonly name: string;
  readonly slug: string;
  readonly displayPath: string;
  readonly content: string;
}

const OUTER_OPEN =
  "<on_demand_skills>\nThe user explicitly invoked the following standby skill(s) for this turn only. Follow their instructions below. Relative paths referenced inside each skill are relative to its directory.\n";
const OUTER_CLOSE = "\n</on_demand_skills>";
const OUTER_FRAMING_BYTES =
  utf8Encoder.encode(OUTER_OPEN).byteLength + utf8Encoder.encode(OUTER_CLOSE).byteLength;

export function formatOnDemandStandbySkillsContext(
  skills: ReadonlyArray<OnDemandStandbySkillPayload>,
): string {
  if (skills.length === 0) return "";
  const blocks: string[] = [];
  let remainingBytes = Math.max(0, ON_DEMAND_SKILL_MAX_TOTAL_BYTES - OUTER_FRAMING_BYTES);
  for (const skill of skills.slice(0, ON_DEMAND_SKILL_MAX_COUNT)) {
    const separatorBytes = blocks.length > 0 ? 1 : 0;
    const availableBytes = remainingBytes - separatorBytes;
    if (availableBytes <= 0) break;

    const escapedBody = escapeOnDemandSkillXml(skill.content.trim());
    const safePath = escapeXmlAttr(skill.displayPath);
    const header = `<on_demand_skill name="${escapeXmlAttr(skill.name)}" slug="${escapeXmlAttr(skill.slug)}" path="${safePath}">`;
    const footer = "</on_demand_skill>";
    const fullBlock = `${header}\n${escapedBody}\n${footer}`;
    const fullBlockBytes = utf8Encoder.encode(fullBlock).byteLength;

    if (fullBlockBytes <= availableBytes) {
      blocks.push(fullBlock);
      remainingBytes -= separatorBytes + fullBlockBytes;
      continue;
    }

    const suffix = `\n\n[Truncated to fit turn budget; read the full skill at ${safePath} if needed.]`;
    const emptyTruncatedBytes = utf8Encoder.encode(`${header}\n${suffix}\n${footer}`).byteLength;
    const bodyBudget = availableBytes - emptyTruncatedBytes;
    if (bodyBudget < 64) {
      if (blocks.length > 0) break;
      const minimalBytes = utf8Encoder.encode(`${header}\n\n${footer}`).byteLength;
      if (minimalBytes > availableBytes) break;
      const minimalBody = truncateUtf8(escapedBody, availableBytes - minimalBytes).text;
      const minimalBlock = `${header}\n${minimalBody}\n${footer}`;
      blocks.push(minimalBlock);
      remainingBytes -= separatorBytes + utf8Encoder.encode(minimalBlock).byteLength;
      break;
    }

    const { text: body } = truncateUtf8(escapedBody, bodyBudget);
    const block = `${header}\n${body}${suffix}\n${footer}`;
    const blockBytes = utf8Encoder.encode(block).byteLength;
    if (blockBytes > availableBytes) break;
    blocks.push(block);
    remainingBytes -= separatorBytes + blockBytes;
  }
  if (blocks.length === 0) return "";
  return `${OUTER_OPEN}${blocks.join("\n")}${OUTER_CLOSE}`;
}
