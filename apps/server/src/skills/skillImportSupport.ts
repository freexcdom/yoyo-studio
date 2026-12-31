// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";

import {
  AGENT_SKILL_MAX_BYTES,
  AGENT_SKILL_MAX_IMPORT_BYTES,
  AGENT_SKILL_MAX_IMPORT_FILES,
  AgentSkillError,
  isValidAgentSkillSlug,
  type AgentSkillImportFileEntry,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { parse as parseYamlDocument } from "yaml";
import * as Yauzl from "yauzl";

const isAgentSkillError = Schema.is(AgentSkillError);

const SKILL_FILENAME = "SKILL.md";
const MAX_IMPORT_PATH_DEPTH = 12;
const MAX_ZIP_ENTRIES_SCANNED = 500;
const MAX_ZIP_ENTRIES_SCANNED_WITH_SUBPATH = 20_000;
const MAX_GITHUB_DOWNLOAD_BYTES = 15 * 1024 * 1024;
const MAX_GITHUB_REDIRECTS = 3;
const GITHUB_FETCH_TIMEOUT_MS = 15_000;

const WINDOWS_RESERVED_BASENAMES = new Set([
  "con",
  "prn",
  "aux",
  "nul",
  "com1",
  "com2",
  "com3",
  "com4",
  "com5",
  "com6",
  "com7",
  "com8",
  "com9",
  "lpt1",
  "lpt2",
  "lpt3",
  "lpt4",
  "lpt5",
  "lpt6",
  "lpt7",
  "lpt8",
  "lpt9",
]);

const ALLOWED_GITHUB_FETCH_HOSTS = new Set([
  "github.com",
  "raw.githubusercontent.com",
  "codeload.github.com",
  "objects.githubusercontent.com",
  "api.github.com",
]);

export interface PreparedImportFile {
  readonly relativePath: string;
  readonly bytes: Uint8Array;
}

export interface PreparedSkillImportPackage {
  readonly slug: string;
  readonly skillMdContent: string;
  readonly files: ReadonlyArray<PreparedImportFile>;
  readonly sourceUrl?: string;
  readonly partialFallback?: boolean;
}

const STRICT_BASE64_REGEX = /^[A-Za-z0-9+/]*={0,2}$/;

export function decodeStrictBase64(
  raw: string,
  options: { readonly maxBytes: number; readonly label: string },
): Uint8Array {
  const cleaned = raw.replace(/[\r\n\t ]+/g, "");
  if (cleaned.length === 0) {
    return new Uint8Array(0);
  }
  const estimatedBytes = Math.ceil((cleaned.length * 3) / 4);
  if (estimatedBytes > options.maxBytes + 3) {
    throw new AgentSkillError({
      code: "too_large",
      sizeBytes: estimatedBytes,
      maxBytes: options.maxBytes,
    });
  }
  if (cleaned.length % 4 !== 0 || !STRICT_BASE64_REGEX.test(cleaned)) {
    throw new AgentSkillError({
      code: "invalid_import",
      detail: `Invalid base64 payload in ${options.label}.`,
    });
  }
  const decoded = Buffer.from(cleaned, "base64");
  if (decoded.byteLength > options.maxBytes) {
    throw new AgentSkillError({
      code: "too_large",
      sizeBytes: decoded.byteLength,
      maxBytes: options.maxBytes,
    });
  }
  return decoded;
}

export function normalizeSkillSlug(raw: string): string | null {
  const lowered = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/[-_]+$/, "")
    .slice(0, 64);
  return isValidAgentSkillSlug(lowered) ? lowered : null;
}

function isIgnorableArchivePath(normalizedPath: string): boolean {
  const segments = normalizedPath.split("/");
  return segments.some(
    (segment) =>
      segment === "__MACOSX" ||
      segment === ".git" ||
      segment === ".DS_Store" ||
      segment === "Thumbs.db",
  );
}

/**
 * Validates and normalizes a relative file path inside an imported skill package.
 * Returns `null` for benign OS metadata files (.DS_Store, __MACOSX, .git) to skip,
 * or throws `AgentSkillError("path_escape" | "invalid_import")` for unsafe paths.
 */
export function validateImportRelativePath(rawPath: string): string | null {
  if (rawPath.includes("\0")) {
    throw new AgentSkillError({
      code: "path_escape",
      detail: "Refused to import a file path containing NUL bytes.",
    });
  }
  const normalized = rawPath.replace(/\\/g, "/").replace(/^\.\//, "").trim();
  if (normalized.length === 0 || normalized.endsWith("/")) {
    return null;
  }
  if (normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized)) {
    throw new AgentSkillError({
      code: "path_escape",
      detail: `Refused to import absolute path: ${rawPath}`,
    });
  }
  if (isIgnorableArchivePath(normalized)) {
    return null;
  }

  const segments = normalized.split("/");
  if (segments.length > MAX_IMPORT_PATH_DEPTH) {
    throw new AgentSkillError({
      code: "invalid_import",
      detail: `Imported path is nested too deeply: ${normalized}`,
    });
  }

  for (const segment of segments) {
    if (segment.length === 0 || segment === "." || segment === "..") {
      throw new AgentSkillError({
        code: "path_escape",
        detail: `Refused to import unsafe relative path: ${rawPath}`,
      });
    }
    if (segment.endsWith(".") || segment.endsWith(" ")) {
      throw new AgentSkillError({
        code: "path_escape",
        detail: `Refused to import path with trailing dot or space: ${rawPath}`,
      });
    }
    if (segment.includes(":")) {
      throw new AgentSkillError({
        code: "path_escape",
        detail: `Refused to import path with alternate stream syntax: ${rawPath}`,
      });
    }
    const baseWithoutExt = segment.split(".")[0]?.toLowerCase() ?? "";
    if (WINDOWS_RESERVED_BASENAMES.has(baseWithoutExt)) {
      throw new AgentSkillError({
        code: "path_escape",
        detail: `Refused to import Windows reserved filename: ${rawPath}`,
      });
    }
  }

  return segments.join("/");
}

function extractFrontmatterName(content: string): string | null {
  const normalized = content.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) return null;
  const end = normalized.indexOf("\n---", 3);
  if (end === -1) return null;
  try {
    const parsed = parseYamlDocument(normalized.slice(4, end).trim()) as Record<
      string,
      unknown
    > | null;
    if (parsed && typeof parsed.name === "string" && parsed.name.trim().length > 0) {
      return parsed.name.trim();
    }
  } catch {
    // ignore
  }
  return null;
}

export function normalizePastedSkillMarkdown(
  rawContent: string,
  explicitSlug?: string,
): PreparedSkillImportPackage {
  const trimmed = rawContent.replace(/^\uFEFF/, "");
  if (trimmed.trim().length === 0) {
    throw new AgentSkillError({
      code: "invalid_import",
      detail: "Pasted skill content is empty.",
    });
  }

  const normalizedNewlines = trimmed.replace(/\r\n/g, "\n");
  const hasFrontmatter =
    normalizedNewlines.startsWith("---\n") && normalizedNewlines.indexOf("\n---", 3) !== -1;

  let finalContent = trimmed;
  let inferredSlug = explicitSlug ? normalizeSkillSlug(explicitSlug) : null;
  if (explicitSlug && inferredSlug === null) {
    throw new AgentSkillError({
      code: "invalid_slug",
      targetLabel: explicitSlug,
    });
  }

  if (hasFrontmatter) {
    const frontmatterName = extractFrontmatterName(normalizedNewlines);
    if (!inferredSlug && frontmatterName) {
      inferredSlug = normalizeSkillSlug(frontmatterName);
    }
  } else {
    const headingMatch = /^#\s+(.+)$/m.exec(normalizedNewlines);
    const titleCandidate = headingMatch?.[1]?.trim() || explicitSlug?.trim() || "Imported skill";
    if (!inferredSlug) {
      inferredSlug = normalizeSkillSlug(titleCandidate) ?? "imported-skill";
    }
    const firstBodyLine =
      normalizedNewlines
        .split("\n")
        .map((line) => line.trim())
        .find((line) => line.length > 0 && !line.startsWith("#") && !line.startsWith("```")) ??
      `Instructions for ${titleCandidate}.`;
    const conciseDesc =
      firstBodyLine.length > 160 ? `${firstBodyLine.slice(0, 159).trimEnd()}…` : firstBodyLine;
    finalContent = [
      "---",
      `name: ${JSON.stringify(inferredSlug)}`,
      `description: ${JSON.stringify(conciseDesc)}`,
      "---",
      "",
      normalizedNewlines.trimStart(),
      normalizedNewlines.endsWith("\n") ? "" : "\n",
    ].join("\n");
  }

  const bytes = new TextEncoder().encode(finalContent);
  if (bytes.byteLength > AGENT_SKILL_MAX_BYTES) {
    throw new AgentSkillError({
      code: "too_large",
      sizeBytes: bytes.byteLength,
      maxBytes: AGENT_SKILL_MAX_BYTES,
    });
  }

  const slug = inferredSlug ?? "imported-skill";
  return {
    slug,
    skillMdContent: finalContent,
    files: [{ relativePath: SKILL_FILENAME, bytes }],
  };
}

export function prepareSkillImportFromRawFiles(
  rawFiles: ReadonlyArray<PreparedImportFile>,
  options?: {
    readonly explicitSlug?: string | undefined;
    readonly fallbackFolderName?: string | undefined;
    readonly sourceUrl?: string | undefined;
  },
): PreparedSkillImportPackage {
  if (options?.explicitSlug !== undefined && normalizeSkillSlug(options.explicitSlug) === null) {
    throw new AgentSkillError({
      code: "invalid_slug",
      targetLabel: options.explicitSlug,
    });
  }

  const cleaned: PreparedImportFile[] = [];
  for (const entry of rawFiles) {
    const safePath = validateImportRelativePath(entry.relativePath);
    if (safePath === null) continue;
    cleaned.push({ relativePath: safePath, bytes: entry.bytes });
  }

  if (cleaned.length === 0) {
    throw new AgentSkillError({
      code: "invalid_import",
      detail: "No importable files were found.",
    });
  }

  // Locate SKILL.md (case-insensitive) at the shallowest directory depth.
  const skillMdCandidates = cleaned.filter(
    (entry) => NodePath.posix.basename(entry.relativePath).toLowerCase() === "skill.md",
  );
  if (skillMdCandidates.length === 0) {
    throw new AgentSkillError({
      code: "invalid_import",
      detail: "Could not find SKILL.md in the imported folder or archive.",
    });
  }

  const depthOf = (relPath: string) => relPath.split("/").length;
  const minDepth = Math.min(...skillMdCandidates.map((entry) => depthOf(entry.relativePath)));
  const shallowest = skillMdCandidates.filter((entry) => depthOf(entry.relativePath) === minDepth);
  if (shallowest.length > 1) {
    const dirs = shallowest
      .map((entry) => NodePath.posix.dirname(entry.relativePath))
      .slice(0, 4)
      .join(", ");
    throw new AgentSkillError({
      code: "invalid_import",
      detail: `Multiple SKILL.md packages found (${dirs}). Select a single skill folder or point directly to one skill path.`,
    });
  }

  const rootSkillMd = shallowest[0]!;
  const prefixDir = NodePath.posix.dirname(rootSkillMd.relativePath);
  const stripPrefix = prefixDir === "." ? "" : `${prefixDir}/`;
  const wrapperFolderName =
    prefixDir !== "." ? NodePath.posix.basename(prefixDir) : options?.fallbackFolderName;

  const scopedFiles: PreparedImportFile[] = [];
  const seenPaths = new Set<string>();
  let totalBytes = 0;

  for (const entry of cleaned) {
    if (stripPrefix.length > 0 && !entry.relativePath.startsWith(stripPrefix)) {
      continue;
    }
    const stripped =
      stripPrefix.length > 0 ? entry.relativePath.slice(stripPrefix.length) : entry.relativePath;
    if (stripped.length === 0) continue;
    const canonicalPath = stripped.toLowerCase() === "skill.md" ? SKILL_FILENAME : stripped;
    const dedupeKey = canonicalPath.toLowerCase();
    if (seenPaths.has(dedupeKey)) {
      throw new AgentSkillError({
        code: "invalid_import",
        detail: `Duplicate file path in imported skill: ${canonicalPath}`,
      });
    }
    seenPaths.add(dedupeKey);
    totalBytes += entry.bytes.byteLength;
    if (scopedFiles.length + 1 > AGENT_SKILL_MAX_IMPORT_FILES) {
      throw new AgentSkillError({
        code: "too_large",
        detail: `Imported skill exceeds the ${AGENT_SKILL_MAX_IMPORT_FILES}-file limit.`,
      });
    }
    if (totalBytes > AGENT_SKILL_MAX_IMPORT_BYTES) {
      throw new AgentSkillError({
        code: "too_large",
        sizeBytes: totalBytes,
        maxBytes: AGENT_SKILL_MAX_IMPORT_BYTES,
        detail: `Imported skill exceeds the ${AGENT_SKILL_MAX_IMPORT_BYTES}-byte total size limit.`,
      });
    }
    scopedFiles.push({ relativePath: canonicalPath, bytes: entry.bytes });
  }

  const skillMdEntry = scopedFiles.find((entry) => entry.relativePath === SKILL_FILENAME);
  if (!skillMdEntry) {
    throw new AgentSkillError({
      code: "invalid_import",
      detail: "Could not find SKILL.md in the imported package.",
    });
  }
  if (skillMdEntry.bytes.byteLength > AGENT_SKILL_MAX_BYTES) {
    throw new AgentSkillError({
      code: "too_large",
      sizeBytes: skillMdEntry.bytes.byteLength,
      maxBytes: AGENT_SKILL_MAX_BYTES,
    });
  }

  const skillMdContent = new TextDecoder("utf-8", { fatal: false }).decode(skillMdEntry.bytes);
  if (skillMdContent.trim().length === 0) {
    throw new AgentSkillError({
      code: "invalid_import",
      detail: "SKILL.md content cannot be empty.",
    });
  }
  const frontmatterName = extractFrontmatterName(skillMdContent);
  const inferredSlug =
    (options?.explicitSlug ? normalizeSkillSlug(options.explicitSlug) : null) ??
    (frontmatterName ? normalizeSkillSlug(frontmatterName) : null) ??
    (wrapperFolderName ? normalizeSkillSlug(wrapperFolderName) : null) ??
    "imported-skill";

  return {
    slug: inferredSlug,
    skillMdContent,
    files: scopedFiles,
    ...(options?.sourceUrl ? { sourceUrl: options.sourceUrl } : {}),
  };
}

export function prepareSkillImportFromBase64Files(
  entries: ReadonlyArray<AgentSkillImportFileEntry>,
  options?: { readonly explicitSlug?: string | undefined },
): PreparedSkillImportPackage {
  if (entries.length === 0) {
    throw new AgentSkillError({
      code: "invalid_import",
      detail: "No files were provided for import.",
    });
  }
  if (entries.length > AGENT_SKILL_MAX_IMPORT_FILES * 2) {
    throw new AgentSkillError({
      code: "too_large",
      detail: `Too many files provided (limit: ${AGENT_SKILL_MAX_IMPORT_FILES}).`,
    });
  }

  const decoded: PreparedImportFile[] = [];
  let runningBytes = 0;
  for (const entry of entries) {
    const safePath = validateImportRelativePath(entry.relativePath);
    if (safePath === null) continue;
    const bytes = decodeStrictBase64(entry.contentBase64, {
      maxBytes: AGENT_SKILL_MAX_IMPORT_BYTES,
      label: safePath,
    });
    runningBytes += bytes.byteLength;
    if (runningBytes > AGENT_SKILL_MAX_IMPORT_BYTES) {
      throw new AgentSkillError({
        code: "too_large",
        sizeBytes: runningBytes,
        maxBytes: AGENT_SKILL_MAX_IMPORT_BYTES,
      });
    }
    decoded.push({ relativePath: safePath, bytes });
  }
  return prepareSkillImportFromRawFiles(decoded, options);
}

export const extractSkillFilesFromZipBuffer = Effect.fn("skillImport.extractZip")(function* (
  archiveBytes: Uint8Array,
  options?: {
    readonly subpath?: string | undefined;
    readonly stripFirstDirectory?: boolean | undefined;
    readonly explicitSlug?: string | undefined;
    readonly fallbackFolderName?: string | undefined;
    readonly sourceUrl?: string | undefined;
  },
): Effect.fn.Return<PreparedSkillImportPackage, AgentSkillError> {
  if (archiveBytes.byteLength === 0) {
    return yield* new AgentSkillError({
      code: "invalid_import",
      detail: "The uploaded ZIP archive is empty.",
    });
  }
  if (archiveBytes.byteLength > MAX_GITHUB_DOWNLOAD_BYTES) {
    return yield* new AgentSkillError({
      code: "too_large",
      sizeBytes: archiveBytes.byteLength,
      maxBytes: MAX_GITHUB_DOWNLOAD_BYTES,
    });
  }

  const normalizedSubpath = options?.subpath
    ? options.subpath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "")
    : "";

  const extracted = yield* Effect.callback<ReadonlyArray<PreparedImportFile>, AgentSkillError>(
    (resume) => {
      Yauzl.fromBuffer(
        Buffer.from(archiveBytes),
        { lazyEntries: true, autoClose: false, validateEntrySizes: true, strictFileNames: true },
        (openErr, zip) => {
          if (openErr || !zip) {
            resume(
              Effect.fail(
                new AgentSkillError({
                  code: "invalid_import",
                  detail: "Could not read ZIP archive. Ensure it is a valid .zip file.",
                  cause: openErr,
                }),
              ),
            );
            return;
          }

          let settled = false;
          const finish = (
            effect: Effect.Effect<ReadonlyArray<PreparedImportFile>, AgentSkillError>,
          ) => {
            if (settled) return;
            settled = true;
            try {
              zip.close();
            } catch {
              // ignore close errors
            }
            resume(effect);
          };

          const files: PreparedImportFile[] = [];
          let scannedEntries = 0;
          let totalExtractedBytes = 0;

          zip.on("error", (cause) => {
            finish(
              Effect.fail(
                new AgentSkillError({
                  code: "invalid_import",
                  detail: "ZIP archive is corrupted or unreadable.",
                  cause,
                }),
              ),
            );
          });

          zip.on("end", () => {
            finish(Effect.succeed(files));
          });

          zip.on("entry", (entry: Yauzl.Entry) => {
            scannedEntries += 1;
            const entryScanLimit =
              normalizedSubpath.length === 0
                ? MAX_ZIP_ENTRIES_SCANNED
                : MAX_ZIP_ENTRIES_SCANNED_WITH_SUBPATH;
            if (scannedEntries > entryScanLimit) {
              finish(
                Effect.fail(
                  new AgentSkillError({
                    code: "too_large",
                    detail: `ZIP archive contains too many entries (limit: ${entryScanLimit}).`,
                  }),
                ),
              );
              return;
            }

            if ((entry.generalPurposeBitFlag & 0x1) !== 0) {
              finish(
                Effect.fail(
                  new AgentSkillError({
                    code: "invalid_import",
                    detail: "Encrypted ZIP entries are not supported.",
                  }),
                ),
              );
              return;
            }

            const unixMode = (entry.externalFileAttributes >>> 16) & 0o170000;
            if (unixMode === 0o120000) {
              finish(
                Effect.fail(
                  new AgentSkillError({
                    code: "path_escape",
                    detail: `Refused to import symlink entry from ZIP: ${entry.fileName}`,
                  }),
                ),
              );
              return;
            }

            if (entry.fileName.endsWith("/")) {
              zip.readEntry();
              return;
            }

            let entryPath = entry.fileName.replace(/\\/g, "/");
            if (options?.stripFirstDirectory) {
              const slash = entryPath.indexOf("/");
              if (slash === -1) {
                zip.readEntry();
                return;
              }
              entryPath = entryPath.slice(slash + 1);
            }

            if (normalizedSubpath.length > 0) {
              const prefix = `${normalizedSubpath}/`;
              if (!entryPath.startsWith(prefix)) {
                zip.readEntry();
                return;
              }
              entryPath = entryPath.slice(prefix.length);
            }

            let safePath: string | null;
            try {
              safePath = validateImportRelativePath(entryPath);
            } catch (err) {
              finish(
                Effect.fail(
                  isAgentSkillError(err)
                    ? err
                    : new AgentSkillError({ code: "path_escape", cause: err }),
                ),
              );
              return;
            }

            if (safePath === null) {
              zip.readEntry();
              return;
            }

            if (files.length >= AGENT_SKILL_MAX_IMPORT_FILES) {
              finish(
                Effect.fail(
                  new AgentSkillError({
                    code: "too_large",
                    detail: `Imported skill exceeds the ${AGENT_SKILL_MAX_IMPORT_FILES}-file limit.`,
                  }),
                ),
              );
              return;
            }

            zip.openReadStream(entry, (streamErr, readable) => {
              if (streamErr || !readable) {
                finish(
                  Effect.fail(
                    new AgentSkillError({
                      code: "invalid_import",
                      detail: `Failed to read ZIP entry: ${safePath}`,
                      cause: streamErr,
                    }),
                  ),
                );
                return;
              }

              const chunks: Buffer[] = [];
              let entryBytes = 0;

              readable.on("data", (chunk: Buffer) => {
                entryBytes += chunk.byteLength;
                totalExtractedBytes += chunk.byteLength;
                if (totalExtractedBytes > AGENT_SKILL_MAX_IMPORT_BYTES) {
                  readable.destroy();
                  finish(
                    Effect.fail(
                      new AgentSkillError({
                        code: "too_large",
                        sizeBytes: totalExtractedBytes,
                        maxBytes: AGENT_SKILL_MAX_IMPORT_BYTES,
                        detail: `ZIP contents exceed the ${AGENT_SKILL_MAX_IMPORT_BYTES}-byte limit.`,
                      }),
                    ),
                  );
                  return;
                }
                if (safePath.toLowerCase() === "skill.md" && entryBytes > AGENT_SKILL_MAX_BYTES) {
                  readable.destroy();
                  finish(
                    Effect.fail(
                      new AgentSkillError({
                        code: "too_large",
                        sizeBytes: entryBytes,
                        maxBytes: AGENT_SKILL_MAX_BYTES,
                      }),
                    ),
                  );
                  return;
                }
                chunks.push(chunk);
              });

              readable.on("error", (err) => {
                finish(
                  Effect.fail(
                    new AgentSkillError({
                      code: "invalid_import",
                      detail: `Failed reading ZIP entry: ${safePath}`,
                      cause: err,
                    }),
                  ),
                );
              });

              readable.on("end", () => {
                if (settled) return;
                files.push({ relativePath: safePath, bytes: Buffer.concat(chunks) });
                zip.readEntry();
              });
            });
          });

          zip.readEntry();
        },
      );
    },
  );

  return yield* Effect.try({
    try: () =>
      prepareSkillImportFromRawFiles(extracted, {
        explicitSlug: options?.explicitSlug,
        fallbackFolderName:
          options?.fallbackFolderName ??
          (normalizedSubpath ? NodePath.posix.basename(normalizedSubpath) : undefined),
        sourceUrl: options?.sourceUrl,
      }),
    catch: (error) =>
      isAgentSkillError(error)
        ? error
        : new AgentSkillError({ code: "invalid_import", cause: error }),
  });
});

export type ParsedGitHubSkillUrl =
  | {
      readonly kind: "raw-file";
      readonly rawUrl: string;
      readonly canonicalUrl: string;
      readonly fallbackSlug: string;
    }
  | {
      readonly kind: "repo-zip";
      readonly owner: string;
      readonly repo: string;
      readonly ref: string | null;
      readonly subpath: string;
      readonly fallbackRawFileUrl?: string;
      readonly canonicalUrl: string;
      readonly fallbackSlug: string;
    };

const GITHUB_IDENT_REGEX = /^[A-Za-z0-9._-]+$/;

function sanitizeGitHubUrlForDisplay(parsed: URL): string {
  return `${parsed.protocol}//${parsed.hostname}${parsed.pathname}`;
}

export function parseGitHubSkillUrl(rawUrl: string): ParsedGitHubSkillUrl {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new AgentSkillError({
      code: "invalid_import",
      detail: "Please provide a valid HTTPS GitHub URL.",
    });
  }

  const safeDisplayUrl = sanitizeGitHubUrlForDisplay(parsed);

  if (parsed.protocol !== "https:") {
    throw new AgentSkillError({
      code: "invalid_import",
      targetLabel: safeDisplayUrl,
      detail: "Only HTTPS GitHub URLs are supported.",
    });
  }
  if (parsed.username || parsed.password || parsed.port) {
    throw new AgentSkillError({
      code: "invalid_import",
      targetLabel: safeDisplayUrl,
      detail: "GitHub URL must not contain credentials or custom ports.",
    });
  }

  const host = parsed.hostname.toLowerCase();
  const segments = parsed.pathname
    .split("/")
    .filter(Boolean)
    .map((segment) => {
      try {
        return decodeURIComponent(segment);
      } catch {
        throw new AgentSkillError({
          code: "invalid_import",
          targetLabel: safeDisplayUrl,
          detail: "GitHub URL contains invalid percent-encoding.",
        });
      }
    });

  for (const segment of segments) {
    if (segment === "." || segment === ".." || segment.includes("\\") || segment.includes("\0")) {
      throw new AgentSkillError({
        code: "path_escape",
        targetLabel: safeDisplayUrl,
      });
    }
  }

  if (host === "raw.githubusercontent.com") {
    if (segments.length < 4) {
      throw new AgentSkillError({
        code: "invalid_import",
        targetLabel: safeDisplayUrl,
        detail: "Raw GitHub URL must point to a SKILL.md file.",
      });
    }
    const [owner, repo, ref, ...fileParts] = segments;
    if (
      !owner ||
      !repo ||
      !ref ||
      !GITHUB_IDENT_REGEX.test(owner) ||
      !GITHUB_IDENT_REGEX.test(repo)
    ) {
      throw new AgentSkillError({
        code: "invalid_import",
        targetLabel: safeDisplayUrl,
        detail: "Invalid GitHub owner or repository in URL.",
      });
    }
    const fileName = fileParts.at(-1)?.toLowerCase() ?? "";
    if (!fileName.endsWith(".md")) {
      throw new AgentSkillError({
        code: "invalid_import",
        targetLabel: safeDisplayUrl,
        detail: "Raw GitHub URL must point to a Markdown (.md) skill file.",
      });
    }
    const folderCandidate = fileParts.length >= 2 ? fileParts.at(-2)! : repo;
    return {
      kind: "raw-file",
      rawUrl: parsed.toString(),
      canonicalUrl: safeDisplayUrl,
      fallbackSlug:
        normalizeSkillSlug(folderCandidate) ?? normalizeSkillSlug(repo) ?? "github-skill",
    };
  }

  if (host !== "github.com") {
    throw new AgentSkillError({
      code: "invalid_import",
      targetLabel: safeDisplayUrl,
      detail: "Only github.com and raw.githubusercontent.com URLs are allowed.",
    });
  }

  if (segments.length < 2) {
    throw new AgentSkillError({
      code: "invalid_import",
      targetLabel: safeDisplayUrl,
      detail: "GitHub URL must include owner and repository.",
    });
  }

  const owner = segments[0]!;
  const repo = segments[1]!.replace(/\.git$/i, "");
  if (!GITHUB_IDENT_REGEX.test(owner) || !GITHUB_IDENT_REGEX.test(repo)) {
    throw new AgentSkillError({
      code: "invalid_import",
      targetLabel: safeDisplayUrl,
      detail: "Invalid GitHub owner or repository name.",
    });
  }

  const mode = segments[2];
  if (mode === "tree" && segments.length >= 4) {
    const ref = segments[3]!;
    const subpath = segments.slice(4).join("/");
    const fallbackSlug =
      normalizeSkillSlug(segments.at(-1) ?? repo) ?? normalizeSkillSlug(repo) ?? "github-skill";
    return {
      kind: "repo-zip",
      owner,
      repo,
      ref,
      subpath,
      canonicalUrl: `https://github.com/${owner}/${repo}/tree/${encodeURIComponent(ref)}${
        subpath ? `/${subpath}` : ""
      }`,
      fallbackSlug,
    };
  }

  if (mode === "blob" && segments.length >= 5) {
    const ref = segments[3]!;
    const pathParts = segments.slice(4);
    const fileName = pathParts.at(-1)?.toLowerCase() ?? "";
    if (fileName === "skill.md") {
      // Download the enclosing directory from the repo ZIP so companion scripts/references come along,
      // with raw SKILL.md fallback when the repository archive exceeds the download limit.
      const dirParts = pathParts.slice(0, -1);
      const subpath = dirParts.join("/");
      const fallbackSlug =
        normalizeSkillSlug(dirParts.at(-1) ?? repo) ?? normalizeSkillSlug(repo) ?? "github-skill";
      const fallbackRawFileUrl = `https://raw.githubusercontent.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${encodeURIComponent(ref)}/${pathParts.map(encodeURIComponent).join("/")}`;
      return {
        kind: "repo-zip",
        owner,
        repo,
        ref,
        subpath,
        fallbackRawFileUrl,
        canonicalUrl: `https://github.com/${owner}/${repo}/blob/${encodeURIComponent(ref)}/${pathParts.join("/")}`,
        fallbackSlug,
      };
    }
    if (fileName.endsWith(".md")) {
      const rawFileUrl = `https://raw.githubusercontent.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${encodeURIComponent(ref)}/${pathParts.map(encodeURIComponent).join("/")}`;
      const folderCandidate = pathParts.length >= 2 ? pathParts.at(-2)! : repo;
      return {
        kind: "raw-file",
        rawUrl: rawFileUrl,
        canonicalUrl: `https://github.com/${owner}/${repo}/blob/${encodeURIComponent(ref)}/${pathParts.join("/")}`,
        fallbackSlug:
          normalizeSkillSlug(folderCandidate) ?? normalizeSkillSlug(repo) ?? "github-skill",
      };
    }
    throw new AgentSkillError({
      code: "invalid_import",
      targetLabel: safeDisplayUrl,
      detail: "GitHub blob URL must point to SKILL.md or a Markdown file.",
    });
  }

  if (segments.length === 2) {
    return {
      kind: "repo-zip",
      owner,
      repo,
      ref: null,
      subpath: "",
      canonicalUrl: `https://github.com/${owner}/${repo}`,
      fallbackSlug: normalizeSkillSlug(repo) ?? "github-skill",
    };
  }

  throw new AgentSkillError({
    code: "invalid_import",
    targetLabel: safeDisplayUrl,
    detail: "Use a GitHub repo, /tree/<branch>/<folder>, /blob/<branch>/.../SKILL.md, or raw URL.",
  });
}

async function fetchAllowlistedGitHubBytes(
  initialUrl: string,
  displayTargetLabel: string,
  maxBytes: number,
  fetchImpl: typeof fetch,
): Promise<Uint8Array> {
  let currentUrl = initialUrl;
  for (let hop = 0; hop <= MAX_GITHUB_REDIRECTS; hop += 1) {
    let parsed: URL;
    try {
      parsed = new URL(currentUrl);
    } catch {
      throw new AgentSkillError({
        code: "network_error",
        targetLabel: displayTargetLabel,
        detail: "Invalid redirect URL returned by GitHub.",
      });
    }
    if (
      parsed.protocol !== "https:" ||
      parsed.port !== "" ||
      parsed.username !== "" ||
      parsed.password !== "" ||
      !ALLOWED_GITHUB_FETCH_HOSTS.has(parsed.hostname.toLowerCase())
    ) {
      throw new AgentSkillError({
        code: "network_error",
        targetLabel: displayTargetLabel,
        detail: `Blocked disallowed GitHub redirect target: ${parsed.hostname}`,
      });
    }

    const response = await fetchImpl(currentUrl, {
      method: "GET",
      redirect: "manual",
      headers: {
        "User-Agent": "Yoyo-Studio-Skills-Importer/1.0",
        Accept: "application/octet-stream, text/plain, application/json",
      },
      signal: AbortSignal.timeout(GITHUB_FETCH_TIMEOUT_MS),
    });

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location || hop === MAX_GITHUB_REDIRECTS) {
        throw new AgentSkillError({
          code: "network_error",
          targetLabel: displayTargetLabel,
          detail: "Too many redirects while downloading from GitHub.",
        });
      }
      currentUrl = new URL(location, currentUrl).toString();
      continue;
    }

    if (!response.ok) {
      throw new AgentSkillError({
        code: "network_error",
        targetLabel: displayTargetLabel,
        detail: `GitHub returned HTTP ${response.status} while fetching the skill.`,
      });
    }

    const contentLengthHeader = response.headers.get("content-length");
    if (contentLengthHeader) {
      const declared = Number(contentLengthHeader);
      if (Number.isFinite(declared) && declared > maxBytes) {
        throw new AgentSkillError({
          code: "too_large",
          sizeBytes: declared,
          maxBytes,
        });
      }
    }

    const reader = response.body?.getReader();
    if (!reader) {
      const buf = new Uint8Array(await response.arrayBuffer());
      if (buf.byteLength > maxBytes) {
        throw new AgentSkillError({ code: "too_large", sizeBytes: buf.byteLength, maxBytes });
      }
      return buf;
    }

    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new AgentSkillError({ code: "too_large", sizeBytes: total, maxBytes });
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  }

  throw new AgentSkillError({
    code: "network_error",
    targetLabel: displayTargetLabel,
    detail: "Exceeded redirect limit while downloading from GitHub.",
  });
}

export const fetchGitHubSkillPackage = Effect.fn("skillImport.fetchGitHub")(function* (
  rawUrl: string,
  options?: {
    readonly explicitSlug?: string | undefined;
    readonly fetchImpl?: typeof fetch | undefined;
  },
): Effect.fn.Return<PreparedSkillImportPackage, AgentSkillError> {
  const parsed = yield* Effect.try({
    try: () => parseGitHubSkillUrl(rawUrl),
    catch: (error) =>
      isAgentSkillError(error)
        ? error
        : new AgentSkillError({ code: "invalid_import", cause: error }),
  });
  const fetchImpl = options?.fetchImpl ?? globalThis.fetch;

  if (parsed.kind === "raw-file") {
    const bytes = yield* Effect.tryPromise({
      try: () =>
        fetchAllowlistedGitHubBytes(
          parsed.rawUrl,
          parsed.canonicalUrl,
          AGENT_SKILL_MAX_BYTES,
          fetchImpl,
        ),
      catch: (error) =>
        isAgentSkillError(error)
          ? error
          : new AgentSkillError({
              code: "network_error",
              targetLabel: parsed.canonicalUrl,
              detail: `Could not download skill from GitHub: ${String(error)}`,
              cause: error,
            }),
    });
    const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    return yield* Effect.try({
      try: () => ({
        ...normalizePastedSkillMarkdown(text, options?.explicitSlug ?? parsed.fallbackSlug),
        sourceUrl: parsed.canonicalUrl,
      }),
      catch: (error) =>
        isAgentSkillError(error)
          ? error
          : new AgentSkillError({
              code: "invalid_import",
              targetLabel: parsed.canonicalUrl,
              cause: error,
            }),
    });
  }

  const candidateZipUrls =
    parsed.ref !== null
      ? [
          `https://codeload.github.com/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/zip/${encodeURIComponent(parsed.ref)}`,
        ]
      : [
          `https://codeload.github.com/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/zip/refs/heads/main`,
          `https://codeload.github.com/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/zip/refs/heads/master`,
        ];

  let zipBytes: Uint8Array | null = null;
  let lastError: AgentSkillError | null = null;
  for (const zipUrl of candidateZipUrls) {
    const attempt = yield* Effect.tryPromise({
      try: () =>
        fetchAllowlistedGitHubBytes(
          zipUrl,
          parsed.canonicalUrl,
          MAX_GITHUB_DOWNLOAD_BYTES,
          fetchImpl,
        ),
      catch: (error) =>
        isAgentSkillError(error)
          ? error
          : new AgentSkillError({
              code: "network_error",
              targetLabel: parsed.canonicalUrl,
              detail: `Could not download archive from GitHub: ${String(error)}`,
              cause: error,
            }),
    }).pipe(Effect.result);
    if (attempt._tag === "Success") {
      zipBytes = attempt.success;
      break;
    }
    lastError = attempt.failure;
  }

  if (zipBytes === null) {
    if (parsed.fallbackRawFileUrl) {
      const rawFallback = yield* Effect.tryPromise({
        try: () =>
          fetchAllowlistedGitHubBytes(
            parsed.fallbackRawFileUrl!,
            parsed.canonicalUrl,
            AGENT_SKILL_MAX_BYTES,
            fetchImpl,
          ),
        catch: (error) =>
          isAgentSkillError(error)
            ? error
            : new AgentSkillError({
                code: "network_error",
                targetLabel: parsed.canonicalUrl,
                cause: error,
              }),
      }).pipe(Effect.result);
      if (rawFallback._tag === "Success") {
        const text = new TextDecoder("utf-8", { fatal: false }).decode(rawFallback.success);
        return yield* Effect.try({
          try: () => ({
            ...normalizePastedSkillMarkdown(text, options?.explicitSlug ?? parsed.fallbackSlug),
            sourceUrl: parsed.canonicalUrl,
            partialFallback: true,
          }),
          catch: (error) =>
            isAgentSkillError(error)
              ? error
              : new AgentSkillError({
                  code: "invalid_import",
                  targetLabel: parsed.canonicalUrl,
                  cause: error,
                }),
        });
      }
    }
    return yield* (
      lastError ??
      new AgentSkillError({
        code: "network_error",
        targetLabel: parsed.canonicalUrl,
        detail: "Could not download repository archive from GitHub.",
      })
    );
  }

  return yield* extractSkillFilesFromZipBuffer(zipBytes, {
    subpath: parsed.subpath,
    stripFirstDirectory: true,
    explicitSlug: options?.explicitSlug,
    fallbackFolderName: parsed.fallbackSlug,
    sourceUrl: parsed.canonicalUrl,
  });
});
