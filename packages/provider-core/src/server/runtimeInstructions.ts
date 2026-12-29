// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect's Digest is effectful; origin hashing stays synchronous.
import * as NodeCrypto from "node:crypto";
import {
  COMPUTE_MODE_TOKEN_MAX_LENGTH,
  isCustomComputeModeProfile,
  resolveComputeModeProfile,
  type AgentFeedbackMode,
  type ComputeMode,
  type ComputeModeModelSlot,
  type ComputeModeProfile,
  type ComputeModeProfiles,
} from "@t3tools/contracts";

import type { ProviderAdapterV2RuntimePolicy } from "./ProviderAdapter.ts";

const COMPUTE_MODE_ORIGIN_HEX_LENGTH = 16;
const COMPUTE_MODE_ORIGIN_PATTERN = /^[0-9a-f]{16}$/;
const textEncoder = new TextEncoder();
const byteLength = (value: string) => textEncoder.encode(value).length;

/** Computes a deterministic origin digest binding an injected `<compute_mode>` block to the exact preceding prompt text (ignoring line breaks from chunk splits). */
export function computeModeOriginToken(precedingPromptText: string): string {
  const canonical = precedingPromptText.replaceAll(/[\r\n]+/g, "");
  return NodeCrypto.createHash("sha256")
    .update("t3:compute_mode:v1:")
    .update(canonical)
    .digest("hex")
    .slice(0, COMPUTE_MODE_ORIGIN_HEX_LENGTH);
}

/** Legacy default prose bodies kept solely so historical ACP/Cursor replays strip cleanly. */
const LEGACY_COMPUTE_MODE_DEFAULT_BODIES: Record<ComputeMode, string> = {
  mixed:
    "Global compute mode: Mixed (default). Prefer cross-vendor pairing: Gemini 4 Neon for UI/frontend and daily orchestration, Codex gpt-6.2-sol (default tier) for heavy engineering, and cross-vendor independent fresh-context adversarial review (Neon -> Codex; Codex -> Gemini).",
  google_only:
    "Global compute mode: Google Only (save Codex quota / Codex unavailable). Use Google/Antigravity models end-to-end: Gemini 4 Neon for fullstack development and orchestration, and a fresh independent context on Gemini Helium (or Claude Opus 5.5 for heavy work) for adversarial review. Do not wait for Codex.",
  codex_only:
    "Global compute mode: Codex Only (save Google quota / Antigravity unavailable). Use Codex models end-to-end: gpt-6.2-sol (high, default tier) for fullstack development and orchestration, and a fresh independent context on gpt-6.3-astra (high, default tier; or fresh gpt-6.2-sol for lightweight checks) for adversarial review. Do not wait for Google.",
};

const COMPUTE_MODE_TITLES: Record<ComputeMode, string> = {
  mixed: "Mixed",
  google_only: "Google Only",
  codex_only: "Codex Only",
};

const COMPUTE_MODE_REVIEW_CAP_GUIDANCE =
  "Cap adversarial review at 1 round for standard changes and 2 rounds max for strict changes (round 2 verifies prior fixes and regressions only; escalate remaining disagreements to the user instead of looping).";

const COMPUTE_MODE_GUIDANCE: Record<ComputeMode, string> = {
  mixed: `Prefer cross-vendor pairing when available. ${COMPUTE_MODE_REVIEW_CAP_GUIDANCE}`,
  google_only: `Do not wait for Codex. ${COMPUTE_MODE_REVIEW_CAP_GUIDANCE}`,
  codex_only: `Do not wait for Google. ${COMPUTE_MODE_REVIEW_CAP_GUIDANCE}`,
};

const MAX_COMPUTE_MODE_BODY_CHARS = 16_384;
const MAX_RUNTIME_INFO_BODY_CHARS = 8_192;
// Codex silently truncates additionalContext entries over 4,000 UTF-8 bytes.
const COMPUTE_MODE_CODEX_SECTION_MAX_BYTES = 3_600;
const RUNTIME_INFO_OPEN_PREFIX =
  "<runtime_info>In case you're asked: you are running in T3 Code through the ";
const RUNTIME_INFO_CLOSE_TAG = "</runtime_info>";
const RUNTIME_INFO_CLOSE_SUFFIX =
  "No need to mention this otherwise. You can embed images, video, and audio using Markdown image syntax with absolute file paths. Link every other file you cite or produce by its absolute path, as in [http.ts:42](/abs/path/http.ts:42), so the user can open it in T3 Code's files viewer.</runtime_info>";

/** Losslessly escapes XML/Markdown/line-breaking delimiters while keeping ordinary IDs untouched. */
function encodeRuntimeToken(value: string): string {
  let out = "";
  for (const ch of value) {
    if (ch === "&") {
      out += "&amp;";
    } else if (ch === "<") {
      out += "&lt;";
    } else if (ch === ">") {
      out += "&gt;";
    } else if (ch === "`") {
      out += "&#96;";
    } else if (/[\p{Cc}\p{Zl}\p{Zp}]/u.test(ch)) {
      out += `&#x${ch.codePointAt(0)!.toString(16)};`;
    } else {
      out += ch;
    }
  }
  return out;
}

function boundComputeModeToken(value: string | undefined): string {
  if (value === undefined) return "";
  const trimmed = value.trim();
  if (trimmed.length === 0) return "";
  return trimmed.length <= COMPUTE_MODE_TOKEN_MAX_LENGTH
    ? trimmed
    : trimmed.slice(0, COMPUTE_MODE_TOKEN_MAX_LENGTH).trimEnd();
}

function encodeStructuredField(value: string): string {
  return encodeRuntimeToken(JSON.stringify(value));
}

function formatComputeModeSlot(slot: ComputeModeModelSlot): string {
  const model = boundComputeModeToken(slot.model) || "default";
  const provider = boundComputeModeToken(slot.providerInstanceId);
  const effort = boundComputeModeToken(slot.effort);
  return `{model=${encodeStructuredField(model)}, provider=${provider.length > 0 ? encodeStructuredField(provider) : "auto"}, effort=${effort.length > 0 ? encodeStructuredField(effort) : "default"}}`;
}

function wrapComputeModeProfile(
  mode: ComputeMode,
  profile: ComputeModeProfile | undefined,
): ComputeModeProfiles | undefined {
  if (profile === undefined) return undefined;
  if (mode === "mixed") return { mixed: profile };
  const { engineering: _ignored, ...singleVendorProfile } = profile;
  return { [mode]: singleVendorProfile };
}

function buildComputeModeSlotSentences(
  mode: ComputeMode,
  profile?: ComputeModeProfile | undefined,
) {
  const wrapped = wrapComputeModeProfile(mode, profile);
  const isCustom = wrapped !== undefined && isCustomComputeModeProfile(mode, wrapped);
  const resolved = resolveComputeModeProfile(mode, wrapped);
  return {
    resolved,
    header: `Global compute mode: ${COMPUTE_MODE_TITLES[mode]} (${isCustom ? "custom" : "default"}).`,
    primary: `Primary/UI & orchestration: ${formatComputeModeSlot(resolved.primary)}.`,
    engineering:
      resolved.engineering !== null
        ? `Heavy engineering: ${formatComputeModeSlot(resolved.engineering)}.`
        : "Heavy engineering: follow primary.",
    review: `Independent fresh-context adversarial review: ${formatComputeModeSlot(resolved.review)}.`,
    guidance: COMPUTE_MODE_GUIDANCE[mode],
  };
}

export function buildComputeModeInstructions(
  mode: ComputeMode | undefined,
  profile?: ComputeModeProfile | undefined,
  options?: { readonly origin?: string | undefined },
): string {
  if (mode === undefined) return "";
  const origin =
    options?.origin !== undefined && COMPUTE_MODE_ORIGIN_PATTERN.test(options.origin)
      ? options.origin
      : undefined;
  const openTag =
    origin !== undefined
      ? `<compute_mode mode="${mode}" origin="${origin}">`
      : `<compute_mode mode="${mode}">`;
  const sentences = buildComputeModeSlotSentences(mode, profile);
  const parts = [
    sentences.header,
    sentences.primary,
    sentences.engineering,
    sentences.review,
    sentences.guidance,
  ];
  return `${openTag}${parts.join(" ")}</compute_mode>`;
}

/** Silent runtime-instruction policy for the default global compute modes (never persisted in user messages). */
export const COMPUTE_MODE_INSTRUCTIONS: Record<ComputeMode, string> = {
  mixed: buildComputeModeInstructions("mixed"),
  google_only: buildComputeModeInstructions("google_only"),
  codex_only: buildComputeModeInstructions("codex_only"),
};

function splitComputeModeSlotForCodex(
  mode: ComputeMode,
  prefix: string,
  slot: ComputeModeModelSlot,
  suffix: string,
): readonly string[] {
  const model = boundComputeModeToken(slot.model) || "default";
  const provider = boundComputeModeToken(slot.providerInstanceId);
  const effort = boundComputeModeToken(slot.effort);
  const modelPart = `model=${encodeStructuredField(model)}`;
  const providerPart = `provider=${provider.length > 0 ? encodeStructuredField(provider) : "auto"}`;
  const effortPart = `effort=${effort.length > 0 ? encodeStructuredField(effort) : "default"}`;
  const full = `${prefix}{${modelPart}, ${providerPart}, ${effortPart}}.${suffix}`;
  if (
    byteLength(`<compute_mode mode="${mode}" part="9/9">${full}</compute_mode>`) <=
    COMPUTE_MODE_CODEX_SECTION_MAX_BYTES
  ) {
    return [full];
  }
  const first = `${prefix}{${modelPart}, ${providerPart}`;
  const second = `${effortPart}}.${suffix}`;
  if (
    byteLength(`<compute_mode mode="${mode}" part="9/9">${first}</compute_mode>`) <=
      COMPUTE_MODE_CODEX_SECTION_MAX_BYTES &&
    byteLength(`<compute_mode mode="${mode}" part="9/9">${second}</compute_mode>`) <=
      COMPUTE_MODE_CODEX_SECTION_MAX_BYTES
  ) {
    return [first, second];
  }
  return [`${prefix}{${modelPart}`, providerPart, `${effortPart}}.${suffix}`];
}

/**
 * Formats compute-mode instructions for Codex `additionalContext`, keeping every entry well under
 * Codex's 4,000-byte truncation threshold by splitting along complete slot boundaries when needed.
 */
export function buildComputeModeCodexSections(
  mode: ComputeMode | undefined,
  profile?: ComputeModeProfile | undefined,
): readonly string[] {
  if (mode === undefined) return [];
  const single = buildComputeModeInstructions(mode, profile);
  if (byteLength(single) <= COMPUTE_MODE_CODEX_SECTION_MAX_BYTES) {
    return [single];
  }
  const sentences = buildComputeModeSlotSentences(mode, profile);
  const rawBodies: string[] = [
    ...splitComputeModeSlotForCodex(
      mode,
      `${sentences.header} Primary/UI & orchestration: `,
      sentences.resolved.primary,
      "",
    ),
    ...(sentences.resolved.engineering !== null
      ? splitComputeModeSlotForCodex(
          mode,
          "Heavy engineering: ",
          sentences.resolved.engineering,
          "",
        )
      : [sentences.engineering]),
    ...splitComputeModeSlotForCodex(
      mode,
      "Independent fresh-context adversarial review: ",
      sentences.resolved.review,
      ` ${sentences.guidance}`,
    ),
  ];
  const total = rawBodies.length;
  return rawBodies.map(
    (body, index) =>
      `<compute_mode mode="${mode}" part="${index + 1}/${total}">${body}</compute_mode>`,
  );
}

/** None while agent feedback is off, so users who never opt in pay no context for it. */
export const AGENT_FEEDBACK_INSTRUCTIONS = {
  off: "",
  "on-request": "Use `t3_feedback` only when the user asks you to send T3 feedback.",
  auto: "`t3_feedback` reports are wanted and cheap. Send one, then continue, when a T3 tool or `t3` command fails or gives a wrong result, the user corrects how you use T3 Code, or a T3 capability you looked for is missing. Once per problem; also when the user asks. Only about T3 Code, never the user's code or other tools.",
} satisfies Record<AgentFeedbackMode, string>;

const COMPUTE_MODE_NAMES: readonly ComputeMode[] = ["mixed", "google_only", "codex_only"];
const COMPUTE_MODE_CLOSE_TAG = "</compute_mode>";
const WORKSPACE_FOLDERS_OPEN_TAG = "<workspace_folders>";
const WORKSPACE_FOLDERS_CLOSE_TAG = "</workspace_folders>";
const WORKSPACE_FOLDERS_HEADER =
  "This project spans several folders. Each Git repository has its own history and branches: run Git commands inside the repository you change, and commit each one separately.";

function matchBlockIgnoringLineBreaks(text: string, start: number, block: string): number {
  let ti = start;
  let bi = 0;
  while (bi < block.length && ti < text.length) {
    const ch = text[ti];
    if (ch === block[bi]) {
      ti += 1;
      bi += 1;
    } else if (ch === "\n" || ch === "\r") {
      ti += 1;
    } else {
      return -1;
    }
  }
  return bi === block.length ? ti : -1;
}

function skipTrailingLineBreaks(text: string, endExclusive: number): number {
  let pos = endExclusive;
  while (pos > 0 && (text[pos - 1] === "\n" || text[pos - 1] === "\r")) {
    pos -= 1;
  }
  return pos;
}

function matchBlockBackwardsIgnoringLineBreaks(
  text: string,
  endExclusive: number,
  block: string,
): number {
  let ti = endExclusive;
  let bi = block.length;
  while (bi > 0 && ti > 0) {
    const ch = text[ti - 1];
    if (ch === block[bi - 1]) {
      ti -= 1;
      bi -= 1;
    } else if (ch === "\n" || ch === "\r") {
      ti -= 1;
    } else {
      return -1;
    }
  }
  return bi === 0 ? ti : -1;
}

function hasUnclosedCodeFence(text: string): boolean {
  let openFence: { readonly char: "`" | "~"; readonly length: number } | null = null;
  for (const line of text.split(/\r\n|\r|\n/)) {
    const trimmed = line.replace(/^[ \t]*(?:(?:>+[ \t]*)|(?:(?:[-*+]|\d+[.)])[ \t]+))*/, "");
    if (openFence === null) {
      const openMatch = /^(`{3,}|~{3,})(.*)$/.exec(trimmed);
      if (openMatch) {
        const fence = openMatch[1]!;
        const info = openMatch[2] ?? "";
        if (fence[0] === "`" && info.includes("`")) {
          continue;
        }
        openFence = { char: fence[0] as "`" | "~", length: fence.length };
      }
    } else {
      const closeMatch = /^(`{3,}|~{3,})[ \t]*$/.exec(trimmed);
      if (
        closeMatch &&
        closeMatch[1]![0] === openFence.char &&
        closeMatch[1]!.length >= openFence.length
      ) {
        openFence = null;
      }
    }
  }
  return openFence !== null;
}

function findPrecedingRuntimeInfoStart(before: string): number {
  let cursor = skipTrailingLineBreaks(before, before.length);
  if (cursor === before.length || cursor === 0) {
    return -1;
  }

  for (const feedback of [
    AGENT_FEEDBACK_INSTRUCTIONS["on-request"],
    AGENT_FEEDBACK_INSTRUCTIONS.auto,
  ]) {
    const start = matchBlockBackwardsIgnoringLineBreaks(before, cursor, feedback);
    if (start !== -1 && (start === 0 || before[start - 1] === "\n" || before[start - 1] === "\r")) {
      cursor = skipTrailingLineBreaks(before, start);
      break;
    }
  }

  for (const linking of [
    PULL_REQUEST_LINKING_INSTRUCTIONS,
    SUBAGENT_PULL_REQUEST_LINKING_INSTRUCTIONS,
  ]) {
    const start = matchBlockBackwardsIgnoringLineBreaks(before, cursor, linking);
    if (start !== -1 && (start === 0 || before[start - 1] === "\n" || before[start - 1] === "\r")) {
      cursor = skipTrailingLineBreaks(before, start);
      break;
    }
  }

  const suffixStart = matchBlockBackwardsIgnoringLineBreaks(
    before,
    cursor,
    RUNTIME_INFO_CLOSE_SUFFIX,
  );
  if (suffixStart === -1) {
    return -1;
  }

  let nonLineBreakChars = 0;
  for (let pos = suffixStart - 1; pos >= 0; pos -= 1) {
    const ch = before[pos];
    if (ch === "\n" || ch === "\r") {
      continue;
    }
    if (ch === "<") {
      if (
        (pos === 0 || before[pos - 1] === "\n" || before[pos - 1] === "\r") &&
        matchBlockIgnoringLineBreaks(before, pos, RUNTIME_INFO_OPEN_PREFIX) !== -1
      ) {
        return pos;
      }
      // Do not cross an earlier closing `</runtime_info>`; allow stray `<` inside legacy model IDs.
      if (matchBlockIgnoringLineBreaks(before, pos, RUNTIME_INFO_CLOSE_TAG) !== -1) {
        return -1;
      }
    }
    nonLineBreakChars += 1;
    if (nonLineBreakChars > MAX_RUNTIME_INFO_BODY_CHARS) {
      return -1;
    }
  }
  return -1;
}

interface MatchedComputeModeBlock {
  readonly end: number;
  readonly origin: string | null;
}

function matchComputeModeOpenTag(
  text: string,
  start: number,
): {
  readonly mode: ComputeMode;
  readonly origin: string | null;
  readonly bodyStart: number;
} | null {
  for (const mode of COMPUTE_MODE_NAMES) {
    const modeEnd = matchBlockIgnoringLineBreaks(text, start, `<compute_mode mode="${mode}"`);
    if (modeEnd === -1) continue;
    const directClose = matchBlockIgnoringLineBreaks(text, modeEnd, ">");
    if (directClose !== -1) {
      return { mode, origin: null, bodyStart: directClose };
    }
    const originStart = matchBlockIgnoringLineBreaks(text, modeEnd, ' origin="');
    if (originStart === -1) return null;
    let hex = "";
    let pos = originStart;
    while (pos < text.length && hex.length < COMPUTE_MODE_ORIGIN_HEX_LENGTH) {
      const ch = text[pos]!;
      if (ch === "\n" || ch === "\r") {
        pos += 1;
        continue;
      }
      if ((ch >= "0" && ch <= "9") || (ch >= "a" && ch <= "f")) {
        hex += ch;
        pos += 1;
      } else {
        return null;
      }
    }
    if (hex.length !== COMPUTE_MODE_ORIGIN_HEX_LENGTH) return null;
    const tagEnd = matchBlockIgnoringLineBreaks(text, pos, '">');
    if (tagEnd === -1) return null;
    return { mode, origin: hex, bodyStart: tagEnd };
  }
  return null;
}

function matchComputeModeBlockIgnoringLineBreaks(
  text: string,
  start: number,
): MatchedComputeModeBlock | null {
  const openTag = matchComputeModeOpenTag(text, start);
  if (openTag === null) return null;
  const legacyDefaultEnd = matchBlockIgnoringLineBreaks(
    text,
    openTag.bodyStart,
    `${LEGACY_COMPUTE_MODE_DEFAULT_BODIES[openTag.mode]}${COMPUTE_MODE_CLOSE_TAG}`,
  );
  if (legacyDefaultEnd !== -1) {
    return { end: legacyDefaultEnd, origin: openTag.origin };
  }
  const defaultPrefixEnd = matchBlockIgnoringLineBreaks(
    text,
    openTag.bodyStart,
    `Global compute mode: ${COMPUTE_MODE_TITLES[openTag.mode]} (default).`,
  );
  const structuredBodyStart =
    defaultPrefixEnd !== -1
      ? defaultPrefixEnd
      : matchBlockIgnoringLineBreaks(
          text,
          openTag.bodyStart,
          `Global compute mode: ${COMPUTE_MODE_TITLES[openTag.mode]} (custom).`,
        );
  if (structuredBodyStart === -1) return null;
  // Count only non-linebreak characters so split ACP chunks with empty blocks never trip the cap.
  let nonLineBreakChars = 0;
  for (let pos = structuredBodyStart; pos < text.length; pos += 1) {
    const ch = text[pos];
    if (ch === "\n" || ch === "\r") {
      continue;
    }
    if (ch === ">") {
      // Structured `<compute_mode>` bodies escape angle brackets, so a stray `>` cannot be ours.
      return null;
    }
    if (ch === "<") {
      const closeEnd = matchBlockIgnoringLineBreaks(text, pos, COMPUTE_MODE_CLOSE_TAG);
      return closeEnd === -1 ? null : { end: closeEnd, origin: openTag.origin };
    }
    nonLineBreakChars += 1;
    if (nonLineBreakChars > MAX_COMPUTE_MODE_BODY_CHARS) {
      return null;
    }
  }
  return null;
}

function isTrailingWorkspaceFolders(after: string): boolean {
  if (!/^[ \t]*(?:\r?\n|\r)+/.test(after)) {
    return false;
  }
  const trimmed = after.trim();
  if (trimmed.length === 0) {
    return false;
  }
  const collapsed = trimmed.replaceAll(/[\r\n]+/g, "");
  if (
    !collapsed.startsWith(WORKSPACE_FOLDERS_OPEN_TAG) ||
    !collapsed.endsWith(WORKSPACE_FOLDERS_CLOSE_TAG)
  ) {
    return false;
  }
  const inner = collapsed.slice(
    WORKSPACE_FOLDERS_OPEN_TAG.length,
    collapsed.length - WORKSPACE_FOLDERS_CLOSE_TAG.length,
  );
  // buildWorkspaceInstructions escapes every `<`/`>` inside folder labels and paths,
  // so a real trailing `<workspace_folders>` block never contains angle brackets inside.
  return inner.startsWith(WORKSPACE_FOLDERS_HEADER) && !inner.includes("<") && !inner.includes(">");
}

const ACP_NON_TEXT_PLACEHOLDER_LINE =
  /^\[ACP (?:(?:image|audio) \([^\r\n)]+\)(?:: [^\r\n]+)?|binary resource(?: \([^\r\n)]+\))?(?:: [^\r\n]+)?)\]$/;

function matchesComputeModeOrigin(candidate: string, origin: string): boolean {
  if (origin === computeModeOriginToken(candidate)) {
    return true;
  }
  if (!candidate.includes("[ACP ")) {
    return false;
  }
  const textOnly = candidate
    .split(/\r\n|\r|\n/)
    .filter((line) => !ACP_NON_TEXT_PLACEHOLDER_LINE.test(line))
    .join("\n");
  return textOnly !== candidate && origin === computeModeOriginToken(textOnly);
}

function isInjectedComputeModePosition(
  before: string,
  after: string,
  origin: string | null,
): boolean {
  // Injected compute-mode blocks appear at the tail (or before `<workspace_folders>`),
  // either after `<runtime_info>` or standalone on follow-up turns when verified by `origin`.
  if (after.trim().length > 0 && !isTrailingWorkspaceFolders(after)) {
    return false;
  }
  const hasLineBreakBefore = before.length === 0 || before.endsWith("\n") || before.endsWith("\r");
  const runtimeInfoStart = hasLineBreakBefore ? findPrecedingRuntimeInfoStart(before) : -1;
  if (origin !== null) {
    if (
      runtimeInfoStart !== -1 &&
      matchesComputeModeOrigin(before.slice(0, runtimeInfoStart), origin)
    ) {
      return true;
    }
    return after.trim().length === 0 && matchesComputeModeOrigin(before, origin);
  }
  if (!hasLineBreakBefore || runtimeInfoStart === -1) {
    return false;
  }
  return !hasUnclosedCodeFence(before.slice(0, runtimeInfoStart));
}

/**
 * Removes T3-injected `<compute_mode>` blocks if a provider replays raw prompt text during
 * native history loading (even when a provider splits tags or body across multiple `user_message`
 * text segments joined by newlines). Preserves user indentation, inline quotes, and code fences.
 */
export function stripComputeModeInstructions(text: string): string {
  if (!text.includes("<")) return text;
  let result = text;
  let searchFrom = 0;
  while (searchFrom < result.length) {
    const start = result.indexOf("<", searchFrom);
    if (start === -1) break;
    const matched = matchComputeModeBlockIgnoringLineBreaks(result, start);
    if (matched === null) {
      searchFrom = start + 1;
      continue;
    }
    const before = result.slice(0, start);
    const after = result.slice(matched.end);
    if (!isInjectedComputeModePosition(before, after, matched.origin)) {
      searchFrom = matched.end;
      continue;
    }
    const beforeHasContent = before.trim().length > 0;
    const afterHasContent = after.trim().length > 0;
    if (!beforeHasContent && !afterHasContent) {
      return "";
    }
    if (!beforeHasContent) {
      return after.replace(/^(?:\r?\n|\r)+/, "");
    }
    if (!afterHasContent) {
      return before.replace(/(?:\r?\n|\r)+$/, "");
    }
    const cleanedBefore = before.replace(/(?:\r?\n|\r)+$/, "");
    const cleanedAfter = after.replace(/^(?:\r?\n|\r)+/, "");
    const hadBlankLine = /(?:\r?\n|\r){2,}$/.test(before) || /^(?:\r?\n|\r){2,}/.test(after);
    const separator = hadBlankLine ? "\n\n" : "\n";
    return `${cleanedBefore}${separator}${cleanedAfter}`;
  }
  return result;
}

/** Session-invariant; harnesses with a native system-prompt append can carry it once per session. */
export const PULL_REQUEST_LINKING_INSTRUCTIONS = `<pull_request_linking>
Link each PR you create, take over, or push to: link_pull_request, or link_pull_requests for several, full URL, every stack layer, as your next call. Host tools don't link for you. If linking fails, say so. Skip PRs you only read or review and PRs named only as background. Call watch_pull_request when asked to monitor or babysit, or when work you were asked to do, such as a merge, still waits on checks or reviews, even after an earlier unwatch. Finish any needed branch update and push first, then watch and end your turn. Otherwise act now or hand back. Delegated children never watch, even if the brief says babysit. After PR work, a child's last line is: PR <full URL>, head <SHA>, checks and reviews <state>. Links and watches persist across pushes. For PR waits, no sleep, loops, gh --watch, Monitor or ScheduleWakeup. Before handback, call unwatch_pull_request on any PR you watch. When pull_request_* tools are listed, use them, not gh or cafe, to read, list, open, edit, review, reply on, close, or merge PRs, and ci_logs and ci_rerun for their checks. pull_request_create links for you.
If available, call link_issue for each issue you take on or file, even via CLI; skip issues you only read.
</pull_request_linking>`;

const SUBAGENT_PULL_REQUEST_LINKING_INSTRUCTIONS = `<pull_request_linking>
Link PRs you create, take over, or push to using their full URL. Delegated children never watch PRs. After PR work, end with PR <full URL>, head <SHA>, checks and reviews <state>.
</pull_request_linking>`;

export const pullRequestLinkingInstructions = (subagent?: boolean) =>
  subagent === true
    ? SUBAGENT_PULL_REQUEST_LINKING_INSTRUCTIONS
    : PULL_REQUEST_LINKING_INSTRUCTIONS;

/** Omit model and effort when the harness manages them dynamically. */
export function buildRuntimeInstructions(runtime: {
  readonly harness: string;
  readonly agentFeedback?: AgentFeedbackMode;
  readonly computeMode?: ComputeMode | undefined;
  readonly computeModeProfile?: ComputeModeProfile | undefined;
  /** Verifiable prefix digest bound to the preceding prompt text on prompt-channel adapters. */
  readonly computeModeOrigin?: string | undefined;
  readonly model?: string | undefined;
  readonly modelName?: string | undefined;
  readonly reasoningEffort?: string | undefined;
  /** False when the session's system prompt already carries the linking instructions. */
  readonly pullRequestLinking?: boolean;
  readonly subagent?: boolean | undefined;
  /** Adds the folder list of a multi-folder thread. */
  readonly runtimePolicy?: Pick<ProviderAdapterV2RuntimePolicy, "cwd" | "workspace"> | undefined;
}): string {
  const harness = encodeRuntimeToken(toSingleLine(runtime.harness));
  const model = encodeRuntimeToken(toSingleLine(runtime.model ?? ""));
  const modelName = encodeRuntimeToken(toSingleLine(runtime.modelName ?? ""));
  const effort = encodeRuntimeToken(toSingleLine(runtime.reasoningEffort ?? ""));
  const modelLabel =
    modelName && modelName !== model ? `${modelName} (model slug: ${model})` : model;
  const modelInfo = model && model !== "auto" && model !== "default" ? `, as ${modelLabel}` : "";
  const effortInfo = effort ? ` with ${effort} reasoning effort` : "";
  const runtimeInfo = `<runtime_info>In case you're asked: you are running in T3 Code through the ${harness} harness${modelInfo}${effortInfo}. No need to mention this otherwise. You can embed images, video, and audio using Markdown image syntax with absolute file paths. Link every other file you cite or produce by its absolute path, as in [http.ts:42](/abs/path/http.ts:42), so the user can open it in T3 Code's files viewer.</runtime_info>`;
  const feedbackLine = AGENT_FEEDBACK_INSTRUCTIONS[runtime.agentFeedback ?? "off"];
  const feedback = feedbackLine ? `\n${feedbackLine}` : "";
  const computeMode = buildComputeModeInstructions(
    runtime.computeMode,
    runtime.computeModeProfile,
    runtime.computeModeOrigin !== undefined ? { origin: runtime.computeModeOrigin } : undefined,
  );
  const workspace =
    runtime.runtimePolicy === undefined ? "" : buildWorkspaceInstructions(runtime.runtimePolicy);
  const linked =
    runtime.pullRequestLinking === false
      ? runtimeInfo
      : `${runtimeInfo}\n\n${pullRequestLinkingInstructions(runtime.subagent)}`;
  return [
    linked + feedback,
    ...(computeMode === "" ? [] : [computeMode]),
    ...(workspace === "" ? [] : [workspace]),
  ].join("\n\n");
}

function toSingleLine(value: string): string {
  return value.replaceAll(/\s+/g, " ").trim();
}

// Codex truncates context entries over 4,000 bytes, and this block is sent as its own entry.
const WORKSPACE_INSTRUCTIONS_MAX_BYTES = 3_600;
const FOLDER_NAME_MAX_LENGTH = 64;
// Control characters and Unicode line separators would let a name or path add lines.
const LINE_BREAKING = /[\p{Cc}\p{Zl}\p{Zp}]/gu;

/** Names come from users and disk; keep each one a short label that cannot close the block. */
function folderLabel(name: string): string {
  const label = Array.from(
    name.replaceAll(LINE_BREAKING, " ").replaceAll(/[<>`]/g, " ").replaceAll(/\s+/g, " ").trim(),
  );
  if (label.length === 0) return "folder";
  return label.length > FOLDER_NAME_MAX_LENGTH
    ? `${label.slice(0, FOLDER_NAME_MAX_LENGTH - 1).join("")}…`
    : label.join("");
}

const folderPath = (value: string) =>
  value.replaceAll(LINE_BREAKING, "?").replaceAll("<", "‹").replaceAll(">", "›");

/** Lists a multi-folder thread's folders. Empty for single-folder threads, so their text is unchanged. */
export function buildWorkspaceInstructions(
  runtimePolicy: Pick<ProviderAdapterV2RuntimePolicy, "cwd" | "workspace">,
): string {
  const workspace = runtimePolicy.workspace;
  if (workspace === undefined || workspace.folders.length === 0) return "";
  const head = [
    WORKSPACE_FOLDERS_OPEN_TAG,
    WORKSPACE_FOLDERS_HEADER,
    ...(runtimePolicy.cwd === null
      ? []
      : [`- Your working directory: ${folderPath(runtimePolicy.cwd)}`]),
  ];
  const tail = [WORKSPACE_FOLDERS_CLOSE_TAG];
  const entries = workspace.folders.map(
    (folder) =>
      `- ${folderLabel(folder.name)} (${folder.isGitRepository ? "Git repository" : "folder"}): ${folderPath(folder.path)}`,
  );
  // Reserve room for the line that counts folders left out.
  let budget = WORKSPACE_INSTRUCTIONS_MAX_BYTES - byteLength([...head, ...tail].join("\n")) - 32;
  const shown: Array<string> = [];
  for (const entry of entries) {
    budget -= byteLength(entry) + 1;
    if (budget < 0) break;
    shown.push(entry);
  }
  const hidden = entries.length - shown.length;
  return [...head, ...shown, ...(hidden > 0 ? [`- Not listed: ${hidden} more`] : []), ...tail].join(
    "\n",
  );
}
