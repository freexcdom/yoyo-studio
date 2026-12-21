import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, ProjectId } from "./baseSchemas.ts";

export const AGENT_RULE_MAX_BYTES = 256 * 1024;

export const AgentRuleProvider = Schema.Literals(["codex", "antigravity", "claudeAgent"]);
export type AgentRuleProvider = typeof AgentRuleProvider.Type;

export const AgentRuleFileName = Schema.Literals(["AGENTS.md", "CLAUDE.md", "GEMINI.md"]);
export type AgentRuleFileName = typeof AgentRuleFileName.Type;

const GLOBAL_AGENT_RULE_ALLOWLIST: Readonly<
  Record<AgentRuleProvider, ReadonlyArray<AgentRuleFileName>>
> = {
  codex: ["AGENTS.md"],
  antigravity: ["AGENTS.md", "GEMINI.md"],
  claudeAgent: ["CLAUDE.md"],
};

export const PROJECT_AGENT_RULE_FILES: ReadonlyArray<AgentRuleFileName> = [
  "AGENTS.md",
  "CLAUDE.md",
  "GEMINI.md",
];

export function isAllowedGlobalAgentRule(
  provider: AgentRuleProvider,
  file: AgentRuleFileName,
): boolean {
  return GLOBAL_AGENT_RULE_ALLOWLIST[provider].includes(file);
}

export const GlobalAgentRuleTarget = Schema.Struct({
  scope: Schema.Literal("global"),
  provider: AgentRuleProvider,
  file: AgentRuleFileName,
});
export type GlobalAgentRuleTarget = typeof GlobalAgentRuleTarget.Type;

export const ProjectAgentRuleTarget = Schema.Struct({
  scope: Schema.Literal("project"),
  projectId: ProjectId,
  file: AgentRuleFileName,
});
export type ProjectAgentRuleTarget = typeof ProjectAgentRuleTarget.Type;

export const AgentRuleTarget = Schema.Union([GlobalAgentRuleTarget, ProjectAgentRuleTarget]);
export type AgentRuleTarget = typeof AgentRuleTarget.Type;

export const GlobalAgentRuleCoordinate = Schema.Struct({
  provider: AgentRuleProvider,
  file: AgentRuleFileName,
});
export type GlobalAgentRuleCoordinate = typeof GlobalAgentRuleCoordinate.Type;

export const GlobalAgentRuleSummary = Schema.Struct({
  provider: AgentRuleProvider,
  file: AgentRuleFileName,
  displayPath: Schema.String,
  exists: Schema.Boolean,
  sizeBytes: NonNegativeInt,
  lineCount: NonNegativeInt,
  updatedAt: Schema.NullOr(IsoDateTime),
  contentHash: Schema.NullOr(Schema.String),
  hasOverride: Schema.optional(Schema.Boolean),
});
export type GlobalAgentRuleSummary = typeof GlobalAgentRuleSummary.Type;

export const ProjectAgentRuleFileSummary = Schema.Struct({
  file: AgentRuleFileName,
  exists: Schema.Boolean,
  sizeBytes: NonNegativeInt,
  lineCount: NonNegativeInt,
  updatedAt: Schema.NullOr(IsoDateTime),
  contentHash: Schema.NullOr(Schema.String),
  isAgentsPointer: Schema.Boolean,
});
export type ProjectAgentRuleFileSummary = typeof ProjectAgentRuleFileSummary.Type;

export const ProjectAgentRuleGroup = Schema.Struct({
  projectId: ProjectId,
  projectTitle: Schema.String,
  workspaceRoot: Schema.String,
  archived: Schema.Boolean,
  files: Schema.Array(ProjectAgentRuleFileSummary),
});
export type ProjectAgentRuleGroup = typeof ProjectAgentRuleGroup.Type;

export const ListAgentRulesInput = Schema.Struct({
  includeArchived: Schema.optional(Schema.Boolean),
});
export type ListAgentRulesInput = typeof ListAgentRulesInput.Type;

export const ListAgentRulesResult = Schema.Struct({
  globalRules: Schema.Array(GlobalAgentRuleSummary),
  projectRules: Schema.Array(ProjectAgentRuleGroup),
});
export type ListAgentRulesResult = typeof ListAgentRulesResult.Type;

export const ReadAgentRuleInput = Schema.Struct({
  target: AgentRuleTarget,
});
export type ReadAgentRuleInput = typeof ReadAgentRuleInput.Type;

export const ReadAgentRuleResult = Schema.Struct({
  target: AgentRuleTarget,
  displayPath: Schema.String,
  exists: Schema.Boolean,
  content: Schema.String,
  sizeBytes: NonNegativeInt,
  lineCount: NonNegativeInt,
  updatedAt: Schema.NullOr(IsoDateTime),
  contentHash: Schema.NullOr(Schema.String),
});
export type ReadAgentRuleResult = typeof ReadAgentRuleResult.Type;

export const WriteAgentRuleInput = Schema.Struct({
  target: AgentRuleTarget,
  content: Schema.String,
  expectedContentHash: Schema.optional(Schema.NullOr(Schema.String)),
});
export type WriteAgentRuleInput = typeof WriteAgentRuleInput.Type;

export const WriteAgentRuleResult = Schema.Struct({
  target: AgentRuleTarget,
  displayPath: Schema.String,
  exists: Schema.Literal(true),
  sizeBytes: NonNegativeInt,
  lineCount: NonNegativeInt,
  updatedAt: IsoDateTime,
  contentHash: Schema.String,
});
export type WriteAgentRuleResult = typeof WriteAgentRuleResult.Type;

export const SyncGlobalAgentRulesInput = Schema.Struct({
  sourceProvider: AgentRuleProvider,
  sourceFile: AgentRuleFileName,
  targets: Schema.Array(GlobalAgentRuleCoordinate),
  overwriteNonEmpty: Schema.optional(Schema.Boolean),
});
export type SyncGlobalAgentRulesInput = typeof SyncGlobalAgentRulesInput.Type;

export const SyncGlobalAgentRulesResult = Schema.Struct({
  source: GlobalAgentRuleSummary,
  updatedTargets: Schema.Array(GlobalAgentRuleSummary),
});
export type SyncGlobalAgentRulesResult = typeof SyncGlobalAgentRulesResult.Type;

export const AgentRuleErrorCode = Schema.Literals([
  "invalid-target",
  "project-not-found",
  "project-root-missing",
  "path-escape",
  "not-a-file",
  "file-too-large",
  "conflict",
  "source-empty",
  "sync-overwrite-blocked",
  "io-failed",
]);
export type AgentRuleErrorCode = typeof AgentRuleErrorCode.Type;

export class AgentRuleError extends Schema.TaggedError<AgentRuleError>()("AgentRuleError", {
  code: AgentRuleErrorCode,
  targetLabel: Schema.optional(Schema.String),
  sizeBytes: Schema.optional(NonNegativeInt),
  maxBytes: Schema.optional(NonNegativeInt),
  conflictingTargets: Schema.optional(Schema.Array(Schema.String)),
  syncedTargets: Schema.optional(Schema.Array(GlobalAgentRuleTarget)),
  failedTargets: Schema.optional(Schema.Array(GlobalAgentRuleTarget)),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    const base = (() => {
      switch (this.code) {
        case "invalid-target":
          return this.targetLabel
            ? `Invalid agent rule target: ${this.targetLabel}.`
            : "Invalid agent rule target.";
        case "project-not-found":
          return this.targetLabel
            ? `Project not found or deleted: ${this.targetLabel}.`
            : "Project not found or deleted.";
        case "project-root-missing":
          return this.targetLabel
            ? `Project directory does not exist: ${this.targetLabel}.`
            : "Project directory does not exist.";
        case "path-escape":
          return this.targetLabel
            ? `Refused to access agent rule outside its allowed root: ${this.targetLabel}.`
            : "Refused to access agent rule outside its allowed root.";
        case "not-a-file":
          return this.targetLabel
            ? `Agent rule path is not a regular file: ${this.targetLabel}.`
            : "Agent rule path is not a regular file.";
        case "file-too-large":
          return `Agent rule file exceeds the ${this.maxBytes ?? AGENT_RULE_MAX_BYTES}-byte limit${
            this.sizeBytes !== undefined ? ` (${this.sizeBytes} bytes)` : ""
          }.`;
        case "conflict":
          return this.targetLabel
            ? `Agent rule '${this.targetLabel}' changed on disk. Reload before saving.`
            : "Agent rule changed on disk. Reload before saving.";
        case "source-empty":
          return this.targetLabel
            ? `Source agent rule '${this.targetLabel}' does not exist or is empty.`
            : "Source agent rule does not exist or is empty.";
        case "sync-overwrite-blocked":
          return this.conflictingTargets && this.conflictingTargets.length > 0
            ? `Sync aborted because target rules have differing content: ${this.conflictingTargets.join(", ")}.`
            : "Sync aborted because one or more target rules have differing content.";
        case "io-failed":
          return this.targetLabel
            ? `Could not access agent rule '${this.targetLabel}'.`
            : "Could not access agent rule.";
      }
    })();

    const parts: string[] = [];
    if (this.syncedTargets && this.syncedTargets.length > 0) {
      const labels = this.syncedTargets
        .map((target) => `${target.provider}/${target.file}`)
        .join(", ");
      parts.push(`Synced: ${labels}.`);
    }
    if (this.failedTargets && this.failedTargets.length > 0) {
      const labels = this.failedTargets
        .map((target) => `${target.provider}/${target.file}`)
        .join(", ");
      parts.push(`Failed: ${labels}.`);
    }
    return parts.length > 0 ? `${base} ${parts.join(" ")}` : base;
  }
}
