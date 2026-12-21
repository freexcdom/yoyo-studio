// @effect-diagnostics nodeBuiltinImport:off - readdir with file types avoids an lstat per child
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeStringDecoder from "node:string_decoder";

import type {
  DirItem,
  FileItem,
  FileFinder as FileFinderType,
  GrepCursor,
  MixedItem,
  Result,
  WatchEvent,
  WatchUnsubscribe,
} from "@ff-labs/fff-node";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as LayerMap from "effect/LayerMap";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import type {
  ProjectEntry,
  ProjectEntryKind,
  ProjectListEntriesResult,
  ProjectSearchContentsInput,
  ProjectSearchContentsResult,
  ProjectSearchEntriesResult,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { PROJECT_FAVICON_EXTENSIONS, isProjectFaviconPath } from "@t3tools/shared/projectFavicon";
import { scoreSubsequenceMatch } from "@t3tools/shared/searchRanking";

import * as VcsProcess from "../vcs/VcsProcess.ts";
import { type IgnoreDecision, type IgnoreFile, parseIgnoreFile } from "./IgnorePatterns.ts";

// fff-node's native library stays external; single-executables require disk packages instead of importing them.
const requireForFff = NodeModule.createRequire(import.meta.url);
const { FileFinder } = requireForFff("@ff-labs/fff-node") as typeof import("@ff-labs/fff-node");

// A glob intersects existing extension constraints; fff ORs bare `*.ext` constraints together.
const IMAGE_SEARCH_CONSTRAINT = `**/*.{${PROJECT_FAVICON_EXTENSIONS.map((extension) =>
  extension.slice(1).replace(/[a-z]/g, (letter) => `[${letter}${letter.toUpperCase()}]`),
).join(",")}}`;

// fff 0.11 disables filename fallback above this match count per base/overflow segment.
const FFF_FILENAME_FALLBACK_MAX_MATCHES = 15_000;

const WORKSPACE_INDEX_MAX_ENTRIES = 25_000;
const WORKSPACE_INDEX_PAGE_SIZE = WORKSPACE_INDEX_MAX_ENTRIES + 2;
const WORKSPACE_INDEX_SCAN_TIMEOUT = "15 seconds";
const WORKSPACE_INDEX_SCAN_TIMEOUT_MS = 15_000;
export const WORKSPACE_INDEX_IDLE_TTL = "15 minutes";
const CONTENT_SEARCH_TIME_BUDGET_MS = 250;
const CONTENT_SEARCH_MAX_MATCHES_PER_FILE = 100;
// fff's content index leaves out files over this size; warmup reads enforce the same hard cap on
// the opened descriptor so a file that grows after enumeration still cannot be read into memory.
const WARMUP_SEARCH_MAX_FILE_BYTES = 10 * 1024 * 1024;
const WARMUP_SEARCH_READ_CHUNK_BYTES = 64 * 1024;
// Matches git grep -I's binary heuristic: stop reading as soon as a NUL byte appears in the head.
const WARMUP_SEARCH_BINARY_PROBE_BYTES = 8 * 1024;
const WARMUP_SEARCH_CONCURRENCY = 4;
const WARMUP_SEARCH_SLICE_MS = 4;
// fff's lineContent cap; matches past it are reported without ranges.
const CONTENT_LINE_MAX_LENGTH = 512;
const SYMLINK_SCAN_CONCURRENCY = 16;
// A scan no watcher can invalidate is reused this long, so typing does not rescan every folder.
const UNWATCHED_SYMLINK_SCAN_TTL_MS = 2_000;
// A rescan that outlasts this leaves the read on the previous scan.
const SYMLINK_RESCAN_WAIT = "5 millis";
// Each page is a synchronous native call; small pages let searches run between them.
const SYMLINK_DIRECTORY_PAGE_SIZE = 1_000;

export class WorkspaceSearchIndexCreateFailed extends Schema.TaggedError<WorkspaceSearchIndexCreateFailed>()(
  "WorkspaceSearchIndexCreateFailed",
  {
    cwd: Schema.String,
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to create the workspace search index for '${this.cwd}'.`;
  }
}

export class WorkspaceSearchIndexScanTimedOut extends Schema.TaggedError<WorkspaceSearchIndexScanTimedOut>()(
  "WorkspaceSearchIndexScanTimedOut",
  {
    cwd: Schema.String,
    timeout: Schema.String,
  },
) {
  override get message(): string {
    return `Workspace search index for '${this.cwd}' did not finish scanning within ${this.timeout}`;
  }
}

export class WorkspaceSearchIndexSearchFailed extends Schema.TaggedError<WorkspaceSearchIndexSearchFailed>()(
  "WorkspaceSearchIndexSearchFailed",
  {
    cwd: Schema.String,
    queryLength: Schema.Number,
    pageSize: Schema.Number,
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Workspace search failed for '${this.cwd}'.`;
  }
}

export class WorkspaceSearchIndexRefreshFailed extends Schema.TaggedError<WorkspaceSearchIndexRefreshFailed>()(
  "WorkspaceSearchIndexRefreshFailed",
  {
    cwd: Schema.String,
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to refresh the workspace search index for '${this.cwd}'.`;
  }
}

export class WorkspaceSearchIndexDestroyFailed extends Schema.TaggedError<WorkspaceSearchIndexDestroyFailed>()(
  "WorkspaceSearchIndexDestroyFailed",
  {
    cwd: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to destroy the workspace search index for '${this.cwd}'.`;
  }
}

export class WorkspaceSearchIndex extends Context.Service<
  WorkspaceSearchIndex,
  {
    readonly list: () => Effect.Effect<ProjectListEntriesResult, WorkspaceSearchIndexSearchFailed>;
    readonly search: (
      query: string,
      limit: number,
      kind?: ProjectEntryKind,
      imageOnly?: boolean,
    ) => Effect.Effect<ProjectSearchEntriesResult, WorkspaceSearchIndexSearchFailed>;
    readonly searchContents: (
      input: Omit<ProjectSearchContentsInput, "cwd">,
    ) => Effect.Effect<
      ProjectSearchContentsResult,
      WorkspaceSearchIndexScanTimedOut | WorkspaceSearchIndexSearchFailed
    >;
    readonly refresh: () => Effect.Effect<void, WorkspaceSearchIndexRefreshFailed>;
  }
>()("t3/workspace/WorkspaceSearchIndex") {}

// Only the host separator becomes `/`: on POSIX `\` is a file name character.
function toPosixPath(input: string, hostIsWindows: boolean): string {
  return hostIsWindows ? input.replaceAll("\\", "/") : input;
}

function trimDirectorySeparator(input: string): string {
  return input.endsWith("/") ? input.slice(0, -1) : input;
}

function parentPathOf(input: string): string | undefined {
  const separatorIndex = input.lastIndexOf("/");
  return separatorIndex === -1 ? undefined : input.slice(0, separatorIndex);
}

function toProjectEntry(item: MixedItem, hostIsWindows: boolean): ProjectEntry | null {
  const normalizedPath = trimDirectorySeparator(toPosixPath(item.item.relativePath, hostIsWindows));
  if (!normalizedPath) {
    return null;
  }

  return {
    path: normalizedPath,
    kind: item.type,
  };
}

function toFileEntry(item: FileItem, hostIsWindows: boolean): ProjectEntry | null {
  const normalizedPath = trimDirectorySeparator(toPosixPath(item.relativePath, hostIsWindows));
  return normalizedPath ? { path: normalizedPath, kind: "file" } : null;
}

function toDirectoryEntry(item: DirItem, hostIsWindows: boolean): ProjectEntry | null {
  const normalizedPath = trimDirectorySeparator(toPosixPath(item.relativePath, hostIsWindows));
  return normalizedPath ? { path: normalizedPath, kind: "directory" } : null;
}

function isLoneFuzzyPath(query: string): boolean {
  const trimmed = query.trim();
  return (
    !/\s/u.test(trimmed) &&
    (trimmed.startsWith("/") || (trimmed.endsWith("/") && !/^[*!\\]/u.test(trimmed)))
  );
}

type SearchPage<I> = { readonly items: ReadonlyArray<I>; readonly totalMatched: number };

function mapFileSearchResult(
  result: SearchPage<FileItem>,
  limit: number,
  hostIsWindows: boolean,
  imageOnly = false,
): ProjectSearchEntriesResult {
  const entries = result.items.flatMap((item) => {
    const entry = toFileEntry(item, hostIsWindows);
    return entry && (!imageOnly || isProjectFaviconPath(entry.path)) ? [entry] : [];
  });
  return {
    entries: entries.slice(0, limit),
    truncated: entries.length > limit || result.totalMatched > result.items.length,
  };
}

function mapDirectorySearchResult(
  result: SearchPage<DirItem>,
  limit: number,
  hostIsWindows: boolean,
): ProjectSearchEntriesResult {
  const entries = result.items.flatMap((item) => {
    const entry = toDirectoryEntry(item, hostIsWindows);
    return entry ? [entry] : [];
  });
  const rootDirectoryCount = result.items.some((item) => item.relativePath.length === 0) ? 1 : 0;
  return {
    entries: entries.slice(0, limit),
    truncated: result.totalMatched - rootDirectoryCount > limit,
  };
}

function mapMixedSearchResult(
  result: SearchPage<MixedItem>,
  limit: number,
  hostIsWindows: boolean,
): { readonly entries: ProjectEntry[]; readonly truncated: boolean } {
  const entries: ProjectEntry[] = [];
  for (const item of result.items) {
    const entry = toProjectEntry(item, hostIsWindows);
    if (entry) {
      entries.push(entry);
    }
    if (entries.length >= limit) {
      break;
    }
  }

  const rootDirectoryCount = result.items.some(
    (item) => item.type === "directory" && item.item.relativePath.length === 0,
  )
    ? 1
    : 0;
  return {
    entries,
    truncated: result.totalMatched - rootDirectoryCount > limit,
  };
}

const WORD_CHARACTER = /[\p{Letter}\p{Mark}\p{Number}_]/u;

function codePointAt(line: string, index: number): string | undefined {
  const codePoint = line.codePointAt(index);
  return codePoint === undefined ? undefined : String.fromCodePoint(codePoint);
}

function codePointBefore(line: string, index: number): string | undefined {
  if (index <= 0) return undefined;
  const previousCodeUnit = line.charCodeAt(index - 1);
  const previousIndex =
    previousCodeUnit >= 0xdc00 && previousCodeUnit <= 0xdfff ? index - 2 : index - 1;
  return codePointAt(line, previousIndex);
}

function buildContentSearchQuery(input: Omit<ProjectSearchContentsInput, "cwd">): {
  readonly searchQuery: string;
  readonly regexMode: boolean;
} {
  if (input.caseSensitive) {
    return { searchQuery: input.query, regexMode: input.useRegex };
  }
  return input.useRegex
    ? { searchQuery: `(?i)${input.query}`, regexMode: true }
    : { searchQuery: input.query.toLowerCase(), regexMode: false };
}

const ASCII_WORD = /^\w+$/;

// A whole-word search for an ASCII word asks fff for the word itself, so substring hits are dropped
// natively instead of filling pages with lines the JS check then discards. `-u` keeps `\b` and `i`
// to ASCII: plain search does not fold `ſ` or `K`, and any non-ASCII neighbour stays a candidate.
function buildWholeWordPattern(query: string, caseSensitive: boolean): string {
  return `(?${caseSensitive ? "" : "i"}-u)\\b${query}\\b`;
}

// fff's ranges for that pattern are not used: the JS word check decides, on every hit in the line.
function findWordRanges(
  line: string,
  word: string,
  caseSensitive: boolean,
): Array<{ readonly start: number; readonly end: number }> {
  // No `u` flag: with it, `i` would fold `ſ` and `K` onto ASCII letters.
  return Array.from(line.matchAll(new RegExp(word, caseSensitive ? "g" : "gi")), (match) => ({
    start: match.index,
    end: match.index + match[0].length,
  }));
}

function mapContentMatchRanges(
  line: string,
  byteRanges: ReadonlyArray<readonly [number, number]>,
): Array<{ readonly start: number; readonly end: number }> {
  const lineBytes = Buffer.from(line);
  const toStringIndex = (byteOffset: number) => lineBytes.subarray(0, byteOffset).toString().length;
  return byteRanges.map(([startByte, endByte]) => ({
    start: toStringIndex(startByte),
    end: toStringIndex(endByte),
  }));
}

function escapeRegExp(input: string): string {
  return input.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
}

function buildLiteralRegExp(query: string, caseSensitive: boolean): RegExp {
  const pattern = escapeRegExp(query);
  if (caseSensitive) return new RegExp(pattern, "gu");
  // Match fff's plain ASCII case folding so `ſ` does not fold onto `s` and `K` does not fold onto `k`.
  return new RegExp(pattern, ASCII_WORD.test(query) ? "gi" : "giu");
}

function buildLiteralTestRegExp(query: string, caseSensitive: boolean): RegExp {
  const pattern = escapeRegExp(query);
  if (caseSensitive) return new RegExp(pattern, "u");
  return new RegExp(pattern, ASCII_WORD.test(query) ? "i" : "iu");
}

function truncateLineContent(line: string, maxLength = CONTENT_LINE_MAX_LENGTH): string {
  if (line.length <= maxLength) return line;
  const lastCodeUnit = line.charCodeAt(maxLength - 1);
  // Never split a UTF-16 surrogate pair across the truncation boundary.
  const end = lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff ? maxLength - 1 : maxLength;
  return line.slice(0, end);
}

function computeLiteralLineRanges(
  trimmedPrefix: string,
  lineContent: string,
  literal: RegExp,
  wholeWord: boolean,
): Array<{ readonly start: number; readonly end: number }> {
  return Array.from(trimmedPrefix.matchAll(literal), (match) => ({
    start: match.index,
    end: match.index + match[0].length,
  })).filter(
    (range) =>
      range.end <= lineContent.length && (!wholeWord || isWholeWordRange(trimmedPrefix, range)),
  );
}

// Post-filter whole words: consuming boundary regexes swallow adjacent separators and widen ranges; \b misses punctuation edges.
function isWholeWordRange(
  line: string,
  range: { readonly start: number; readonly end: number },
): boolean {
  if (range.end <= range.start) return false;
  const isWord = (character: string | undefined) =>
    character !== undefined && WORD_CHARACTER.test(character);
  const leftIsBoundary =
    range.start === 0 ||
    !isWord(codePointBefore(line, range.start)) ||
    !isWord(codePointAt(line, range.start));
  const rightIsBoundary =
    range.end >= line.length ||
    !isWord(codePointAt(line, range.end)) ||
    !isWord(codePointBefore(line, range.end));
  return leftIsBoundary && rightIsBoundary;
}

function withDirectoryAncestors(entries: ReadonlyArray<ProjectEntry>): ProjectEntry[] {
  const entryByPath = new Map(entries.map((entry) => [entry.path, entry]));
  for (const entry of entries) {
    let parentPath = parentPathOf(entry.path);
    while (parentPath) {
      if (!entryByPath.has(parentPath)) {
        entryByPath.set(parentPath, { path: parentPath, kind: "directory" });
      }
      parentPath = parentPathOf(parentPath);
    }
  }
  return [...entryByPath.values()];
}

interface ScannedDirectory {
  readonly directory: string;
  readonly links: ReadonlyArray<ProjectEntry>;
  /** Every symlink in the folder, including ones dropped for leaving the workspace. */
  readonly linkPaths: ReadonlyArray<string>;
  /** A nested repository (or the workspace's own), whose ignore rules own what is below it. */
  readonly isRepository: boolean;
  readonly ignoreFile: string | undefined;
}

const joinEntryPath = (directory: string, name: string) =>
  directory ? `${directory}/${name}` : name;

/**
 * fff skips symlinks, and `followSymlinks` drops file links, dedupes folder links, and walks out
 * of the workspace. So links are read from the folders fff already indexed (ignore rules applied),
 * without descending into them, and kept only when they resolve inside the workspace.
 */
const scanDirectory = Effect.fn("WorkspaceSearchIndex.scanDirectory")(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  cwd: string,
  root: string,
  directory: string,
) {
  // Effect's readDirectory returns bare names; one lstat per child would cost far more.
  const children = yield* Effect.promise(() =>
    NodeFSP.readdir(path.join(cwd, directory), { withFileTypes: true }).catch(() => []),
  );
  const links: ProjectEntry[] = [];
  const linkPaths: string[] = [];
  let isRepository = false;
  let ignoreFile: string | undefined;
  for (const child of children) {
    if (child.name === ".git") isRepository = true;
    if (child.name === ".ignore" && child.isFile()) {
      ignoreFile = yield* fileSystem
        .readFileString(path.join(cwd, directory, child.name))
        .pipe(Effect.orElseSucceed(() => undefined));
    }
    if (!child.isSymbolicLink()) continue;
    const entryPath = joinEntryPath(directory, child.name);
    linkPaths.push(entryPath);
    const absolutePath = path.join(cwd, entryPath);
    const target = yield* Effect.all([
      fileSystem.realPath(absolutePath),
      fileSystem.stat(absolutePath),
    ]).pipe(Effect.orElseSucceed(() => undefined));
    if (!target) continue;
    const relative = path.relative(root, target[0]);
    if (
      relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative) ||
      relative.split(path.sep).includes(".git") ||
      (target[1].type !== "Directory" && target[1].type !== "File")
    ) {
      continue;
    }
    links.push({ path: entryPath, kind: target[1].type === "Directory" ? "directory" : "file" });
  }
  return { directory, links, linkPaths, isRepository, ignoreFile } satisfies ScannedDirectory;
});

/** Whether `entryPath` is `directory` itself or below it. */
const isWithin = (entryPath: string, directory: string) =>
  directory === "" || entryPath.startsWith(`${directory}/`);

/**
 * fff reads `.ignore` files alongside git's rules, and like ripgrep the nearest one that matches
 * decides, ahead of any `.gitignore`. `ignoreFiles` is ordered deepest folder first.
 */
function decideByIgnoreFiles(
  entry: ProjectEntry,
  ignoreFiles: ReadonlyArray<{ readonly directory: string; readonly file: IgnoreFile }>,
): IgnoreDecision | undefined {
  for (const { directory, file } of ignoreFiles) {
    if (!isWithin(entry.path, directory) || entry.path === directory) continue;
    const relative = directory ? entry.path.slice(directory.length + 1) : entry.path;
    // Like git and ripgrep, a link is never a folder to a folder-only rule, whatever it targets.
    const decision = file.decide(relative, false);
    if (decision) return decision;
  }
  return undefined;
}

/** Places each symlink before the first index result that matches the query less closely. */
function mergeSymlinkMatches(
  indexed: ProjectSearchEntriesResult,
  linkPaths: ReadonlySet<string>,
  symlinks: ReadonlyArray<ProjectEntry>,
  query: string,
  limit: number,
): ProjectSearchEntriesResult {
  if (linkPaths.size === 0) return indexed;
  // fff's watcher indexes links created after its scan, under a kind of its own choosing, so a
  // path it already returned takes the link's kind (or drops out of a kind-filtered search).
  const symlinkByPath = new Map(symlinks.map((entry) => [entry.path, entry]));
  const score = (entry: ProjectEntry) =>
    scoreSubsequenceMatch(entry.path.toLowerCase(), query) ?? Number.POSITIVE_INFINITY;
  const indexedPaths = new Set(indexed.entries.map((entry) => entry.path));
  const pending = symlinks
    .flatMap((entry) => {
      const entryScore = score(entry);
      return Number.isFinite(entryScore) && !indexedPaths.has(entry.path)
        ? [{ entry, score: entryScore }]
        : [];
    })
    .toSorted((left, right) => left.score - right.score);
  const entries: ProjectEntry[] = [];
  let nextPending = 0;
  for (const indexedEntry of indexed.entries) {
    const entry = linkPaths.has(indexedEntry.path)
      ? symlinkByPath.get(indexedEntry.path)
      : indexedEntry;
    if (!entry) continue;
    const entryScore = score(entry);
    while (nextPending < pending.length && pending[nextPending]!.score < entryScore) {
      entries.push(pending[nextPending++]!.entry);
    }
    entries.push(entry);
  }
  for (; nextPending < pending.length; nextPending += 1) entries.push(pending[nextPending]!.entry);
  return {
    entries: entries.slice(0, limit),
    truncated: indexed.truncated || entries.length > limit,
  };
}

// fff applies .gitignore files only; Git also ignores paths from .git/info/exclude and the global excludes file.
const listGitIgnoredPaths = Effect.fn("WorkspaceSearchIndex.listGitIgnoredPaths")(function* (
  vcsProcess: VcsProcess.VcsProcess["Service"],
  cwd: string,
  hostIsWindows: boolean,
) {
  const result = yield* vcsProcess
    .run({
      operation: "WorkspaceSearchIndex.listGitIgnoredPaths",
      command: "git",
      args: [
        "-c",
        "core.fsmonitor=false",
        "ls-files",
        "--others",
        "--ignored",
        "--exclude-standard",
        "--directory",
        "-z",
      ],
      cwd,
      allowNonZeroExit: true,
      timeoutMs: 10_000,
      maxOutputBytes: 16 * 1024 * 1024,
    })
    .pipe(Effect.orElseSucceed(() => undefined));
  if (!result || result.exitCode !== 0 || result.stdoutTruncated) return [];
  // Folders keep their trailing `/`.
  return result.stdout
    .split("\0")
    .filter((entry) => entry.length > 0)
    .map((entry) => toPosixPath(entry, hostIsWindows));
});

function isMissingPathError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * Returns the shallowest path segment (directory junction, symlink, or unreadable ancestor) that
 * makes `relativePath` ineligible for warmup content search, or undefined when every segment is real.
 */
function findSymlinkOrUnreadableAncestor(
  cwd: string,
  relativePath: string,
  cache: Map<string, boolean>,
  pathService: Path.Path,
  lstatSync: typeof NodeFS.lstatSync = NodeFS.lstatSync,
): string | undefined {
  const segments = relativePath.split("/");
  for (let depth = 1; depth <= segments.length; depth += 1) {
    const candidate = segments.slice(0, depth).join("/");
    let blocked = cache.get(candidate);
    if (blocked === undefined) {
      try {
        const info = lstatSync(pathService.join(cwd, candidate), { throwIfNoEntry: false });
        blocked = info !== undefined && info.isSymbolicLink();
      } catch (error) {
        blocked = !isMissingPathError(error);
      }
      cache.set(candidate, blocked);
    }
    if (blocked) return candidate;
  }
  return undefined;
}

interface WarmupReadFsOps {
  readonly lstatSync: typeof NodeFS.lstatSync;
  readonly openSync: typeof NodeFS.openSync;
  readonly fstatSync: typeof NodeFS.fstatSync;
  readonly readSync: typeof NodeFS.readSync;
  readonly closeSync: typeof NodeFS.closeSync;
}

/**
 * Checks every path segment of `relativePath` freshly without cross-file caching so a parent
 * directory swapped to a symlink/junction mid-search is rejected before opening the next file.
 */
function hasSymlinkOrUnreadableAncestor(
  cwd: string,
  relativePath: string,
  pathService: Path.Path,
  lstatSync: typeof NodeFS.lstatSync = NodeFS.lstatSync,
): boolean {
  return (
    findSymlinkOrUnreadableAncestor(
      cwd,
      relativePath,
      new Map<string, boolean>(),
      pathService,
      lstatSync,
    ) !== undefined
  );
}

function safeFstatSync(fstatSync: typeof NodeFS.fstatSync, fd: number): NodeFS.Stats | undefined {
  try {
    return fstatSync(fd);
  } catch {
    return undefined;
  }
}

function safeReadSync(
  readSync: typeof NodeFS.readSync,
  fd: number,
  buffer: Buffer,
  length: number,
): number | undefined {
  try {
    return readSync(fd, buffer, 0, length, null);
  } catch {
    return undefined;
  }
}

/**
 * Streams a regular non-binary UTF-8 file in 64 KiB chunks, matching literal lines incrementally
 * with time-sliced `Effect.yieldNow` and an uninterruptible `closeSync` finalizer.
 * If the file exceeds `WARMUP_SEARCH_MAX_FILE_BYTES` (even by growing mid-read) or contains a NUL
 * byte in its first 8 KiB, all tentative matches for the file are discarded.
 */
const searchBoundedTextFile = Effect.fn("WorkspaceSearchIndex.searchBoundedTextFile")(function* (
  cwd: string,
  relativePath: string,
  input: Omit<ProjectSearchContentsInput, "cwd">,
  literalTest: RegExp,
  literal: RegExp,
  remainingLimit: number,
  pathService: Path.Path,
  fsOps: WarmupReadFsOps,
  scratch: Buffer,
) {
  if (hasSymlinkOrUnreadableAncestor(cwd, relativePath, pathService, fsOps.lstatSync)) {
    return [] as Array<ProjectSearchContentsResult["matches"][number]>;
  }
  const absolutePath = pathService.join(cwd, relativePath);
  const maxForFile = Math.min(CONTENT_SEARCH_MAX_MATCHES_PER_FILE, remainingLimit);
  const overlapLength = Math.max(0, input.query.length - 1);

  return yield* Effect.acquireUseRelease(
    Effect.sync(() => {
      try {
        return fsOps.openSync(
          absolutePath,
          NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0),
        );
      } catch {
        return undefined;
      }
    }),
    (fd) => {
      if (fd === undefined) {
        return Effect.succeed<Array<ProjectSearchContentsResult["matches"][number]>>([]);
      }
      return Effect.gen(function* () {
        const stat = safeFstatSync(fsOps.fstatSync, fd);
        if (
          stat === undefined ||
          !stat.isFile() ||
          stat.size > WARMUP_SEARCH_MAX_FILE_BYTES ||
          stat.size === 0
        ) {
          return [];
        }

        const decoder = new NodeStringDecoder.StringDecoder("utf8");
        const fileMatches: Array<ProjectSearchContentsResult["matches"][number]> = [];
        let totalBytes = 0;
        let lineNumber = 1;
        let pendingLinePrefix = "";
        let pendingLineOverflowed = false;
        let pendingLineMatched = false;
        let pendingTail = "";
        let sliceEnd = performance.now() + WARMUP_SEARCH_SLICE_MS;
        let linesSinceSliceCheck = 0;

        const appendToLine = (part: string) => {
          if (part.length === 0) return;
          if (!pendingLineOverflowed) {
            // Keep 2 extra UTF-16 code units past 512 so right-neighbor word checks (including a
            // trailing surrogate pair) and matches ending at 513/514 are evaluated accurately.
            const room = CONTENT_LINE_MAX_LENGTH + 2 - pendingLinePrefix.length;
            if (part.length <= room) {
              pendingLinePrefix += part;
              return;
            }
            const taken = part.slice(0, room);
            const overflow = part.slice(room);
            pendingLinePrefix += taken;
            pendingLineOverflowed = true;
            if (!input.wholeWord && !pendingLineMatched) {
              const seed = overlapLength > 0 ? pendingLinePrefix.slice(-overlapLength) : "";
              const probe = seed + overflow;
              if (literalTest.test(probe)) {
                pendingLineMatched = true;
              } else {
                pendingTail = overlapLength > 0 ? probe.slice(-overlapLength) : "";
              }
            }
            return;
          }
          if (!input.wholeWord && !pendingLineMatched) {
            const probe = pendingTail + part;
            if (literalTest.test(probe)) {
              pendingLineMatched = true;
            } else {
              pendingTail = overlapLength > 0 ? probe.slice(-overlapLength) : "";
            }
          }
        };

        const finishLine = () => {
          if (fileMatches.length < maxForFile) {
            const trimmedPrefix =
              !pendingLineOverflowed && pendingLinePrefix.endsWith("\r")
                ? pendingLinePrefix.slice(0, -1)
                : pendingLinePrefix;
            const lineContent = truncateLineContent(trimmedPrefix);
            if (pendingLineMatched || literalTest.test(trimmedPrefix)) {
              const matchRanges = computeLiteralLineRanges(
                trimmedPrefix,
                lineContent,
                literal,
                input.wholeWord,
              );
              if (!input.wholeWord || matchRanges.length > 0) {
                fileMatches.push({
                  path: relativePath,
                  lineNumber,
                  lineContent,
                  matchRanges,
                });
              }
            }
          }
          lineNumber += 1;
          pendingLinePrefix = "";
          pendingLineOverflowed = false;
          pendingLineMatched = false;
          pendingTail = "";
        };

        const processText = Effect.fnUntraced(function* (text: string) {
          let cursor = 0;
          while (cursor < text.length) {
            const newlineIndex = text.indexOf("\n", cursor);
            if (newlineIndex === -1) {
              if (fileMatches.length < maxForFile) {
                appendToLine(text.slice(cursor));
              }
              break;
            }
            if (fileMatches.length < maxForFile) {
              appendToLine(text.slice(cursor, newlineIndex));
              finishLine();
            } else {
              lineNumber += 1;
            }
            cursor = newlineIndex + 1;
            linesSinceSliceCheck += 1;
            if ((linesSinceSliceCheck & 255) === 0 && performance.now() > sliceEnd) {
              yield* Effect.yieldNow;
              sliceEnd = performance.now() + WARMUP_SEARCH_SLICE_MS;
            }
          }
        });

        while (true) {
          if (performance.now() > sliceEnd) {
            yield* Effect.yieldNow;
            sliceEnd = performance.now() + WARMUP_SEARCH_SLICE_MS;
          }
          const remainingAllowance = WARMUP_SEARCH_MAX_FILE_BYTES - totalBytes;
          const toRead = Math.min(scratch.length, remainingAllowance + 1);
          const bytesRead = safeReadSync(fsOps.readSync, fd, scratch, toRead);
          if (bytesRead === undefined) {
            return [];
          }
          if (bytesRead === 0) break;
          if (totalBytes + bytesRead > WARMUP_SEARCH_MAX_FILE_BYTES) {
            // File grew past the cap mid-read; discard all tentative matches.
            return [];
          }
          if (totalBytes < WARMUP_SEARCH_BINARY_PROBE_BYTES) {
            const probeLength = Math.min(bytesRead, WARMUP_SEARCH_BINARY_PROBE_BYTES - totalBytes);
            if (scratch.subarray(0, probeLength).includes(0)) {
              return [];
            }
          }
          totalBytes += bytesRead;
          if (fileMatches.length < maxForFile) {
            const text = decoder.write(scratch.subarray(0, bytesRead));
            if (text.length > 0) {
              yield* processText(text);
            }
          }
        }

        if (fileMatches.length < maxForFile) {
          const tail = decoder.end();
          if (tail.length > 0) {
            yield* processText(tail);
          }
          if (pendingLinePrefix.length > 0 || pendingLineOverflowed) {
            finishLine();
          }
        }
        return fileMatches;
      });
    },
    (fd) =>
      fd === undefined
        ? Effect.void
        : Effect.sync(() => {
            try {
              fsOps.closeSync(fd);
            } catch {
              // Ignore close errors after reading or aborting.
            }
          }),
  );
});

interface BoundedLinePrefix {
  readonly text: string;
  readonly overflowed: boolean;
}

interface BoundedLinePrefixesResult {
  readonly readable: boolean;
  readonly lines: Map<number, BoundedLinePrefix>;
}

/**
 * Reads up to `CONTENT_LINE_MAX_LENGTH + 2` UTF-16 code units (trailing `\r` stripped) for each
 * requested 1-based line number in a single bounded, streaming pass. Used to verify fff matches
 * near its 512 UTF-8 byte line truncation cap without reading whole files into memory.
 */
const readBoundedLinePrefixes = Effect.fn("WorkspaceSearchIndex.readBoundedLinePrefixes")(
  function* (
    cwd: string,
    relativePath: string,
    lineNumbers: ReadonlySet<number>,
    pathService: Path.Path,
    fsOps: WarmupReadFsOps,
    scratch: Buffer,
  ): Effect.fn.Return<BoundedLinePrefixesResult> {
    const unreadable: BoundedLinePrefixesResult = {
      readable: false,
      lines: new Map<number, BoundedLinePrefix>(),
    };
    if (
      lineNumbers.size === 0 ||
      hasSymlinkOrUnreadableAncestor(cwd, relativePath, pathService, fsOps.lstatSync)
    ) {
      return unreadable;
    }
    const maxLineNumber = Math.max(...lineNumbers);
    const absolutePath = pathService.join(cwd, relativePath);

    return yield* Effect.acquireUseRelease(
      Effect.sync(() => {
        try {
          return fsOps.openSync(
            absolutePath,
            NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0),
          );
        } catch {
          return undefined;
        }
      }),
      (fd) => {
        if (fd === undefined) {
          return Effect.succeed(unreadable);
        }
        return Effect.gen(function* () {
          const stat = safeFstatSync(fsOps.fstatSync, fd);
          if (stat === undefined || !stat.isFile() || stat.size > WARMUP_SEARCH_MAX_FILE_BYTES) {
            return unreadable;
          }
          const lines = new Map<number, BoundedLinePrefix>();
          if (stat.size === 0) {
            return { readable: true, lines };
          }

          const decoder = new NodeStringDecoder.StringDecoder("utf8");
          let totalBytes = 0;
          let lineNumber = 1;
          let pendingLinePrefix = "";
          let pendingLineOverflowed = false;
          let pendingTrailingCr = false;
          let sliceEnd = performance.now() + WARMUP_SEARCH_SLICE_MS;
          let linesSinceSliceCheck = 0;

          const appendRequested = (part: string) => {
            if (part.length === 0 || pendingLineOverflowed) return;
            if (pendingTrailingCr) {
              pendingLineOverflowed = true;
              pendingTrailingCr = false;
              return;
            }
            const room = CONTENT_LINE_MAX_LENGTH + 2 - pendingLinePrefix.length;
            if (part.length <= room) {
              pendingLinePrefix += part;
              return;
            }
            pendingLinePrefix += part.slice(0, room);
            const overflow = part.slice(room);
            // A single trailing `\r` (before `\n` or EOF) is a line terminator, not content past 514 code units.
            if (overflow === "\r") {
              pendingTrailingCr = true;
            } else {
              pendingLineOverflowed = true;
            }
          };

          const finishLine = () => {
            if (lineNumbers.has(lineNumber)) {
              const overflowed = pendingLineOverflowed;
              const text =
                !overflowed && !pendingTrailingCr && pendingLinePrefix.endsWith("\r")
                  ? pendingLinePrefix.slice(0, -1)
                  : pendingLinePrefix;
              lines.set(lineNumber, { text, overflowed });
            }
            lineNumber += 1;
            pendingLinePrefix = "";
            pendingLineOverflowed = false;
            pendingTrailingCr = false;
          };

          const processText = Effect.fnUntraced(function* (text: string) {
            let cursor = 0;
            while (cursor < text.length) {
              if (lineNumber > maxLineNumber) break;
              const newlineIndex = text.indexOf("\n", cursor);
              if (newlineIndex === -1) {
                if (lineNumbers.has(lineNumber)) {
                  appendRequested(text.slice(cursor));
                }
                break;
              }
              if (lineNumbers.has(lineNumber)) {
                appendRequested(text.slice(cursor, newlineIndex));
              }
              finishLine();
              cursor = newlineIndex + 1;
              linesSinceSliceCheck += 1;
              if ((linesSinceSliceCheck & 255) === 0 && performance.now() > sliceEnd) {
                yield* Effect.yieldNow;
                sliceEnd = performance.now() + WARMUP_SEARCH_SLICE_MS;
              }
            }
          });

          while (true) {
            if (lineNumber > maxLineNumber) break;
            if (performance.now() > sliceEnd) {
              yield* Effect.yieldNow;
              sliceEnd = performance.now() + WARMUP_SEARCH_SLICE_MS;
            }
            const remainingAllowance = WARMUP_SEARCH_MAX_FILE_BYTES - totalBytes;
            const toRead = Math.min(scratch.length, remainingAllowance + 1);
            const bytesRead = safeReadSync(fsOps.readSync, fd, scratch, toRead);
            if (bytesRead === undefined) {
              return unreadable;
            }
            if (bytesRead === 0) break;
            if (totalBytes + bytesRead > WARMUP_SEARCH_MAX_FILE_BYTES) {
              return unreadable;
            }
            if (totalBytes < WARMUP_SEARCH_BINARY_PROBE_BYTES) {
              const probeLength = Math.min(
                bytesRead,
                WARMUP_SEARCH_BINARY_PROBE_BYTES - totalBytes,
              );
              if (scratch.subarray(0, probeLength).includes(0)) {
                return unreadable;
              }
            }
            totalBytes += bytesRead;
            const text = decoder.write(scratch.subarray(0, bytesRead));
            if (text.length > 0) {
              yield* processText(text);
            }
          }

          if (lineNumber <= maxLineNumber) {
            const tail = decoder.end();
            if (tail.length > 0) {
              yield* processText(tail);
            }
            if (pendingLinePrefix.length > 0 || pendingLineOverflowed || pendingTrailingCr) {
              finishLine();
            }
          }
          return { readable: true, lines };
        });
      },
      (fd) =>
        fd === undefined
          ? Effect.void
          : Effect.sync(() => {
              try {
                fsOps.closeSync(fd);
              } catch {
                // Ignore close errors after reading or aborting.
              }
            }),
    );
  },
);

function mixedItemPath(item: MixedItem): string {
  return item.item.relativePath;
}

function isIgnoredPath(
  ignoredPaths: ReadonlySet<string>,
  relativePath: string,
  hostIsWindows: boolean,
): boolean {
  if (ignoredPaths.size === 0) return false;
  let candidate: string | undefined = trimDirectorySeparator(
    toPosixPath(relativePath, hostIsWindows),
  );
  while (candidate) {
    if (ignoredPaths.has(candidate)) return true;
    candidate = parentPathOf(candidate);
  }
  return false;
}

const createFinder = Effect.fn("WorkspaceSearchIndex.createFinder")(function* (
  cwd: string,
  variant: WorkspaceSearchIndexVariant,
) {
  const result = yield* Effect.try({
    try: () =>
      FileFinder.create({
        basePath: cwd,
        disableMmapCache: true,
        // Content indexing costs CPU/memory; path-only consumers use the lightweight index.
        disableContentIndexing: variant !== "content",
        aiMode: false,
      }),
    catch: (cause) =>
      new WorkspaceSearchIndexCreateFailed({
        cwd,
        reason: "FileFinder.create threw unexpectedly.",
        cause,
      }),
  });
  if (result.ok) return result.value;
  return yield* new WorkspaceSearchIndexCreateFailed({
    cwd,
    reason: result.error,
  });
});

const waitForIndexReady = Effect.fn("WorkspaceSearchIndex.waitForIndexReady")(function* <E>(
  cwd: string,
  finder: FileFinderType,
  onFailure: (input: { readonly reason: string; readonly cause?: unknown }) => E,
): Effect.fn.Return<void, E | WorkspaceSearchIndexScanTimedOut> {
  const result = yield* Effect.tryPromise({
    try: () => finder.waitForIndexReady(WORKSPACE_INDEX_SCAN_TIMEOUT_MS),
    catch: (cause) =>
      onFailure({
        reason: "FileFinder.waitForIndexReady rejected unexpectedly.",
        cause,
      }),
  });
  if (!result.ok) {
    return yield* Effect.fail(onFailure({ reason: result.error }));
  }
  if (!result.value) {
    return yield* new WorkspaceSearchIndexScanTimedOut({
      cwd,
      timeout: WORKSPACE_INDEX_SCAN_TIMEOUT,
    });
  }
});

export const make = Effect.fn("WorkspaceSearchIndex.make")(function* (
  cwd: string,
  variant: WorkspaceSearchIndexVariant = "paths",
  options?: {
    readonly lstatSync?: typeof NodeFS.lstatSync;
    readonly openSync?: typeof NodeFS.openSync;
    readonly fstatSync?: typeof NodeFS.fstatSync;
    readonly readSync?: typeof NodeFS.readSync;
    readonly closeSync?: typeof NodeFS.closeSync;
  },
) {
  const fsOps: WarmupReadFsOps = {
    lstatSync: options?.lstatSync ?? NodeFS.lstatSync,
    openSync: options?.openSync ?? NodeFS.openSync,
    fstatSync: options?.fstatSync ?? NodeFS.fstatSync,
    readSync: options?.readSync ?? NodeFS.readSync,
    closeSync: options?.closeSync ?? NodeFS.closeSync,
  };
  const lstatSync = fsOps.lstatSync;
  const hostIsWindows = yield* HostProcess.isWindows;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const finder = yield* Effect.acquireRelease(createFinder(cwd, variant), (finder) =>
    Effect.try({
      try: () => finder.destroy(),
      catch: (cause) => new WorkspaceSearchIndexDestroyFailed({ cwd, cause }),
    }).pipe(Effect.orDie),
  );
  let initialScanTimedOut = false;
  // The content index reads every file, which takes minutes where antivirus scans each open,
  // so content searches do not wait for it; git grep answers until it is ready.
  let contentIndexPending = variant === "content";
  const vcsProcess = yield* VcsProcess.VcsProcess;

  /** The nearest `.ignore` with a pattern matching `relativePath` itself decides. */
  const makeNamedIgnoreFileReader = (fileName: ".ignore" | ".gitignore") => {
    const ignoreFiles = new Map<string, IgnoreFile | undefined>();
    return Effect.fn("WorkspaceSearchIndex.readIgnoreFile")(function* (directory: string) {
      if (ignoreFiles.has(directory)) return ignoreFiles.get(directory);
      const contents = yield* fileSystem
        .readFileString(path.join(cwd, directory, fileName))
        .pipe(Effect.option);
      const file = Option.isSome(contents) ? parseIgnoreFile(contents.value) : undefined;
      ignoreFiles.set(directory, file);
      return file;
    });
  };

  const makeIgnoreFileDecider = () => {
    const readIgnoreFile = makeNamedIgnoreFileReader(".ignore");
    return Effect.fn("WorkspaceSearchIndex.decideByIgnoreFile")(function* (
      relativePath: string,
      isFolder: boolean,
    ) {
      const segments = relativePath.split("/");
      for (let ancestor = segments.length - 1; ancestor >= 0; ancestor -= 1) {
        const directory = segments.slice(0, ancestor).join("/");
        const file = yield* readIgnoreFile(directory);
        const relative = directory ? relativePath.slice(directory.length + 1) : relativePath;
        const decision = file?.decide(relative, isFolder);
        if (decision) return decision;
      }
      return undefined;
    });
  };

  // Matches fff/ripgrep rule precedence across every candidate (tracked or untracked):
  // for each path segment depth, walk nearest directory to root checking `.ignore` then `.gitignore`.
  const makeIgnoreRulesFilter = () => {
    const readIgnoreFile = makeNamedIgnoreFileReader(".ignore");
    const readGitignoreFile = makeNamedIgnoreFileReader(".gitignore");
    return Effect.fn("WorkspaceSearchIndex.isExcludedByIgnoreRules")(function* (
      relativePath: string,
    ) {
      const segments = relativePath.split("/");
      for (let depth = 1; depth <= segments.length; depth += 1) {
        const candidate = segments.slice(0, depth).join("/");
        const isFolder = depth < segments.length;
        for (let ancestor = depth - 1; ancestor >= 0; ancestor -= 1) {
          const directory = segments.slice(0, ancestor).join("/");
          const relative = directory ? candidate.slice(directory.length + 1) : candidate;
          const ignoreDecision = (yield* readIgnoreFile(directory))?.decide(relative, isFolder);
          if (ignoreDecision === "ignored") return true;
          if (ignoreDecision === "included") break;
          const gitignoreDecision = (yield* readGitignoreFile(directory))?.decide(
            relative,
            isFolder,
          );
          if (gitignoreDecision === "ignored") return true;
          if (gitignoreDecision === "included") break;
        }
      }
      return false;
    });
  };

  let reincludedPaths: ReadonlyArray<string> = [];
  const loadIgnoredPaths = Effect.fn("WorkspaceSearchIndex.loadIgnoredPaths")(function* () {
    const decide = makeIgnoreFileDecider();
    const ignored = new Set<string>();
    const reincluded = new Set<string>();
    for (const entry of yield* listGitIgnoredPaths(vcsProcess, cwd, hostIsWindows)) {
      const relativePath = trimDirectorySeparator(entry);
      const entryIsFolder = entry.endsWith("/");
      const segments = relativePath.split("/");
      // When an ignored folder contains tracked files, `git ls-files --directory` emits each
      // untracked child rather than the folder itself, so check ancestor folder rules too.
      let matchedReincludeRoot: string | undefined;
      for (let depth = segments.length; depth >= 1; depth -= 1) {
        const candidate = segments.slice(0, depth).join("/");
        const decision = yield* decide(candidate, depth < segments.length || entryIsFolder);
        if (decision === "included") {
          matchedReincludeRoot = candidate;
          break;
        }
        if (decision === "ignored") {
          break;
        }
      }
      if (matchedReincludeRoot !== undefined) {
        reincluded.add(matchedReincludeRoot);
      } else {
        ignored.add(relativePath);
      }
    }
    reincludedPaths = [...reincluded];
    return ignored;
  });
  let ignoredPaths = yield* loadIgnoredPaths();
  if (variant === "paths") {
    yield* waitForIndexReady(
      cwd,
      finder,
      ({ reason, cause }) =>
        new WorkspaceSearchIndexCreateFailed({
          cwd,
          reason,
          cause,
        }),
    ).pipe(
      Effect.catchTags({
        WorkspaceSearchIndexScanTimedOut: () =>
          Effect.sync(() => {
            initialScanTimedOut = true;
          }),
      }),
    );
  }

  // fff's isScanning takes the picker lock too, so progress is read off the JS thread.
  const isScanning = Effect.promise(async () => {
    try {
      const progress = await finder.getScanProgressAsync();
      return !progress.ok || progress.value.isScanning;
    } catch {
      return true;
    }
  });
  const hasIncompleteInitialScan = () => (initialScanTimedOut ? isScanning : Effect.succeed(false));

  const isContentIndexReady = Effect.fn("WorkspaceSearchIndex.isContentIndexReady")(function* () {
    if (!contentIndexPending) return true;
    const progress = yield* Effect.promise(() =>
      finder.getScanProgressAsync().catch(() => undefined),
    );
    if (progress?.ok && !progress.value.isScanning && progress.value.isWarmupComplete) {
      contentIndexPending = false;
    }
    return !contentIndexPending;
  });

  const listGitCandidateFiles = Effect.fn("WorkspaceSearchIndex.listGitCandidateFiles")(function* (
    listArgs: ReadonlyArray<string>,
  ) {
    const relativePaths = new Set<string>();
    // Paths are read as they stream, so no output cap bounds the number of files.
    let pending: Uint8Array = new Uint8Array();
    const listing = yield* vcsProcess
      .run({
        operation: "WorkspaceSearchIndex.gitWarmupList",
        command: "git",
        args: ["-c", "core.fsmonitor=false", "ls-files", "--cached", "--others", "-z", ...listArgs],
        cwd,
        allowNonZeroExit: true,
        timeoutMs: 30_000,
        maxOutputBytes: 0,
        outputMode: "truncate",
        appendTruncationMarker: false,
        onStdoutChunk: (chunk) => {
          const buffer = Buffer.concat([pending, chunk]);
          let start = 0;
          for (let end = buffer.indexOf(0); end !== -1; end = buffer.indexOf(0, start)) {
            const entry = buffer.toString("utf8", start, end);
            if (entry.length > 0) relativePaths.add(entry);
            start = end + 1;
          }
          pending = buffer.subarray(start);
        },
      })
      .pipe(Effect.option);
    if (Option.isNone(listing) || listing.value.exitCode !== 0) {
      return Option.none<ReadonlyArray<string>>();
    }
    return Option.some<ReadonlyArray<string>>([...relativePaths]);
  });

  // Enumerates warmup candidates from git once per burst (main + `.ignore`-reincluded subtrees),
  // filtering out symlinks/junctions and applying unified `.ignore` / `.gitignore` rules to all files.
  const listWarmupSearchCandidates = Effect.fn("WorkspaceSearchIndex.listWarmupSearchCandidates")(
    function* () {
      const mainPaths = yield* listGitCandidateFiles(["--exclude-standard"]);
      if (Option.isNone(mainPaths)) return Option.none<ReadonlyArray<string>>();
      const merged = new Set<string>(mainPaths.value);
      if (reincludedPaths.length > 0) {
        const reincludedPathspecs = reincludedPaths.map(
          (relativePath) => `:(literal)${relativePath}`,
        );
        const reincludedFiles = yield* listGitCandidateFiles(["--", ...reincludedPathspecs]);
        if (Option.isNone(reincludedFiles)) return Option.none<ReadonlyArray<string>>();
        for (const relativePath of reincludedFiles.value) {
          merged.add(relativePath);
        }
      }
      const symlinkCache = new Map<string, boolean>();
      const isExcludedByIgnoreRules = makeIgnoreRulesFilter();
      const candidates: Array<string> = [];
      let sliceEnd = performance.now() + WARMUP_SEARCH_SLICE_MS;
      for (const relativePath of merged) {
        if (performance.now() > sliceEnd) {
          yield* Effect.yieldNow;
          sliceEnd = performance.now() + WARMUP_SEARCH_SLICE_MS;
        }
        if (
          findSymlinkOrUnreadableAncestor(cwd, relativePath, symlinkCache, path, lstatSync) !==
            undefined ||
          (yield* isExcludedByIgnoreRules(relativePath))
        ) {
          continue;
        }
        candidates.push(relativePath);
      }
      return Option.some<ReadonlyArray<string>>(candidates);
    },
  );

  // Searches that arrive together share one candidate enumeration; nothing is kept once it ends.
  const sharedWarmupSearchCandidates = yield* Effect.cachedWithTTL(listWarmupSearchCandidates(), 0);
  const warmupSearchSemaphore = yield* Semaphore.make(WARMUP_SEARCH_CONCURRENCY);

  // fff's grep before its content index is ready opens every file itself, as slowly as the build.
  // Warmup literal searches enumerate git files and stream each candidate with a hard fd byte cap;
  // regex searches and non-git folders wait for fff (linear-time regex engine, zero unbounded reads).
  const searchContentsWithGit = Effect.fn("WorkspaceSearchIndex.searchContentsWithGit")(function* (
    input: Omit<ProjectSearchContentsInput, "cwd">,
  ): Effect.fn.Return<Option.Option<ProjectSearchContentsResult>> {
    if (input.useRegex) return Option.none();
    if (input.query.length === 0) {
      return Option.some({ matches: [], truncated: false });
    }
    const candidates = yield* sharedWarmupSearchCandidates;
    if (Option.isNone(candidates)) return Option.none();

    return yield* warmupSearchSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const literalTest = buildLiteralTestRegExp(input.query, input.caseSensitive);
        const literal = buildLiteralRegExp(input.query, input.caseSensitive);
        const scratch = Buffer.allocUnsafe(WARMUP_SEARCH_READ_CHUNK_BYTES);
        const matches: Array<ProjectSearchContentsResult["matches"][number]> = [];
        let sliceEnd = performance.now() + WARMUP_SEARCH_SLICE_MS;

        for (const relativePath of candidates.value) {
          if (performance.now() > sliceEnd) {
            yield* Effect.yieldNow;
            sliceEnd = performance.now() + WARMUP_SEARCH_SLICE_MS;
          }
          const remainingLimit = input.limit + 1 - matches.length;
          if (remainingLimit <= 0) break;
          const fileMatches = yield* searchBoundedTextFile(
            cwd,
            relativePath,
            input,
            literalTest,
            literal,
            remainingLimit,
            path,
            fsOps,
            scratch,
          );
          if (fileMatches.length > 0) {
            matches.push(...fileMatches);
            if (matches.length > input.limit) break;
          }
        }

        return Option.some({
          matches: matches.slice(0, input.limit),
          truncated: matches.length > input.limit,
        });
      }),
    );
  });

  const runSearch = Effect.fn("WorkspaceSearchIndex.runSearch")(function* <A>(
    query: string,
    pageSize: number,
    operation: "directorySearch" | "fileSearch" | "grep" | "mixedSearch",
    execute: () => Promise<Result<A>>,
  ): Effect.fn.Return<A, WorkspaceSearchIndexSearchFailed> {
    // fff's searches wait on its picker lock, which its watcher can hold for minutes.
    const result = yield* Effect.tryPromise({
      try: execute,
      catch: (cause) =>
        new WorkspaceSearchIndexSearchFailed({
          cwd,
          queryLength: query.length,
          pageSize,
          reason: `FileFinder.${operation} rejected unexpectedly.`,
          cause,
        }),
    });
    if (!result.ok) {
      return yield* new WorkspaceSearchIndexSearchFailed({
        cwd,
        queryLength: query.length,
        pageSize,
        reason: result.error,
      });
    }
    return result.value;
  });

  const root = yield* fileSystem.realPath(cwd).pipe(Effect.orElseSucceed(() => cwd));

  const listIndexedDirectories = Effect.fn("WorkspaceSearchIndex.listIndexedDirectories")(
    function* () {
      const directories: string[] = [];
      // fff's pageIndex is an offset into the results, not a page number.
      for (let pageIndex = 0; ; pageIndex += SYMLINK_DIRECTORY_PAGE_SIZE) {
        const result = yield* Effect.promise(async () => {
          try {
            return await finder.directorySearchAsync("", {
              pageIndex,
              pageSize: SYMLINK_DIRECTORY_PAGE_SIZE,
            });
          } catch {
            return undefined;
          }
        });
        if (!result?.ok) return directories;
        for (const item of result.value.items) {
          const directory = trimDirectorySeparator(toPosixPath(item.relativePath, hostIsWindows));
          if (directory) directories.push(directory);
        }
        if (result.value.items.length < SYMLINK_DIRECTORY_PAGE_SIZE) return directories;
      }
    },
  );

  /** Ignore rules belong to the repository that owns a path, so each one answers for its own. */
  const listGitIgnored = Effect.fn("WorkspaceSearchIndex.listGitIgnored")(function* (
    repository: string,
    entries: ReadonlyArray<ProjectEntry>,
  ) {
    const relativePaths = entries.map((entry) =>
      repository ? entry.path.slice(repository.length + 1) : entry.path,
    );
    const repositoryCwd = path.join(cwd, repository);
    const result = yield* vcsProcess
      .run({
        operation: "WorkspaceSearchIndex.listGitIgnored",
        command: "git",
        // fff applies ignore rules to tracked paths too, so the index is not consulted.
        args: ["-c", "core.fsmonitor=false", "check-ignore", "--no-index", "-z", "--stdin"],
        cwd: repositoryCwd,
        stdin: `${relativePaths.join("\0")}\0`,
        allowNonZeroExit: true,
        timeoutMs: 10_000,
        maxOutputBytes: 16 * 1024 * 1024,
      })
      .pipe(Effect.orElseSucceed(() => undefined));
    // Exit 1 means nothing matched.
    if (result?.exitCode === 1) return [];
    if (result?.exitCode !== 0 || result.stdoutTruncated) {
      // Outside git no rules apply (git exits before reading stdin, so the cause is lost).
      // Any other failure hides the repository's links rather than leaking ones it ignores.
      const insideRepository = yield* vcsProcess
        .run({
          operation: "WorkspaceSearchIndex.listGitIgnored",
          command: "git",
          args: ["rev-parse", "--git-dir"],
          cwd: repositoryCwd,
          timeoutMs: 10_000,
        })
        .pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
      return insideRepository ? entries.map((entry) => entry.path) : [];
    }
    return result.stdout
      .split("\0")
      .filter(Boolean)
      .map((relativePath) => (repository ? `${repository}/${relativePath}` : relativePath));
  });

  const scanSymlinkEntries = Effect.fn("WorkspaceSearchIndex.scanSymlinkEntries")(function* () {
    const indexComplete = !(yield* isScanning);
    const directories = yield* listIndexedDirectories();
    const scanned = yield* Effect.forEach(
      ["", ...directories],
      (directory) => scanDirectory(fileSystem, path, cwd, root, directory),
      { concurrency: SYMLINK_SCAN_CONCURRENCY },
    );
    const candidates = scanned.flatMap((directory) => directory.links);
    const linkPaths = new Set(scanned.flatMap((directory) => directory.linkPaths));
    if (candidates.length === 0) return { entries: candidates, linkPaths, indexComplete };

    const ignoreFiles = scanned
      .flatMap(({ directory, ignoreFile }) =>
        ignoreFile === undefined ? [] : [{ directory, file: parseIgnoreFile(ignoreFile) }],
      )
      .toSorted((left, right) => right.directory.length - left.directory.length);
    const decisions = new Map(
      candidates.map((entry) => [entry.path, decideByIgnoreFiles(entry, ignoreFiles)]),
    );
    const repositories = [
      "",
      ...scanned.flatMap(({ directory, isRepository }) =>
        isRepository && directory ? [directory] : [],
      ),
    ].toSorted((left, right) => right.length - left.length);
    const entriesByRepository = Map.groupBy(
      candidates.filter((entry) => decisions.get(entry.path) === undefined),
      (entry) =>
        repositories.find(
          (repository) => isWithin(entry.path, repository) && entry.path !== repository,
        ) ?? "",
    );
    const ignored = new Set(
      (yield* Effect.forEach(
        entriesByRepository,
        ([repository, entries]) => listGitIgnored(repository, entries),
        { concurrency: 4 },
      )).flat(),
    );
    return {
      entries: candidates.filter((entry) =>
        decisions.get(entry.path) === undefined
          ? !ignored.has(entry.path)
          : decisions.get(entry.path) === "included",
      ),
      linkPaths,
      indexComplete,
    };
  });

  // One scan runs at a time and outlives the reads that started it. Only the first read waits for
  // it in full: after that a change or expiry marks the result stale, and reads wait briefly for
  // the rescan before answering from the last finished one, so file churn cannot stall search.
  type SymlinkScan = Effect.Success<ReturnType<typeof scanSymlinkEntries>>;
  let lastSymlinkScan: SymlinkScan | undefined;
  let lastSymlinkScanExpiresAt: number | undefined;
  let pendingSymlinkScan: Deferred.Deferred<SymlinkScan> | undefined;
  let symlinkScanStale = false;
  let knownLinkPaths: ReadonlySet<string> = new Set();
  const invalidateSymlinkScan = () => {
    symlinkScanStale = true;
  };
  const isKnownLink = (absolutePath: string) =>
    [cwd, root].some((base) =>
      knownLinkPaths.has(toPosixPath(path.relative(base, absolutePath), hostIsWindows)),
    );
  const onWatchBatch = (events: ReadonlyArray<WatchEvent>) => {
    // fff reports a link replaced in place as `modified`, so edits to known links count too.
    const editsOnly = events.every(
      (event) =>
        event.kind === "modified" &&
        !/(^|[\\/])\.(git)?ignore$/.test(event.path) &&
        !isKnownLink(event.path),
    );
    if (!editsOnly) invalidateSymlinkScan();
  };
  // fff refuses subscriptions until its watcher is up, which can trail the initial scan, so
  // each read retries until one is in place. Subscribing waits on fff's picker lock, which its
  // watcher holds while it indexes a new folder, so it runs off the JS thread.
  let unwatch: WatchUnsubscribe | undefined;
  yield* Effect.addFinalizer(() => Effect.sync(() => unwatch?.()));
  const ensureWatching = Effect.fn("WorkspaceSearchIndex.ensureWatching")(function* () {
    if (unwatch) return true;
    const result = yield* Effect.promise(() =>
      finder.watchAsync(onWatchBatch).catch(() => undefined),
    );
    if (result?.ok) unwatch = result.value;
    return unwatch !== undefined;
  });
  const indexScope = yield* Effect.scope;
  const startSymlinkScan = Effect.fn("WorkspaceSearchIndex.startSymlinkScan")(function* () {
    symlinkScanStale = false;
    const done = yield* Deferred.make<SymlinkScan>();
    pendingSymlinkScan = done;
    yield* Effect.gen(function* () {
      // Subscribing before the scan starts means no change during it goes unseen.
      const watched = yield* ensureWatching();
      const result = yield* scanSymlinkEntries();
      lastSymlinkScan = result;
      knownLinkPaths = result.linkPaths;
      // Without a watcher, or before fff has seen every folder, the result is kept only briefly.
      lastSymlinkScanExpiresAt =
        watched && result.indexComplete
          ? undefined
          : (yield* Clock.currentTimeMillis) + UNWATCHED_SYMLINK_SCAN_TTL_MS;
      return result;
    }).pipe(
      Effect.onExit((exit) =>
        Effect.sync(() => {
          pendingSymlinkScan = undefined;
        }).pipe(Effect.andThen(Deferred.done(done, exit))),
      ),
      Effect.forkIn(indexScope),
    );
    return done;
  });
  const listSymlinkEntries = Effect.fn("WorkspaceSearchIndex.listSymlinkEntries")(function* () {
    if (
      lastSymlinkScanExpiresAt !== undefined &&
      (yield* Clock.currentTimeMillis) >= lastSymlinkScanExpiresAt
    ) {
      symlinkScanStale = true;
    }
    const pending =
      pendingSymlinkScan ??
      (lastSymlinkScan === undefined || symlinkScanStale ? yield* startSymlinkScan() : undefined);
    let result = lastSymlinkScan;
    if (pending && result === undefined) {
      result = yield* Deferred.await(pending);
    } else if (pending) {
      const fresh = yield* Deferred.await(pending).pipe(Effect.timeoutOption(SYMLINK_RESCAN_WAIT));
      if (Option.isSome(fresh)) result = fresh.value;
    }
    if (result === undefined)
      return yield* Effect.die("The symlink scan finished without a result.");
    return {
      // Git's ignore rules hide a link the same way searchVisible hides the files it indexes.
      entries: result.entries.filter(
        (entry) => !isIgnoredPath(ignoredPaths, entry.path, hostIsWindows),
      ),
      linkPaths: result.linkPaths,
    };
  });

  // Grows the first page until hidden entries can no longer crowd visible ones out of it.
  const searchVisible = Effect.fn("WorkspaceSearchIndex.searchVisible")(function* <I, Metadata>(
    query: string,
    pageSize: number,
    operation: "directorySearch" | "fileSearch" | "mixedSearch",
    execute: (pageSize: number) => Promise<Result<SearchPage<I> & Metadata>>,
    pathOf: (item: I) => string,
  ): Effect.fn.Return<SearchPage<I> & Metadata, WorkspaceSearchIndexSearchFailed> {
    let size = pageSize;
    while (true) {
      const fetchSize = size;
      const result = yield* runSearch(query, fetchSize, operation, () => execute(fetchSize));
      if (ignoredPaths.size === 0) return result;
      const items = result.items.filter(
        (item) => !isIgnoredPath(ignoredPaths, pathOf(item), hostIsWindows),
      );
      if (
        items.length >= pageSize ||
        result.items.length >= result.totalMatched ||
        fetchSize >= WORKSPACE_INDEX_PAGE_SIZE
      ) {
        return {
          ...result,
          items,
          totalMatched: result.totalMatched - (result.items.length - items.length),
        };
      }
      size = Math.min(WORKSPACE_INDEX_PAGE_SIZE, fetchSize * 4);
    }
  });

  const refresh: WorkspaceSearchIndex["Service"]["refresh"] = Effect.fn(
    "WorkspaceSearchIndex.refresh",
  )(function* () {
    // scanFiles waits on fff's picker lock, which its watcher can hold for seconds.
    const result = yield* Effect.tryPromise({
      try: () => finder.scanFilesAsync(),
      catch: (cause) =>
        new WorkspaceSearchIndexRefreshFailed({
          cwd,
          reason: "FileFinder.scanFilesAsync rejected unexpectedly.",
          cause,
        }),
    });
    if (!result.ok) {
      return yield* new WorkspaceSearchIndexRefreshFailed({
        cwd,
        reason: result.error,
      });
    }
    // A rescan that outlasts the wait keeps running, and the finder answers
    // from its previous index until it finishes, so the index stays usable.
    yield* waitForIndexReady(
      cwd,
      finder,
      ({ reason, cause }) =>
        new WorkspaceSearchIndexRefreshFailed({
          cwd,
          reason,
          cause,
        }),
    ).pipe(Effect.catchTags({ WorkspaceSearchIndexScanTimedOut: () => Effect.void }));
    ignoredPaths = yield* loadIgnoredPaths();
    invalidateSymlinkScan();
  });

  const list: WorkspaceSearchIndex["Service"]["list"] = Effect.fn("WorkspaceSearchIndex.list")(
    function* () {
      const incompleteBeforeQuery = yield* hasIncompleteInitialScan();
      const result = yield* searchVisible(
        "",
        WORKSPACE_INDEX_PAGE_SIZE,
        "mixedSearch",
        (pageSize) => finder.mixedSearchAsync("", { pageSize }),
        mixedItemPath,
      );
      const mapped = mapMixedSearchResult(result, WORKSPACE_INDEX_MAX_ENTRIES, hostIsWindows);
      const symlinks = yield* listSymlinkEntries();
      // fff's watcher can index a link the scan rejected; only accepted links are listed.
      const indexed = mapped.entries.filter((entry) => !symlinks.linkPaths.has(entry.path));
      const sortedEntries = withDirectoryAncestors([...indexed, ...symlinks.entries]).toSorted(
        (left, right) => left.path.localeCompare(right.path),
      );
      const entries = sortedEntries.slice(0, WORKSPACE_INDEX_MAX_ENTRIES);
      return {
        entries,
        truncated:
          incompleteBeforeQuery || mapped.truncated || entries.length < sortedEntries.length,
      };
    },
  );

  const searchNames = Effect.fn("WorkspaceSearchIndex.searchNames")(function* (
    query: string,
    limit: number,
    kind: ProjectEntryKind | undefined,
    imageOnly: boolean | undefined,
  ) {
    const { entries: allSymlinks, linkPaths } = yield* listSymlinkEntries();
    const symlinks = allSymlinks.filter((entry) =>
      imageOnly
        ? entry.kind === "file" && isProjectFaviconPath(entry.path)
        : kind === undefined || entry.kind === kind,
    );
    // Index results that are filtered-out links get dropped in the merge, so fetch past them.
    const indexLimit = limit + linkPaths.size - symlinks.length;
    const pageSize = Math.max(1, indexLimit + 1);
    const merge = (indexed: ProjectSearchEntriesResult) =>
      mergeSymlinkMatches(indexed, linkPaths, symlinks, query, limit);
    if (kind === "file" || imageOnly) {
      const searchFiles = (fileQuery: string, size: number) =>
        searchVisible(
          query,
          size,
          "fileSearch",
          (fetchSize) => finder.fileSearchAsync(fileQuery, { pageSize: fetchSize }),
          (item: FileItem) => item.relativePath,
        );
      // Adding a constraint changes fff's lone-path parse; offset pages can skip tied matches.
      if (imageOnly && isLoneFuzzyPath(query)) {
        const result = yield* searchFiles(query, WORKSPACE_INDEX_PAGE_SIZE);
        return merge(mapFileSearchResult(result, indexLimit, hostIsWindows, true));
      }
      let result = yield* searchFiles(
        imageOnly ? `${query} ${IMAGE_SEARCH_CONSTRAINT}` : query,
        pageSize,
      );
      if (
        imageOnly &&
        query.trim() &&
        result.totalFiles > FFF_FILENAME_FALLBACK_MAX_MATCHES &&
        result.totalMatched > 0
      ) {
        const unfiltered = yield* runSearch(query, 1, "fileSearch", () =>
          finder.fileSearchAsync(query, { pageSize: 1 }),
        );
        if (unfiltered.totalMatched > FFF_FILENAME_FALLBACK_MAX_MATCHES) {
          result = yield* searchFiles(query, WORKSPACE_INDEX_PAGE_SIZE);
        }
      }
      return merge(mapFileSearchResult(result, indexLimit, hostIsWindows, imageOnly));
    }
    if (kind === "directory") {
      const result = yield* searchVisible(
        query,
        pageSize,
        "directorySearch",
        (size) => finder.directorySearchAsync(query, { pageSize: size }),
        (item) => item.relativePath,
      );
      return merge(mapDirectorySearchResult(result, indexLimit, hostIsWindows));
    }
    const result = yield* searchVisible(
      query,
      pageSize,
      "mixedSearch",
      (size) => finder.mixedSearchAsync(query, { pageSize: size }),
      mixedItemPath,
    );
    return merge(mapMixedSearchResult(result, indexLimit, hostIsWindows));
  });

  const search: WorkspaceSearchIndex["Service"]["search"] = Effect.fn(
    "WorkspaceSearchIndex.search",
  )(function* (rawQuery, limit, kind, imageOnly) {
    // fff parses any word containing "[" or "{" as a glob and has no escape for them; fuzzy
    // matching is subsequence-based, so dropping them still matches "[id]" and "a{b}" paths.
    // "{" is dropped only when the query finds nothing as a glob, so "*.{ts,tsx}" keeps working.
    const query = rawQuery.replaceAll("[", "");
    const incompleteBeforeQuery = yield* hasIncompleteInitialScan();
    let mapped = yield* searchNames(query, limit, kind, imageOnly);
    if (mapped.entries.length === 0 && query.includes("{")) {
      mapped = yield* searchNames(query.replaceAll("{", ""), limit, kind, imageOnly);
    }
    return { ...mapped, truncated: incompleteBeforeQuery || mapped.truncated };
  });

  const searchContents: WorkspaceSearchIndex["Service"]["searchContents"] = Effect.fn(
    "WorkspaceSearchIndex.searchContents",
  )(function* (input) {
    if (!(yield* isContentIndexReady())) {
      const gitResult = yield* searchContentsWithGit(input);
      if (Option.isSome(gitResult)) return gitResult.value;
      yield* waitForIndexReady(
        cwd,
        finder,
        ({ reason, cause }) =>
          new WorkspaceSearchIndexSearchFailed({
            cwd,
            queryLength: input.query.length,
            pageSize: input.limit,
            reason,
            cause,
          }),
      );
      contentIndexPending = false;
    }
    // fff reads glob and path syntax out of a query even in regex mode, so only a bare word qualifies.
    const wholeWordPrefilter = input.wholeWord && !input.useRegex && ASCII_WORD.test(input.query);
    let { searchQuery, regexMode } = wholeWordPrefilter
      ? { searchQuery: buildWholeWordPattern(input.query, input.caseSensitive), regexMode: true }
      : buildContentSearchQuery(input);
    const deadline = performance.now() + CONTENT_SEARCH_TIME_BUDGET_MS;
    // Grep cursors advance per file; whole-word filtering needs enough raw candidates before advancing.
    const rawPageSize = input.wholeWord
      ? Math.max(input.limit, CONTENT_SEARCH_MAX_MATCHES_PER_FILE)
      : input.limit;
    const matches: Array<ProjectSearchContentsResult["matches"][number]> = [];
    let nextCursor: GrepCursor | null = null;
    let regexFallbackError: string | undefined;
    let retryLiterally = false;

    do {
      const remainingTimeBudgetMs = Math.max(1, Math.ceil(deadline - performance.now()));
      const result = yield* runSearch(input.query, input.limit, "grep", () =>
        finder.grepAsync(searchQuery, {
          mode: regexMode ? "regex" : "plain",
          smartCase: !input.caseSensitive && !regexMode,
          maxMatchesPerFile: Math.min(CONTENT_SEARCH_MAX_MATCHES_PER_FILE, rawPageSize),
          pageSize: rawPageSize,
          cursor: nextCursor,
          timeBudgetMs: remainingTimeBudgetMs,
        }),
      );
      // fff searches an invalid pattern as a literal, which would keep the `(?i)` prefix.
      retryLiterally = regexMode && !input.caseSensitive && result.regexFallbackError !== undefined;
      if (retryLiterally) {
        regexFallbackError = result.regexFallbackError;
        ({ searchQuery, regexMode } = buildContentSearchQuery({ ...input, useRegex: false }));
        continue;
      }

      const visibleItems = result.items.filter(
        (match) => !isIgnoredPath(ignoredPaths, match.relativePath, hostIsWindows),
      );
      // fff truncates lineContent at 512 UTF-8 bytes, which can drop multi-byte suffixes or the
      // right-neighbor character past 512 UTF-16 code units; re-verify only boundary lines.
      const boundaryLinesByPath = new Map<string, Set<number>>();
      for (const match of visibleItems) {
        const nearTruncation =
          Buffer.byteLength(match.lineContent, "utf8") >= CONTENT_LINE_MAX_LENGTH - 4 ||
          match.lineContent.length >= CONTENT_LINE_MAX_LENGTH ||
          (input.wholeWord && match.matchRanges.length === 0);
        if (!nearTruncation) continue;
        const posixPath = toPosixPath(match.relativePath, hostIsWindows);
        let lines = boundaryLinesByPath.get(posixPath);
        if (lines === undefined) {
          lines = new Set<number>();
          boundaryLinesByPath.set(posixPath, lines);
        }
        lines.add(match.lineNumber);
      }
      const boundaryResultsByPath = new Map<string, BoundedLinePrefixesResult>();
      if (boundaryLinesByPath.size > 0) {
        const scratch = Buffer.allocUnsafe(WARMUP_SEARCH_READ_CHUNK_BYTES);
        for (const [posixPath, lineNumbers] of boundaryLinesByPath) {
          boundaryResultsByPath.set(
            posixPath,
            yield* readBoundedLinePrefixes(cwd, posixPath, lineNumbers, path, fsOps, scratch),
          );
        }
      }
      const literalForBoundary =
        !input.useRegex && input.query.length > 0
          ? buildLiteralRegExp(input.query, input.caseSensitive)
          : undefined;
      const literalTestForBoundary =
        !input.useRegex && input.query.length > 0
          ? buildLiteralTestRegExp(input.query, input.caseSensitive)
          : undefined;
      const hasWhitespaceQuery = /\s/.test(input.query);

      for (const match of visibleItems) {
        const posixPath = toPosixPath(match.relativePath, hostIsWindows);
        const needsBoundaryVerify =
          boundaryLinesByPath.get(posixPath)?.has(match.lineNumber) === true;
        const boundaryResult = needsBoundaryVerify
          ? boundaryResultsByPath.get(posixPath)
          : undefined;
        const prefix = boundaryResult?.lines.get(match.lineNumber);
        // Readable file whose matched line disappeared (e.g. truncated to 0 bytes or shortened): drop stale match.
        if (needsBoundaryVerify && boundaryResult?.readable === true && prefix === undefined) {
          continue;
        }
        const sourceLine = prefix?.text ?? match.lineContent;
        const lineContent = truncateLineContent(sourceLine);
        let matchRanges: Array<{ readonly start: number; readonly end: number }>;

        if (prefix !== undefined) {
          const matchesOriginalPrefix = prefix.text.startsWith(match.lineContent);
          const projectOriginalRanges = () =>
            matchesOriginalPrefix && match.matchRanges.length > 0
              ? mapContentMatchRanges(prefix.text, match.matchRanges).filter(
                  (range) =>
                    range.start < range.end &&
                    range.end <= match.lineContent.length &&
                    range.end <= lineContent.length &&
                    (!input.wholeWord || isWholeWordRange(prefix.text, range)),
                )
              : [];

          if (literalForBoundary !== undefined && literalTestForBoundary !== undefined) {
            const literalRanges = computeLiteralLineRanges(
              prefix.text,
              lineContent,
              literalForBoundary,
              input.wholeWord,
            );
            if (!prefix.overflowed) {
              if (literalTestForBoundary.test(prefix.text)) {
                matchRanges = literalRanges;
              } else if (hasWhitespaceQuery) {
                const projected = projectOriginalRanges();
                if (projected.length === 0) continue;
                matchRanges = projected;
              } else {
                continue;
              }
            } else {
              matchRanges =
                literalRanges.length > 0 || !hasWhitespaceQuery
                  ? literalRanges
                  : projectOriginalRanges();
            }
          } else {
            matchRanges = projectOriginalRanges();
          }
        } else {
          // When a boundary line cannot be re-read, never treat the truncation end as a known word boundary.
          const boundaryIndeterminate = needsBoundaryVerify && boundaryResult?.readable !== true;
          matchRanges = (
            wholeWordPrefilter
              ? findWordRanges(sourceLine, input.query, input.caseSensitive)
              : mapContentMatchRanges(sourceLine, match.matchRanges)
          ).filter(
            (range) =>
              range.end <= lineContent.length &&
              (!input.wholeWord ||
                ((!boundaryIndeterminate || range.end < sourceLine.length) &&
                  isWholeWordRange(sourceLine, range))),
          );
        }
        // fff reports hits past its 512-char lineContent cap with no ranges, so whole words can't be verified there.
        if (input.wholeWord && matchRanges.length === 0) continue;
        matches.push({
          path: posixPath,
          lineNumber: match.lineNumber,
          lineContent,
          matchRanges,
        });
      }
      nextCursor = result.nextCursor;
      regexFallbackError ??= result.regexFallbackError;
    } while (
      retryLiterally ||
      (matches.length < input.limit && nextCursor !== null && performance.now() < deadline)
    );

    return {
      matches: matches.slice(0, input.limit),
      truncated: matches.length > input.limit || nextCursor !== null,
      ...(regexFallbackError !== undefined ? { regexFallbackError } : {}),
    };
  });

  return WorkspaceSearchIndex.of({ list, refresh, search, searchContents });
});

export const WORKSPACE_SEARCH_INDEX_VARIANTS = ["paths", "content"] as const;
export type WorkspaceSearchIndexVariant = (typeof WORKSPACE_SEARCH_INDEX_VARIANTS)[number];

export const workspaceSearchIndexKey = (cwd: string, variant: WorkspaceSearchIndexVariant) =>
  `${variant}\n${cwd}`;

function parseWorkspaceSearchIndexKey(key: string): {
  readonly cwd: string;
  readonly variant: WorkspaceSearchIndexVariant;
} {
  const separatorIndex = key.indexOf("\n");
  return {
    variant: key.slice(0, separatorIndex) as WorkspaceSearchIndexVariant,
    cwd: key.slice(separatorIndex + 1),
  };
}

/** @public */
export const layer = (key: string) => {
  const { cwd, variant } = parseWorkspaceSearchIndexKey(key);
  return Layer.effect(WorkspaceSearchIndex, make(cwd, variant));
};

export class WorkspaceSearchIndexMap extends LayerMap.Service<WorkspaceSearchIndexMap>()(
  "t3/workspace/WorkspaceSearchIndexMap",
  {
    lookup: layer,
    idleTimeToLive: WORKSPACE_INDEX_IDLE_TTL,
  },
) {}
