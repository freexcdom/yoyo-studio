import {
  ROLE_PROFILE_INJECT_MAX_CHARS,
  ROLE_PROFILE_MAX_BYTES,
  type EnvironmentId,
  type RoleProfileErrorCode,
  type RoleProfileKind,
  type ThreadId,
} from "@t3tools/contracts";
import { msg } from "gt-react";

import { m } from "~/i18n/messages";

const utf8Encoder = new TextEncoder();

export function roleProfileDocKey(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  kind: RoleProfileKind,
): string {
  return `${environmentId}::${threadId}::${kind}`;
}

export function roleProfileThreadKey(environmentId: EnvironmentId, threadId: ThreadId): string {
  return `${environmentId}::${threadId}`;
}

export function roleProfileFileName(kind: RoleProfileKind): "SOUL.md" | "MEMORY.md" {
  return kind === "soul" ? "SOUL.md" : "MEMORY.md";
}

export function utf8RoleProfileByteLength(content: string): number {
  return utf8Encoder.encode(content).byteLength;
}

export function formatRoleProfileSize(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes.toLocaleString()} B`;
  }
  const kib = bytes / 1024;
  const roundedTenths =
    bytes > ROLE_PROFILE_MAX_BYTES ? Math.ceil(kib * 10) / 10 : Math.round(kib * 10) / 10;
  return `${Number.isInteger(roundedTenths) ? roundedTenths.toLocaleString() : roundedTenths.toFixed(1)} KiB`;
}

export function exceedsRoleProfileMaxBytes(content: string): boolean {
  return utf8RoleProfileByteLength(content) > ROLE_PROFILE_MAX_BYTES;
}

export function exceedsRoleProfileInjectLimit(content: string): boolean {
  return content.trim().length > ROLE_PROFILE_INJECT_MAX_CHARS;
}

export function buildRoleProfileTemplate(kind: RoleProfileKind, threadTitle?: string): string {
  const roleName = threadTitle?.trim() || "Standing Role";
  if (kind === "soul") {
    return [
      `# SOUL: ${roleName}`,
      "",
      "## Mission & Scope",
      "- Describe this role's primary ownership and deliverables.",
      "",
      "## Principles & Guardrails",
      "- List non-negotiable engineering, quality, or review standards.",
      "- Note red lines that require explicit confirmation.",
      "",
      "## Working Protocol",
      "- Specify preferred verification steps and handoff format.",
      "",
    ].join("\n");
  }
  return [
    `# MEMORY: ${roleName}`,
    "",
    "## Standing Decisions & Context",
    "- Record durable architecture decisions, conventions, and recurring pitfalls.",
    "",
  ].join("\n");
}

const KNOWN_ERROR_CODES = new Set<RoleProfileErrorCode>([
  "conflict",
  "not_found",
  "read_only",
  "too_large",
  "path_escape",
  "io_error",
]);

function isRoleProfileErrorCode(value: unknown): value is RoleProfileErrorCode {
  return typeof value === "string" && KNOWN_ERROR_CODES.has(value as RoleProfileErrorCode);
}

export interface ParsedRoleProfileError {
  readonly code: RoleProfileErrorCode | "unknown";
  readonly message: string;
}

export function parseRoleProfileError(error: unknown): ParsedRoleProfileError {
  const fallback = m(msg("Role profile operation failed."));
  if (typeof error === "object" && error !== null) {
    const record = error as { readonly code?: unknown; readonly message?: unknown };
    const code = isRoleProfileErrorCode(record.code) ? record.code : "unknown";
    const message =
      typeof record.message === "string" && record.message.trim().length > 0
        ? record.message
        : error instanceof Error && error.message.trim().length > 0
          ? error.message
          : fallback;
    return { code, message };
  }
  if (typeof error === "string" && error.trim().length > 0) {
    return { code: "unknown", message: error };
  }
  return { code: "unknown", message: fallback };
}
