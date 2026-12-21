import { EnvironmentId, ExternalLauncherRevealTargetMissingError } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { describe, expect, it } from "vite-plus/test";

import {
  resolveFileContextMenuAbsolutePath,
  resolveFileContextMenuErrorDescription,
} from "./fileContextMenu";
import { m } from "./i18n/messages";

const BASE_TARGET = {
  environmentId: EnvironmentId.make("environment-local"),
  filePath: "src/index.ts",
  workspaceRoot: "/workspace/project",
};

describe("resolveFileContextMenuAbsolutePath", () => {
  it("strips the repository prefix when the repo root is nested in the workspace", () => {
    expect(
      resolveFileContextMenuAbsolutePath({
        ...BASE_TARGET,
        workspaceRoot: "/workspace/project/packages/app",
        repositoryRoot: "/workspace/project",
        filePath: "packages/app/src/index.ts",
      }),
    ).toBe("/workspace/project/packages/app/src/index.ts");
  });

  it("returns null for paths outside the workspace when a repository root is set", () => {
    expect(
      resolveFileContextMenuAbsolutePath({
        ...BASE_TARGET,
        workspaceRoot: "/workspace/project/packages/app",
        repositoryRoot: "/workspace/project",
        filePath: "other/src/index.ts",
      }),
    ).toBeNull();
  });

  it("rejects absolute paths without a workspace root, matching diff path resolution", () => {
    expect(
      resolveFileContextMenuAbsolutePath({
        ...BASE_TARGET,
        workspaceRoot: undefined,
        filePath: "/absolute/src/index.ts",
      }),
    ).toBeNull();
  });
});

describe("resolveFileContextMenuErrorDescription", () => {
  it("formats localized missing-path copy for RPC fallback ExternalLauncherRevealTargetMissingError", () => {
    const missingPath = "/home/wsl/deleted-worktree/README.md";
    const cause = Cause.fail(
      new ExternalLauncherRevealTargetMissingError({
        editor: "file-manager",
        target: missingPath,
      }),
    );

    expect(resolveFileContextMenuErrorDescription(cause, missingPath, m)).toBe(
      `No file or folder exists at ${missingPath}`,
    );
  });

  it("keeps the bare path for non-missing RPC errors", () => {
    const targetPath = "/home/wsl/repo/README.md";
    expect(
      resolveFileContextMenuErrorDescription(Cause.fail(new Error("spawn failed")), targetPath, m),
    ).toBe(targetPath);
  });
});
