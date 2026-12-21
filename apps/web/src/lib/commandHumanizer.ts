import {
  toolGroupAction,
  workEntryDisplayIndicatesToolFailure,
  type WorkLogPresentationEntry,
} from "@t3tools/client-runtime/work-log/presentation";
import { collectToolFilePaths } from "@t3tools/shared/toolActivity";
import { msg } from "gt-react";
import { formatWorkspaceRelativePath } from "../filePathDisplay";
import { m, type MessageResolver } from "../i18n/messages";

export type HumanizedCommandCategory =
  | "test"
  | "typecheck"
  | "lint"
  | "format"
  | "build"
  | "install"
  | "git-read"
  | "git-write"
  | "search-code"
  | "search-web"
  | "read-file"
  | "edit-file"
  | "delete-file"
  | "server"
  | "network"
  | "browser"
  | "device"
  | "subagent"
  | "thinking"
  | "command"
  | "tool";

export type HumanizedStepIconKey =
  | "flask"
  | "shield-check"
  | "list-checks"
  | "align-left"
  | "package"
  | "download"
  | "git-branch"
  | "git-commit"
  | "search"
  | "globe"
  | "file-text"
  | "file-pen"
  | "trash"
  | "play"
  | "wifi"
  | "monitor"
  | "smartphone"
  | "bot"
  | "brain"
  | "terminal"
  | "wrench";

export type HumanizedStepStatus = "running" | "completed" | "failed" | "stopped";

export interface HumanizableToolActivity extends WorkLogPresentationEntry {
  readonly completedAt?: string | null;
  readonly durationMs?: number | null;
}

export interface HumanizedToolStep {
  readonly id: string;
  readonly category: HumanizedCommandCategory;
  readonly iconKey: HumanizedStepIconKey;
  readonly title: string;
  readonly subtitle: string | null;
  readonly status: HumanizedStepStatus;
  readonly durationMs: number | null;
  readonly formattedDuration: string | null;
  readonly outputCount: number;
  readonly outputSummary: string | null;
  readonly rawCommand: string | null;
  readonly rawDetail: string | null;
  readonly hasRawDetails: boolean;
  readonly isReasoning: boolean;
  readonly createdAt: string;
}

export interface HumanizedStepsRollup {
  readonly total: number;
  readonly runningCount: number;
  readonly completedCount: number;
  readonly failedCount: number;
  readonly totalOutputCount: number;
  readonly totalDurationMs: number | null;
  readonly formattedDuration: string | null;
  readonly activeStepTitle: string | null;
  readonly summaryLabel: string;
}

export interface HumanizeToolOptions {
  readonly workspaceRoot?: string | undefined;
  readonly nowMs?: number | undefined;
  readonly resolve?: MessageResolver | undefined;
}

const CATEGORY_ICON_MAP: Readonly<Record<HumanizedCommandCategory, HumanizedStepIconKey>> = {
  test: "flask",
  typecheck: "shield-check",
  lint: "list-checks",
  format: "align-left",
  build: "package",
  install: "download",
  "git-read": "git-branch",
  "git-write": "git-commit",
  "search-code": "search",
  "search-web": "globe",
  "read-file": "file-text",
  "edit-file": "file-pen",
  "delete-file": "trash",
  server: "play",
  network: "wifi",
  browser: "monitor",
  device: "smartphone",
  subagent: "bot",
  thinking: "brain",
  command: "terminal",
  tool: "wrench",
};

export function formatStepDurationMs(durationMs: number | null | undefined): string | null {
  if (durationMs === null || durationMs === undefined || !Number.isFinite(durationMs)) {
    return null;
  }
  const safeMs = Math.max(0, Math.round(durationMs));
  if (safeMs < 1_000) {
    return safeMs < 100 ? "<0.1s" : `${(safeMs / 1_000).toFixed(1)}s`;
  }
  const totalSeconds = Math.floor(safeMs / 1_000);
  if (totalSeconds < 60) {
    return safeMs < 10_000 ? `${(safeMs / 1_000).toFixed(1)}s` : `${totalSeconds}s`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) {
    return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
  }
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return remainingMinutes > 0 ? `${hours}h ${remainingMinutes}m` : `${hours}h`;
}

function unwrapShellCommand(command: string): string {
  let current = command.trim();
  for (let depth = 0; depth < 4; depth += 1) {
    const shellWrapped =
      /^(?:(?:\/[\w/.-]*\/)?(?:bash|sh|zsh|dash|fish|pwsh(?:\.exe)?|powershell(?:\.exe)?)|cmd(?:\.exe)?)\s+(?:-[a-zA-Z]+\s+)*(?:-(?:l?c|Command)|\/[cCkK])\s+(['"])([\s\S]+)\1\s*$/u.exec(
        current,
      );
    if (shellWrapped?.[2]) {
      current = shellWrapped[2].trim();
      continue;
    }
    const cdPrefix =
      /^(?:cd|Set-Location|Push-Location)\s+[^;&|\n]+?\s*(?:&&|;)\s*([\s\S]+)$/iu.exec(current);
    if (cdPrefix?.[1]) {
      current = cdPrefix[1].trim();
      continue;
    }
    const envPrefix = /^(?:(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+))\s+)+([\s\S]+)$/u.exec(
      current,
    );
    if (envPrefix?.[1]) {
      current = envPrefix[1].trim();
      continue;
    }
    break;
  }
  return current;
}

function normalizeBinaryToken(token: string): string {
  const cleaned = token.replace(/^['"]|['"]$/g, "");
  const basename = cleaned.split(/[\\/]/u).at(-1) ?? cleaned;
  return basename.replace(/\.(?:cmd|exe|bat|ps1)$/iu, "").toLowerCase();
}

function splitCompoundSegments(command: string): string[] {
  return command
    .split(/\s*(?:&&|\|\||;|\r?\n)\s*/u)
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0 && !segment.startsWith("#"));
}

interface CommandMatchResult {
  readonly category: HumanizedCommandCategory;
  readonly target: string | null;
}

function extractTargetFromArgs(args: readonly string[]): string | null {
  for (const raw of args) {
    const token = raw.replace(/^['"]|['"]$/g, "").trim();
    if (!token || token.startsWith("-") || token === "--") continue;
    if (/^[|&><]/.test(token)) break;
    if (token.length > 64) {
      return `${token.slice(0, 61)}...`;
    }
    return token;
  }
  return null;
}

function classifySingleSegment(segment: string): CommandMatchResult | null {
  const cleaned = unwrapShellCommand(segment);
  if (!cleaned) return null;
  const tokens = cleaned.match(/"[^"]*"|'[^']*'|\S+/gu) ?? [];
  if (tokens.length === 0) return null;
  const head = normalizeBinaryToken(tokens[0]!);
  const rest = tokens.slice(1);
  const sub1 = rest[0] ? normalizeBinaryToken(rest[0]) : "";
  const sub2 = rest[1] ? normalizeBinaryToken(rest[1]) : "";
  const fullLower = cleaned.toLowerCase();

  // Test runners
  if (
    head === "vitest" ||
    head === "jest" ||
    head === "pytest" ||
    head === "mocha" ||
    head === "ava" ||
    (head === "playwright" && sub1 === "test") ||
    (head === "vp" && sub1 === "test") ||
    ((head === "pnpm" || head === "npm" || head === "yarn" || head === "bun") &&
      (sub1 === "test" || (sub1 === "run" && /^test(?:[:_-]|$)/i.test(sub2)))) ||
    ((head === "cargo" || head === "go" || head === "dotnet") && sub1 === "test")
  ) {
    const argStart =
      head === "vp" && sub1 === "test" && sub2 === "run"
        ? 2
        : sub1 === "run" || sub1 === "test"
          ? 2
          : 0;
    return { category: "test", target: extractTargetFromArgs(rest.slice(argStart)) };
  }

  // Typecheck
  if (
    head === "tsc" ||
    head === "tsgo" ||
    head === "effect-tsgo" ||
    head === "mypy" ||
    head === "pyright" ||
    (head === "cargo" && sub1 === "check") ||
    ((head === "vp" || head === "pnpm" || head === "npm" || head === "yarn" || head === "bun") &&
      (sub1 === "typecheck" ||
        sub1 === "tc" ||
        (sub1 === "run" && /(?:^|#)typecheck$|^tc$/i.test(sub2))))
  ) {
    const target = sub1 === "run" ? (rest[1] ?? null) : null;
    return {
      category: "typecheck",
      target: target && target.includes("#") ? target.split("#")[0]! : null,
    };
  }

  // Format
  if (
    head === "prettier" ||
    head === "rustfmt" ||
    head === "gofmt" ||
    head === "black" ||
    (head === "biome" && sub1 === "format") ||
    ((head === "vp" || head === "pnpm" || head === "npm" || head === "yarn" || head === "bun") &&
      (sub1 === "fmt" ||
        sub1 === "format" ||
        (sub1 === "run" && /^(?:fmt|format)(?:[:_-]|$)/i.test(sub2))))
  ) {
    return { category: "format", target: null };
  }

  // Lint / static analysis / knip / check:changed
  if (
    head === "eslint" ||
    head === "oxlint" ||
    head === "knip" ||
    head === "ruff" ||
    head === "flake8" ||
    (head === "biome" && (sub1 === "check" || sub1 === "lint")) ||
    (head === "cargo" && sub1 === "clippy") ||
    ((head === "vp" || head === "pnpm" || head === "npm" || head === "yarn" || head === "bun") &&
      (sub1 === "lint" ||
        sub1 === "check" ||
        (sub1 === "run" && /^(?:lint|knip|check|i18n:check)/i.test(sub2))))
  ) {
    return { category: "lint", target: sub1 === "run" ? (rest[1] ?? null) : null };
  }

  // Build / package
  if (
    head === "webpack" ||
    head === "esbuild" ||
    head === "rollup" ||
    head === "tsup" ||
    (head === "vite" && sub1 === "build") ||
    (head === "next" && sub1 === "build") ||
    ((head === "cargo" || head === "go" || head === "dotnet") && sub1 === "build") ||
    ((head === "vp" || head === "pnpm" || head === "npm" || head === "yarn" || head === "bun") &&
      (sub1 === "build" || (sub1 === "run" && /^(?:build|dist)(?:[:_-]|$)/i.test(sub2))))
  ) {
    return { category: "build", target: sub1 === "run" ? (rest[1] ?? null) : null };
  }

  // Dependency install
  if (
    ((head === "vp" || head === "pnpm" || head === "npm" || head === "yarn" || head === "bun") &&
      (sub1 === "i" ||
        sub1 === "install" ||
        sub1 === "ci" ||
        sub1 === "add" ||
        sub1 === "update")) ||
    ((head === "pip" || head === "pip3" || head === "brew") && sub1 === "install") ||
    (head === "uv" && (sub1 === "pip" || sub1 === "sync" || sub1 === "add")) ||
    (head === "cargo" && sub1 === "add")
  ) {
    return { category: "install", target: extractTargetFromArgs(rest.slice(1)) };
  }

  // Git read vs write
  if (head === "git") {
    if (
      sub1 === "commit" ||
      sub1 === "push" ||
      sub1 === "merge" ||
      sub1 === "rebase" ||
      sub1 === "cherry-pick" ||
      sub1 === "reset" ||
      sub1 === "revert" ||
      sub1 === "checkout" ||
      sub1 === "switch" ||
      sub1 === "add" ||
      sub1 === "stash" ||
      sub1 === "tag" ||
      sub1 === "pull"
    ) {
      return { category: "git-write", target: `git ${sub1}` };
    }
    return { category: "git-read", target: sub1 ? `git ${sub1}` : "git" };
  }

  // Dev servers
  if (
    (head === "vite" && (sub1 === "" || sub1 === "dev")) ||
    (head === "next" && sub1 === "dev") ||
    head === "uvicorn" ||
    ((head === "vp" || head === "pnpm" || head === "npm" || head === "yarn" || head === "bun") &&
      (sub1 === "dev" || sub1 === "start" || (sub1 === "run" && /^(?:dev|start)/i.test(sub2))))
  ) {
    return { category: "server", target: sub1 === "run" ? (rest[1] ?? null) : null };
  }

  // Code / file search
  if (
    head === "rg" ||
    head === "ripgrep" ||
    head === "grep" ||
    head === "ag" ||
    head === "fd" ||
    head === "find" ||
    head === "select-string" ||
    head === "get-childitem" ||
    head === "ls" ||
    head === "dir" ||
    head === "tree"
  ) {
    return { category: "search-code", target: extractTargetFromArgs(rest) };
  }

  // Read file
  if (
    head === "cat" ||
    head === "head" ||
    head === "tail" ||
    head === "get-content" ||
    head === "nl" ||
    head === "wc" ||
    (head === "sed" && rest.includes("-n"))
  ) {
    return { category: "read-file", target: extractTargetFromArgs(rest) };
  }

  // Delete file
  if (
    head === "rm" ||
    head === "rmdir" ||
    head === "unlink" ||
    head === "remove-item" ||
    head === "del"
  ) {
    return { category: "delete-file", target: extractTargetFromArgs(rest) };
  }

  // Network
  if (
    head === "curl" ||
    head === "wget" ||
    head === "invoke-webrequest" ||
    head === "invoke-restmethod" ||
    head === "ssh" ||
    head === "scp"
  ) {
    return { category: "network", target: extractTargetFromArgs(rest) };
  }

  // Secondary check for script runners (e.g., node scripts/i18n-check.ts)
  if (fullLower.includes("vitest") || fullLower.includes("pytest") || fullLower.includes("jest")) {
    return { category: "test", target: extractTargetFromArgs(rest) };
  }
  if (fullLower.includes("typecheck") || fullLower.includes("tsgo")) {
    return { category: "typecheck", target: null };
  }

  return { category: "command", target: head };
}

const COMMAND_PRIORITY: Readonly<Record<HumanizedCommandCategory, number>> = {
  test: 100,
  typecheck: 95,
  build: 90,
  lint: 85,
  format: 80,
  install: 78,
  "git-write": 76,
  "git-read": 65,
  server: 72,
  "delete-file": 70,
  "edit-file": 68,
  network: 60,
  "search-code": 55,
  "read-file": 50,
  "search-web": 50,
  browser: 50,
  device: 50,
  subagent: 50,
  thinking: 20,
  command: 30,
  tool: 20,
};

function classifyCommandString(rawCommand: string): CommandMatchResult {
  const unwrapped = unwrapShellCommand(rawCommand);
  const segments = splitCompoundSegments(unwrapped);
  let best: CommandMatchResult | null = null;
  for (const segment of segments) {
    const classified = classifySingleSegment(segment);
    if (!classified) continue;
    if (best === null || COMMAND_PRIORITY[classified.category] > COMMAND_PRIORITY[best.category]) {
      best = classified;
    }
  }
  return best ?? { category: "command", target: null };
}

function titleForCategory(
  category: HumanizedCommandCategory,
  status: HumanizedStepStatus,
  resolve: MessageResolver,
): string {
  const isRunning = status === "running";
  switch (category) {
    case "test":
      return isRunning ? resolve(msg("Running tests")) : resolve(msg("Run tests"));
    case "typecheck":
      return isRunning ? resolve(msg("Checking types")) : resolve(msg("Check types"));
    case "lint":
      return isRunning ? resolve(msg("Linting code")) : resolve(msg("Lint code"));
    case "format":
      return isRunning ? resolve(msg("Formatting code")) : resolve(msg("Format code"));
    case "build":
      return isRunning ? resolve(msg("Building project")) : resolve(msg("Build project"));
    case "install":
      return isRunning
        ? resolve(msg("Installing dependencies"))
        : resolve(msg("Install dependencies"));
    case "git-read":
      return isRunning ? resolve(msg("Checking Git status")) : resolve(msg("Check Git status"));
    case "git-write":
      return isRunning ? resolve(msg("Updating Git changes")) : resolve(msg("Update Git changes"));
    case "search-code":
      return isRunning ? resolve(msg("Searching codebase")) : resolve(msg("Search codebase"));
    case "search-web":
      return isRunning ? resolve(msg("Searching the web")) : resolve(msg("Search the web"));
    case "read-file":
      return isRunning ? resolve(msg("Reading files")) : resolve(msg("Read files"));
    case "edit-file":
      return isRunning ? resolve(msg("Editing files")) : resolve(msg("Edit files"));
    case "delete-file":
      return isRunning ? resolve(msg("Removing files")) : resolve(msg("Remove files"));
    case "server":
      return isRunning ? resolve(msg("Starting dev server")) : resolve(msg("Start dev server"));
    case "network":
      return isRunning ? resolve(msg("Making network request")) : resolve(msg("Network request"));
    case "browser":
      return isRunning ? resolve(msg("Controlling browser")) : resolve(msg("Inspect browser"));
    case "device":
      return isRunning ? resolve(msg("Controlling device")) : resolve(msg("Inspect device"));
    case "subagent":
      return isRunning ? resolve(msg("Running helper agent")) : resolve(msg("Delegate to agent"));
    case "thinking":
      return isRunning ? resolve(msg("Thinking")) : resolve(msg("Thought process"));
    case "command":
      return isRunning ? resolve(msg("Running command")) : resolve(msg("Run command"));
    case "tool":
      return isRunning ? resolve(msg("Running tool")) : resolve(msg("Run tool"));
  }
}

function resolveStepStatus(entry: HumanizableToolActivity): HumanizedStepStatus {
  if (entry.toolLifecycleStatus === "inProgress") return "running";
  if (
    entry.toolLifecycleStatus === "failed" ||
    entry.toolLifecycleStatus === "declined" ||
    workEntryDisplayIndicatesToolFailure(entry)
  ) {
    return "failed";
  }
  if (entry.toolLifecycleStatus === "stopped") return "stopped";
  return "completed";
}

function resolveDurationMs(
  entry: HumanizableToolActivity,
  status: HumanizedStepStatus,
  nowMs?: number,
): number | null {
  if (typeof entry.durationMs === "number" && Number.isFinite(entry.durationMs)) {
    return Math.max(0, Math.round(entry.durationMs));
  }
  const payload = entry.structuredPayload as
    | {
        readonly durationMs?: unknown;
        readonly startedAt?: unknown;
        readonly completedAt?: unknown;
      }
    | undefined;
  if (payload && typeof payload.durationMs === "number" && Number.isFinite(payload.durationMs)) {
    return Math.max(0, Math.round(payload.durationMs));
  }
  const startRaw = typeof payload?.startedAt === "string" ? payload.startedAt : entry.createdAt;
  const endRaw =
    typeof payload?.completedAt === "string" ? payload.completedAt : (entry.completedAt ?? null);
  const startMs = Date.parse(startRaw);
  if (!Number.isFinite(startMs)) return null;
  if (endRaw) {
    const endMs = Date.parse(endRaw);
    if (Number.isFinite(endMs) && endMs >= startMs) {
      return Math.round(endMs - startMs);
    }
  }
  if (status === "running" && typeof nowMs === "number" && Number.isFinite(nowMs)) {
    return Math.max(0, Math.round(nowMs - startMs));
  }
  return null;
}

function collectTouchedPaths(
  entry: HumanizableToolActivity,
  workspaceRoot: string | undefined,
): string[] {
  const rawPaths: string[] = [];
  if (entry.changedFiles) rawPaths.push(...entry.changedFiles);
  if (entry.viewedImagePath) rawPaths.push(entry.viewedImagePath);
  const structured = entry.structuredPayload;
  if (structured?.type === "file_change") {
    for (const change of structured.changes ?? []) {
      if (change.path.trim()) rawPaths.push(change.path.trim());
    }
  }
  if (structured?.type === "dynamic_tool") {
    rawPaths.push(...collectToolFilePaths({ input: structured.input }));
  }
  if (entry.toolData && typeof entry.toolData === "object" && !Array.isArray(entry.toolData)) {
    rawPaths.push(...collectToolFilePaths(entry.toolData as Record<string, unknown>));
  }
  const unique = new Set<string>();
  for (const raw of rawPaths) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    unique.add(formatWorkspaceRelativePath(trimmed, workspaceRoot));
  }
  return [...unique];
}

function buildOutputSummary(
  category: HumanizedCommandCategory,
  outputCount: number,
  resolve: MessageResolver,
): string | null {
  if (outputCount <= 0) return null;
  if (category === "edit-file") {
    return resolve(
      msg("{count, plural, one {{count} file changed} other {{count} files changed}}", {
        count: outputCount,
      }),
    );
  }
  if (category === "read-file") {
    return resolve(
      msg("{count, plural, one {{count} file read} other {{count} files read}}", {
        count: outputCount,
      }),
    );
  }
  return resolve(
    msg("{count, plural, one {{count} item} other {{count} items}}", {
      count: outputCount,
    }),
  );
}

export function humanizeToolActivity(
  entry: HumanizableToolActivity,
  options?: HumanizeToolOptions,
): HumanizedToolStep {
  const resolve = options?.resolve ?? m;
  const status = resolveStepStatus(entry);
  const isReasoning = entry.itemType === "reasoning" || entry.tone === "thinking";
  const rawCommand = (entry.rawCommand ?? entry.command)?.trim() || null;
  const rawDetail = entry.detail?.trim() || null;
  const touchedPaths = collectTouchedPaths(entry, options?.workspaceRoot);

  let category: HumanizedCommandCategory = "tool";
  let subtitle: string | null = null;

  if (isReasoning) {
    category = "thinking";
  } else if (rawCommand) {
    const matched = classifyCommandString(rawCommand);
    category = matched.category;
    subtitle = matched.target
      ? formatWorkspaceRelativePath(matched.target, options?.workspaceRoot)
      : null;
  } else if (entry.itemType === "subagent") {
    category = "subagent";
    subtitle = entry.toolTitle?.trim() || entry.label.trim() || null;
  } else {
    const action = toolGroupAction(entry);
    switch (action) {
      case "edit":
        category = "edit-file";
        break;
      case "read":
        category = "read-file";
        break;
      case "code-search":
        category = "search-code";
        break;
      case "search":
        category = "search-web";
        break;
      case "browser":
        category = "browser";
        break;
      case "device":
        category = "device";
        break;
      case "command":
        category = "command";
        break;
      default:
        category = "tool";
        break;
    }
    if (touchedPaths.length > 0) {
      subtitle =
        touchedPaths.length === 1
          ? touchedPaths[0]!
          : `${touchedPaths[0]!} +${touchedPaths.length - 1}`;
    } else if (entry.toolTitle?.trim()) {
      subtitle = entry.toolTitle.trim();
    }
  }

  const outputCount =
    category === "edit-file" || category === "read-file"
      ? touchedPaths.length
      : (entry.changedFiles?.length ?? 0) + (entry.viewedImagePath ? 1 : 0);
  const durationMs = resolveDurationMs(entry, status, options?.nowMs);
  const formattedDuration = formatStepDurationMs(durationMs);

  return {
    id: entry.id,
    category,
    iconKey: CATEGORY_ICON_MAP[category],
    title: titleForCategory(category, status, resolve),
    subtitle,
    status,
    durationMs,
    formattedDuration,
    outputCount,
    outputSummary: buildOutputSummary(category, outputCount, resolve),
    rawCommand,
    rawDetail,
    hasRawDetails: rawCommand !== null || rawDetail !== null,
    isReasoning,
    createdAt: entry.createdAt,
  };
}

export function humanizeToolActivities(
  entries: ReadonlyArray<HumanizableToolActivity>,
  options?: HumanizeToolOptions,
): readonly HumanizedToolStep[] {
  return entries.map((entry) => humanizeToolActivity(entry, options));
}

export function summarizeHumanizedSteps(
  steps: ReadonlyArray<HumanizedToolStep>,
  resolve: MessageResolver = m,
): HumanizedStepsRollup {
  const nonReasoning = steps.filter((step) => !step.isReasoning);
  const target = nonReasoning.length > 0 ? nonReasoning : steps;
  let runningCount = 0;
  let completedCount = 0;
  let failedCount = 0;
  let totalOutputCount = 0;
  let durationSum = 0;
  let hasDuration = false;
  let activeStepTitle: string | null = null;

  for (const step of target) {
    if (step.status === "running") {
      runningCount += 1;
      activeStepTitle = step.title;
    } else if (step.status === "failed") {
      failedCount += 1;
    } else {
      completedCount += 1;
    }
    totalOutputCount += step.outputCount;
    if (step.durationMs !== null) {
      durationSum += step.durationMs;
      hasDuration = true;
    }
  }

  const totalDurationMs = hasDuration ? durationSum : null;
  const formattedDuration = formatStepDurationMs(totalDurationMs);
  const summaryLabel =
    runningCount > 0 && activeStepTitle
      ? activeStepTitle
      : failedCount > 0
        ? resolve(
            msg("{count, plural, one {{count} step failed} other {{count} steps failed}}", {
              count: failedCount,
            }),
          )
        : resolve(
            msg("{count, plural, one {Completed {count} step} other {Completed {count} steps}}", {
              count: target.length,
            }),
          );

  return {
    total: target.length,
    runningCount,
    completedCount,
    failedCount,
    totalOutputCount,
    totalDurationMs,
    formattedDuration,
    activeStepTitle,
    summaryLabel,
  };
}
