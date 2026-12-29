// @effect-diagnostics nodeBuiltinImport:off -- tests isolated CLI worker that uses node:fs directly.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { removeWorktreeContents } from "./worktreeContentsWorker.ts";

const tempDirs: Array<string> = [];

function makeTempDir(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

describe("removeWorktreeContents", () => {
  it("removes a worktree holding a hard link when fs.rm fails with EPERM while preserving .git and cache target", async () => {
    const worktreePath = makeTempDir("t3-worktree-");
    const cacheDir = makeTempDir("t3-cache-");
    const cachedLib = NodePath.join(cacheDir, "lib.pyd");
    const venvDir = NodePath.join(worktreePath, ".venv");
    const linkedLib = NodePath.join(venvDir, "lib.pyd");

    NodeFS.writeFileSync(cachedLib, "library\n", "utf8");
    NodeFS.writeFileSync(NodePath.join(worktreePath, ".git"), "gitdir: elsewhere\n", "utf8");
    NodeFS.mkdirSync(venvDir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(venvDir, "app.py"), "content\n", "utf8");
    NodeFS.linkSync(cachedLib, linkedLib);

    const fsPromises = (
      (process.getBuiltinModule("original-fs") as typeof NodeFS | undefined) ??
      process.getBuiltinModule("node:fs")
    ).promises;
    const originalRm = fsPromises.rm.bind(fsPromises);
    vi.spyOn(fsPromises, "rm").mockImplementation(async (target, options) => {
      if (NodeFS.existsSync(linkedLib)) {
        throw Object.assign(new Error("EPERM, Permission denied"), { code: "EPERM" });
      }
      return originalRm(target, options);
    });

    await removeWorktreeContents(worktreePath);

    expect(NodeFS.readdirSync(worktreePath)).toEqual([".git"]);
    expect(NodeFS.readFileSync(cachedLib, "utf8")).toBe("library\n");
  });
});
