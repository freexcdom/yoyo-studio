import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const AGENT_SKILL_MAX_BYTES = 256 * 1024;
const AGENT_SKILL_SLUG_REGEX = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export function isValidAgentSkillSlug(slug: string): boolean {
  return AGENT_SKILL_SLUG_REGEX.test(slug);
}

/**
 * Estimates per-turn catalog tokens consumed by a skill's name + description entry.
 * Uses CJK-aware weighting (~1.5 chars/token for CJK, ~4 chars/token for ASCII) plus fixed catalog framing overhead.
 */
export function estimateAgentSkillCatalogTokens(name: string, description: string): number {
  const combined = `${name.trim()} ${description.trim()}`.trim();
  if (combined.length === 0) return 0;
  let asciiChars = 0;
  let wideChars = 0;
  for (const char of combined) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 0x7f) {
      asciiChars += 1;
    } else {
      wideChars += 1;
    }
  }
  const contentTokens = Math.ceil(asciiChars / 4 + wideChars / 1.5);
  return Math.max(8, contentTokens + 10);
}

export const AgentSkillScope = Schema.Literals(["global", "project", "builtin"]);
export type AgentSkillScope = typeof AgentSkillScope.Type;

export const AgentSkillLocation = Schema.Literals([
  "codex",
  "antigravity",
  "claudeAgent",
  "agents",
]);
export type AgentSkillLocation = typeof AgentSkillLocation.Type;

export const AgentSkillProvider = Schema.Literals(["codex", "antigravity", "claudeAgent"]);
export type AgentSkillProvider = typeof AgentSkillProvider.Type;

export const GlobalAgentSkillLocation = Schema.Literals(["codex", "antigravity", "claudeAgent"]);
export type GlobalAgentSkillLocation = typeof GlobalAgentSkillLocation.Type;

export const ProjectAgentSkillLocation = Schema.Literals(["agents", "claudeAgent"]);
export type ProjectAgentSkillLocation = typeof ProjectAgentSkillLocation.Type;

export const BuiltinAgentSkillLocation = Schema.Literals(["antigravity", "codex", "claudeAgent"]);
export type BuiltinAgentSkillLocation = typeof BuiltinAgentSkillLocation.Type;

export const GlobalAgentSkillTarget = Schema.Struct({
  scope: Schema.Literal("global"),
  location: GlobalAgentSkillLocation,
  skillSlug: TrimmedNonEmptyString,
});
export type GlobalAgentSkillTarget = typeof GlobalAgentSkillTarget.Type;

export const ProjectAgentSkillTarget = Schema.Struct({
  scope: Schema.Literal("project"),
  projectId: ProjectId,
  location: ProjectAgentSkillLocation,
  skillSlug: TrimmedNonEmptyString,
});
export type ProjectAgentSkillTarget = typeof ProjectAgentSkillTarget.Type;

export const BuiltinAgentSkillTarget = Schema.Struct({
  scope: Schema.Literal("builtin"),
  location: BuiltinAgentSkillLocation,
  skillSlug: TrimmedNonEmptyString,
});
export type BuiltinAgentSkillTarget = typeof BuiltinAgentSkillTarget.Type;

export const AgentSkillTarget = Schema.Union([
  GlobalAgentSkillTarget,
  ProjectAgentSkillTarget,
  BuiltinAgentSkillTarget,
]);
export type AgentSkillTarget = typeof AgentSkillTarget.Type;

export const ManagedAgentSkillSummary = Schema.Struct({
  id: Schema.String,
  slug: Schema.String,
  name: Schema.String,
  displayName: Schema.String,
  description: Schema.String,
  scope: AgentSkillScope,
  location: AgentSkillLocation,
  visibleProviders: Schema.Array(AgentSkillProvider),
  displayPath: Schema.String,
  projectId: Schema.optional(ProjectId),
  projectTitle: Schema.optional(Schema.String),
  writable: Schema.Boolean,
  enabled: Schema.Boolean,
  disabledProjectIds: Schema.Array(ProjectId),
  estimatedCatalogTokens: NonNegativeInt,
  sizeBytes: NonNegativeInt,
  lineCount: NonNegativeInt,
  updatedAt: Schema.NullOr(IsoDateTime),
  contentHash: Schema.NullOr(Schema.String),
});
export type ManagedAgentSkillSummary = typeof ManagedAgentSkillSummary.Type;

export const ManagedAgentSkillProjectSummary = Schema.Struct({
  projectId: ProjectId,
  projectTitle: Schema.String,
  workspaceRoot: Schema.String,
  archived: Schema.Boolean,
});
export type ManagedAgentSkillProjectSummary = typeof ManagedAgentSkillProjectSummary.Type;

export const ListAgentSkillsInput = Schema.Struct({
  includeArchived: Schema.optional(Schema.Boolean),
});
export type ListAgentSkillsInput = typeof ListAgentSkillsInput.Type;

export const ListAgentSkillsResult = Schema.Struct({
  skills: Schema.Array(ManagedAgentSkillSummary),
  projects: Schema.Array(ManagedAgentSkillProjectSummary),
  totalCatalogTokens: NonNegativeInt,
  enabledCatalogTokens: NonNegativeInt,
});
export type ListAgentSkillsResult = typeof ListAgentSkillsResult.Type;

export const ReadAgentSkillInput = Schema.Struct({
  target: AgentSkillTarget,
});
export type ReadAgentSkillInput = typeof ReadAgentSkillInput.Type;

export const ReadAgentSkillResult = Schema.Struct({
  target: AgentSkillTarget,
  summary: ManagedAgentSkillSummary,
  content: Schema.String,
});
export type ReadAgentSkillResult = typeof ReadAgentSkillResult.Type;

export const WriteAgentSkillInput = Schema.Struct({
  target: AgentSkillTarget,
  content: Schema.String,
  expectedHash: Schema.optional(Schema.NullOr(Schema.String)),
  createIfMissing: Schema.optional(Schema.Boolean),
});
export type WriteAgentSkillInput = typeof WriteAgentSkillInput.Type;

export const WriteAgentSkillResult = Schema.Struct({
  target: AgentSkillTarget,
  summary: ManagedAgentSkillSummary,
});
export type WriteAgentSkillResult = typeof WriteAgentSkillResult.Type;

export const DeleteAgentSkillInput = Schema.Struct({
  target: AgentSkillTarget,
  expectedHash: Schema.optional(Schema.NullOr(Schema.String)),
});
export type DeleteAgentSkillInput = typeof DeleteAgentSkillInput.Type;

export const DeleteAgentSkillResult = Schema.Struct({
  target: AgentSkillTarget,
  deleted: Schema.Literal(true),
});
export type DeleteAgentSkillResult = typeof DeleteAgentSkillResult.Type;

export const AgentSkillErrorCode = Schema.Literals([
  "invalid_slug",
  "path_escape",
  "read_only",
  "conflict",
  "too_large",
  "not_found",
  "io_error",
]);
export type AgentSkillErrorCode = typeof AgentSkillErrorCode.Type;

export class AgentSkillError extends Schema.TaggedError<AgentSkillError>()("AgentSkillError", {
  code: AgentSkillErrorCode,
  targetLabel: Schema.optional(Schema.String),
  sizeBytes: Schema.optional(NonNegativeInt),
  maxBytes: Schema.optional(NonNegativeInt),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    switch (this.code) {
      case "invalid_slug":
        return this.targetLabel
          ? `Invalid agent skill slug: ${this.targetLabel}. Use lowercase letters, digits, '-' or '_'.`
          : "Invalid agent skill slug. Use lowercase letters, digits, '-' or '_'.";
      case "path_escape":
        return this.targetLabel
          ? `Refused to access agent skill outside its allowed root: ${this.targetLabel}.`
          : "Refused to access agent skill outside its allowed root.";
      case "read_only":
        return this.targetLabel
          ? `Built-in skill '${this.targetLabel}' is read-only and cannot be modified or deleted.`
          : "Built-in skills are read-only and cannot be modified or deleted.";
      case "conflict":
        return this.targetLabel
          ? `Skill '${this.targetLabel}' changed on disk. Reload before saving or deleting.`
          : "Skill changed on disk. Reload before saving or deleting.";
      case "too_large":
        return `Skill file exceeds the ${this.maxBytes ?? AGENT_SKILL_MAX_BYTES}-byte limit${
          this.sizeBytes !== undefined ? ` (${this.sizeBytes} bytes)` : ""
        }.`;
      case "not_found":
        return this.targetLabel ? `Skill not found: ${this.targetLabel}.` : "Skill not found.";
      case "io_error":
        return this.targetLabel
          ? `Could not access skill '${this.targetLabel}'.`
          : "Could not access skill.";
    }
  }
}
