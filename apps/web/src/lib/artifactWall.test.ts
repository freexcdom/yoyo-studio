import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import type { TimelineEntry, WorkLogEntry } from "../session-logic";
import type {
  RoomAssistantMessage,
  RoomTimelineMessage,
  RoomUserMessage,
} from "../state/rooms/types";
import {
  countArtifactWallItems,
  extractArtifactsFromMarkdown,
  extractRoomArtifacts,
  extractThreadArtifacts,
  filterArtifactWallItems,
  formatArtifactComposerReference,
  insertArtifactReferenceIntoDraft,
  matchesArtifactFilter,
} from "./artifactWall";

const ENV_ID = EnvironmentId.make("env-1");
const THREAD_ID = ThreadId.make("thread-1");

describe("artifactWall", () => {
  it("extracts and deduplicates files, images, reports, code blocks, and links in single-thread timelines", () => {
    const workEntry: WorkLogEntry = {
      id: "work-1",
      createdAt: "2026-11-28T10:00:00.000Z",
      label: "Edited files",
      tone: "tool",
      itemType: "file_change",
      changedFiles: ["/repo/apps/web/src/lib/replyStyle.ts"],
      viewedImagePath: "/repo/docs/preview.png",
    };

    const entries: TimelineEntry[] = [
      {
        id: "tl-work",
        kind: "work",
        createdAt: "2026-11-28T10:00:00.000Z",
        entry: workEntry,
      },
      {
        id: "tl-msg-1",
        kind: "message",
        createdAt: "2026-11-28T10:01:00.000Z",
        message: {
          id: MessageId.make("msg-1"),
          role: "assistant",
          runId: null,
          text: [
            "# Wave 9 Delivery Summary",
            "",
            "## Changes",
            "Updated `apps/web/src/lib/replyStyle.ts` and linked [design spec](https://example.com/spec).",
            "Also saved ![UI shot](docs/preview.png).",
            "",
            "```ts",
            "export function greet(name: string) {",
            "  const clean = name.trim();",
            "  return `Hello, ${clean}!`;",
            "}",
            "```",
            "",
            "## Verification",
            "- Unit tests green across all workspaces",
            "- Typecheck and lint passed cleanly with zero warnings",
            "- Ready for Stage 2 UI handoff and independent QA review.",
          ].join("\n"),
          createdAt: "2026-11-28T10:01:00.000Z",
          updatedAt: "2026-11-28T10:01:00.000Z",
          streaming: false,
        },
      },
    ];

    const items = extractThreadArtifacts({
      entries,
      workspaceRoot: "/repo",
      environmentId: ENV_ID,
      threadId: THREAD_ID,
    });

    const fileItem = items.find((item) => item.kind === "file");
    expect(fileItem?.filePath).toBe("apps/web/src/lib/replyStyle.ts");
    expect(fileItem?.mentionCount).toBe(2); // deduped across workEntry + markdown

    const imageItem = items.find((item) => item.kind === "image");
    expect(imageItem?.filePath).toBe("docs/preview.png");
    expect(imageItem?.mentionCount).toBe(2);

    expect(
      items.some((item) => item.kind === "link" && item.url === "https://example.com/spec"),
    ).toBe(true);
    expect(items.some((item) => item.kind === "code" && item.language === "ts")).toBe(true);
    expect(
      items.some((item) => item.kind === "report" && item.title === "Wave 9 Delivery Summary"),
    ).toBe(true);

    const counts = countArtifactWallItems(items);
    expect(counts).toEqual({ all: 5, file: 1, image: 1, report: 3 });
    expect(filterArtifactWallItems(items, "file")).toHaveLength(1);
    expect(filterArtifactWallItems(items, "image")).toHaveLength(1);
    expect(filterArtifactWallItems(items, "report")).toHaveLength(3);
    expect(filterArtifactWallItems(items, "file", "replyStyle")).toHaveLength(1);
    expect(filterArtifactWallItems(items, "all", "replyStyle")).toHaveLength(2);
    expect(matchesArtifactFilter({ kind: "code" }, "report")).toBe(true);
  });

  it("aggregates room artifacts with member alias attribution and ignores streaming drafts", () => {
    const userMsg: RoomUserMessage = {
      id: "u-1",
      kind: "user",
      text: "Review the mockup",
      createdAt: "2026-11-28T10:00:00.000Z",
      targetMemberKeys: ["dev"],
      broadcastAll: false,
      routedToDefaultOwner: false,
      deliveries: [],
      attachments: [
        {
          id: "att-img",
          type: "image",
          name: "wireframe.png",
          mimeType: "image/png",
          sizeBytes: 2048,
          uploads: [{ environmentId: ENV_ID, attachmentId: "uploaded-1" }],
        },
      ],
    };
    const devReply: RoomAssistantMessage = {
      id: "a-1",
      kind: "assistant",
      memberKey: "dev",
      alias: "核心研发",
      ref: { environmentId: ENV_ID, threadId: THREAD_ID },
      runId: "run-1",
      sourceItemId: "item-1",
      triggerUserMessageId: "u-1",
      fromStandaloneThread: false,
      text: "Implemented `apps/web/src/state/rooms/antiFlood.ts` with full coverage.",
      streaming: false,
      createdAt: "2026-11-28T10:02:00.000Z",
    };
    const streamingReply: RoomAssistantMessage = {
      ...devReply,
      id: "a-2",
      text: "Still typing `apps/web/src/tmp.ts`...",
      streaming: true,
    };

    const timeline: RoomTimelineMessage[] = [userMsg, devReply, streamingReply];
    const items = extractRoomArtifacts({ timeline });

    expect(
      items.find((item) => item.filePath === "apps/web/src/state/rooms/antiFlood.ts")?.sourceAlias,
    ).toBe("核心研发");
    expect(items.some((item) => item.title === "wireframe.png" && item.kind === "image")).toBe(
      true,
    );
    expect(items.some((item) => item.filePath === "apps/web/src/tmp.ts")).toBe(false);
  });

  it("formats quote-back references and inserts them cleanly into existing drafts", () => {
    const [fileArtifact] = extractArtifactsFromMarkdown({
      text: "Check `apps/web/src/lib/commandHumanizer.ts`",
      createdAt: "2026-11-28T10:00:00.000Z",
      sourceMessageId: "m-1",
      sourceRole: "assistant",
      sourceAlias: "审核官",
    });
    expect(fileArtifact).toBeDefined();
    expect(formatArtifactComposerReference(fileArtifact!)).toBe(
      "`apps/web/src/lib/commandHumanizer.ts`",
    );
    expect(formatArtifactComposerReference(fileArtifact!, { targetAlias: "设计神" })).toBe(
      "@设计神 `apps/web/src/lib/commandHumanizer.ts`",
    );
    expect(insertArtifactReferenceIntoDraft("", fileArtifact!)).toBe(
      "`apps/web/src/lib/commandHumanizer.ts` ",
    );
    expect(insertArtifactReferenceIntoDraft("请继续优化", fileArtifact!)).toBe(
      "请继续优化 `apps/web/src/lib/commandHumanizer.ts` ",
    );
  });

  it("keeps same-path room artifacts separate across different members and environments while preserving POSIX case", () => {
    const envA = EnvironmentId.make("env-a");
    const envB = EnvironmentId.make("env-b");
    const threadA = ThreadId.make("thread-a");
    const threadB = ThreadId.make("thread-b");

    const memberAFirst: RoomAssistantMessage = {
      id: "a-1",
      kind: "assistant",
      memberKey: `${envA}:${threadA}`,
      alias: "后端A",
      ref: { environmentId: envA, threadId: threadA },
      runId: "run-a-1",
      sourceItemId: "item-a-1",
      triggerUserMessageId: "u-1",
      fromStandaloneThread: false,
      text: "Wrote `docs/result.md` and `docs/Report.md`.",
      streaming: false,
      createdAt: "2026-11-28T10:00:00.000Z",
    };
    const memberASecond: RoomAssistantMessage = {
      ...memberAFirst,
      id: "a-2",
      sourceItemId: "item-a-2",
      text: "Updated `docs/result.md` and `docs/report.md`.",
      createdAt: "2026-11-28T10:01:00.000Z",
    };
    const memberBReply: RoomAssistantMessage = {
      id: "b-1",
      kind: "assistant",
      memberKey: `${envB}:${threadB}`,
      alias: "前端B",
      ref: { environmentId: envB, threadId: threadB },
      runId: "run-b-1",
      sourceItemId: "item-b-1",
      triggerUserMessageId: "u-1",
      fromStandaloneThread: false,
      text: "Generated my own `docs/result.md`.",
      streaming: false,
      createdAt: "2026-11-28T10:02:00.000Z",
    };

    const items = extractRoomArtifacts({
      timeline: [memberAFirst, memberASecond, memberBReply],
      workspaceRoot: "/home/dev/repo",
    });

    const resultCards = items.filter((item) => item.filePath === "docs/result.md");
    expect(resultCards).toHaveLength(2);

    const cardA = resultCards.find((item) => item.sourceAlias === "后端A");
    const cardB = resultCards.find((item) => item.sourceAlias === "前端B");
    expect(cardA).toMatchObject({
      environmentId: envA,
      threadId: threadA,
      sourceMessageId: "a-1",
      sourceMemberKey: `${envA}:${threadA}`,
      mentionCount: 2,
    });
    expect(cardB).toMatchObject({
      environmentId: envB,
      threadId: threadB,
      sourceMessageId: "b-1",
      sourceMemberKey: `${envB}:${threadB}`,
      mentionCount: 1,
    });
    expect(formatArtifactComposerReference(cardA!, { targetAlias: cardA!.sourceAlias })).toBe(
      "@后端A `docs/result.md`",
    );
    expect(formatArtifactComposerReference(cardB!, { targetAlias: cardB!.sourceAlias })).toBe(
      "@前端B `docs/result.md`",
    );

    // POSIX workspace preserves case distinction between Report.md and report.md
    const reportCards = items.filter(
      (item) => item.filePath === "docs/Report.md" || item.filePath === "docs/report.md",
    );
    expect(reportCards).toHaveLength(2);
  });

  it("preserves leading slash on Unix file:/// URIs and folds Windows drive paths cleanly", () => {
    const unixInside = extractArtifactsFromMarkdown({
      text: "See [report](file:///home/test/worktree/docs/Report.md)",
      createdAt: "2026-11-28T10:00:00.000Z",
      sourceMessageId: "m-unix-1",
      sourceRole: "assistant",
      workspaceRoot: "/home/test/worktree",
    });
    expect(unixInside.find((item) => item.kind === "file")?.filePath).toBe("docs/Report.md");

    const unixOutside = extractArtifactsFromMarkdown({
      text: "See [other](file:///var/log/t3/output.md)",
      createdAt: "2026-11-28T10:00:00.000Z",
      sourceMessageId: "m-unix-2",
      sourceRole: "assistant",
      workspaceRoot: "/home/test/worktree",
    });
    expect(unixOutside.find((item) => item.kind === "file")?.filePath).toBe(
      "/var/log/t3/output.md",
    );

    const winCaseFold = extractArtifactsFromMarkdown({
      text: "Check [a](file:///C:/Repo/docs/Report.md) and `docs/report.md`",
      createdAt: "2026-11-28T10:00:00.000Z",
      sourceMessageId: "m-win-1",
      sourceRole: "assistant",
      workspaceRoot: "C:\\Repo",
    });
    const winFiles = winCaseFold.filter((item) => item.kind === "file");
    expect(winFiles).toHaveLength(1);
    expect(winFiles[0]?.filePath).toBe("docs/Report.md");
    expect(winFiles[0]?.mentionCount).toBe(2);
  });

  it("prefers permanent attachment uploads, retains all replicas, and respects connected environments", () => {
    const envOffline = EnvironmentId.make("env-offline");
    const envOnline = EnvironmentId.make("env-online");
    const userMsg: RoomUserMessage = {
      id: "u-img",
      kind: "user",
      text: "Check screenshot",
      createdAt: "2026-11-28T10:00:00.000Z",
      targetMemberKeys: ["dev"],
      broadcastAll: false,
      routedToDefaultOwner: false,
      deliveries: [],
      attachments: [
        {
          id: "att-1",
          type: "image",
          name: "screen.png",
          mimeType: "image/png",
          sizeBytes: 4096,
          uploads: [
            { environmentId: envOffline, attachmentId: "pending-upload-1" },
            { environmentId: envOffline, attachmentId: "thread-att-offline-1" },
            { environmentId: envOnline, attachmentId: "thread-att-online-1" },
          ],
        },
      ],
    };

    const items = extractRoomArtifacts({
      timeline: [userMsg],
      connectedEnvironmentIds: new Set([envOnline]),
    });
    const img = items.find((item) => item.kind === "image");
    expect(img).toMatchObject({
      attachmentId: "thread-att-online-1",
      environmentId: envOnline,
      mimeType: "image/png",
    });
    expect(img?.attachmentUploads).toEqual([
      { environmentId: envOnline, attachmentId: "thread-att-online-1" },
      { environmentId: envOffline, attachmentId: "thread-att-offline-1" },
      { environmentId: envOffline, attachmentId: "pending-upload-1" },
    ]);
  });

  it("resolves per-member workspace roots independently for nested and mixed Windows/Linux members", () => {
    const envWin = EnvironmentId.make("env-win");
    const envLinux = EnvironmentId.make("env-linux");
    const threadRoot = ThreadId.make("thread-root");
    const threadChild = ThreadId.make("thread-child");
    const rootKey = `${envWin}:${threadRoot}`;
    const childKey = `${envLinux}:${threadChild}`;

    const rootMemberMsg: RoomAssistantMessage = {
      id: "m-root",
      kind: "assistant",
      memberKey: rootKey,
      alias: "Lead",
      ref: { environmentId: envWin, threadId: threadRoot },
      runId: "run-1",
      sourceItemId: "item-1",
      triggerUserMessageId: "u-1",
      fromStandaloneThread: false,
      text: "Checked [spec](file:///C:/Repo/docs/Spec.md) and `docs/spec.md`.",
      streaming: false,
      createdAt: "2026-11-28T10:00:00.000Z",
    };
    const childMemberMsg: RoomAssistantMessage = {
      id: "m-child",
      kind: "assistant",
      memberKey: childKey,
      alias: "Dev",
      ref: { environmentId: envLinux, threadId: threadChild },
      runId: "run-2",
      sourceItemId: "item-2",
      triggerUserMessageId: "u-1",
      fromStandaloneThread: false,
      text: "Generated [report](file:///repo/child/docs/Report.md) and `docs/report.md`.",
      streaming: false,
      createdAt: "2026-11-28T10:01:00.000Z",
    };

    const items = extractRoomArtifacts({
      timeline: [rootMemberMsg, childMemberMsg],
      workspaceRootByMemberKey: {
        [rootKey]: "C:\\Repo",
        [childKey]: "/repo/child",
      },
    });

    // Windows member folds case into 1 card
    const winFiles = items.filter(
      (item) => item.sourceMemberKey === rootKey && item.kind === "file",
    );
    expect(winFiles).toHaveLength(1);
    expect(winFiles[0]?.filePath).toBe("docs/Spec.md");

    // Linux child member strips `/repo/child` (NOT `/repo`) and preserves Report.md vs report.md
    const linuxFiles = items.filter(
      (item) => item.sourceMemberKey === childKey && item.kind === "file",
    );
    expect(linuxFiles.map((item) => item.filePath).sort()).toEqual([
      "docs/Report.md",
      "docs/report.md",
    ]);
    const reportCard = linuxFiles.find((item) => item.filePath === "docs/Report.md");
    expect(
      formatArtifactComposerReference(reportCard!, { targetAlias: reportCard!.sourceAlias }),
    ).toBe("@Dev `docs/Report.md`");
  });

  it("preserves UNC share roots for non-local file:// URIs", () => {
    const uncOutside = extractArtifactsFromMarkdown({
      text: "Open [plan](file://fileserver/share/docs/plan.md)",
      createdAt: "2026-11-28T10:00:00.000Z",
      sourceMessageId: "m-unc-1",
      sourceRole: "assistant",
      workspaceRoot: "C:\\Repo",
    });
    expect(uncOutside.find((item) => item.kind === "file")?.filePath).toBe(
      "\\\\fileserver\\share\\docs\\plan.md",
    );

    const uncInside = extractArtifactsFromMarkdown({
      text: "Open [plan](file://fileserver/share/docs/plan.md)",
      createdAt: "2026-11-28T10:00:00.000Z",
      sourceMessageId: "m-unc-2",
      sourceRole: "assistant",
      workspaceRoot: "\\\\fileserver\\share",
    });
    expect(uncInside.find((item) => item.kind === "file")?.filePath).toBe("docs/plan.md");
  });
});
