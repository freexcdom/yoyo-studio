import type { AgentFeedbackMode, ComputeMode } from "@t3tools/contracts";

import type { ProviderAdapterV2RuntimePolicy } from "./ProviderAdapter.ts";

/** Silent runtime-instruction policy for the active global compute mode (never persisted in user messages). */
export const COMPUTE_MODE_INSTRUCTIONS: Record<ComputeMode, string> = {
  mixed:
    '<compute_mode mode="mixed">Global compute mode: Mixed (default). Prefer cross-vendor pairing: Gemini 4 Neon for UI/frontend and daily orchestration, Codex gpt-6.2-sol (default tier) for heavy engineering, and cross-vendor independent fresh-context adversarial review (Neon -> Codex; Codex -> Gemini).</compute_mode>',
  google_only:
    '<compute_mode mode="google_only">Global compute mode: Google Only (save Codex quota / Codex unavailable). Use Google/Antigravity models end-to-end: Gemini 4 Neon for fullstack development and orchestration, and a fresh independent context on Gemini Helium (or Claude Opus 5.5 for heavy work) for adversarial review. Do not wait for Codex.</compute_mode>',
  codex_only:
    '<compute_mode mode="codex_only">Global compute mode: Codex Only (save Google quota / Antigravity unavailable). Use Codex models end-to-end: gpt-6.2-sol (high, default tier) for fullstack development and orchestration, and a fresh independent context on gpt-6.3-astra (high, default tier; or fresh gpt-6.2-sol for lightweight checks) for adversarial review. Do not wait for Google.</compute_mode>',
};

export function buildComputeModeInstructions(mode: ComputeMode | undefined): string {
  return mode === undefined ? "" : COMPUTE_MODE_INSTRUCTIONS[mode];
}

/** None while agent feedback is off, so users who never opt in pay no context for it. */
export const AGENT_FEEDBACK_INSTRUCTIONS = {
  off: "",
  "on-request": "Use `t3_feedback` only when the user asks you to send T3 feedback.",
  auto: "`t3_feedback` reports are wanted and cheap. Send one, then continue, when a T3 tool or `t3` command fails or gives a wrong result, the user corrects how you use T3 Code, or a T3 capability you looked for is missing. Once per problem; also when the user asks. Only about T3 Code, never the user's code or other tools.",
} satisfies Record<AgentFeedbackMode, string>;

const COMPUTE_MODE_INSTRUCTION_VALUES: readonly string[] = Object.values(COMPUTE_MODE_INSTRUCTIONS);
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

function isInjectedComputeModePosition(before: string, after: string): boolean {
  // Injected runtime instructions are always appended at the end of a prompt on their own line,
  // followed only by end-of-message or the trailing `<workspace_folders>` block (which ACP may split).
  if (before.length > 0 && !before.endsWith("\n") && !before.endsWith("\r")) {
    return false;
  }
  if (after.trim().length === 0) {
    return true;
  }
  return isTrailingWorkspaceFolders(after);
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
    let matchedEnd = -1;
    for (const block of COMPUTE_MODE_INSTRUCTION_VALUES) {
      const end = matchBlockIgnoringLineBreaks(result, start, block);
      if (end !== -1) {
        matchedEnd = end;
        break;
      }
    }
    if (matchedEnd === -1) {
      searchFrom = start + 1;
      continue;
    }
    const before = result.slice(0, start);
    const after = result.slice(matchedEnd);
    if (!isInjectedComputeModePosition(before, after)) {
      searchFrom = matchedEnd;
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
  readonly model?: string | undefined;
  readonly modelName?: string | undefined;
  readonly reasoningEffort?: string | undefined;
  /** False when the session's system prompt already carries the linking instructions. */
  readonly pullRequestLinking?: boolean;
  readonly subagent?: boolean | undefined;
  /** Adds the folder list of a multi-folder thread. */
  readonly runtimePolicy?: Pick<ProviderAdapterV2RuntimePolicy, "cwd" | "workspace"> | undefined;
}): string {
  const harness = toSingleLine(runtime.harness);
  const model = toSingleLine(runtime.model ?? "");
  const modelName = toSingleLine(runtime.modelName ?? "");
  const effort = toSingleLine(runtime.reasoningEffort ?? "");
  const modelLabel =
    modelName && modelName !== model ? `${modelName} (model slug: ${model})` : model;
  const modelInfo = model && model !== "auto" && model !== "default" ? `, as ${modelLabel}` : "";
  const effortInfo = effort ? ` with ${effort} reasoning effort` : "";
  const runtimeInfo = `<runtime_info>In case you're asked: you are running in T3 Code through the ${harness} harness${modelInfo}${effortInfo}. No need to mention this otherwise. You can embed images, video, and audio using Markdown image syntax with absolute file paths. Link every other file you cite or produce by its absolute path, as in [http.ts:42](/abs/path/http.ts:42), so the user can open it in T3 Code's files viewer.</runtime_info>`;
  const feedbackLine = AGENT_FEEDBACK_INSTRUCTIONS[runtime.agentFeedback ?? "off"];
  const feedback = feedbackLine ? `\n${feedbackLine}` : "";
  const computeMode = buildComputeModeInstructions(runtime.computeMode);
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
const textEncoder = new TextEncoder();

const byteLength = (value: string) => textEncoder.encode(value).length;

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
