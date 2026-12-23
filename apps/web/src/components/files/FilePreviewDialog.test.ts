import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const { settings, openFile, markUserAction } = vi.hoisted(() => ({
  settings: { fileLinkOpenTarget: "dialog" as "dialog" | "panel" },
  openFile: vi.fn(),
  markUserAction: vi.fn(),
}));

vi.mock("../../hooks/useSettings", () => ({
  getClientSettings: () => settings,
}));

vi.mock("../../rightPanelStore", () => ({
  rightPanelHostRef: <T>(ref: T) => ref,
  useRightPanelStore: {
    getState: () => ({ openFile, markUserAction }),
    subscribe: () => () => {},
  },
}));

import { openFileLinkFromChat } from "./FilePreviewDialog";

const threadRef = {
  environmentId: EnvironmentId.make("file-preview-dialog-test"),
  threadId: ThreadId.make("thread-1"),
};

describe("openFileLinkFromChat", () => {
  afterEach(() => {
    settings.fileLinkOpenTarget = "dialog";
    openFile.mockReset();
    markUserAction.mockReset();
  });

  it("opens regular files in the dialog by default without touching the right panel", () => {
    openFileLinkFromChat(threadRef, "src/app.ts", 42);

    expect(openFile).not.toHaveBeenCalled();
    expect(markUserAction).toHaveBeenCalledWith(threadRef);
  });

  it("opens directories in the right panel even when dialog mode is selected", () => {
    openFileLinkFromChat(threadRef, ".", undefined);
    openFileLinkFromChat(threadRef, "src/components/", undefined);
    openFileLinkFromChat(threadRef, "src\\components\\", undefined);

    expect(openFile).toHaveBeenCalledTimes(3);
    expect(openFile).toHaveBeenNthCalledWith(1, threadRef, ".", undefined);
    expect(openFile).toHaveBeenNthCalledWith(2, threadRef, "src/components/", undefined);
    expect(openFile).toHaveBeenNthCalledWith(3, threadRef, "src\\components\\", undefined);
  });

  it("opens files in the right panel when fileLinkOpenTarget is set to panel", () => {
    settings.fileLinkOpenTarget = "panel";

    openFileLinkFromChat(threadRef, "README.md", 10);

    expect(openFile).toHaveBeenCalledExactlyOnceWith(threadRef, "README.md", 10);
    expect(markUserAction).not.toHaveBeenCalled();
  });
});
