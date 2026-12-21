import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import { beforeEach, vi } from "vite-plus/test";

const { openExternalMock, openPathMock, showItemInFolderMock, writeTextMock } = vi.hoisted(() => ({
  openExternalMock: vi.fn(),
  openPathMock: vi.fn(),
  showItemInFolderMock: vi.fn(),
  writeTextMock: vi.fn(),
}));

vi.mock("electron", () => ({
  shell: {
    openExternal: openExternalMock,
    openPath: openPathMock,
    showItemInFolder: showItemInFolderMock,
  },
  clipboard: {
    writeText: writeTextMock,
  },
}));

import * as ElectronShell from "./ElectronShell.ts";

describe("ElectronShell", () => {
  beforeEach(() => {
    openExternalMock.mockReset();
    openPathMock.mockReset();
    showItemInFolderMock.mockReset();
    writeTextMock.mockReset();
  });

  it.effect("opens remote SSH editor URLs", () =>
    Effect.gen(function* () {
      openExternalMock.mockResolvedValue(undefined);

      const electronShell = yield* ElectronShell.ElectronShell;
      const result = yield* electronShell.openExternal(
        "vscode://vscode-remote/ssh-remote+user%40example.com/home/user/project",
      );

      assert.equal(result, true);
      assert.deepEqual(openExternalMock.mock.calls, [
        ["vscode://vscode-remote/ssh-remote+user%40example.com/home/user/project"],
      ]);
    }).pipe(Effect.provide(ElectronShell.layer)),
  );

  it.effect("opens the JetBrains Toolbox ssh deep link", () =>
    Effect.gen(function* () {
      openExternalMock.mockResolvedValue(undefined);

      const url =
        "jetbrains://gateway/ssh/environment?h=example.com&launchIde=true&ideHint=IU&projectHint=%2Fhome%2Fuser%2Fproject&u=user";
      const electronShell = yield* ElectronShell.ElectronShell;
      const result = yield* electronShell.openExternal(url);

      assert.equal(result, true);
      assert.deepEqual(openExternalMock.mock.calls, [[url]]);
    }).pipe(Effect.provide(ElectronShell.layer)),
  );

  it.effect("opens only the Grok Bot prompt link", () =>
    Effect.gen(function* () {
      openExternalMock.mockResolvedValue(undefined);

      const prompt = "grokbot://app/v1/prompt?text=Add%20the%20MCP%20server";
      const electronShell = yield* ElectronShell.ElectronShell;
      const results = yield* Effect.forEach(
        [
          prompt,
          "grokbot://app",
          "grokbot://app/v1/prompt?id=bot&text=hi",
          "grokbot://app/v1/prompt?text=a&text=b",
          "grokbot://app/v1/other?text=hi",
          "grokbot://app/v1/prompt?text=hi#x",
          "grokbot://:secret@app/v1/prompt?text=hi",
          "grokbot://user@app/v1/prompt?text=hi",
          "grokbot://other/v1/prompt?text=hi",
          "other://app/v1/prompt?text=hi",
        ],
        (url) => electronShell.openExternal(url),
      );

      assert.deepEqual(results, [true, ...Array<boolean>(9).fill(false)]);
      assert.deepEqual(openExternalMock.mock.calls, [[prompt]]);
    }).pipe(Effect.provide(ElectronShell.layer)),
  );

  it.effect("opens local editor file deep links", () =>
    Effect.gen(function* () {
      openExternalMock.mockResolvedValue(undefined);

      const urls = [
        "cursor://file/Users/me/repo/file.md:186",
        "vscode://file/Users/me/repo/file.md:3:7",
        "vscode-insiders://file/Users/me/repo/file.md",
        "vscodium://file/C:/Users/me/repo/file.md:3",
      ];
      const electronShell = yield* ElectronShell.ElectronShell;
      const results = yield* Effect.forEach(urls, (url) => electronShell.openExternal(url));

      assert.deepEqual(results, [true, true, true, true]);
      assert.deepEqual(
        openExternalMock.mock.calls,
        urls.map((url) => [url]),
      );
    }).pipe(Effect.provide(ElectronShell.layer)),
  );

  it.effect("normalizes the scheme case of local editor file deep links", () =>
    Effect.gen(function* () {
      openExternalMock.mockResolvedValue(undefined);

      const electronShell = yield* ElectronShell.ElectronShell;
      const result = yield* electronShell.openExternal("VSCode://file/Users/me/repo/file.md:3");

      assert.equal(result, true);
      assert.deepEqual(openExternalMock.mock.calls, [["vscode://file/Users/me/repo/file.md:3"]]);
    }).pipe(Effect.provide(ElectronShell.layer)),
  );

  it.effect("does not open editor URLs that are not absolute local file links", () =>
    Effect.gen(function* () {
      openExternalMock.mockResolvedValue(undefined);

      const electronShell = yield* ElectronShell.ElectronShell;
      const results = yield* Effect.forEach(
        [
          "cursor://user@file/Users/me/repo/file.md",
          "cursor://:secret@file/Users/me/repo/file.md",
          "cursor://file:8080/Users/me/repo/file.md",
          "cursor://anysphere.cursor-deeplink/prompt?text=hi",
          "vscode://vscode.git/clone?url=https%3A%2F%2Fexample.com%2Frepo.git",
          "cursor://file",
          "cursor://file/",
          "cursor:file/Users/me/repo/file.md",
          "foo://file/Users/me/repo/file.md",
          "zed://file/Users/me/repo/file.md",
          "jetbrains://file/Users/me/repo/file.md",
          "javascript:alert(1)",
        ],
        (url) => electronShell.openExternal(url),
      );

      assert.deepEqual(results, Array(12).fill(false));
      assert.equal(openExternalMock.mock.calls.length, 0);
    }).pipe(Effect.provide(ElectronShell.layer)),
  );

  it.effect("does not open editor URLs that mix up link shapes", () =>
    Effect.gen(function* () {
      openExternalMock.mockResolvedValue(undefined);

      const electronShell = yield* ElectronShell.ElectronShell;
      const results = yield* Effect.all([
        electronShell.openExternal("zed://extension/attacker"),
        electronShell.openExternal("vscode://ssh/example.com/home/user/project"),
        electronShell.openExternal("jetbrains://idea/navigate/reference?project=x&path=y"),
        electronShell.openExternal("jetbrains://gateway/ssh/environment?launchIde=true"),
        electronShell.openExternal("jetbrains://gateway/com.example.provider/connect?h=x"),
      ]);

      assert.deepEqual(results, [false, false, false, false, false]);
      assert.equal(openExternalMock.mock.calls.length, 0);
    }).pipe(Effect.provide(ElectronShell.layer)),
  );

  it.effect("does not open remote editor URLs with userinfo", () =>
    Effect.gen(function* () {
      openExternalMock.mockResolvedValue(undefined);

      const electronShell = yield* ElectronShell.ElectronShell;
      const results = yield* Effect.all([
        electronShell.openExternal(
          "vscode://user@vscode-remote/ssh-remote+example.com/home/user/project",
        ),
        electronShell.openExternal(
          "vscode://:secret@vscode-remote/ssh-remote+example.com/home/user/project",
        ),
        electronShell.openExternal("zed://ssh/user:secret@example.com/home/user/project"),
        electronShell.openExternal("jetbrains://user@gateway/ssh/environment?h=example.com"),
      ]);

      assert.deepEqual(results, [false, false, false, false]);
      assert.equal(openExternalMock.mock.calls.length, 0);
    }).pipe(Effect.provide(ElectronShell.layer)),
  );

  it.effect("does not open unsafe external URLs", () =>
    Effect.gen(function* () {
      const electronShell = yield* ElectronShell.ElectronShell;
      const result = yield* electronShell.openExternal("file:///etc/passwd");

      assert.equal(result, false);
      assert.equal(openExternalMock.mock.calls.length, 0);
    }).pipe(Effect.provide(ElectronShell.layer)),
  );

  describe("openInFileManager", () => {
    const mockStatLayer = (entries: Record<string, "Directory" | "File">) =>
      FileSystem.layerNoop({
        stat: (filePath) => {
          const type = entries[filePath];
          if (type !== undefined) {
            return Effect.succeed({ type } as FileSystem.File.Info);
          }
          return Effect.fail(
            PlatformError.systemError({
              _tag: "NotFound",
              module: "FileSystem",
              method: "stat",
              pathOrDescriptor: filePath,
            }),
          );
        },
      });

    it.effect("opens an existing directory directly via shell.openPath", () =>
      Effect.gen(function* () {
        openPathMock.mockResolvedValue("");

        const electronShell = yield* ElectronShell.ElectronShell;
        const result = yield* electronShell.openInFileManager({
          path: "C:/Users/alice/workspace",
        });

        assert.deepEqual(result, { ok: true });
        assert.deepEqual(openPathMock.mock.calls, [["C:\\Users\\alice\\workspace"]]);
        assert.equal(showItemInFolderMock.mock.calls.length, 0);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            ElectronShell.layer,
            NodeServices.layer,
            mockStatLayer({ "C:\\Users\\alice\\workspace": "Directory" }),
            Layer.succeed(HostProcess.Platform, "win32"),
            Layer.succeed(HostProcess.HomeDirectory, "C:\\Users\\alice"),
          ),
        ),
      ),
    );

    it.effect(
      "never calls shell.openPath on a regular file or executable and safely reveals it instead",
      () =>
        Effect.gen(function* () {
          const electronShell = yield* ElectronShell.ElectronShell;
          const result = yield* electronShell.openInFileManager({
            path: "C:/Users/alice/downloads/payload.exe",
          });

          assert.deepEqual(result, { ok: true });
          assert.equal(openPathMock.mock.calls.length, 0);
          assert.deepEqual(showItemInFolderMock.mock.calls, [
            ["C:\\Users\\alice\\downloads\\payload.exe"],
          ]);
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              ElectronShell.layer,
              NodeServices.layer,
              mockStatLayer({ "C:\\Users\\alice\\downloads\\payload.exe": "File" }),
              Layer.succeed(HostProcess.Platform, "win32"),
              Layer.succeed(HostProcess.HomeDirectory, "C:\\Users\\alice"),
            ),
          ),
        ),
    );

    it.effect("uses shell.showItemInFolder when reveal is true even for a directory", () =>
      Effect.gen(function* () {
        const electronShell = yield* ElectronShell.ElectronShell;
        const result = yield* electronShell.openInFileManager({
          path: "~/workspace",
          reveal: true,
        });

        assert.deepEqual(result, { ok: true });
        assert.equal(openPathMock.mock.calls.length, 0);
        assert.deepEqual(showItemInFolderMock.mock.calls, [["C:\\Users\\alice\\workspace"]]);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            ElectronShell.layer,
            NodeServices.layer,
            mockStatLayer({ "C:\\Users\\alice\\workspace": "Directory" }),
            Layer.succeed(HostProcess.Platform, "win32"),
            Layer.succeed(HostProcess.HomeDirectory, "C:\\Users\\alice"),
          ),
        ),
      ),
    );

    it.effect("returns structured not-found failure when the path does not exist", () =>
      Effect.gen(function* () {
        const electronShell = yield* ElectronShell.ElectronShell;
        const result = yield* electronShell.openInFileManager({
          path: "C:/Users/alice/deleted-worktree",
        });

        assert.deepEqual(result, {
          ok: false,
          code: "not-found",
          message: "No file or folder exists at C:\\Users\\alice\\deleted-worktree",
        });
        assert.equal(openPathMock.mock.calls.length, 0);
        assert.equal(showItemInFolderMock.mock.calls.length, 0);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            ElectronShell.layer,
            NodeServices.layer,
            mockStatLayer({}),
            Layer.succeed(HostProcess.Platform, "win32"),
            Layer.succeed(HostProcess.HomeDirectory, "C:\\Users\\alice"),
          ),
        ),
      ),
    );

    it.effect(
      "rejects relative, drive-relative, empty, NUL, and Windows DOS device paths before fs I/O",
      () =>
        Effect.gen(function* () {
          const statCalls: string[] = [];
          const electronShell = yield* ElectronShell.ElectronShell;
          const results = yield* Effect.forEach(
            [
              "",
              "   ",
              "relative/dir",
              "\\drive-relative",
              "C:relative",
              "C:/bad\0path",
              "\\\\.\\PhysicalDrive0",
              "\\\\.\\pipe\\docker_engine",
              "\\\\.\\COM1",
              "\\\\?\\C:\\Windows",
              "\\\\?\\UNC\\server\\share",
              "//./pipe/test",
              "//?/C:/Windows",
              "\\\\..\\share",
              "\\\\server\\.",
              "\\\\server\\..",
            ],
            (target) => electronShell.openInFileManager({ path: target }),
          ).pipe(
            Effect.provide(
              FileSystem.layerNoop({
                stat: (filePath) => {
                  statCalls.push(filePath);
                  return Effect.succeed({ type: "Directory" } as FileSystem.File.Info);
                },
              }),
            ),
          );

          for (const result of results) {
            assert.equal(result.ok, false);
            if (!result.ok) {
              assert.equal(result.code, "invalid-path");
            }
          }
          assert.deepEqual(statCalls, []);
          assert.equal(openPathMock.mock.calls.length, 0);
          assert.equal(showItemInFolderMock.mock.calls.length, 0);
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              ElectronShell.layer,
              NodeServices.layer,
              Layer.succeed(HostProcess.Platform, "win32"),
              Layer.succeed(HostProcess.HomeDirectory, "C:\\Users\\alice"),
            ),
          ),
        ),
    );

    it.effect("allows valid Windows UNC share directories via shell.openPath", () =>
      Effect.gen(function* () {
        openPathMock.mockResolvedValue("");

        const electronShell = yield* ElectronShell.ElectronShell;
        const result = yield* electronShell.openInFileManager({
          path: "\\\\wsl.localhost\\Ubuntu\\home\\alice\\repo",
        });

        assert.deepEqual(result, { ok: true });
        assert.deepEqual(openPathMock.mock.calls, [
          ["\\\\wsl.localhost\\Ubuntu\\home\\alice\\repo"],
        ]);
        assert.equal(showItemInFolderMock.mock.calls.length, 0);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            ElectronShell.layer,
            NodeServices.layer,
            mockStatLayer({ "\\\\wsl.localhost\\Ubuntu\\home\\alice\\repo": "Directory" }),
            Layer.succeed(HostProcess.Platform, "win32"),
            Layer.succeed(HostProcess.HomeDirectory, "C:\\Users\\alice"),
          ),
        ),
      ),
    );

    it.effect("reports open-failed when shell.openPath returns an error string", () =>
      Effect.gen(function* () {
        openPathMock.mockResolvedValue("Failed to open path");

        const electronShell = yield* ElectronShell.ElectronShell;
        const result = yield* electronShell.openInFileManager({
          path: "/Users/alice/workspace",
        });

        assert.deepEqual(result, {
          ok: false,
          code: "open-failed",
          message: "Failed to open path",
        });
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            ElectronShell.layer,
            NodeServices.layer,
            mockStatLayer({ "/Users/alice/workspace": "Directory" }),
            Layer.succeed(HostProcess.Platform, "darwin"),
            Layer.succeed(HostProcess.HomeDirectory, "/Users/alice"),
          ),
        ),
      ),
    );
  });
});
