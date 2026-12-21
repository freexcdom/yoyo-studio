import {
  ChatAttachmentId,
  EnvironmentId,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
} from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { prepareRoomDraftFiles, revokeRoomDraftAttachments } from "./attachments";
import { mergeClaimedAttachments } from "./useRoomsController";
import type { RoomMessageAttachment } from "./types";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("prepareRoomDraftFiles", () => {
  it("accepts regular non-image files and enforces the max attachment cap", async () => {
    const files = Array.from({ length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS + 2 }, (_, idx) => {
      return new File([`hello-${idx}`], `doc-${idx}.txt`, { type: "text/plain" });
    });

    const result = await prepareRoomDraftFiles(files, []);
    expect(result.accepted).toHaveLength(PROVIDER_SEND_TURN_MAX_ATTACHMENTS);
    expect(result.accepted[0]).toMatchObject({
      type: "file",
      name: "doc-0.txt",
      mimeType: "text/plain",
    });
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain(String(PROVIDER_SEND_TURN_MAX_ATTACHMENTS));
  });

  it("rejects empty files and unsupported image types while accepting valid files", async () => {
    const emptyFile = new File([], "empty.txt", { type: "text/plain" });
    const badImage = new File(["bytes"], "photo.jp2", { type: "image/jp2" });
    const goodDoc = new File(["# Title"], "notes.md", { type: "text/markdown" });

    const result = await prepareRoomDraftFiles([emptyFile, badImage, goodDoc], []);
    expect(result.accepted).toHaveLength(1);
    expect(result.accepted[0]?.name).toBe("notes.md");
    expect(result.errors).toHaveLength(2);
    expect(result.errors[0]).toContain("empty.txt");
    expect(result.errors[1]).toContain("photo.jp2");
  });

  it("enforces total image byte cap across existing and newly added attachments", async () => {
    const nearLimitExisting = [
      {
        type: "image" as const,
        mimeType: "image/png",
        sizeBytes: 80 * 1024 * 1024 - 5,
      },
    ];
    const extraImage = new File([new Uint8Array(100)], "extra.png", { type: "image/png" });
    const result = await prepareRoomDraftFiles([extraImage], nearLimitExisting);
    expect(result.accepted).toHaveLength(0);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("80 MiB");
  });

  it("revokes object URLs on draft cleanup", () => {
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    revokeRoomDraftAttachments([
      {
        id: "1",
        type: "image",
        name: "a.png",
        mimeType: "image/png",
        sizeBytes: 10,
        file: new File(["x"], "a.png", { type: "image/png" }),
        previewUrl: "blob:preview-1",
      },
      {
        id: "2",
        type: "file",
        name: "b.txt",
        mimeType: "text/plain",
        sizeBytes: 10,
        file: new File(["x"], "b.txt", { type: "text/plain" }),
      },
    ]);
    expect(revokeSpy).toHaveBeenCalledTimes(1);
    expect(revokeSpy).toHaveBeenCalledWith("blob:preview-1");
  });
});

describe("mergeClaimedAttachments", () => {
  const envA = EnvironmentId.make("env-a");
  const envB = EnvironmentId.make("env-b");

  it("matches claimed attachments by metadata (including SVG rename) even if reordered", () => {
    const existing: RoomMessageAttachment[] = [
      {
        id: "att-1",
        type: "file",
        name: "icon",
        mimeType: "image/svg+xml",
        sizeBytes: 120,
        uploads: [{ environmentId: envA, attachmentId: "pending-1" }],
      },
      {
        id: "att-2",
        type: "image",
        name: "shot.png",
        mimeType: "image/png",
        sizeBytes: 4096,
        uploads: [{ environmentId: envA, attachmentId: "pending-2" }],
      },
    ];

    const claimed = [
      {
        type: "image" as const,
        id: ChatAttachmentId.make("thread-1-shot"),
        name: "shot.png",
        mimeType: "image/png",
        sizeBytes: 4096,
      },
      {
        type: "file" as const,
        id: ChatAttachmentId.make("thread-1-icon-svg"),
        name: "icon.svg",
        mimeType: "image/svg+xml",
        sizeBytes: 120,
      },
    ];

    const merged = mergeClaimedAttachments(existing, envA, claimed);
    expect(merged).not.toBe(existing);
    expect(merged[0]?.uploads).toEqual([
      { environmentId: envA, attachmentId: "thread-1-icon-svg" },
    ]);
    expect(merged[1]?.uploads).toEqual([{ environmentId: envA, attachmentId: "thread-1-shot" }]);
  });

  it("is idempotent and keeps stable upload ordering across repeated multi-member projections", () => {
    const existing: RoomMessageAttachment[] = [
      {
        id: "att-1",
        type: "image",
        name: "shot.png",
        mimeType: "image/png",
        sizeBytes: 512,
        uploads: [
          { environmentId: envA, attachmentId: "thread-1-shot" },
          { environmentId: envB, attachmentId: "pending-b" },
        ],
      },
    ];

    // Another member on envA has its own permanent id; existing permanent id stays stable (no storage thrash).
    const sameEnvAgain = mergeClaimedAttachments(existing, envA, [
      {
        type: "image",
        id: ChatAttachmentId.make("thread-2-shot"),
        name: "shot.png",
        mimeType: "image/png",
        sizeBytes: 512,
      },
    ]);
    expect(sameEnvAgain).toBe(existing);

    // Upgrading envB keeps envA in slot 0 and upgrades envB in slot 1.
    const envBUpgraded = mergeClaimedAttachments(existing, envB, [
      {
        type: "image",
        id: ChatAttachmentId.make("thread-b-shot"),
        name: "shot.png",
        mimeType: "image/png",
        sizeBytes: 512,
      },
    ]);
    expect(envBUpgraded[0]?.uploads).toEqual([
      { environmentId: envA, attachmentId: "thread-1-shot" },
      { environmentId: envB, attachmentId: "thread-b-shot" },
    ]);
  });
});
