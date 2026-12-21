import {
  AGENT_RULE_MAX_BYTES,
  AgentRuleError,
  GlobalAgentRuleTarget,
  type AgentRuleErrorCode,
  type AgentRuleFileName,
  type AgentRuleProvider,
  type AgentRuleTarget,
  type GlobalAgentRuleCoordinate,
  type GlobalAgentRuleSummary,
  type ProjectAgentRuleGroup,
  type ProjectId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

const isAgentRuleError = Schema.is(AgentRuleError);
const isGlobalAgentRuleTarget = Schema.is(GlobalAgentRuleTarget);
const utf8Encoder = new TextEncoder();

const PRIMARY_GLOBAL_RULE_COORDINATES: ReadonlyArray<GlobalAgentRuleCoordinate> = [
  { provider: "codex", file: "AGENTS.md" },
  { provider: "antigravity", file: "AGENTS.md" },
  { provider: "claudeAgent", file: "CLAUDE.md" },
];

export const ALL_GLOBAL_RULE_COORDINATES: ReadonlyArray<GlobalAgentRuleCoordinate> = [
  { provider: "codex", file: "AGENTS.md" },
  { provider: "antigravity", file: "AGENTS.md" },
  { provider: "antigravity", file: "GEMINI.md" },
  { provider: "claudeAgent", file: "CLAUDE.md" },
];

export const CLAUDE_AGENTS_POINTER_CONTENT = "@AGENTS.md\n";

export function agentRuleProviderLabel(provider: AgentRuleProvider): string {
  switch (provider) {
    case "codex":
      return "Codex";
    case "antigravity":
      return "Antigravity";
    case "claudeAgent":
      return "Claude Code";
  }
}

export function agentRuleTargetKey(target: AgentRuleTarget): string {
  return target.scope === "global"
    ? `global:${target.provider}:${target.file}`
    : `project:${target.projectId}:${target.file}`;
}

export function globalRuleCoordinateKey(coordinate: GlobalAgentRuleCoordinate): string {
  return `${coordinate.provider}/${coordinate.file}`;
}

export function isSameAgentRuleTarget(
  left: AgentRuleTarget | null,
  right: AgentRuleTarget | null,
): boolean {
  if (left === null || right === null) return left === right;
  return agentRuleTargetKey(left) === agentRuleTargetKey(right);
}

export function findGlobalRuleSummary(
  globalRules: ReadonlyArray<GlobalAgentRuleSummary>,
  provider: AgentRuleProvider,
  file: AgentRuleFileName,
): GlobalAgentRuleSummary | null {
  return globalRules.find((rule) => rule.provider === provider && rule.file === file) ?? null;
}

export type GlobalRuleConsistencyStatus = "missing" | "configured" | "synced" | "differs";

/**
 * Compares each global rule's contentHash against a reference rule (the first existing primary
 * global rule, or an explicit reference coordinate). Returns "configured" when only one rule exists.
 */
export function computeGlobalRuleConsistency(
  globalRules: ReadonlyArray<GlobalAgentRuleSummary>,
  coordinates: ReadonlyArray<GlobalAgentRuleCoordinate>,
): {
  readonly referenceKey: string | null;
  readonly referenceLabel: string | null;
  readonly statusByKey: ReadonlyMap<string, GlobalRuleConsistencyStatus>;
} {
  const summaries = coordinates.map((coordinate) => ({
    key: globalRuleCoordinateKey(coordinate),
    coordinate,
    summary: findGlobalRuleSummary(globalRules, coordinate.provider, coordinate.file),
  }));
  const existing = summaries.filter((entry) => entry.summary?.exists && entry.summary.contentHash);
  const reference = existing[0] ?? null;
  const statusByKey = new Map<string, GlobalRuleConsistencyStatus>();

  for (const entry of summaries) {
    const summary = entry.summary;
    if (!summary?.exists || summary.contentHash === null) {
      statusByKey.set(entry.key, "missing");
      continue;
    }
    if (existing.length <= 1 || reference === null) {
      statusByKey.set(entry.key, "configured");
      continue;
    }
    statusByKey.set(
      entry.key,
      summary.contentHash === reference.summary?.contentHash ? "synced" : "differs",
    );
  }

  return {
    referenceKey: reference?.key ?? null,
    referenceLabel: reference
      ? `${agentRuleProviderLabel(reference.coordinate.provider)} (${reference.coordinate.file})`
      : null,
    statusByKey,
  };
}

export function defaultSyncTargetsForSource(
  source: GlobalAgentRuleCoordinate,
): ReadonlyArray<GlobalAgentRuleCoordinate> {
  return PRIMARY_GLOBAL_RULE_COORDINATES.filter(
    (candidate) => candidate.provider !== source.provider || candidate.file !== source.file,
  );
}

export function filterProjectRuleGroups(
  groups: ReadonlyArray<ProjectAgentRuleGroup>,
  rawQuery: string,
): ReadonlyArray<ProjectAgentRuleGroup> {
  const query = rawQuery.trim().toLowerCase();
  if (query.length === 0) return groups;
  return groups.filter(
    (group) =>
      group.projectTitle.toLowerCase().includes(query) ||
      group.workspaceRoot.toLowerCase().includes(query),
  );
}

export function resolveInitialAgentRuleTarget(input: {
  readonly globalRules: ReadonlyArray<GlobalAgentRuleSummary>;
  readonly projectRules: ReadonlyArray<ProjectAgentRuleGroup>;
  readonly requestedProjectId?: ProjectId | undefined;
  readonly requestedFile?: AgentRuleFileName | undefined;
}): AgentRuleTarget {
  if (input.requestedProjectId !== undefined) {
    return {
      scope: "project",
      projectId: input.requestedProjectId,
      file: input.requestedFile ?? "AGENTS.md",
    };
  }
  for (const coordinate of PRIMARY_GLOBAL_RULE_COORDINATES) {
    const summary = findGlobalRuleSummary(input.globalRules, coordinate.provider, coordinate.file);
    if (summary?.exists) {
      return {
        scope: "global",
        provider: coordinate.provider,
        file: coordinate.file,
      };
    }
  }
  return {
    scope: "global",
    provider: "codex",
    file: "AGENTS.md",
  };
}

export function utf8ByteLength(content: string): number {
  return utf8Encoder.encode(content).byteLength;
}

export function formatRuleSize(sizeBytes: number): string {
  if (sizeBytes < 1024) {
    return `${sizeBytes} B`;
  }
  const kb = sizeBytes / 1024;
  return kb >= 100 ? `${Math.round(kb)} KB` : `${kb.toFixed(1)} KB`;
}

export function formatGlobalCoordinateLabel(rawLabel: string): string {
  const [provider, file] = rawLabel.split("/");
  if (
    (provider === "codex" || provider === "antigravity" || provider === "claudeAgent") &&
    (file === "AGENTS.md" || file === "CLAUDE.md" || file === "GEMINI.md")
  ) {
    return `${agentRuleProviderLabel(provider)} · ${file}`;
  }
  return rawLabel;
}

export function formatGlobalAgentRuleTargetLabel(
  target: Pick<GlobalAgentRuleCoordinate, "provider" | "file">,
): string {
  return `${agentRuleProviderLabel(target.provider)} (${target.file})`;
}

function parseGlobalAgentRuleTargets(
  value: unknown,
): ReadonlyArray<GlobalAgentRuleTarget> | undefined {
  if (!Array.isArray(value)) return undefined;
  const targets = value.filter((item): item is GlobalAgentRuleTarget =>
    isGlobalAgentRuleTarget(item),
  );
  return targets.length > 0 ? targets : undefined;
}

export interface ParsedAgentRuleError {
  readonly code: AgentRuleErrorCode;
  readonly targetLabel?: string | undefined;
  readonly sizeBytes?: number | undefined;
  readonly maxBytes?: number | undefined;
  readonly conflictingTargets?: ReadonlyArray<string> | undefined;
  readonly syncedTargets?: ReadonlyArray<GlobalAgentRuleTarget> | undefined;
  readonly failedTargets?: ReadonlyArray<GlobalAgentRuleTarget> | undefined;
  readonly message?: string | undefined;
}

export function parseAgentRuleError(error: unknown): ParsedAgentRuleError | null {
  if (isAgentRuleError(error)) {
    return {
      code: error.code,
      targetLabel: error.targetLabel,
      sizeBytes: error.sizeBytes,
      maxBytes: error.maxBytes,
      conflictingTargets: error.conflictingTargets,
      syncedTargets: parseGlobalAgentRuleTargets(error.syncedTargets),
      failedTargets: parseGlobalAgentRuleTargets(error.failedTargets),
      message: error.message,
    };
  }
  if (typeof error === "object" && error !== null) {
    const record = error as Record<string, unknown>;
    if (record._tag === "AgentRuleError" && typeof record.code === "string") {
      return {
        code: record.code as AgentRuleErrorCode,
        targetLabel: typeof record.targetLabel === "string" ? record.targetLabel : undefined,
        sizeBytes: typeof record.sizeBytes === "number" ? record.sizeBytes : undefined,
        maxBytes: typeof record.maxBytes === "number" ? record.maxBytes : undefined,
        conflictingTargets: Array.isArray(record.conflictingTargets)
          ? record.conflictingTargets.filter((item): item is string => typeof item === "string")
          : undefined,
        syncedTargets: parseGlobalAgentRuleTargets(record.syncedTargets),
        failedTargets: parseGlobalAgentRuleTargets(record.failedTargets),
        message: typeof record.message === "string" ? record.message : undefined,
      };
    }
    if ("cause" in record && record.cause !== error) {
      return parseAgentRuleError(record.cause);
    }
  }
  return null;
}

export function exceedsAgentRuleMaxBytes(content: string): boolean {
  return utf8ByteLength(content) > AGENT_RULE_MAX_BYTES;
}
