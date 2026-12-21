import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { parseFileUrlHref } from "@t3tools/shared/fileLinks";
import {
  isUncPath,
  isWindowsAbsolutePath,
  stripSlashPrefixedWindowsDrive,
  workspaceRelativeFilePath,
} from "@t3tools/shared/path";
import { msg } from "gt-react";
import { m, type MessageResolver } from "../i18n/messages";
import type { TimelineEntry, WorkLogEntry } from "../session-logic";
import type { RoomTimelineMessage } from "../state/rooms/types";

export type ArtifactKind = "file" | "image" | "report" | "code" | "link";

export type ArtifactCategoryFilter = "all" | "file" | "image" | "report";

export interface ArtifactAttachmentUpload {
  readonly environmentId: EnvironmentId;
  readonly attachmentId: string;
}

export interface ArtifactWallItem {
  readonly id: string;
  readonly kind: ArtifactKind;
  readonly title: string;
  readonly subtitle: string | null;
  readonly previewText: string | null;
  readonly content: string | null;
  readonly filePath: string | null;
  readonly url: string | null;
  readonly language: string | null;
  readonly mimeType?: string | null;
  readonly attachmentId: string | null;
  readonly attachmentUploads?: ReadonlyArray<ArtifactAttachmentUpload> | undefined;
  readonly environmentId: EnvironmentId | null;
  readonly threadId: ThreadId | null;
  readonly sourceMessageId: string | null;
  readonly sourceRole: "assistant" | "user" | "tool";
  readonly sourceAlias: string | null;
  readonly sourceMemberKey: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly mentionCount: number;
}

export function orderArtifactAttachmentUploads(
  uploads: ReadonlyArray<ArtifactAttachmentUpload>,
  connectedEnvironmentIds?: ReadonlySet<string>,
): readonly ArtifactAttachmentUpload[] {
  return [...uploads].sort((left, right) => {
    if (connectedEnvironmentIds) {
      const leftConnected = connectedEnvironmentIds.has(left.environmentId) ? 0 : 1;
      const rightConnected = connectedEnvironmentIds.has(right.environmentId) ? 0 : 1;
      if (leftConnected !== rightConnected) return leftConnected - rightConnected;
    }
    const leftPending = left.attachmentId.startsWith("pending-") ? 1 : 0;
    const rightPending = right.attachmentId.startsWith("pending-") ? 1 : 0;
    return leftPending - rightPending;
  });
}

export interface ArtifactWallCounts {
  readonly all: number;
  readonly file: number;
  readonly image: number;
  readonly report: number;
}

const IMAGE_EXTENSIONS = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "svg",
  "bmp",
  "avif",
  "ico",
]);

const KNOWN_FILE_EXTENSIONS = new Set([
  "ts",
  "tsx",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "json",
  "jsonc",
  "md",
  "mdx",
  "css",
  "scss",
  "html",
  "xml",
  "svg",
  "yml",
  "yaml",
  "toml",
  "py",
  "rs",
  "go",
  "java",
  "kt",
  "swift",
  "rb",
  "php",
  "sh",
  "ps1",
  "sql",
  "graphql",
  "env",
  "txt",
  "csv",
  "pdf",
  "docx",
  "xlsx",
  "pptx",
  "zip",
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
]);

const MARKDOWN_IMAGE_RE = /!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/gu;
const MARKDOWN_LINK_RE = /(?<!!)\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/gu;
const FENCED_CODE_BLOCK_RE = /```([a-zA-Z0-9_+#.-]*)[ \t]*\r?\n([\s\S]*?)```/gu;
const INLINE_CODE_PATH_RE = /`([^`\r\n]{3,220})`/gu;
const BARE_URL_RE = /(?<![(["'`=])https?:\/\/[^\s<>)`"'，。；！？]+/gu;

function normalizePath(rawPath: string, workspaceRoot?: string): string {
  let cleaned = rawPath.trim();
  const parsedFileUrl = parseFileUrlHref(cleaned);
  if (parsedFileUrl) {
    cleaned = parsedFileUrl.path;
    try {
      cleaned = decodeURIComponent(cleaned);
    } catch {
      // Keep raw path when URI decoding fails.
    }
  }
  cleaned = stripSlashPrefixedWindowsDrive(
    cleaned.replace(/#L\d+(?:-L?\d+)?$/iu, "").replace(/:\d+(?::\d+)?$/u, ""),
  );
  // Preserve UNC backslashes (`\\server\share\...`) so `isUncPath` and `isAbsolutePath`
  // keep recognizing network shares as absolute roots instead of relative paths.
  if (isUncPath(cleaned) || cleaned.startsWith("//")) {
    cleaned = `\\\\${cleaned.replace(/^[\\/]+/u, "").replaceAll("/", "\\")}`;
  } else {
    cleaned = cleaned.replaceAll("\\", "/");
  }
  if (workspaceRoot) {
    const relative = workspaceRelativeFilePath(cleaned, workspaceRoot);
    if (relative && relative !== ".") {
      return relative.replace(/^\.\/+/u, "");
    }
  }
  return cleaned.replace(/^\.\/+/u, "");
}

function fileExtension(pathValue: string): string {
  const basename = pathValue.split(/[\\/]/u).at(-1) ?? "";
  const dot = basename.lastIndexOf(".");
  return dot > 0 ? basename.slice(dot + 1).toLowerCase() : "";
}

function basenameOf(pathValue: string): string {
  const normalized = pathValue.replaceAll("\\", "/").replace(/\/+$/u, "");
  return normalized.split("/").at(-1) || normalized;
}

function isImagePathOrMime(pathValue: string | null, mimeType?: string | null): boolean {
  if (mimeType && mimeType.toLowerCase().startsWith("image/")) return true;
  if (!pathValue) return false;
  return IMAGE_EXTENSIONS.has(fileExtension(pathValue));
}

function looksLikeWorkspaceFilePath(candidate: string): boolean {
  const trimmed = candidate.trim();
  if (!trimmed || /\s/u.test(trimmed)) return false;
  if (/^(?:https?|mailto|t3-context|data):/iu.test(trimmed)) return false;
  if (trimmed.startsWith("-") || trimmed.startsWith("@")) return false;
  const stripped = trimmed.replace(/:\d+(?::\d+)?$/u, "").replace(/#L\d+(?:-L?\d+)?$/iu, "");
  const ext = fileExtension(stripped);
  if (!KNOWN_FILE_EXTENSIONS.has(ext)) return false;
  // Require a path separator or explicit extension with valid filename characters.
  return (
    stripped.includes("/") ||
    stripped.includes("\\") ||
    /^[A-Za-z0-9_.-]+\.[A-Za-z0-9]+$/u.test(stripped)
  );
}

function hashSnippet(value: string): string {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

function firstHeadingOrLine(markdown: string, fallback: string): string {
  for (const rawLine of markdown.split(/\r?\n/u)) {
    const cleaned = rawLine
      .trim()
      .replace(/^#{1,6}\s+/u, "")
      .replace(/^\*\*|\*\*$/gu, "")
      .trim();
    if (!cleaned || cleaned.startsWith("```") || cleaned.startsWith("---")) continue;
    return cleaned.length > 90 ? `${cleaned.slice(0, 89).trimEnd()}…` : cleaned;
  }
  return fallback;
}

function compactPreview(text: string, maxChars = 160): string {
  const compact = text
    .replace(/```[\s\S]*?```/gu, " ")
    .replace(/[#>*`]/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
  if (compact.length <= maxChars) return compact;
  return `${compact.slice(0, maxChars - 1).trimEnd()}…`;
}

function isStructuredReportMarkdown(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < 320) return false;
  const headingMatches = trimmed.match(/^#{1,4}\s+\S/gmu) ?? [];
  if (headingMatches.length >= 2) return true;
  if (headingMatches.length >= 1 && trimmed.length >= 420) return true;
  const listLines = trimmed.match(/^(?:[-*+]|\d+\.)\s+\S/gmu) ?? [];
  return listLines.length >= 5 && trimmed.length >= 520;
}

interface MutableArtifactAccumulator {
  readonly byKey: Map<string, ArtifactWallItem>;
}

function upsertArtifact(acc: MutableArtifactAccumulator, item: ArtifactWallItem): void {
  const existing = acc.byKey.get(item.id);
  if (!existing) {
    acc.byKey.set(item.id, item);
    return;
  }
  const newerTimestamp = item.updatedAt >= existing.updatedAt ? item.updatedAt : existing.updatedAt;
  const earliestTimestamp =
    item.createdAt <= existing.createdAt ? item.createdAt : existing.createdAt;
  const sameSource =
    existing.sourceMemberKey === item.sourceMemberKey &&
    existing.environmentId === item.environmentId &&
    existing.threadId === item.threadId;
  acc.byKey.set(item.id, {
    ...existing,
    title: existing.title || item.title,
    subtitle: existing.subtitle ?? item.subtitle,
    previewText: existing.previewText ?? item.previewText,
    content: existing.content ?? item.content,
    filePath: existing.filePath ?? item.filePath,
    url: existing.url ?? item.url,
    language: existing.language ?? item.language,
    mimeType: existing.mimeType ?? item.mimeType ?? null,
    attachmentId: existing.attachmentId ?? item.attachmentId,
    attachmentUploads: existing.attachmentUploads ?? item.attachmentUploads,
    environmentId: existing.environmentId ?? item.environmentId,
    threadId: existing.threadId ?? item.threadId,
    sourceAlias: sameSource ? (item.sourceAlias ?? existing.sourceAlias) : existing.sourceAlias,
    sourceMemberKey: existing.sourceMemberKey ?? item.sourceMemberKey,
    createdAt: earliestTimestamp,
    updatedAt: newerTimestamp,
    mentionCount: existing.mentionCount + 1,
  });
}

interface ArtifactKeyScope {
  readonly workspaceRoot?: string | undefined;
  readonly environmentId?: EnvironmentId | null | undefined;
  readonly threadId?: ThreadId | null | undefined;
  readonly sourceMemberKey?: string | null | undefined;
}

function artifactScopePrefix(scope?: ArtifactKeyScope): string {
  if (!scope) return "";
  if (scope.sourceMemberKey) return `member:${scope.sourceMemberKey}:`;
  if (scope.environmentId || scope.threadId) {
    return `env:${scope.environmentId ?? ""}:thread:${scope.threadId ?? ""}:`;
  }
  return "";
}

function canonicalPathKey(normalizedPath: string, workspaceRoot?: string): string {
  const caseInsensitive =
    (workspaceRoot !== undefined && isWindowsAbsolutePath(workspaceRoot)) ||
    isWindowsAbsolutePath(normalizedPath);
  return caseInsensitive ? normalizedPath.toLowerCase() : normalizedPath;
}

function fileArtifactKey(normalizedPath: string, scope?: ArtifactKeyScope): string {
  return `file:${artifactScopePrefix(scope)}${canonicalPathKey(normalizedPath, scope?.workspaceRoot)}`;
}

function imageArtifactKey(identifier: string, scope?: ArtifactKeyScope, isPath = true): string {
  const key = isPath ? canonicalPathKey(identifier, scope?.workspaceRoot) : identifier;
  return `image:${artifactScopePrefix(scope)}${key}`;
}

export interface ExtractMarkdownArtifactsInput {
  readonly text: string;
  readonly createdAt: string;
  readonly sourceMessageId: string | null;
  readonly sourceRole: "assistant" | "user" | "tool";
  readonly sourceAlias?: string | null | undefined;
  readonly sourceMemberKey?: string | null | undefined;
  readonly environmentId?: EnvironmentId | null | undefined;
  readonly threadId?: ThreadId | null | undefined;
  readonly workspaceRoot?: string | undefined;
}

function collectMarkdownArtifactsInto(
  acc: MutableArtifactAccumulator,
  input: ExtractMarkdownArtifactsInput,
): void {
  const text = input.text.trim();
  if (!text) return;

  const baseMeta = {
    environmentId: input.environmentId ?? null,
    threadId: input.threadId ?? null,
    sourceMessageId: input.sourceMessageId,
    sourceRole: input.sourceRole,
    sourceAlias: input.sourceAlias ?? null,
    sourceMemberKey: input.sourceMemberKey ?? null,
    createdAt: input.createdAt,
    updatedAt: input.createdAt,
    mentionCount: 1,
  } as const;

  const keyScope: ArtifactKeyScope = {
    workspaceRoot: input.workspaceRoot,
    environmentId: input.environmentId,
    threadId: input.threadId,
    sourceMemberKey: input.sourceMemberKey,
  };

  // 1. Markdown images
  for (const match of text.matchAll(MARKDOWN_IMAGE_RE)) {
    const alt = match[1]?.trim() || "";
    const rawSrc = match[2]?.trim() || "";
    if (!rawSrc || rawSrc.startsWith("t3-context://")) continue;
    const isRemote = /^https?:\/\//iu.test(rawSrc) || /^data:image\//iu.test(rawSrc);
    const filePath = isRemote ? null : normalizePath(rawSrc, input.workspaceRoot);
    const title = alt || basenameOf(filePath ?? rawSrc);
    upsertArtifact(acc, {
      ...baseMeta,
      id: imageArtifactKey(filePath ?? rawSrc, keyScope, !isRemote),
      kind: "image",
      title,
      subtitle: filePath ?? (rawSrc.startsWith("data:") ? "image" : rawSrc),
      previewText: null,
      content: null,
      filePath,
      url: isRemote ? rawSrc : null,
      language: null,
      attachmentId: null,
    });
  }

  // 2. Markdown links (file:// vs https://)
  const seenUrls = new Set<string>();
  for (const match of text.matchAll(MARKDOWN_LINK_RE)) {
    const label = match[1]?.trim() || "";
    const href = match[2]?.trim() || "";
    if (!href || href.startsWith("t3-context://") || href.startsWith("#")) continue;
    if (/^file:\/\//iu.test(href)) {
      const normalized = normalizePath(href, input.workspaceRoot);
      const isImg = isImagePathOrMime(normalized);
      upsertArtifact(acc, {
        ...baseMeta,
        id: isImg ? imageArtifactKey(normalized, keyScope) : fileArtifactKey(normalized, keyScope),
        kind: isImg ? "image" : "file",
        title: label || basenameOf(normalized),
        subtitle: normalized,
        previewText: null,
        content: null,
        filePath: normalized,
        url: null,
        language: null,
        attachmentId: null,
      });
      continue;
    }
    if (/^https?:\/\//iu.test(href)) {
      seenUrls.add(href);
      upsertArtifact(acc, {
        ...baseMeta,
        id: `link:${artifactScopePrefix(keyScope)}${href}`,
        kind: "link",
        title: label || href.replace(/^https?:\/\//iu, ""),
        subtitle: href,
        previewText: null,
        content: null,
        filePath: null,
        url: href,
        language: null,
        attachmentId: null,
      });
    }
  }

  // 3. Bare external URLs not already captured
  for (const match of text.matchAll(BARE_URL_RE)) {
    const rawUrl = match[0].replace(/[.,;:!?)]+$/u, "");
    if (!rawUrl || seenUrls.has(rawUrl)) continue;
    seenUrls.add(rawUrl);
    upsertArtifact(acc, {
      ...baseMeta,
      id: `link:${artifactScopePrefix(keyScope)}${rawUrl}`,
      kind: "link",
      title: rawUrl.replace(/^https?:\/\//iu, "").slice(0, 80),
      subtitle: rawUrl,
      previewText: null,
      content: null,
      filePath: null,
      url: rawUrl,
      language: null,
      attachmentId: null,
    });
  }

  // 4. Substantial fenced code blocks
  for (const match of text.matchAll(FENCED_CODE_BLOCK_RE)) {
    const language = match[1]?.trim().toLowerCase() || null;
    const body = match[2]?.trim() || "";
    const lineCount = body.split(/\r?\n/u).filter((line) => line.trim().length > 0).length;
    if (lineCount < 4 && body.length < 120) continue;
    const firstCodeLine =
      body
        .split(/\r?\n/u)
        .find((line) => line.trim().length > 0)
        ?.trim() ?? "";
    const title = language
      ? `${language.toUpperCase()} (${lineCount}L)`
      : `Code snippet (${lineCount}L)`;
    upsertArtifact(acc, {
      ...baseMeta,
      id: `code:${artifactScopePrefix(keyScope)}${language ?? "plain"}:${hashSnippet(body)}`,
      kind: "code",
      title,
      subtitle: firstCodeLine.slice(0, 72) || null,
      previewText: body.slice(0, 180),
      content: body,
      filePath: null,
      url: null,
      language,
      attachmentId: null,
    });
  }

  // 5. Inline backtick file paths (outside fenced code blocks)
  const withoutCodeBlocks = text.replace(FENCED_CODE_BLOCK_RE, " ");
  for (const match of withoutCodeBlocks.matchAll(INLINE_CODE_PATH_RE)) {
    const candidate = match[1]?.trim() || "";
    if (!looksLikeWorkspaceFilePath(candidate)) continue;
    const normalized = normalizePath(candidate, input.workspaceRoot);
    const isImg = isImagePathOrMime(normalized);
    upsertArtifact(acc, {
      ...baseMeta,
      id: isImg ? imageArtifactKey(normalized, keyScope) : fileArtifactKey(normalized, keyScope),
      kind: isImg ? "image" : "file",
      title: basenameOf(normalized),
      subtitle: normalized,
      previewText: null,
      content: null,
      filePath: normalized,
      url: null,
      language: null,
      attachmentId: null,
    });
  }

  // 6. Structured long Markdown report (assistant output only)
  if (input.sourceRole === "assistant" && isStructuredReportMarkdown(text)) {
    const reportId = input.sourceMessageId
      ? `report:${input.sourceMessageId}`
      : `report:${hashSnippet(text)}`;
    upsertArtifact(acc, {
      ...baseMeta,
      id: reportId,
      kind: "report",
      title: firstHeadingOrLine(text, "Report"),
      subtitle: input.sourceAlias ? `@${input.sourceAlias}` : null,
      previewText: compactPreview(text),
      content: text,
      filePath: null,
      url: null,
      language: "markdown",
      attachmentId: null,
    });
  }
}

export function extractArtifactsFromMarkdown(
  input: ExtractMarkdownArtifactsInput,
): readonly ArtifactWallItem[] {
  const acc: MutableArtifactAccumulator = { byKey: new Map() };
  collectMarkdownArtifactsInto(acc, input);
  return [...acc.byKey.values()];
}

function collectWorkEntryArtifactsInto(
  acc: MutableArtifactAccumulator,
  entry: WorkLogEntry,
  meta: {
    readonly workspaceRoot?: string | undefined;
    readonly environmentId?: EnvironmentId | null | undefined;
    readonly threadId?: ThreadId | null | undefined;
    readonly sourceAlias?: string | null | undefined;
    readonly sourceMemberKey?: string | null | undefined;
  },
): void {
  const paths = new Set<string>();
  for (const file of entry.changedFiles ?? []) {
    if (file.trim()) paths.add(file.trim());
  }
  if (entry.structuredPayload?.type === "file_change") {
    for (const change of entry.structuredPayload.changes ?? []) {
      if (change.path.trim()) paths.add(change.path.trim());
    }
  }
  const keyScope: ArtifactKeyScope = {
    workspaceRoot: meta.workspaceRoot,
    environmentId: meta.environmentId,
    threadId: meta.threadId,
    sourceMemberKey: meta.sourceMemberKey,
  };
  for (const rawPath of paths) {
    const normalized = normalizePath(rawPath, meta.workspaceRoot);
    const isImg = isImagePathOrMime(normalized);
    upsertArtifact(acc, {
      id: isImg ? imageArtifactKey(normalized, keyScope) : fileArtifactKey(normalized, keyScope),
      kind: isImg ? "image" : "file",
      title: basenameOf(normalized),
      subtitle: normalized,
      previewText: null,
      content: null,
      filePath: normalized,
      url: null,
      language: null,
      attachmentId: null,
      environmentId: meta.environmentId ?? null,
      threadId: meta.threadId ?? null,
      sourceMessageId: entry.id,
      sourceRole: "tool",
      sourceAlias: meta.sourceAlias ?? null,
      sourceMemberKey: meta.sourceMemberKey ?? null,
      createdAt: entry.createdAt,
      updatedAt: entry.createdAt,
      mentionCount: 1,
    });
  }
  if (entry.viewedImagePath?.trim()) {
    const normalized = normalizePath(entry.viewedImagePath, meta.workspaceRoot);
    upsertArtifact(acc, {
      id: imageArtifactKey(normalized, keyScope),
      kind: "image",
      title: basenameOf(normalized),
      subtitle: normalized,
      previewText: null,
      content: null,
      filePath: normalized,
      url: null,
      language: null,
      attachmentId: null,
      environmentId: meta.environmentId ?? null,
      threadId: meta.threadId ?? null,
      sourceMessageId: entry.id,
      sourceRole: "tool",
      sourceAlias: meta.sourceAlias ?? null,
      sourceMemberKey: meta.sourceMemberKey ?? null,
      createdAt: entry.createdAt,
      updatedAt: entry.createdAt,
      mentionCount: 1,
    });
  }
}

function finalizeArtifacts(acc: MutableArtifactAccumulator): readonly ArtifactWallItem[] {
  return [...acc.byKey.values()].sort((left, right) =>
    right.updatedAt.localeCompare(left.updatedAt),
  );
}

export function extractThreadArtifacts(input: {
  readonly entries: ReadonlyArray<TimelineEntry>;
  readonly workspaceRoot?: string | undefined;
  readonly environmentId?: EnvironmentId | null;
  readonly threadId?: ThreadId | null;
  readonly resolve?: MessageResolver | undefined;
}): readonly ArtifactWallItem[] {
  const resolve = input.resolve ?? m;
  const acc: MutableArtifactAccumulator = { byKey: new Map() };
  for (const entry of input.entries) {
    if (entry.kind === "work") {
      collectWorkEntryArtifactsInto(acc, entry.entry, {
        workspaceRoot: input.workspaceRoot,
        environmentId: input.environmentId,
        threadId: input.threadId,
      });
      continue;
    }
    if (entry.kind === "proposed-plan") {
      const plan = entry.proposedPlan;
      if (plan.planMarkdown.trim().length > 0) {
        upsertArtifact(acc, {
          id: `report:plan:${plan.id}`,
          kind: "report",
          title: firstHeadingOrLine(plan.planMarkdown, resolve(msg("Implementation plan"))),
          subtitle: resolve(msg("Plan", { $context: "noun, proposed implementation plan badge" })),
          previewText: compactPreview(plan.planMarkdown),
          content: plan.planMarkdown,
          filePath: null,
          url: null,
          language: "markdown",
          attachmentId: null,
          environmentId: input.environmentId ?? null,
          threadId: input.threadId ?? null,
          sourceMessageId: plan.id,
          sourceRole: "assistant",
          sourceAlias: null,
          sourceMemberKey: null,
          createdAt: plan.createdAt,
          updatedAt: plan.updatedAt,
          mentionCount: 1,
        });
      }
      continue;
    }
    if (entry.kind === "message") {
      const message = entry.message;
      for (const attachment of message.attachments ?? []) {
        if (attachment.type !== "image" && attachment.type !== "file") continue;
        const isImg =
          attachment.type === "image" || isImagePathOrMime(attachment.name, attachment.mimeType);
        upsertArtifact(acc, {
          id: isImg ? `image:att:${attachment.id}` : `file:att:${attachment.id}`,
          kind: isImg ? "image" : "file",
          title: attachment.name,
          subtitle: attachment.mimeType,
          previewText: null,
          content: null,
          filePath: null,
          url: "previewUrl" in attachment ? (attachment.previewUrl ?? null) : null,
          language: null,
          mimeType: attachment.mimeType,
          attachmentId: attachment.id,
          environmentId: input.environmentId ?? null,
          threadId: input.threadId ?? null,
          sourceMessageId: message.id,
          sourceRole: message.role === "assistant" ? "assistant" : "user",
          sourceAlias: null,
          sourceMemberKey: null,
          createdAt: message.createdAt,
          updatedAt: message.updatedAt ?? message.createdAt,
          mentionCount: 1,
        });
      }
      if (message.role === "assistant" && !message.streaming) {
        collectMarkdownArtifactsInto(acc, {
          text: message.text,
          createdAt: message.updatedAt ?? message.createdAt,
          sourceMessageId: message.id,
          sourceRole: "assistant",
          environmentId: input.environmentId,
          threadId: input.threadId,
          workspaceRoot: input.workspaceRoot,
        });
      }
    }
  }
  return finalizeArtifacts(acc);
}

export function extractRoomArtifacts(input: {
  readonly timeline: ReadonlyArray<RoomTimelineMessage>;
  readonly workspaceRoot?: string | undefined;
  readonly workspaceRootByMemberKey?: Readonly<Record<string, string | undefined>> | undefined;
  readonly connectedEnvironmentIds?: ReadonlySet<string> | undefined;
  readonly memberWorkEntriesByRunKey?: ReadonlyMap<string, ReadonlyArray<WorkLogEntry>> | undefined;
}): readonly ArtifactWallItem[] {
  const acc: MutableArtifactAccumulator = { byKey: new Map() };
  for (const message of input.timeline) {
    if (message.kind === "user") {
      for (const attachment of message.attachments ?? []) {
        const isImg =
          attachment.type === "image" || isImagePathOrMime(attachment.name, attachment.mimeType);
        const orderedUploads = orderArtifactAttachmentUploads(
          attachment.uploads,
          input.connectedEnvironmentIds,
        );
        const preferredUpload = orderedUploads[0];
        upsertArtifact(acc, {
          id: isImg ? `image:room-att:${attachment.id}` : `file:room-att:${attachment.id}`,
          kind: isImg ? "image" : "file",
          title: attachment.name,
          subtitle: attachment.mimeType,
          previewText: null,
          content: null,
          filePath: null,
          url: null,
          language: null,
          mimeType: attachment.mimeType,
          attachmentId: preferredUpload?.attachmentId ?? attachment.id,
          ...(orderedUploads.length > 0 ? { attachmentUploads: orderedUploads } : {}),
          environmentId: preferredUpload?.environmentId ?? null,
          threadId: null,
          sourceMessageId: message.id,
          sourceRole: "user",
          sourceAlias: null,
          sourceMemberKey: null,
          createdAt: message.createdAt,
          updatedAt: message.createdAt,
          mentionCount: 1,
        });
      }
      continue;
    }

    const memberWorkspaceRoot = input.workspaceRootByMemberKey
      ? input.workspaceRootByMemberKey[message.memberKey]
      : input.workspaceRoot;

    if (!message.streaming) {
      collectMarkdownArtifactsInto(acc, {
        text: message.text,
        createdAt: message.createdAt,
        sourceMessageId: message.id,
        sourceRole: "assistant",
        sourceAlias: message.alias,
        sourceMemberKey: message.memberKey,
        environmentId: message.ref.environmentId,
        threadId: message.ref.threadId,
        workspaceRoot: memberWorkspaceRoot,
      });
    }

    if (input.memberWorkEntriesByRunKey) {
      const runKey = `${message.ref.environmentId}:${message.ref.threadId}:${message.runId}`;
      const workEntries = input.memberWorkEntriesByRunKey.get(runKey);
      if (workEntries) {
        for (const workEntry of workEntries) {
          collectWorkEntryArtifactsInto(acc, workEntry, {
            workspaceRoot: memberWorkspaceRoot,
            environmentId: message.ref.environmentId,
            threadId: message.ref.threadId,
            sourceAlias: message.alias,
            sourceMemberKey: message.memberKey,
          });
        }
      }
    }
  }
  return finalizeArtifacts(acc);
}

export function matchesArtifactFilter(
  item: Pick<ArtifactWallItem, "kind">,
  filter: ArtifactCategoryFilter,
): boolean {
  if (filter === "all") return true;
  if (filter === "file") return item.kind === "file";
  if (filter === "image") return item.kind === "image";
  return item.kind === "report" || item.kind === "code" || item.kind === "link";
}

export function countArtifactWallItems(
  items: ReadonlyArray<Pick<ArtifactWallItem, "kind">>,
): ArtifactWallCounts {
  let file = 0;
  let image = 0;
  let report = 0;
  for (const item of items) {
    if (item.kind === "file") file += 1;
    else if (item.kind === "image") image += 1;
    else report += 1;
  }
  return { all: items.length, file, image, report };
}

export function filterArtifactWallItems(
  items: ReadonlyArray<ArtifactWallItem>,
  filter: ArtifactCategoryFilter,
  searchQuery?: string,
): readonly ArtifactWallItem[] {
  const normalizedQuery = searchQuery?.trim().toLowerCase() ?? "";
  return items.filter((item) => {
    if (!matchesArtifactFilter(item, filter)) return false;
    if (!normalizedQuery) return true;
    const haystack = [
      item.title,
      item.subtitle ?? "",
      item.filePath ?? "",
      item.url ?? "",
      item.sourceAlias ?? "",
      item.previewText ?? "",
    ]
      .join(" ")
      .toLowerCase();
    return haystack.includes(normalizedQuery);
  });
}

export function formatArtifactComposerReference(
  item: Pick<ArtifactWallItem, "kind" | "title" | "filePath" | "url" | "sourceAlias">,
  options?: { readonly targetAlias?: string | null },
): string {
  const prefix = options?.targetAlias?.trim() ? `@${options.targetAlias.trim()} ` : "";
  if (item.filePath) {
    return `${prefix}\`${item.filePath}\``;
  }
  if (item.url && item.kind === "link") {
    return `${prefix}${item.url}`;
  }
  if (item.kind === "image") {
    return `${prefix}[${item.title}]`;
  }
  const sourceNote = item.sourceAlias ? ` (@${item.sourceAlias})` : "";
  return `${prefix}[${item.title}${sourceNote}]`;
}

export function insertArtifactReferenceIntoDraft(
  currentDraft: string,
  item: Pick<ArtifactWallItem, "kind" | "title" | "filePath" | "url" | "sourceAlias">,
  options?: { readonly targetAlias?: string | null },
): string {
  const ref = formatArtifactComposerReference(item, options);
  const trimmed = currentDraft.trimEnd();
  if (!trimmed) return `${ref} `;
  const separator = trimmed.endsWith("\n") ? "" : " ";
  return `${trimmed}${separator}${ref} `;
}
