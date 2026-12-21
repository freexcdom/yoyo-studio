// @effect-diagnostics nodeBuiltinImport:off - tests stub lstatSync and create Windows directory junctions.
import * as NodeFS from "node:fs";

import {
  FileFinder,
  type FileItem,
  type GrepCursor,
  type GrepOptions,
  type GrepResult,
  type WatchEvent,
} from "@ff-labs/fff-node";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { PROJECT_FAVICON_EXTENSIONS, isProjectFaviconPath } from "@t3tools/shared/projectFavicon";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspaceSearchIndex from "./WorkspaceSearchIndex.ts";

const testLayer = VcsProcess.layer.pipe(Layer.provideMerge(NodeServices.layer));

afterEach(() => {
  vi.restoreAllMocks();
});

function fileItem(relativePath: string): FileItem {
  return {
    relativePath,
    fileName: relativePath.slice(relativePath.lastIndexOf("/") + 1),
    size: 1,
    modified: 0,
    accessFrecencyScore: 0,
    modificationFrecencyScore: 0,
    totalFrecencyScore: 0,
    gitStatus: "clean",
  };
}

it.live("image searches match the image subset of a file search without fetching every file", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const vcsProcess = yield* VcsProcess.VcsProcess;
    const writeFiles = Effect.fn(function* (root: string, relativePaths: ReadonlyArray<string>) {
      for (const relativePath of relativePaths) {
        yield* fileSystem.makeDirectory(path.dirname(path.join(root, relativePath)), {
          recursive: true,
        });
        yield* fileSystem.writeFileString(path.join(root, relativePath), "");
        yield* fileSystem.utimes(path.join(root, relativePath), 0, 0);
      }
    });

    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-image-search-" });
    yield* vcsProcess.run({ operation: "test.gitInit", command: "git", args: ["init"], cwd });
    yield* fileSystem.writeFileString(path.join(cwd, ".git/info/exclude"), "hidden/\n");
    yield* writeFiles(cwd, [
      ...Array.from({ length: 220 }, (_, index) => `assets/source-${index}.ts`),
      ...PROJECT_FAVICON_EXTENSIONS.flatMap((extension) => [
        `assets/logo${extension}`,
        `other/logo${extension.toUpperCase()}`,
      ]),
      "assets/logo.ts",
      "assets/logotype.png",
      "assetss/logotype.png",
      "assets/images/logo.PNG",
      "assets/foo{bar}.png",
      "assets/[id].png",
      "hidden/logo.png",
    ]);

    const fileSearch = vi.spyOn(FileFinder.prototype, "fileSearchAsync");
    const searchIndex = yield* WorkspaceSearchIndex.make(cwd);
    yield* searchIndex.search("", 200, undefined, true);
    const nativeResult = yield* Effect.promise(
      (): ReturnType<FileFinder["fileSearchAsync"]> => fileSearch.mock.results[0]?.value,
    );
    if (!nativeResult.ok) return yield* Effect.die(nativeResult.error);
    expect(nativeResult.value.items.length).toBeLessThanOrEqual(201);

    // The image glob must not change fff's parse of fuzzy paths, globs, negations or locations.
    for (const query of [
      "",
      "logo",
      "lgo",
      "*.png",
      "!*.png",
      "assets/**",
      "!assets/",
      "assets*/",
      "/assets",
      "assets/",
      "logo:12",
      "/assets/logotype.png",
      "assets/images/",
      "logo *.svg !other",
      "foo{bar}.png",
      "[id].png",
      "*.{png,svg}",
      "hidden/",
    ]) {
      const ordinary = yield* searchIndex.search(query, 1000, "file");
      const expected = ordinary.entries.filter((entry) => isProjectFaviconPath(entry.path));
      for (const limit of [1, 200]) {
        const images = yield* searchIndex.search(query, limit, "directory", true);
        expect(images, `query=${query} limit=${limit}`).toEqual({
          entries: expected.slice(0, limit),
          truncated: expected.length > limit,
        });
      }
    }

    // Past 15,000 matches fff drops its filename fallback, which the image glob would otherwise
    // reorder: "x/logo/logo.png" must keep its place relative to "a/xxlogo.png".
    const largeCwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-image-rank-" });
    yield* writeFiles(largeCwd, [
      ...Array.from({ length: 14_998 }, (_, index) => `b/logo-${index}.png`),
      "x/logo/source.ts",
      "a/xxlogo.png",
      "x/logo/logo.png",
    ]);
    const largeIndex = yield* WorkspaceSearchIndex.make(largeCwd);
    const pairPaths = ["a/xxlogo.png", "x/logo/logo.png"];
    const ordinary = yield* largeIndex.search("logo", 20_000, "file");
    const images = yield* largeIndex.search("logo", 20_000, "file", true);
    expect(images.entries).toHaveLength(15_000);
    expect(images.entries.filter((entry) => pairPaths.includes(entry.path))).toEqual(
      ordinary.entries.filter((entry) => pairPaths.includes(entry.path)),
    );
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.effect("fetches past a first page of Git-ignored results", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-search-ignored-" });
      const vcsProcess = yield* VcsProcess.VcsProcess;
      yield* vcsProcess.run({ operation: "test.gitInit", command: "git", args: ["init"], cwd });
      yield* fs.writeFileString(path.join(cwd, ".git", "info", "exclude"), "hidden/\n");
      yield* fs.makeDirectory(path.join(cwd, "hidden"));
      yield* fs.writeFileString(path.join(cwd, "hidden", "a.ts"), "");

      const items = [
        fileItem("hidden/a.ts"),
        fileItem("hidden/b.ts"),
        fileItem("hidden/c.ts"),
        fileItem("src/a.ts"),
      ];
      const fileSearch = vi.fn(async (_query: string, options?: { pageSize?: number }) => ({
        ok: true as const,
        value: {
          items: items.slice(0, options?.pageSize),
          scores: [],
          totalMatched: items.length,
          totalFiles: items.length,
        },
      }));
      const finder = {
        destroy: vi.fn(),
        waitForIndexReady: vi.fn(async () => ({ ok: true as const, value: true })),
        getScanProgressAsync: async () => ({
          ok: true as const,
          value: { isScanning: false },
        }),
        watchAsync: async () => ({ ok: true as const, value: () => undefined }),
        fileSearchAsync: fileSearch,
      } as unknown as FileFinder;
      vi.spyOn(FileFinder, "create").mockReturnValueOnce({ ok: true, value: finder });

      const searchIndex = yield* WorkspaceSearchIndex.make(cwd);
      const result = yield* searchIndex.search("a", 1, "file", false);

      expect(result).toEqual({ entries: [{ kind: "file", path: "src/a.ts" }], truncated: false });
    }),
  ).pipe(Effect.provide(testLayer)),
);

// A backslash is a file name character on Linux and macOS, so only Windows may treat it as a separator.
it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "keeps a backslash in a POSIX folder name as part of the search result path",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const items = [fileItem("dir\\one/report.txt")];
        const finder = {
          destroy: vi.fn(),
          waitForIndexReady: vi.fn(async () => ({ ok: true as const, value: true })),
          getScanProgressAsync: async () => ({
            ok: true as const,
            value: { isScanning: false },
          }),
          watchAsync: async () => ({ ok: true as const, value: () => undefined }),
          fileSearchAsync: vi.fn(async () => ({
            ok: true as const,
            value: { items, scores: [], totalMatched: 1, totalFiles: 1 },
          })),
        } as unknown as FileFinder;
        vi.spyOn(FileFinder, "create").mockReturnValueOnce({ ok: true, value: finder });

        const searchIndex = yield* WorkspaceSearchIndex.make("/workspace/project");
        const result = yield* searchIndex.search("report", 50, "file");

        expect(result.entries).toEqual([{ kind: "file", path: "dir\\one/report.txt" }]);
      }),
    ).pipe(Effect.provide(testLayer)),
);

it.effect("continues whole-word searches after a filtered grep page", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const nextCursor = {
        __brand: "GrepCursor",
        _offset: 1,
      } as GrepCursor;
      const grepResult = (
        lineContent: string,
        matchRanges: Array<[number, number]>,
        cursor: GrepCursor | null,
      ): GrepResult => ({
        items: [
          {
            relativePath: "src/words.ts",
            fileName: "words.ts",
            gitStatus: "unmodified",
            size: lineContent.length,
            modified: 0,
            isBinary: false,
            totalFrecencyScore: 0,
            accessFrecencyScore: 0,
            modificationFrecencyScore: 0,
            lineNumber: 1,
            col: 0,
            byteOffset: 0,
            lineContent,
            matchRanges,
          },
        ],
        totalMatched: 1,
        totalFilesSearched: 1,
        totalFiles: 1,
        filteredFileCount: 1,
        nextCursor: cursor,
      });
      const grep = vi.fn(async (_query: string, options?: GrepOptions) =>
        options?.cursor
          ? { ok: true as const, value: grepResult("needle", [[0, 6]], null) }
          : {
              ok: true as const,
              value: grepResult("needleSuffix", [[0, 6]], nextCursor),
            },
      );
      const finder = {
        destroy: vi.fn(),
        waitForIndexReady: vi.fn(async () => ({ ok: true as const, value: true })),
        getScanProgressAsync: async () => ({
          ok: true as const,
          value: { isScanning: false },
        }),
        watchAsync: async () => ({ ok: true as const, value: () => undefined }),
        grepAsync: grep,
      } as unknown as FileFinder;
      vi.spyOn(FileFinder, "create").mockReturnValueOnce({ ok: true, value: finder });

      const searchIndex = yield* WorkspaceSearchIndex.make("/workspace/project", "content");
      const result = yield* searchIndex.searchContents({
        query: "needle",
        limit: 1,
        caseSensitive: true,
        wholeWord: true,
        useRegex: false,
      });

      expect(result).toEqual({
        matches: [
          {
            path: "src/words.ts",
            lineNumber: 1,
            lineContent: "needle",
            matchRanges: [{ start: 0, end: 6 }],
          },
        ],
        truncated: false,
      });
      expect(grep).toHaveBeenCalledTimes(2);
      expect(grep.mock.calls[0]?.[0]).toBe(String.raw`(?-u)\bneedle\b`);
      expect(grep.mock.calls[0]?.[1]?.mode).toBe("regex");
      expect(grep.mock.calls[1]?.[1]?.cursor).toBe(nextCursor);
    }),
  ).pipe(Effect.provide(testLayer)),
);

it.live(
  "answers literal content searches with bounded fd reads while a slow content index builds",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const vcsProcess = yield* VcsProcess.VcsProcess;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-content-warmup-" });
      yield* vcsProcess.run({ operation: "test.gitInit", command: "git", args: ["init"], cwd });
      yield* fileSystem.writeFileString(path.join(cwd, ".gitignore"), "ignored.txt\ndata/\n");
      yield* fileSystem.makeDirectory(path.join(cwd, "src"));
      yield* fileSystem.writeFileString(
        path.join(cwd, "src/a.ts"),
        "const Needle = 1;\r\nneedles(a.b);\nnone\n",
      );
      yield* fileSystem.writeFileString(path.join(cwd, "ignored.txt"), "needle\n");
      // fff leaves out what `.ignore` excludes, so warmup reads must leave it out too.
      yield* fileSystem.writeFileString(path.join(cwd, ".ignore"), "out/\n!data/\n");
      yield* fileSystem.makeDirectory(path.join(cwd, "out/deep"), { recursive: true });
      yield* fileSystem.writeFileString(path.join(cwd, "out/deep/g.txt"), "needle\n");
      // Warmup reads enforce fff's 10 MiB cap on the opened fd: untracked, under a folder `.ignore`
      // re-includes, or tracked with a small blob behind a clean filter.
      const oversized = Buffer.alloc(10 * 1024 * 1024 + 64, " ");
      oversized.write("needle kiwi\n");
      const git = (...args: ReadonlyArray<string>) =>
        vcsProcess.run({ operation: "test.git", command: "git", args, cwd });
      yield* fileSystem.writeFile(path.join(cwd, "oversized.txt"), oversized);
      yield* fileSystem.makeDirectory(path.join(cwd, "data"));
      yield* fileSystem.writeFile(path.join(cwd, "data/large.txt"), oversized);
      yield* fileSystem.writeFileString(path.join(cwd, "data/small.txt"), "kiwi\n");
      yield* git("config", "filter.pointer.clean", "git hash-object --stdin");
      yield* fileSystem.writeFileString(
        path.join(cwd, ".git/info/attributes"),
        "*.bin filter=pointer\n",
      );
      yield* fileSystem.writeFile(path.join(cwd, "filtered.bin"), oversized);
      yield* git("add", "filtered.bin");

      let isWarmupComplete = false;
      const grep = vi.fn(async () => ({
        ok: true as const,
        value: {
          items: [],
          totalMatched: 0,
          totalFilesSearched: 0,
          totalFiles: 0,
          filteredFileCount: 0,
          nextCursor: null,
        } satisfies GrepResult,
      }));
      const finder = {
        destroy: vi.fn(),
        waitForIndexReady: vi.fn(async () => ({ ok: true as const, value: false })),
        getScanProgressAsync: async () => ({
          ok: true as const,
          value: { isScanning: false, isWarmupComplete },
        }),
        watchAsync: async () => ({ ok: true as const, value: () => undefined }),
        grepAsync: grep,
      } as unknown as FileFinder;
      const readyFinder = {
        ...finder,
        waitForIndexReady: vi.fn(async () => ({ ok: true as const, value: true })),
      } as unknown as FileFinder;
      vi.spyOn(FileFinder, "create")
        .mockReturnValueOnce({ ok: true, value: finder })
        .mockReturnValueOnce({ ok: true, value: readyFinder });

      const searchIndex = yield* WorkspaceSearchIndex.make(cwd, "content");
      const search = (input: Partial<Parameters<typeof searchIndex.searchContents>[0]>) =>
        searchIndex.searchContents({
          query: "needle",
          limit: 10,
          caseSensitive: false,
          wholeWord: false,
          useRegex: false,
          ...input,
        });

      expect(yield* search({})).toEqual({
        matches: [
          {
            path: "src/a.ts",
            lineNumber: 1,
            lineContent: "const Needle = 1;",
            matchRanges: [{ start: 6, end: 12 }],
          },
          {
            path: "src/a.ts",
            lineNumber: 2,
            lineContent: "needles(a.b);",
            matchRanges: [{ start: 0, end: 6 }],
          },
        ],
        truncated: false,
      });
      expect((yield* search({ caseSensitive: true, wholeWord: true })).matches).toEqual([]);
      expect((yield* search({ query: "kiwi" })).matches.map((match) => match.path)).toEqual([
        "data/small.txt",
      ]);
      expect((yield* search({ query: "a.b" })).matches.map((match) => match.matchRanges)).toEqual([
        [{ start: 8, end: 11 }],
      ]);
      expect(yield* search({ limit: 1 })).toMatchObject({ truncated: true });
      expect(grep).not.toHaveBeenCalled();

      // Even 100 oversized files with 200-char names are skipped cleanly at fd fstat with zero
      // command-line length pressure, while small files still match during warmup.
      yield* fileSystem.makeDirectory(path.join(cwd, "many"));
      for (let index = 0; index < 100; index += 1) {
        yield* fileSystem.link(
          path.join(cwd, "oversized.txt"),
          path.join(cwd, `many/${String(index).padEnd(200, "x")}.txt`),
        );
      }
      expect((yield* search({})).matches.map((match) => match.path)).toEqual([
        "src/a.ts",
        "src/a.ts",
      ]);
      expect(grep).not.toHaveBeenCalled();
      yield* fileSystem.remove(path.join(cwd, "many"), { recursive: true });

      // Regex searches during warmup fall back to fff (linear-time engine, zero unbounded reads).
      const regexFallbackIndex = yield* WorkspaceSearchIndex.make(cwd, "content");
      yield* regexFallbackIndex.searchContents({
        query: "ne+dles?",
        limit: 10,
        caseSensitive: false,
        wholeWord: true,
        useRegex: true,
      });
      expect(grep).toHaveBeenCalledTimes(1);

      isWarmupComplete = true;
      yield* search({});
      expect(grep).toHaveBeenCalledTimes(2);
      expect(finder.destroy).not.toHaveBeenCalled();
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live(
  "excludes EBUSY lstat files, nested .gitignore paths, and Windows junctions while preserving newline filenames during warmup",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const vcsProcess = yield* VcsProcess.VcsProcess;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-content-edge-" });
      yield* vcsProcess.run({ operation: "test.gitInit", command: "git", args: ["init"], cwd });
      yield* fileSystem.writeFileString(path.join(cwd, ".gitignore"), "data/\n");
      yield* fileSystem.writeFileString(path.join(cwd, ".ignore"), "!data/\n");
      yield* fileSystem.makeDirectory(path.join(cwd, "data/private"), { recursive: true });
      yield* fileSystem.writeFileString(path.join(cwd, "data/.gitignore"), "private/\n");
      yield* fileSystem.writeFileString(path.join(cwd, "data/public.txt"), "kiwi\n");
      yield* fileSystem.writeFileString(path.join(cwd, "data/private/extra.txt"), "kiwi\n");
      yield* fileSystem.writeFileString(path.join(cwd, "ok.txt"), "alpha\n");

      const oversized = Buffer.alloc(10 * 1024 * 1024 + 1, " ");
      oversized.write("kiwi\n");
      const busyPath = path.join(cwd, "busy.txt");
      yield* fileSystem.writeFile(busyPath, oversized);

      const isWindows = yield* HostProcess.isWindows;
      if (isWindows) {
        const external = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-content-junc-" });
        yield* fileSystem.writeFileString(path.join(external, "outside.txt"), "kiwi\n");
        yield* Effect.sync(() =>
          NodeFS.symlinkSync(external, path.join(cwd, "linked"), "junction"),
        );
      } else {
        yield* fileSystem.writeFileString(path.join(cwd, "a\nb.txt"), "needle here\n");
      }

      const warmupFinder = {
        destroy: vi.fn(),
        waitForIndexReady: vi.fn(async () => ({ ok: true as const, value: false })),
        getScanProgressAsync: async () => ({
          ok: true as const,
          value: { isScanning: false, isWarmupComplete: false },
        }),
        watchAsync: async () => ({ ok: true as const, value: () => undefined }),
        grepAsync: vi.fn(),
      } as unknown as FileFinder;
      vi.spyOn(FileFinder, "create").mockReturnValueOnce({ ok: true, value: warmupFinder });

      const lstatSync = ((target, options) => {
        if (String(target) === busyPath) {
          throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
        }
        if (String(target) === path.join(cwd, "ok.txt")) {
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        }
        return NodeFS.lstatSync(target, options as never);
      }) as typeof NodeFS.lstatSync;
      const searchIndex = yield* WorkspaceSearchIndex.make(cwd, "content", { lstatSync });
      const kiwi = yield* searchIndex.searchContents({
        query: "kiwi",
        limit: 10,
        caseSensitive: false,
        wholeWord: false,
        useRegex: false,
      });
      expect(kiwi.matches.map((match) => match.path)).toEqual(["data/public.txt"]);

      const alpha = yield* searchIndex.searchContents({
        query: "alpha",
        limit: 10,
        caseSensitive: false,
        wholeWord: false,
        useRegex: false,
      });
      expect(alpha.matches.map((match) => match.path)).toEqual(["ok.txt"]);

      if (!isWindows) {
        expect(
          yield* searchIndex.searchContents({
            query: "needle",
            limit: 10,
            caseSensitive: false,
            wholeWord: false,
            useRegex: false,
          }),
        ).toEqual({
          matches: [
            {
              path: "a\nb.txt",
              lineNumber: 1,
              lineContent: "needle here",
              matchRanges: [{ start: 0, end: 6 }],
            },
          ],
          truncated: false,
        });
      }
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live(
  "enforces the 10 MiB fd cap when files grow, reappear, or appear after git ls-files and shares one scan across concurrent searches",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const vcsProcess = yield* VcsProcess.VcsProcess;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-content-fd-cap-" });
      const git = (...args: ReadonlyArray<string>) =>
        vcsProcess.run({ operation: "test.git", command: "git", args, cwd });
      yield* git("init");
      yield* fileSystem.writeFileString(path.join(cwd, "small.txt"), "needle\n");
      yield* fileSystem.writeFileString(path.join(cwd, "growing.txt"), "tiny\n");
      yield* fileSystem.writeFileString(path.join(cwd, "restored.txt"), "tiny\n");
      yield* git("add", "restored.txt");
      // Missing tracked file at listing time; restored at 10 MiB + 1 right before fd reads.
      yield* fileSystem.remove(path.join(cwd, "restored.txt"));
      yield* fileSystem.writeFile(
        path.join(cwd, "binary.dat"),
        Buffer.from("prefix\u0000needle\n"),
      );

      const oversized = Buffer.alloc(10 * 1024 * 1024 + 1, " ");
      oversized.write("needle\n");

      const warmupFinder = {
        destroy: vi.fn(),
        waitForIndexReady: vi.fn(async () => ({ ok: true as const, value: false })),
        getScanProgressAsync: async () => ({
          ok: true as const,
          value: { isScanning: false, isWarmupComplete: false },
        }),
        watchAsync: async () => ({ ok: true as const, value: () => undefined }),
        grepAsync: vi.fn(),
      } as unknown as FileFinder;
      vi.spyOn(FileFinder, "create").mockReturnValueOnce({ ok: true, value: warmupFinder });

      let listCalls = 0;
      let mutated = false;
      const searchIndex = yield* WorkspaceSearchIndex.make(cwd, "content").pipe(
        Effect.provideService(
          VcsProcess.VcsProcess,
          VcsProcess.VcsProcess.of({
            run: (input) =>
              Effect.gen(function* () {
                if (input.operation === "WorkspaceSearchIndex.gitWarmupList") {
                  listCalls += 1;
                }
                const result = yield* vcsProcess.run(input);
                if (input.operation === "WorkspaceSearchIndex.gitWarmupList" && !mutated) {
                  mutated = true;
                  // Mutate disk right after `git ls-files` completes, before any fd is opened:
                  // 1) grow 5-byte file past 10 MiB, 2) restore missing tracked file at 10 MiB+1,
                  // 3) create brand-new 10 MiB+1 file.
                  yield* fileSystem
                    .writeFile(path.join(cwd, "growing.txt"), oversized)
                    .pipe(Effect.orDie);
                  yield* fileSystem
                    .writeFile(path.join(cwd, "restored.txt"), oversized)
                    .pipe(Effect.orDie);
                  yield* fileSystem
                    .writeFile(path.join(cwd, "brand-new.txt"), oversized)
                    .pipe(Effect.orDie);
                }
                return result;
              }),
          }),
        ),
      );

      const results = yield* Effect.all(
        Array.from({ length: 6 }, () =>
          searchIndex.searchContents({
            query: "needle",
            limit: 10,
            caseSensitive: false,
            wholeWord: false,
            useRegex: false,
          }),
        ),
        { concurrency: "unbounded" },
      );

      expect(listCalls).toBe(1);
      for (const result of results) {
        expect(result.matches.map((match) => match.path)).toEqual(["small.txt"]);
        expect(result.truncated).toBe(false);
      }
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live(
  "matches tracked and mixed untracked files inside .ignore-reincluded folders during warmup and matches fff",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const vcsProcess = yield* VcsProcess.VcsProcess;
      const makeWarmupFinder = () =>
        ({
          destroy: vi.fn(),
          waitForIndexReady: vi.fn(async () => ({ ok: true as const, value: false })),
          getScanProgressAsync: async () => ({
            ok: true as const,
            value: { isScanning: false, isWarmupComplete: false },
          }),
          watchAsync: async () => ({ ok: true as const, value: () => undefined }),
          grepAsync: vi.fn(),
        }) as unknown as FileFinder;

      // Case A: tracked file inside `.gitignore`-ignored, `.ignore`-reincluded directory.
      const cwdTracked = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-content-reincluded-tracked-",
      });
      yield* vcsProcess.run({
        operation: "test.git",
        command: "git",
        args: ["init"],
        cwd: cwdTracked,
      });
      yield* fileSystem.makeDirectory(path.join(cwdTracked, "data"), { recursive: true });
      yield* fileSystem.writeFileString(path.join(cwdTracked, "data/open.txt"), "needle\n");
      yield* fileSystem.writeFileString(path.join(cwdTracked, "good.txt"), "needle\n");
      yield* vcsProcess.run({
        operation: "test.git",
        command: "git",
        args: ["add", "data/open.txt", "good.txt"],
        cwd: cwdTracked,
      });
      yield* fileSystem.writeFileString(path.join(cwdTracked, ".gitignore"), "data/\n");
      yield* fileSystem.writeFileString(path.join(cwdTracked, ".ignore"), "!data/\n");

      const spyA = vi
        .spyOn(FileFinder, "create")
        .mockReturnValueOnce({ ok: true, value: makeWarmupFinder() });
      const warmupTracked = yield* WorkspaceSearchIndex.make(cwdTracked, "content");
      const warmupTrackedPaths = (yield* warmupTracked.searchContents({
        query: "needle",
        limit: 10,
        caseSensitive: false,
        wholeWord: false,
        useRegex: false,
      })).matches
        .map((match) => match.path)
        .toSorted();
      spyA.mockRestore();

      const fffTracked = yield* WorkspaceSearchIndex.make(cwdTracked, "content");
      // Force fff path via regex search so real fff answers once its index is ready.
      const fffTrackedPaths = (yield* fffTracked.searchContents({
        query: "needle",
        limit: 10,
        caseSensitive: false,
        wholeWord: false,
        useRegex: true,
      })).matches
        .map((match) => match.path)
        .toSorted();
      expect(warmupTrackedPaths).toEqual(["data/open.txt", "good.txt"]);
      expect(fffTrackedPaths).toEqual(["data/open.txt", "good.txt"]);

      // Case B: mixed tracked + untracked files inside `.gitignore`-ignored, `.ignore`-reincluded
      // directory, while still respecting nested `data/.gitignore`.
      const cwdMixed = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-content-reincluded-mixed-",
      });
      yield* vcsProcess.run({
        operation: "test.git",
        command: "git",
        args: ["init"],
        cwd: cwdMixed,
      });
      yield* fileSystem.makeDirectory(path.join(cwdMixed, "data/private"), { recursive: true });
      yield* fileSystem.writeFileString(path.join(cwdMixed, "data/tracked.txt"), "needle\n");
      yield* fileSystem.writeFileString(path.join(cwdMixed, "good.txt"), "needle\n");
      yield* vcsProcess.run({
        operation: "test.git",
        command: "git",
        args: ["add", "data/tracked.txt", "good.txt"],
        cwd: cwdMixed,
      });
      yield* fileSystem.writeFileString(path.join(cwdMixed, ".gitignore"), "data/\n");
      yield* fileSystem.writeFileString(path.join(cwdMixed, ".ignore"), "!data/\n");
      yield* fileSystem.writeFileString(path.join(cwdMixed, "data/.gitignore"), "private/\n");
      yield* fileSystem.writeFileString(path.join(cwdMixed, "data/open.txt"), "needle\n");
      yield* fileSystem.writeFileString(path.join(cwdMixed, "data/private/extra.txt"), "needle\n");

      const spyB = vi
        .spyOn(FileFinder, "create")
        .mockReturnValueOnce({ ok: true, value: makeWarmupFinder() });
      const warmupMixed = yield* WorkspaceSearchIndex.make(cwdMixed, "content");
      const warmupMixedPaths = (yield* warmupMixed.searchContents({
        query: "needle",
        limit: 10,
        caseSensitive: false,
        wholeWord: false,
        useRegex: false,
      })).matches
        .map((match) => match.path)
        .toSorted();
      spyB.mockRestore();

      const fffMixed = yield* WorkspaceSearchIndex.make(cwdMixed, "content");
      const fffMixedPaths = (yield* fffMixed.searchContents({
        query: "needle",
        limit: 10,
        caseSensitive: false,
        wholeWord: false,
        useRegex: true,
      })).matches
        .map((match) => match.path)
        .toSorted();
      expect(warmupMixedPaths).toEqual(["data/open.txt", "data/tracked.txt", "good.txt"]);
      expect(fffMixedPaths).toEqual(["data/open.txt", "data/tracked.txt", "good.txt"]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live(
  "re-checks parent directories per file and skips files when a parent becomes a junction/symlink mid-search",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const vcsProcess = yield* VcsProcess.VcsProcess;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-content-swap-dir-" });
      const outside = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-content-swap-outside-",
      });
      yield* vcsProcess.run({ operation: "test.git", command: "git", args: ["init"], cwd });
      const generatedDir = path.join(cwd, "generated");
      yield* fileSystem.makeDirectory(generatedDir, { recursive: true });
      const fileA = path.join(generatedDir, "a.txt");
      yield* fileSystem.writeFileString(fileA, "needle-a\n");
      yield* fileSystem.writeFileString(path.join(generatedDir, "b.txt"), "needle-b\n");
      yield* fileSystem.writeFileString(path.join(outside, "b.txt"), "outside-secret needle\n");

      const warmupFinder = {
        destroy: vi.fn(),
        waitForIndexReady: vi.fn(async () => ({ ok: true as const, value: false })),
        getScanProgressAsync: async () => ({
          ok: true as const,
          value: { isScanning: false, isWarmupComplete: false },
        }),
        watchAsync: async () => ({ ok: true as const, value: () => undefined }),
        grepAsync: vi.fn(),
      } as unknown as FileFinder;
      vi.spyOn(FileFinder, "create").mockReturnValueOnce({ ok: true, value: warmupFinder });

      const isWindows = yield* HostProcess.isWindows;
      let fileAFd: number | undefined;
      let swapped = false;
      const openSync: typeof NodeFS.openSync = (target, flags, mode) => {
        const fd = NodeFS.openSync(target, flags, mode);
        if (path.resolve(String(target)) === path.resolve(fileA)) {
          fileAFd = fd;
        }
        return fd;
      };
      const closeSync: typeof NodeFS.closeSync = (fd) => {
        NodeFS.closeSync(fd);
        if (!swapped && fd === fileAFd) {
          swapped = true;
          NodeFS.renameSync(generatedDir, path.join(cwd, "generated-old"));
          if (isWindows) {
            NodeFS.symlinkSync(outside, generatedDir, "junction");
          } else {
            NodeFS.symlinkSync(outside, generatedDir);
          }
        }
      };

      const searchIndex = yield* WorkspaceSearchIndex.make(cwd, "content", {
        openSync,
        closeSync,
      });
      const result = yield* searchIndex.searchContents({
        query: "needle",
        limit: 10,
        caseSensitive: false,
        wholeWord: false,
        useRegex: false,
      });

      expect(swapped).toBe(true);
      expect(result.matches.map((match) => match.path)).toEqual(["generated/a.txt"]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live(
  "applies unified .ignore and .gitignore rules to tracked files during warmup to match fff",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const vcsProcess = yield* VcsProcess.VcsProcess;
      const makeWarmupFinder = () =>
        ({
          destroy: vi.fn(),
          waitForIndexReady: vi.fn(async () => ({ ok: true as const, value: false })),
          getScanProgressAsync: async () => ({
            ok: true as const,
            value: { isScanning: false, isWarmupComplete: false },
          }),
          watchAsync: async () => ({ ok: true as const, value: () => undefined }),
          grepAsync: vi.fn(),
        }) as unknown as FileFinder;

      // Scenario A: all files tracked under root `.gitignore` (`data/`), `.ignore` (`!data/`),
      // and nested `data/.gitignore` (`private/`).
      const cwdA = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-content-rules-a-" });
      yield* vcsProcess.run({ operation: "test.git", command: "git", args: ["init"], cwd: cwdA });
      yield* fileSystem.makeDirectory(path.join(cwdA, "data/private"), { recursive: true });
      yield* fileSystem.writeFileString(path.join(cwdA, ".gitignore"), "data/\n");
      yield* fileSystem.writeFileString(path.join(cwdA, ".ignore"), "!data/\n");
      yield* fileSystem.writeFileString(path.join(cwdA, "data/.gitignore"), "private/\n");
      yield* fileSystem.writeFileString(path.join(cwdA, "data/open.txt"), "needle\n");
      yield* fileSystem.writeFileString(path.join(cwdA, "data/private/hide.txt"), "needle\n");
      yield* fileSystem.writeFileString(path.join(cwdA, "good.txt"), "needle\n");
      yield* vcsProcess.run({
        operation: "test.git",
        command: "git",
        args: [
          "add",
          "-f",
          "data/.gitignore",
          "data/open.txt",
          "data/private/hide.txt",
          "good.txt",
        ],
        cwd: cwdA,
      });

      const spyA = vi
        .spyOn(FileFinder, "create")
        .mockReturnValueOnce({ ok: true, value: makeWarmupFinder() });
      const warmupA = yield* WorkspaceSearchIndex.make(cwdA, "content");
      const warmupPathsA = (yield* warmupA.searchContents({
        query: "needle",
        limit: 10,
        caseSensitive: false,
        wholeWord: false,
        useRegex: false,
      })).matches
        .map((match) => match.path)
        .toSorted();
      spyA.mockRestore();

      const fffA = yield* WorkspaceSearchIndex.make(cwdA, "content");
      const fffPathsA = (yield* fffA.searchContents({
        query: "needle",
        limit: 10,
        caseSensitive: false,
        wholeWord: false,
        useRegex: true,
      })).matches
        .map((match) => match.path)
        .toSorted();
      expect(warmupPathsA).toEqual(["data/open.txt", "good.txt"]);
      expect(fffPathsA).toEqual(["data/open.txt", "good.txt"]);

      // Scenario B: tracked file later ignored by `.gitignore` without any `.ignore` re-include.
      const cwdB = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-content-rules-b-" });
      yield* vcsProcess.run({ operation: "test.git", command: "git", args: ["init"], cwd: cwdB });
      yield* fileSystem.makeDirectory(path.join(cwdB, "data"), { recursive: true });
      yield* fileSystem.writeFileString(path.join(cwdB, "data/open.txt"), "needle\n");
      yield* fileSystem.writeFileString(path.join(cwdB, "good.txt"), "needle\n");
      yield* vcsProcess.run({
        operation: "test.git",
        command: "git",
        args: ["add", "data/open.txt", "good.txt"],
        cwd: cwdB,
      });
      yield* fileSystem.writeFileString(path.join(cwdB, ".gitignore"), "data/\n");

      const spyB = vi
        .spyOn(FileFinder, "create")
        .mockReturnValueOnce({ ok: true, value: makeWarmupFinder() });
      const warmupB = yield* WorkspaceSearchIndex.make(cwdB, "content");
      const warmupPathsB = (yield* warmupB.searchContents({
        query: "needle",
        limit: 10,
        caseSensitive: false,
        wholeWord: false,
        useRegex: false,
      })).matches
        .map((match) => match.path)
        .toSorted();
      spyB.mockRestore();

      const fffB = yield* WorkspaceSearchIndex.make(cwdB, "content");
      const fffPathsB = (yield* fffB.searchContents({
        query: "needle",
        limit: 10,
        caseSensitive: false,
        wholeWord: false,
        useRegex: true,
      })).matches
        .map((match) => match.path)
        .toSorted();
      expect(warmupPathsB).toEqual(["good.txt"]);
      expect(fffPathsB).toEqual(["good.txt"]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live(
  "streams 10 MiB files incrementally with event-loop yields, rolls back tentative matches on mid-read growth, and closes fds on interruption",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const vcsProcess = yield* VcsProcess.VcsProcess;
      const makeWarmupFinder = () =>
        ({
          destroy: vi.fn(),
          waitForIndexReady: vi.fn(async () => ({ ok: true as const, value: false })),
          getScanProgressAsync: async () => ({
            ok: true as const,
            value: { isScanning: false, isWarmupComplete: false },
          }),
          watchAsync: async () => ({ ok: true as const, value: () => undefined }),
          grepAsync: vi.fn(),
        }) as unknown as FileFinder;

      // Part A: 9.6 MiB newline-dense file yields to the event loop while scanning.
      const cwdStream = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-content-stream-" });
      yield* vcsProcess.run({
        operation: "test.git",
        command: "git",
        args: ["init"],
        cwd: cwdStream,
      });
      const denseLines = 4_800_000;
      yield* fileSystem.writeFileString(
        path.join(cwdStream, "dense.txt"),
        `${"x\n".repeat(denseLines)}needle\n`,
      );
      vi.spyOn(FileFinder, "create").mockReturnValueOnce({ ok: true, value: makeWarmupFinder() });
      const streamIndex = yield* WorkspaceSearchIndex.make(cwdStream, "content");
      let immediateTicks = 0;
      let keepTicking = true;
      const scheduleTick = () => {
        if (!keepTicking) return;
        setImmediate(() => {
          immediateTicks += 1;
          scheduleTick();
        });
      };
      scheduleTick();
      const streamResult = yield* streamIndex
        .searchContents({
          query: "needle",
          limit: 10,
          caseSensitive: false,
          wholeWord: false,
          useRegex: false,
        })
        .pipe(
          Effect.ensuring(
            Effect.sync(() => {
              keepTicking = false;
            }),
          ),
        );
      expect(streamResult.matches).toEqual([
        {
          path: "dense.txt",
          lineNumber: denseLines + 1,
          lineContent: "needle",
          matchRanges: [{ start: 0, end: 6 }],
        },
      ]);
      expect(immediateTicks).toBeGreaterThanOrEqual(2);

      // Part B: file matches in chunk 1 (reaching limit=1), then grows past 10 MiB mid-read ->
      // tentative matches are completely discarded and fd is closed.
      const cwdGrow = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-content-grow-" });
      yield* vcsProcess.run({
        operation: "test.git",
        command: "git",
        args: ["init"],
        cwd: cwdGrow,
      });
      const growPath = path.join(cwdGrow, "grow.txt");
      yield* fileSystem.writeFileString(growPath, `needle\n${"a\n".repeat(100_000)}`);
      vi.spyOn(FileFinder, "create").mockReturnValueOnce({ ok: true, value: makeWarmupFinder() });
      const openGrowFds = new Set<number>();
      let grown = false;
      const growIndex = yield* WorkspaceSearchIndex.make(cwdGrow, "content", {
        openSync: (target, flags, mode) => {
          const fd = NodeFS.openSync(target, flags, mode);
          if (path.resolve(String(target)) === path.resolve(growPath)) openGrowFds.add(fd);
          return fd;
        },
        readSync: ((fd, buffer, offset, length, position) => {
          const bytesRead = NodeFS.readSync(fd, buffer, offset, length, position);
          if (!grown && openGrowFds.has(fd) && bytesRead > 0) {
            grown = true;
            NodeFS.appendFileSync(growPath, Buffer.alloc(10 * 1024 * 1024, "b"));
          }
          return bytesRead;
        }) as typeof NodeFS.readSync,
        closeSync: (fd) => {
          openGrowFds.delete(fd);
          NodeFS.closeSync(fd);
        },
      });
      const growResult = yield* growIndex.searchContents({
        query: "needle",
        limit: 1,
        caseSensitive: false,
        wholeWord: false,
        useRegex: false,
      });
      expect(grown).toBe(true);
      expect(growResult).toEqual({ matches: [], truncated: false });
      expect(openGrowFds.size).toBe(0);

      // Part C: interrupting the search fiber mid-scan closes its opened fd cleanly.
      vi.spyOn(FileFinder, "create").mockReturnValueOnce({ ok: true, value: makeWarmupFinder() });
      const openInterruptFds = new Set<number>();
      const readStarted = yield* Deferred.make<void>();
      const interruptIndex = yield* WorkspaceSearchIndex.make(cwdStream, "content", {
        openSync: (target, flags, mode) => {
          const fd = NodeFS.openSync(target, flags, mode);
          openInterruptFds.add(fd);
          return fd;
        },
        readSync: ((fd, buffer, offset, length, position) => {
          const bytesRead = NodeFS.readSync(fd, buffer, offset, length, position);
          if (bytesRead > 0) {
            Deferred.doneUnsafe(readStarted, Effect.void);
          }
          return bytesRead;
        }) as typeof NodeFS.readSync,
        closeSync: (fd) => {
          openInterruptFds.delete(fd);
          NodeFS.closeSync(fd);
        },
      });
      const searchFiber = yield* interruptIndex
        .searchContents({
          query: "needle",
          limit: 10,
          caseSensitive: false,
          wholeWord: false,
          useRegex: false,
        })
        .pipe(Effect.forkChild);
      yield* Deferred.await(readStarted);
      yield* Fiber.interrupt(searchFiber);
      expect(openInterruptFds.size).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live(
  "matches 511-515 boundary hits, Unicode prefixes, surrogate truncation, and whole-word right boundaries identically between warmup and real fff",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const vcsProcess = yield* VcsProcess.VcsProcess;
      const makeWarmupFinder = () =>
        ({
          destroy: vi.fn(),
          waitForIndexReady: vi.fn(async () => ({ ok: true as const, value: false })),
          getScanProgressAsync: async () => ({
            ok: true as const,
            value: { isScanning: false, isWarmupComplete: false },
          }),
          watchAsync: async () => ({ ok: true as const, value: () => undefined }),
          grepAsync: vi.fn(),
        }) as unknown as FileFinder;
      const sortMatches = (
        result: Effect.Success<
          ReturnType<WorkspaceSearchIndex.WorkspaceSearchIndex["Service"]["searchContents"]>
        >,
      ) => ({
        ...result,
        matches: result.matches.toSorted(
          (left, right) =>
            left.path.localeCompare(right.path) || left.lineNumber - right.lineNumber,
        ),
      });
      const readyRealFff = Effect.fnUntraced(function* (cwd: string) {
        const index = yield* WorkspaceSearchIndex.make(cwd, "content");
        // One regex query waits for real fff to finish building and clears `contentIndexPending`.
        yield* index.searchContents({
          query: "needle",
          limit: 1,
          caseSensitive: false,
          wholeWord: false,
          useRegex: true,
        });
        return index;
      });

      // Part A: literal hits ending at 511, 512, 513, 514, 515 across LF, CRLF, suffixed, and
      // multi-byte Unicode (`10 × "中😀"`) lines + `511 dots + "😀"` surrogate boundary must be
      // deep-equal between warmup and real fff (with `lineContent.isWellFormed() === true`).
      const cwdBounds = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-content-512-bounds-",
      });
      yield* vcsProcess.run({
        operation: "test.git",
        command: "git",
        args: ["init"],
        cwd: cwdBounds,
      });
      const endPositions = [511, 512, 513, 514, 515] as const;
      const unit = "中😀";
      for (const end of endPositions) {
        const prefixLen = end - "needle".length;
        yield* fileSystem.writeFileString(
          path.join(cwdBounds, `lf-${end}.txt`),
          `${".".repeat(prefixLen)}needle\n`,
        );
        yield* fileSystem.writeFileString(
          path.join(cwdBounds, `crlf-${end}.txt`),
          `${".".repeat(prefixLen)}needle\r\n`,
        );
        yield* fileSystem.writeFileString(
          path.join(cwdBounds, `suffix-${end}.txt`),
          `${".".repeat(prefixLen)}needle-tail\n`,
        );
        const unicodePrefix = `${unit.repeat(10)}${".".repeat(prefixLen - unit.length * 10)}`;
        yield* fileSystem.writeFileString(
          path.join(cwdBounds, `unicode-${end}.txt`),
          `${unicodePrefix}needle\n`,
        );
      }
      const unicodeWholePrefix = `${unit.repeat(10)}${".".repeat(506 - unit.length * 10)}`;
      yield* fileSystem.writeFileString(
        path.join(cwdBounds, "unicode-whole-dot.txt"),
        `${unicodeWholePrefix}needle.\n`,
      );
      yield* fileSystem.writeFileString(
        path.join(cwdBounds, "surrogate-boundary.txt"),
        `${".".repeat(511)}😀\n`,
      );

      const spyBoundsCreate = vi
        .spyOn(FileFinder, "create")
        .mockReturnValueOnce({ ok: true, value: makeWarmupFinder() });
      const warmupBounds = yield* WorkspaceSearchIndex.make(cwdBounds, "content");
      const warmupLiteral = sortMatches(
        yield* warmupBounds.searchContents({
          query: "needle",
          limit: 50,
          caseSensitive: false,
          wholeWord: false,
          useRegex: false,
        }),
      );
      const warmupUnicodeWhole = sortMatches(
        yield* warmupBounds.searchContents({
          query: "needle",
          limit: 50,
          caseSensitive: false,
          wholeWord: true,
          useRegex: false,
        }),
      );
      const warmupSurrogate = sortMatches(
        yield* warmupBounds.searchContents({
          query: "😀",
          limit: 50,
          caseSensitive: false,
          wholeWord: false,
          useRegex: false,
        }),
      );
      spyBoundsCreate.mockRestore();

      const fffBounds = yield* readyRealFff(cwdBounds);
      const grepSpyBounds = vi.spyOn(FileFinder.prototype, "grepAsync");
      const fffLiteral = sortMatches(
        yield* fffBounds.searchContents({
          query: "needle",
          limit: 50,
          caseSensitive: false,
          wholeWord: false,
          useRegex: false,
        }),
      );
      const fffUnicodeWhole = sortMatches(
        yield* fffBounds.searchContents({
          query: "needle",
          limit: 50,
          caseSensitive: false,
          wholeWord: true,
          useRegex: false,
        }),
      );
      const fffSurrogate = sortMatches(
        yield* fffBounds.searchContents({
          query: "😀",
          limit: 50,
          caseSensitive: false,
          wholeWord: false,
          useRegex: false,
        }),
      );
      expect(grepSpyBounds).toHaveBeenCalledTimes(3);
      grepSpyBounds.mockRestore();

      expect(warmupLiteral).toEqual(fffLiteral);
      expect(warmupLiteral.matches).toHaveLength(21);
      for (const match of warmupLiteral.matches) {
        expect(match.lineContent.length).toBeLessThanOrEqual(512);
        expect(match.lineContent.isWellFormed()).toBe(true);
      }
      for (const end of endPositions) {
        for (const kind of ["lf", "crlf", "suffix", "unicode"] as const) {
          const hit = fffLiteral.matches.find((match) => match.path === `${kind}-${end}.txt`);
          expect(hit).toBeDefined();
          expect(hit?.matchRanges).toEqual(end <= 512 ? [{ start: end - 6, end }] : []);
        }
      }

      // Multi-byte whole-word match at 512 with `.` right neighbor matches identically in both.
      expect(warmupUnicodeWhole).toEqual(fffUnicodeWhole);
      expect(
        fffUnicodeWhole.matches.find((match) => match.path === "unicode-whole-dot.txt"),
      ).toEqual({
        path: "unicode-whole-dot.txt",
        lineNumber: 1,
        lineContent: `${unicodeWholePrefix}needle`,
        matchRanges: [{ start: 506, end: 512 }],
      });

      // `511 dots + "😀"` never splits the surrogate pair in either warmup or real fff.
      expect(warmupSurrogate).toEqual(fffSurrogate);
      const surrogateHit = fffSurrogate.matches.find(
        (match) => match.path === "surrogate-boundary.txt",
      );
      expect(surrogateHit).toEqual({
        path: "surrogate-boundary.txt",
        lineNumber: 1,
        lineContent: ".".repeat(511),
        matchRanges: [],
      });
      expect(surrogateHit?.lineContent.isWellFormed()).toBe(true);

      // Part B: keep all 4 whole-word right-boundary files (`needleA`, `needle_`, `needle𐐀`,
      // `needle.`) and assert deep equality between warmup and real fff for both case modes.
      const cwdWhole = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-content-512-whole-",
      });
      yield* vcsProcess.run({
        operation: "test.git",
        command: "git",
        args: ["init"],
        cwd: cwdWhole,
      });
      const dots506 = ".".repeat(506);
      yield* fileSystem.writeFileString(
        path.join(cwdWhole, "word-letter.txt"),
        `${dots506}needleA\n`,
      );
      yield* fileSystem.writeFileString(
        path.join(cwdWhole, "word-underscore.txt"),
        `${dots506}needle_\n`,
      );
      yield* fileSystem.writeFileString(
        path.join(cwdWhole, "word-surrogate.txt"),
        `${dots506}needle\u{10400}\n`,
      );
      yield* fileSystem.writeFileString(path.join(cwdWhole, "word-dot.txt"), `${dots506}needle.\n`);

      const spyWholeCreate = vi
        .spyOn(FileFinder, "create")
        .mockReturnValueOnce({ ok: true, value: makeWarmupFinder() });
      const warmupWhole = yield* WorkspaceSearchIndex.make(cwdWhole, "content");
      const warmupWholeSensitive = sortMatches(
        yield* warmupWhole.searchContents({
          query: "needle",
          limit: 20,
          caseSensitive: true,
          wholeWord: true,
          useRegex: false,
        }),
      );
      const warmupWholeInsensitive = sortMatches(
        yield* warmupWhole.searchContents({
          query: "needle",
          limit: 20,
          caseSensitive: false,
          wholeWord: true,
          useRegex: false,
        }),
      );
      spyWholeCreate.mockRestore();

      const fffWhole = yield* readyRealFff(cwdWhole);
      const grepSpyWhole = vi.spyOn(FileFinder.prototype, "grepAsync");
      const fffWholeSensitive = sortMatches(
        yield* fffWhole.searchContents({
          query: "needle",
          limit: 20,
          caseSensitive: true,
          wholeWord: true,
          useRegex: false,
        }),
      );
      const fffWholeInsensitive = sortMatches(
        yield* fffWhole.searchContents({
          query: "needle",
          limit: 20,
          caseSensitive: false,
          wholeWord: true,
          useRegex: false,
        }),
      );
      expect(grepSpyWhole).toHaveBeenCalledTimes(2);
      grepSpyWhole.mockRestore();

      const expectedWhole = {
        matches: [
          {
            path: "word-dot.txt",
            lineNumber: 1,
            lineContent: `${dots506}needle`,
            matchRanges: [{ start: 506, end: 512 }],
          },
        ],
        truncated: false,
      };
      expect(warmupWholeSensitive).toEqual(expectedWhole);
      expect(fffWholeSensitive).toEqual(expectedWhole);
      expect(warmupWholeInsensitive).toEqual(expectedWhole);
      expect(fffWholeInsensitive).toEqual(expectedWhole);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live(
  "refuses indeterminate whole-word truncation matches on boundary re-read failures and drops concurrently rewritten short lines while keeping overflow hits",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const vcsProcess = yield* VcsProcess.VcsProcess;
      const dots506 = ".".repeat(506);

      // Part 1: injecting single-shot open/lstat/fstat/read failures on `word-surrogate.txt`
      // never falls back to a false-positive whole-word match and leaks zero fds.
      const cwdWhole = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-content-reread-fail-",
      });
      yield* vcsProcess.run({
        operation: "test.git",
        command: "git",
        args: ["init"],
        cwd: cwdWhole,
      });
      yield* fileSystem.writeFileString(
        path.join(cwdWhole, "word-letter.txt"),
        `${dots506}needleA\n`,
      );
      yield* fileSystem.writeFileString(
        path.join(cwdWhole, "word-underscore.txt"),
        `${dots506}needle_\n`,
      );
      const surrogatePath = path.join(cwdWhole, "word-surrogate.txt");
      yield* fileSystem.writeFileString(surrogatePath, `${dots506}needle\u{10400}\n`);
      yield* fileSystem.writeFileString(path.join(cwdWhole, "word-dot.txt"), `${dots506}needle.\n`);

      for (const failureMode of ["openSync", "lstatSync", "fstatSync", "readSync"] as const) {
        const openFds = new Set<number>();
        const targetFds = new Set<number>();
        let armed = false;
        let injected = false;
        const searchIndex = yield* WorkspaceSearchIndex.make(cwdWhole, "content", {
          lstatSync: ((target, options) => {
            if (
              armed &&
              !injected &&
              failureMode === "lstatSync" &&
              path.resolve(String(target)) === path.resolve(surrogatePath)
            ) {
              injected = true;
              throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
            }
            return NodeFS.lstatSync(target, options as never);
          }) as typeof NodeFS.lstatSync,
          openSync: (target, flags, mode) => {
            const isTarget = path.resolve(String(target)) === path.resolve(surrogatePath);
            if (armed && !injected && failureMode === "openSync" && isTarget) {
              injected = true;
              throw Object.assign(new Error("EACCES"), { code: "EACCES" });
            }
            const fd = NodeFS.openSync(target, flags, mode);
            openFds.add(fd);
            if (isTarget) targetFds.add(fd);
            return fd;
          },
          fstatSync: ((fd, options) => {
            if (armed && !injected && failureMode === "fstatSync" && targetFds.has(fd)) {
              injected = true;
              throw Object.assign(new Error("EIO"), { code: "EIO" });
            }
            return NodeFS.fstatSync(fd, options as never);
          }) as typeof NodeFS.fstatSync,
          readSync: ((fd, buffer, offset, length, position) => {
            if (armed && !injected && failureMode === "readSync" && targetFds.has(fd)) {
              injected = true;
              throw Object.assign(new Error("EIO"), { code: "EIO" });
            }
            return NodeFS.readSync(fd, buffer, offset, length, position);
          }) as typeof NodeFS.readSync,
          closeSync: (fd) => {
            openFds.delete(fd);
            targetFds.delete(fd);
            NodeFS.closeSync(fd);
          },
        });
        // Wait for real fff to become ready before arming the single-shot failure.
        yield* searchIndex.searchContents({
          query: "needle",
          limit: 1,
          caseSensitive: false,
          wholeWord: false,
          useRegex: true,
        });
        armed = true;
        const grepSpy = vi.spyOn(FileFinder.prototype, "grepAsync");
        const result = yield* searchIndex.searchContents({
          query: "needle",
          limit: 20,
          caseSensitive: false,
          wholeWord: true,
          useRegex: false,
        });
        expect(grepSpy).toHaveBeenCalledTimes(1);
        grepSpy.mockRestore();
        expect(injected).toBe(true);
        expect(openFds.size).toBe(0);
        expect(result).toEqual({
          matches: [
            {
              path: "word-dot.txt",
              lineNumber: 1,
              lineContent: `${dots506}needle`,
              matchRanges: [{ start: 506, end: 512 }],
            },
          ],
          truncated: false,
        });
      }

      // Part 2: when a matched line is concurrently rewritten to an unrelated short line before
      // boundary re-read, discard it; genuine overflow hits (`516 × "a" + "needle"`) stay intact.
      for (const replacement of ["entirely new text\n", `${".".repeat(510)}\n`] as const) {
        const cwdRewrite = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-content-rewrite-",
        });
        yield* vcsProcess.run({
          operation: "test.git",
          command: "git",
          args: ["init"],
          cwd: cwdRewrite,
        });
        const rewrittenPath = path.join(cwdRewrite, "rewritten.txt");
        yield* fileSystem.writeFileString(rewrittenPath, `${dots506}needle.\n`);
        yield* fileSystem.writeFileString(
          path.join(cwdRewrite, "overflow.txt"),
          `${"a".repeat(516)}needle\n`,
        );

        let armed = false;
        let rewritten = false;
        const searchIndex = yield* WorkspaceSearchIndex.make(cwdRewrite, "content", {
          openSync: (target, flags, mode) => {
            if (
              armed &&
              !rewritten &&
              path.resolve(String(target)) === path.resolve(rewrittenPath)
            ) {
              rewritten = true;
              NodeFS.writeFileSync(rewrittenPath, replacement);
            }
            return NodeFS.openSync(target, flags, mode);
          },
        });
        yield* searchIndex.searchContents({
          query: "needle",
          limit: 1,
          caseSensitive: false,
          wholeWord: false,
          useRegex: true,
        });
        armed = true;
        const result = yield* searchIndex.searchContents({
          query: "needle",
          limit: 20,
          caseSensitive: false,
          wholeWord: false,
          useRegex: false,
        });
        expect(rewritten).toBe(true);
        expect(result).toEqual({
          matches: [
            {
              path: "overflow.txt",
              lineNumber: 1,
              lineContent: "a".repeat(512),
              matchRanges: [],
            },
          ],
          truncated: false,
        });
      }
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live(
  "handles whitespace-query concurrent rewrites, 0-byte truncation, and lone CR at EOF without stale or projected ranges",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const vcsProcess = yield* VcsProcess.VcsProcess;
      const dots505 = ".".repeat(505);
      const dots512 = ".".repeat(512);
      const dots514 = ".".repeat(514);

      const cases: ReadonlyArray<{
        readonly name: string;
        readonly initial: string;
        readonly rewritten: string;
        readonly expectMatches: (options: { readonly wholeWord: boolean }) => ReadonlyArray<{
          readonly path: string;
          readonly lineNumber: number;
          readonly lineContent: string;
          readonly matchRanges: ReadonlyArray<{ readonly start: number; readonly end: number }>;
        }>;
      }> = [
        {
          name: "short unrelated text",
          initial: `${dots505}one two.\n`,
          rewritten: "entirely new text\n",
          expectMatches: () => [],
        },
        {
          name: "same-length unrelated suffix",
          initial: `${dots505}one two.\n`,
          rewritten: `${dots505}new row.\n`,
          expectMatches: () => [],
        },
        {
          name: "overflowing rewrite",
          initial: `${dots505}one two.\n`,
          rewritten: `${"a".repeat(516)}one two\n`,
          expectMatches: ({ wholeWord }) =>
            wholeWord
              ? []
              : [
                  {
                    path: "target.txt",
                    lineNumber: 1,
                    lineContent: "a".repeat(512),
                    matchRanges: [],
                  },
                ],
        },
        {
          name: "rewritten to short matching line",
          initial: `${dots505}one two.\n`,
          rewritten: "one two again\n",
          expectMatches: () => [
            {
              path: "target.txt",
              lineNumber: 1,
              lineContent: "one two again",
              matchRanges: [{ start: 0, end: 7 }],
            },
          ],
        },
        {
          name: "512 dots + query shrunk to 512 dots",
          initial: `${dots512}one two\n`,
          rewritten: `${dots512}\n`,
          expectMatches: () => [],
        },
        {
          name: "truncated to 0 bytes",
          initial: `${dots505}one two.\n`,
          rewritten: "",
          expectMatches: () => [],
        },
        {
          name: "514 dots + lone CR at EOF",
          initial: `${dots505}one two.\n`,
          rewritten: `${dots514}\r`,
          expectMatches: () => [],
        },
      ];

      for (const scenario of cases) {
        for (const caseSensitive of [true, false] as const) {
          for (const wholeWord of [false, true] as const) {
            const cwd = yield* fileSystem.makeTempDirectoryScoped({
              prefix: "t3-content-ws-rewrite-",
            });
            yield* vcsProcess.run({ operation: "test.git", command: "git", args: ["init"], cwd });
            const targetPath = path.join(cwd, "target.txt");
            yield* fileSystem.writeFileString(targetPath, scenario.initial);

            let armed = false;
            let rewritten = false;
            const searchIndex = yield* WorkspaceSearchIndex.make(cwd, "content", {
              openSync: (target, flags, mode) => {
                if (
                  armed &&
                  !rewritten &&
                  path.resolve(String(target)) === path.resolve(targetPath)
                ) {
                  rewritten = true;
                  NodeFS.writeFileSync(targetPath, scenario.rewritten);
                }
                return NodeFS.openSync(target, flags, mode);
              },
            });
            // Wait for real fff before arming the concurrent rewrite hook.
            yield* searchIndex.searchContents({
              query: "one two",
              limit: 1,
              caseSensitive: false,
              wholeWord: false,
              useRegex: true,
            });
            armed = true;
            const grepSpy = vi.spyOn(FileFinder.prototype, "grepAsync");
            const result = yield* searchIndex.searchContents({
              query: "one two",
              limit: 20,
              caseSensitive,
              wholeWord,
              useRegex: false,
            });
            expect(grepSpy).toHaveBeenCalledTimes(1);
            grepSpy.mockRestore();
            expect(rewritten).toBe(true);
            expect(result).toEqual({
              matches: scenario.expectMatches({ wholeWord }),
              truncated: false,
            });
          }
        }
      }
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

function fakeSymlinkFinder(
  directories: ReadonlyArray<string>,
  options: {
    readonly indexed?: ReadonlyArray<{
      readonly path: string;
      readonly kind: "file" | "directory";
    }>;
    readonly watchFailures?: number;
  } = {},
) {
  const watchers: Array<(events: ReadonlyArray<WatchEvent>) => void> = [];
  let watchFailures = options.watchFailures ?? 0;
  // fff's pageIndex is an offset into the results, not a page number.
  const directorySearch = vi.fn(
    async (_query: string, searchOptions?: { pageIndex?: number; pageSize?: number }) => {
      const offset = searchOptions?.pageIndex ?? 0;
      const items = directories.slice(offset, offset + (searchOptions?.pageSize ?? 100));
      return {
        ok: true as const,
        value: {
          items: items.map((relativePath) => ({ relativePath })),
          totalMatched: directories.length,
        },
      };
    },
  );
  const indexedItems = (options.indexed ?? []).map((entry) => ({
    type: entry.kind,
    item: { relativePath: entry.path, fileName: entry.path.split("/").at(-1) },
  }));
  const finder = {
    destroy: vi.fn(),
    waitForIndexReady: vi.fn(async () => ({ ok: true as const, value: true })),
    // fff's isScanning waits on the picker lock on the JS thread.
    isScanning: () => {
      throw new Error("isScanning must not run on the JS thread");
    },
    getScanProgressAsync: async () => ({
      ok: true as const,
      value: { isScanning: false },
    }),
    // fff's watch waits on the picker lock on the JS thread.
    watch: () => {
      throw new Error("watch must not run on the JS thread");
    },
    watchAsync: async (callback: (events: ReadonlyArray<WatchEvent>) => void) => {
      if (watchFailures > 0) {
        watchFailures -= 1;
        return { ok: false as const, error: "File system watcher is not ready" };
      }
      watchers.push(callback);
      return { ok: true as const, value: () => undefined };
    },
    directorySearchAsync: directorySearch,
    fileSearchAsync: async () => {
      const items = indexedItems.flatMap((entry) => (entry.type === "file" ? [entry.item] : []));
      return { ok: true as const, value: { items, scores: [], totalMatched: items.length } };
    },
    mixedSearchAsync: async () => ({
      ok: true as const,
      value: { items: indexedItems, totalMatched: indexedItems.length },
    }),
  } as unknown as FileFinder;
  vi.spyOn(FileFinder, "create").mockReturnValueOnce({ ok: true, value: finder });
  return {
    directorySearch,
    notifyWatchers: (events: ReadonlyArray<WatchEvent>) =>
      watchers.forEach((watcher) => watcher(events)),
  };
}

const listedPaths = (searchIndex: WorkspaceSearchIndex.WorkspaceSearchIndex["Service"]) =>
  searchIndex.list().pipe(Effect.map((result) => result.entries.map((entry) => entry.path)));

it.effect("reads symlinks again after the watcher reports a change", () =>
  Effect.scoped(
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-symlink-watch-" });
      const outside = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-outside-" });
      yield* fileSystem.writeFileString(path.join(cwd, "a.ts"), "");
      yield* fileSystem.symlink("a.ts", path.join(cwd, "old-link.ts"));
      const { directorySearch, notifyWatchers } = fakeSymlinkFinder([]);

      const searchIndex = yield* WorkspaceSearchIndex.make(cwd);
      const concurrent = yield* Effect.all(
        Array.from({ length: 8 }, () => listedPaths(searchIndex)),
        { concurrency: "unbounded" },
      );
      yield* fileSystem.remove(path.join(cwd, "old-link.ts"));
      yield* fileSystem.symlink("a.ts", path.join(cwd, "new-link.ts"));
      const beforeNotice = yield* listedPaths(searchIndex);
      // Editing a file cannot move a link, so it does not cost a rescan.
      notifyWatchers([{ kind: "modified", path: path.join(cwd, "a.ts") }]);
      const afterEdit = yield* listedPaths(searchIndex);
      notifyWatchers([{ kind: "created", path: path.join(cwd, "new-link.ts") }]);
      const afterNotice = yield* listedPaths(searchIndex);
      // fff reports a link replaced in place as modified.
      yield* fileSystem.remove(path.join(cwd, "new-link.ts"));
      yield* fileSystem.symlink(outside, path.join(cwd, "new-link.ts"));
      notifyWatchers([{ kind: "modified", path: path.join(cwd, "new-link.ts") }]);
      const afterReplace = yield* listedPaths(searchIndex);

      expect(concurrent).toEqual(Array.from({ length: 8 }, () => ["old-link.ts"]));
      expect(beforeNotice).toEqual(["old-link.ts"]);
      expect(afterEdit).toEqual(["old-link.ts"]);
      expect(afterNotice).toEqual(["new-link.ts"]);
      expect(afterReplace).toEqual([]);
      expect(directorySearch).toHaveBeenCalledTimes(3);
    }),
  ).pipe(Effect.provide(testLayer)),
);

it.effect("answers from the last symlink scan while a slow rescan runs", () =>
  Effect.scoped(
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-symlink-stale-" });
      yield* fileSystem.writeFileString(path.join(cwd, "a.ts"), "");
      yield* fileSystem.symlink("a.ts", path.join(cwd, "old-link.ts"));
      const { notifyWatchers } = fakeSymlinkFinder([]);
      // Holding git's ignore check open keeps the rescan from finishing.
      const gate = yield* Deferred.make<void>();
      let holdIgnoreChecks = false;
      const vcsProcess = yield* VcsProcess.VcsProcess;
      const searchIndex = yield* WorkspaceSearchIndex.make(cwd).pipe(
        Effect.provideService(VcsProcess.VcsProcess, {
          ...vcsProcess,
          run: (input) =>
            holdIgnoreChecks && input.operation === "WorkspaceSearchIndex.listGitIgnored"
              ? Deferred.await(gate).pipe(Effect.andThen(vcsProcess.run(input)))
              : vcsProcess.run(input),
        }),
      );
      expect(yield* listedPaths(searchIndex)).toEqual(["old-link.ts"]);

      holdIgnoreChecks = true;
      yield* fileSystem.symlink("a.ts", path.join(cwd, "new-link.ts"));
      notifyWatchers([{ kind: "created", path: path.join(cwd, "new-link.ts") }]);
      const duringRescan = yield* Effect.forkChild(listedPaths(searchIndex));
      yield* TestClock.adjust("1 second");
      expect(yield* Fiber.join(duringRescan)).toEqual(["old-link.ts"]);

      yield* Deferred.succeed(gate, undefined);
      expect(yield* listedPaths(searchIndex)).toEqual(["new-link.ts", "old-link.ts"]);
    }),
  ).pipe(Effect.provide(testLayer)),
);

it.effect("keeps symlinks once the watcher subscribes after starting late", () =>
  Effect.scoped(
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-symlink-watch-" });
      yield* fileSystem.writeFileString(path.join(cwd, "a.ts"), "");
      yield* fileSystem.symlink("a.ts", path.join(cwd, "link.ts"));
      const { directorySearch } = fakeSymlinkFinder([], { watchFailures: 2 });

      const searchIndex = yield* WorkspaceSearchIndex.make(cwd);
      const scansAfterRound: number[] = [];
      for (let round = 0; round < 5; round += 1) {
        expect(yield* listedPaths(searchIndex)).toEqual(["link.ts"]);
        expect(yield* listedPaths(searchIndex)).toEqual(["link.ts"]);
        scansAfterRound.push(directorySearch.mock.calls.length);
        yield* TestClock.adjust("1 minute");
      }

      // An unwatched scan serves reads only briefly; the third has a watcher and is kept.
      expect(scansAfterRound).toEqual([1, 2, 3, 3, 3]);
    }),
  ).pipe(Effect.provide(testLayer)),
);

it.effect(
  "lists a symlink the watcher indexed once, with the link's kind, and drops rejected ones",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-symlink-dupe-" });
        const outside = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-outside-" });
        yield* fileSystem.makeDirectory(path.join(cwd, "src"));
        yield* fileSystem.symlink("src", path.join(cwd, "src-link"));
        // A link the scan rejects stays out even when the watcher indexed it.
        yield* fileSystem.symlink(outside, path.join(cwd, "outside-link"));
        fakeSymlinkFinder([], {
          indexed: [
            { path: "outside-link", kind: "file" },
            { path: "src-link", kind: "file" },
            { path: "link-file.ts", kind: "file" },
          ],
        });

        const searchIndex = yield* WorkspaceSearchIndex.make(cwd);
        const searched = yield* searchIndex.search("link", 10);
        const files = yield* searchIndex.search("link", 1, "file");
        const listed = yield* searchIndex.list();

        expect(searched.entries).toEqual([
          { path: "src-link", kind: "directory" },
          { path: "link-file.ts", kind: "file" },
        ]);
        // The dropped link does not take the only slot.
        expect(files).toEqual({
          entries: [{ path: "link-file.ts", kind: "file" }],
          truncated: false,
        });
        expect(listed.entries).toEqual([
          { path: "link-file.ts", kind: "file" },
          { path: "src-link", kind: "directory" },
        ]);
      }),
    ).pipe(Effect.provide(testLayer)),
);

it.effect("finds symlinks in folders past the first page of the index", () =>
  Effect.scoped(
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-symlink-pages-" });
      yield* fileSystem.makeDirectory(path.join(cwd, "late"));
      yield* fileSystem.writeFileString(path.join(cwd, "late/a.ts"), "");
      yield* fileSystem.symlink("a.ts", path.join(cwd, "late/link.ts"));
      // Folders fff lists but that are gone by the time they are read are skipped.
      const firstPage = Array.from({ length: 1_000 }, (_, index) => `missing-${index}`);
      const { directorySearch } = fakeSymlinkFinder([...firstPage, "late"]);

      const searchIndex = yield* WorkspaceSearchIndex.make(cwd);

      expect(yield* listedPaths(searchIndex)).toEqual(["late", "late/link.ts"]);
      expect(directorySearch.mock.calls.map(([, options]) => options?.pageIndex)).toEqual([
        0, 1_000,
      ]);
    }),
  ).pipe(Effect.provide(testLayer)),
);

// fff reads HOME on Linux and macOS but the user profile on Windows, so a temp HOME cannot stand in there.
it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "refuses to index a workspace rooted at the home directory",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-search-home-" }),
        );
        yield* fs.makeDirectory(path.join(home, "OneDrive", "Remix"), { recursive: true });
        yield* fs.writeFileString(path.join(home, "OneDrive", "Remix", "part.stl"), "solid part\n");
        yield* Effect.acquireRelease(
          Effect.sync(() => vi.stubEnv("HOME", home)),
          () => Effect.sync(() => vi.unstubAllEnvs()),
        );

        const result = yield* WorkspaceSearchIndex.make(home).pipe(
          Effect.flatMap((searchIndex) => searchIndex.search("stl", 50, undefined, false)),
          Effect.map(({ entries }) => entries),
          Effect.catchTags({
            WorkspaceSearchIndexCreateFailed: (error) => Effect.succeed(error._tag),
          }),
        );

        expect(result).toBe("WorkspaceSearchIndexCreateFailed");
      }),
    ).pipe(Effect.provide(testLayer)),
);

// ripgrep and fff let a matching `.ignore` decide ahead of `.gitignore`, so Git's list must not hide it.
it.live("finds Git-ignored files that a root .ignore re-includes", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const vcsProcess = yield* VcsProcess.VcsProcess;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-search-reinclude-" });
    yield* vcsProcess.run({ operation: "test.gitInit", command: "git", args: ["init"], cwd });
    yield* fileSystem.writeFileString(path.join(cwd, ".gitignore"), "notes/\n");
    yield* fileSystem.writeFileString(
      path.join(cwd, ".ignore"),
      "!notes/\nnotes/**/*\n!notes/**/\n!notes/**/*.md\n",
    );
    yield* fileSystem.makeDirectory(path.join(cwd, "notes", "daily"), { recursive: true });
    yield* fileSystem.writeFileString(path.join(cwd, "notes", "daily", "standup.md"), "");
    yield* fileSystem.writeFileString(path.join(cwd, "notes", "daily", "standup.txt"), "");

    const searchIndex = yield* WorkspaceSearchIndex.make(cwd);
    const result = yield* searchIndex.search("standup", 50, "file");

    expect(result.entries).toEqual([{ kind: "file", path: "notes/daily/standup.md" }]);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

// Real fff: the native whole-word pattern must return what the plain search and the JS word check did.
it.live.each([
  { query: "needle", caseSensitive: true, expected: ["notes.md:1:0-6", "words.ts:2:0-6,8-14"] },
  { query: "NEEDLE", caseSensitive: false, expected: ["notes.md:1:0-6", "words.ts:2:0-6,8-14"] },
  // fff reads `*.ts` as a file constraint, which a regex built around the whole query would lose.
  { query: "*.ts needle", caseSensitive: true, expected: ["words.ts:2:0-6,8-14"] },
  // Plain search folds ASCII case only: `ſ` is not an `s`, and the Kelvin sign is not a `k`.
  { query: "s", caseSensitive: false, expected: ["fold.txt:2:0-1"] },
  { query: "k", caseSensitive: false, expected: ["fold.txt:4:0-1"] },
])("matches whole words in a real workspace for $query", ({ query, caseSensitive, expected }) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-search-whole-word-" });
    yield* fileSystem.writeFileString(
      path.join(cwd, "words.ts"),
      "needleSuffix\nneedle, needle.\n\u00e9needle\n",
    );
    yield* fileSystem.writeFileString(path.join(cwd, "notes.md"), "needle *.ts\n");
    yield* fileSystem.writeFileString(path.join(cwd, "fold.txt"), "\u017f\ns\n\u212a\nk\n");

    const searchIndex = yield* WorkspaceSearchIndex.make(cwd, "content");
    const result = yield* searchIndex.searchContents({
      query,
      limit: 500,
      caseSensitive,
      wholeWord: true,
      useRegex: false,
    });

    expect(
      result.matches
        .map(
          (match) =>
            `${match.path}:${match.lineNumber}:${match.matchRanges.map((range) => `${range.start}-${range.end}`).join(",")}`,
        )
        .toSorted(),
    ).toEqual(expected);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);
