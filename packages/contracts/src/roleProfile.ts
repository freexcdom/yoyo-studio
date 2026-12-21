import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, ThreadId } from "./baseSchemas.ts";

export const ROLE_PROFILE_MAX_BYTES = 64 * 1024;
export const ROLE_PROFILE_INJECT_MAX_CHARS = 4_000;

export const RoleProfileKind = Schema.Literals(["soul", "memory"]);
export type RoleProfileKind = typeof RoleProfileKind.Type;

/**
 * Estimates prompt tokens consumed by a role profile document using CJK-aware weighting
 * (~1.5 chars/token for non-ASCII / CJK characters, ~4 chars/token for ASCII).
 */
export function estimateRoleProfileTokens(content: string): number {
  const trimmed = content.trim();
  if (trimmed.length === 0) return 0;
  let asciiChars = 0;
  let wideChars = 0;
  for (const char of trimmed) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 0x7f) {
      asciiChars += 1;
    } else {
      wideChars += 1;
    }
  }
  return Math.max(1, Math.ceil(asciiChars / 4 + wideChars / 1.5));
}

export const RoleProfileDocument = Schema.Struct({
  kind: RoleProfileKind,
  exists: Schema.Boolean,
  content: Schema.String,
  contentHash: Schema.NullOr(Schema.String),
  sizeBytes: NonNegativeInt,
  updatedAt: Schema.NullOr(IsoDateTime),
  estimatedTokens: NonNegativeInt,
});
export type RoleProfileDocument = typeof RoleProfileDocument.Type;

export const ReadRoleProfileInput = Schema.Struct({
  threadId: ThreadId,
});
export type ReadRoleProfileInput = typeof ReadRoleProfileInput.Type;

export const ReadRoleProfileResult = Schema.Struct({
  threadId: ThreadId,
  writable: Schema.Boolean,
  soul: RoleProfileDocument,
  memory: RoleProfileDocument,
  autoDistillEnabled: Schema.Boolean,
});
export type ReadRoleProfileResult = typeof ReadRoleProfileResult.Type;

export const WriteRoleProfileInput = Schema.Struct({
  threadId: ThreadId,
  kind: RoleProfileKind,
  content: Schema.String,
  expectedHash: Schema.optional(Schema.NullOr(Schema.String)),
});
export type WriteRoleProfileInput = typeof WriteRoleProfileInput.Type;

export const WriteRoleProfileResult = Schema.Struct({
  threadId: ThreadId,
  document: RoleProfileDocument,
});
export type WriteRoleProfileResult = typeof WriteRoleProfileResult.Type;

export const DeleteRoleProfileInput = Schema.Struct({
  threadId: ThreadId,
  kind: RoleProfileKind,
  expectedHash: Schema.optional(Schema.NullOr(Schema.String)),
});
export type DeleteRoleProfileInput = typeof DeleteRoleProfileInput.Type;

export const DeleteRoleProfileResult = Schema.Struct({
  threadId: ThreadId,
  kind: RoleProfileKind,
  deleted: Schema.Boolean,
});
export type DeleteRoleProfileResult = typeof DeleteRoleProfileResult.Type;

export const DistillRoleMemoryInput = Schema.Struct({
  threadId: ThreadId,
});
export type DistillRoleMemoryInput = typeof DistillRoleMemoryInput.Type;

export const DistillRoleMemoryResult = Schema.Struct({
  threadId: ThreadId,
  document: RoleProfileDocument,
  distilledRunCount: NonNegativeInt,
  appended: Schema.Boolean,
  skippedReason: Schema.optional(Schema.Literals(["up_to_date", "capacity_full"])),
});
export type DistillRoleMemoryResult = typeof DistillRoleMemoryResult.Type;

export const AutoDraftRoleSoulInput = Schema.Struct({
  threadId: ThreadId,
});
export type AutoDraftRoleSoulInput = typeof AutoDraftRoleSoulInput.Type;

export const AutoDraftRoleSoulResult = Schema.Struct({
  threadId: ThreadId,
  content: Schema.String,
  estimatedTokens: NonNegativeInt,
  sampledRunCount: NonNegativeInt,
});
export type AutoDraftRoleSoulResult = typeof AutoDraftRoleSoulResult.Type;

export const RoleProfileErrorCode = Schema.Literals([
  "conflict",
  "not_found",
  "read_only",
  "too_large",
  "path_escape",
  "io_error",
]);
export type RoleProfileErrorCode = typeof RoleProfileErrorCode.Type;

export class RoleProfileError extends Schema.TaggedError<RoleProfileError>()("RoleProfileError", {
  code: RoleProfileErrorCode,
  kind: Schema.optional(RoleProfileKind),
  threadId: Schema.optional(ThreadId),
  sizeBytes: Schema.optional(NonNegativeInt),
  maxBytes: Schema.optional(NonNegativeInt),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    const fileName =
      this.kind === "soul" ? "SOUL.md" : this.kind === "memory" ? "MEMORY.md" : "role profile";
    switch (this.code) {
      case "conflict":
        return `${fileName} changed on disk. Reload before saving or deleting.`;
      case "not_found":
        return `${fileName} or target thread was not found.`;
      case "read_only":
        return `This thread is archived or read-only, so ${fileName} cannot be modified or deleted.`;
      case "too_large":
        return `${fileName} exceeds the ${this.maxBytes ?? ROLE_PROFILE_MAX_BYTES}-byte limit${
          this.sizeBytes !== undefined ? ` (${this.sizeBytes} bytes)` : ""
        }.`;
      case "path_escape":
        return `Refused to access ${fileName} outside the isolated role profile storage root.`;
      case "io_error":
        return `Could not access ${fileName}.`;
    }
  }
}
