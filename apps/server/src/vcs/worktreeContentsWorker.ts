// @effect-diagnostics nodeBuiltinImport:off -- isolated CLI worker; no server runtime is loaded here.
import type * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/**
 * Electron 44's rm on Windows stops at a read-only file, such as a Git object, and at a hard link
 * to a library another program has loaded, such as one from uv's or pnpm's cache. unlink deletes
 * both without modifying the shared hard-link target.
 */
async function deleteTree(fs: typeof NodeFS.promises, target: string) {
  const remove = () => fs.rm(target, { recursive: true, force: true, maxRetries: 3 });
  const unlinkFiles = async (entryPath: string): Promise<void> => {
    try {
      const stat = await fs.lstat(entryPath);
      if (stat.isDirectory()) {
        if (!(stat.mode & 0o200)) await fs.chmod(entryPath, stat.mode | 0o200);
        for (const name of await fs.readdir(entryPath)) {
          await unlinkFiles(NodePath.join(entryPath, name));
        }
      } else {
        await fs.unlink(entryPath);
      }
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
    }
  };
  try {
    await remove();
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== "EPERM") throw cause;
    await unlinkFiles(target);
    await remove();
  }
}

/** Deletes everything in a worktree but its `.git` file, one entry at a time, stopping at the first failure. */
export async function removeWorktreeContents(worktreePath: string) {
  // Electron's `node:fs` never unlinks `.asar` files; `original-fs` is its unpatched fs.
  const fs = (
    (process.getBuiltinModule("original-fs") as typeof NodeFS | undefined) ??
    process.getBuiltinModule("node:fs")
  ).promises;
  const isGitEntry = (name: string) =>
    NodePath.sep === "\\" ? name.toLowerCase() === ".git" : name === ".git";
  for (const name of await fs.readdir(worktreePath)) {
    if (!isGitEntry(name)) await deleteTree(fs, NodePath.join(worktreePath, name));
  }
}
