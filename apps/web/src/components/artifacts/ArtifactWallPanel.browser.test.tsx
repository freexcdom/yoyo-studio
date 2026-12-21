import "../../index.css";

import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import type { ArtifactWallItem } from "../../lib/artifactWall";
import { render } from "../../../test/render";
import { ArtifactWallPanel } from "./ArtifactWallPanel";

const MOCK_ATTACHMENT_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const MOCK_CONNECTED_REPLICA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const ENV_OFFLINE_ID = EnvironmentId.make("env-artifact-offline");
const ENV_ONLINE_ID = EnvironmentId.make("env-artifact-online");

const hoisted = vi.hoisted(() => ({
  connectedEnvironmentIds: [
    "env-artifact-test" as EnvironmentId,
    "env-artifact-online" as EnvironmentId,
  ],
  refreshableUrlA: "data:image/png;base64,INVALID_EXPIRED_BYTES",
  refreshableBFails: false,
}));

vi.mock(import("../../state/environments"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    useConnectedEnvironmentIds: () => hoisted.connectedEnvironmentIds,
  };
});

vi.mock(import("../../assets/assetUrls"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    useAssetUrlState: (envId, resource) => {
      if (
        envId === EnvironmentId.make("env-artifact-test") &&
        resource?._tag === "attachment" &&
        resource.attachmentId === "att-room-img-1"
      ) {
        return {
          _tag: "Success" as const,
          url: MOCK_ATTACHMENT_URL,
          expiresAt: Date.now() + 60_000,
        };
      }
      if (
        envId === EnvironmentId.make("env-artifact-test") &&
        resource?._tag === "attachment" &&
        resource.attachmentId === "att-broken-primary"
      ) {
        return { _tag: "Failure" as const };
      }
      if (
        envId === EnvironmentId.make("env-artifact-test") &&
        resource?._tag === "attachment" &&
        resource.attachmentId === "att-refresh-a"
      ) {
        return {
          _tag: "Success" as const,
          url: hoisted.refreshableUrlA,
          expiresAt: Date.now() + 60_000,
        };
      }
      if (
        envId === EnvironmentId.make("env-artifact-online") &&
        resource?._tag === "attachment" &&
        resource.attachmentId === "att-refresh-b"
      ) {
        return hoisted.refreshableBFails
          ? { _tag: "Failure" as const }
          : {
              _tag: "Success" as const,
              url: MOCK_CONNECTED_REPLICA_URL,
              expiresAt: Date.now() + 60_000,
            };
      }
      if (
        envId === EnvironmentId.make("env-artifact-online") &&
        resource?._tag === "attachment" &&
        (resource.attachmentId === "att-room-online-replica" ||
          resource.attachmentId === "att-working-backup")
      ) {
        return {
          _tag: "Success" as const,
          url: MOCK_CONNECTED_REPLICA_URL,
          expiresAt: Date.now() + 60_000,
        };
      }
      return actual.useAssetUrlState(envId, resource);
    },
  };
});

const ENV_ID = EnvironmentId.make("env-artifact-test");
const THREAD_ID = ThreadId.make("thread-artifact-test");

function makeItems(): readonly ArtifactWallItem[] {
  return [
    {
      id: "file:apps/web/src/App.tsx",
      kind: "file",
      title: "App.tsx",
      subtitle: "apps/web/src/App.tsx",
      previewText: null,
      content: null,
      filePath: "apps/web/src/App.tsx",
      url: null,
      language: null,
      attachmentId: null,
      environmentId: ENV_ID,
      threadId: THREAD_ID,
      sourceMessageId: "msg-1",
      sourceRole: "assistant",
      sourceAlias: "Dev",
      sourceMemberKey: "dev",
      createdAt: "2026-11-28T10:00:00.000Z",
      updatedAt: "2026-11-28T10:05:00.000Z",
      mentionCount: 2,
    },
    {
      id: "image:mock-preview",
      kind: "image",
      title: "dashboard.png",
      subtitle: "screenshots/dashboard.png",
      previewText: null,
      content: null,
      filePath: "screenshots/dashboard.png",
      url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      language: null,
      attachmentId: null,
      environmentId: ENV_ID,
      threadId: THREAD_ID,
      sourceMessageId: "msg-2",
      sourceRole: "assistant",
      sourceAlias: "UI",
      sourceMemberKey: "ui",
      createdAt: "2026-11-28T10:02:00.000Z",
      updatedAt: "2026-11-28T10:04:00.000Z",
      mentionCount: 1,
    },
    {
      id: "report:wave9-summary",
      kind: "report",
      title: "Wave 9 Architecture Summary",
      subtitle: "@PM",
      previewText: "Summary of the 4 Wave 9 modules and test matrix.",
      content: "# Wave 9 Architecture Summary\n\nAll 4 modules are ready for delivery.",
      filePath: null,
      url: null,
      language: "markdown",
      attachmentId: null,
      environmentId: ENV_ID,
      threadId: THREAD_ID,
      sourceMessageId: "msg-3",
      sourceRole: "assistant",
      sourceAlias: "PM",
      sourceMemberKey: "pm",
      createdAt: "2026-11-28T10:03:00.000Z",
      updatedAt: "2026-11-28T10:03:00.000Z",
      mentionCount: 1,
    },
  ];
}

it("renders empty state and closes/reopens cleanly", async () => {
  await page.viewport(1280, 800);
  const onClose = vi.fn();
  const onQuote = vi.fn();

  await using screen = await render(
    <ArtifactWallPanel
      open
      items={[]}
      surface="thread"
      onClose={onClose}
      onQuoteToComposer={onQuote}
    />,
  );

  await expect.element(screen.getByTestId("artifact-wall-empty")).toBeVisible();
  await userEvent.click(screen.getByTestId("artifact-wall-close").element());
  expect(onClose).toHaveBeenCalledTimes(1);

  await screen.rerender(
    <ArtifactWallPanel
      open={false}
      items={[]}
      surface="thread"
      onClose={onClose}
      onQuoteToComposer={onQuote}
    />,
  );
  expect(screen.container.querySelector('[data-testid="artifact-wall-panel"]')).toBeNull();
});

it("filters by category and search query, previews reports, opens files, and quotes items back to composer", async () => {
  await page.viewport(1280, 800);
  const items = makeItems();
  const onQuote = vi.fn();
  const onOpenFile = vi.fn();
  const onExpandImage = vi.fn();

  await using screen = await render(
    <ArtifactWallPanel
      open
      items={items}
      surface="room"
      workspaceRoot="/repo"
      onClose={() => {}}
      onQuoteToComposer={onQuote}
      onOpenFile={onOpenFile}
      onExpandImage={onExpandImage}
    />,
  );

  await expect.element(screen.getByTestId("artifact-wall-total-count")).toHaveTextContent("3");
  expect(screen.container.querySelectorAll('[data-testid="artifact-wall-item"]').length).toBe(3);

  // Filter to files only and open file + quote to composer.
  await userEvent.click(screen.getByTestId("artifact-filter-file").element());
  expect(screen.container.querySelectorAll('[data-testid="artifact-wall-item"]').length).toBe(1);
  await userEvent.click(screen.getByTestId("artifact-wall-open").element());
  expect(onOpenFile).toHaveBeenCalledWith("apps/web/src/App.tsx", items[0]);
  await userEvent.click(screen.getByTestId("artifact-wall-quote").element());
  expect(onQuote).toHaveBeenCalledWith(items[0]);

  // Filter to reports and preview full report dialog.
  await userEvent.click(screen.getByTestId("artifact-filter-report").element());
  expect(screen.container.querySelectorAll('[data-testid="artifact-wall-item"]').length).toBe(1);
  await userEvent.click(screen.getByTestId("artifact-wall-open").element());
  await expect.element(page.getByText("All 4 modules are ready for delivery.")).toBeVisible();
  await userEvent.click(page.getByTestId("artifact-preview-quote").element());
  expect(onQuote).toHaveBeenCalledWith(items[2]);

  // Search no-match state + reversible reset.
  const searchInput = screen.getByTestId("artifact-wall-search").element();
  await userEvent.fill(searchInput, "nonexistent-keyword");
  await expect.element(screen.getByTestId("artifact-wall-no-matches")).toBeVisible();
  await userEvent.click(screen.getByTestId("artifact-wall-reset-filters").element());
  expect(screen.container.querySelectorAll('[data-testid="artifact-wall-item"]').length).toBe(3);
});

it("resolves attachmentId-only room image artifacts via asset URLs and expands both attachment and URL-only images", async () => {
  await page.viewport(1280, 800);
  const onExpandImage = vi.fn();
  const imageItems: readonly ArtifactWallItem[] = [
    {
      id: "image:room-att:att-room-img-1",
      kind: "image",
      title: "uploaded-mock.png",
      subtitle: "image/png",
      previewText: null,
      content: null,
      filePath: null,
      url: null,
      language: null,
      attachmentId: "att-room-img-1",
      environmentId: ENV_ID,
      threadId: null,
      sourceMessageId: "room-msg-1",
      sourceRole: "user",
      sourceAlias: null,
      sourceMemberKey: null,
      createdAt: "2026-11-28T10:10:00.000Z",
      updatedAt: "2026-11-28T10:10:00.000Z",
      mentionCount: 1,
    },
    {
      id: "image:https://example.com/chart.png",
      kind: "image",
      title: "chart.png",
      subtitle: "https://example.com/chart.png",
      previewText: null,
      content: null,
      filePath: null,
      url: "https://example.com/chart.png",
      language: null,
      attachmentId: null,
      environmentId: ENV_ID,
      threadId: THREAD_ID,
      sourceMessageId: "thread-msg-1",
      sourceRole: "assistant",
      sourceAlias: null,
      sourceMemberKey: null,
      createdAt: "2026-11-28T10:09:00.000Z",
      updatedAt: "2026-11-28T10:09:00.000Z",
      mentionCount: 1,
    },
  ];

  await using screen = await render(
    <ArtifactWallPanel
      open
      items={imageItems}
      surface="room"
      onClose={() => {}}
      onQuoteToComposer={() => {}}
      onExpandImage={onExpandImage}
    />,
  );

  const thumbs = screen.container.querySelectorAll('[data-testid="artifact-wall-image-thumb"]');
  expect(thumbs.length).toBe(2);
  const openButtons = screen.container.querySelectorAll('[data-testid="artifact-wall-open"]');
  expect(openButtons.length).toBe(2);

  await userEvent.click(thumbs[0]!);
  expect(onExpandImage).toHaveBeenCalledWith({
    images: [{ src: MOCK_ATTACHMENT_URL, name: "uploaded-mock.png" }],
    index: 0,
  });

  await userEvent.click(openButtons[1]!);
  expect(onExpandImage).toHaveBeenCalledWith({
    images: [{ src: "https://example.com/chart.png", name: "chart.png" }],
    index: 0,
  });
});

it("prefers connected replicas and fails over to backup uploads when the first replica fails", async () => {
  await page.viewport(1280, 800);
  const onExpandImage = vi.fn();
  const multiUploadItems: readonly ArtifactWallItem[] = [
    {
      id: "image:room-att:multi-env",
      kind: "image",
      title: "replica-connected.png",
      subtitle: "image/png",
      previewText: null,
      content: null,
      filePath: null,
      url: null,
      language: null,
      mimeType: "image/png",
      attachmentId: "att-room-offline-replica",
      attachmentUploads: [
        { environmentId: ENV_OFFLINE_ID, attachmentId: "att-room-offline-replica" },
        { environmentId: ENV_ONLINE_ID, attachmentId: "att-room-online-replica" },
      ],
      environmentId: ENV_OFFLINE_ID,
      threadId: null,
      sourceMessageId: "room-msg-multi-1",
      sourceRole: "user",
      sourceAlias: null,
      sourceMemberKey: null,
      createdAt: "2026-11-28T10:12:00.000Z",
      updatedAt: "2026-11-28T10:12:00.000Z",
      mentionCount: 1,
    },
    {
      id: "image:room-att:failover",
      kind: "image",
      title: "replica-failover.png",
      subtitle: "image/png",
      previewText: null,
      content: null,
      filePath: null,
      url: null,
      language: null,
      mimeType: "image/png",
      attachmentId: "att-broken-primary",
      attachmentUploads: [
        { environmentId: ENV_ID, attachmentId: "att-broken-primary" },
        { environmentId: ENV_ONLINE_ID, attachmentId: "att-working-backup" },
      ],
      environmentId: ENV_ID,
      threadId: null,
      sourceMessageId: "room-msg-multi-2",
      sourceRole: "user",
      sourceAlias: null,
      sourceMemberKey: null,
      createdAt: "2026-11-28T10:11:00.000Z",
      updatedAt: "2026-11-28T10:11:00.000Z",
      mentionCount: 1,
    },
  ];

  await using screen = await render(
    <ArtifactWallPanel
      open
      items={multiUploadItems}
      surface="room"
      onClose={() => {}}
      onQuoteToComposer={() => {}}
      onExpandImage={onExpandImage}
    />,
  );

  await vi.waitFor(() => {
    expect(
      screen.container.querySelectorAll('[data-testid="artifact-wall-image-thumb"]').length,
    ).toBe(2);
  });

  const thumbs = screen.container.querySelectorAll('[data-testid="artifact-wall-image-thumb"]');
  await userEvent.click(thumbs[0]!);
  expect(onExpandImage).toHaveBeenCalledWith({
    images: [{ src: MOCK_CONNECTED_REPLICA_URL, name: "replica-connected.png" }],
    index: 0,
  });

  await userEvent.click(thumbs[1]!);
  expect(onExpandImage).toHaveBeenCalledWith({
    images: [{ src: MOCK_CONNECTED_REPLICA_URL, name: "replica-failover.png" }],
    index: 0,
  });

  // Now disconnect env A (the failed replica) so the sorted order flips from [A, B] -> [B, A].
  // The card MUST keep showing B and never snap back to the disconnected/failed A.
  hoisted.connectedEnvironmentIds = [ENV_ONLINE_ID];
  await screen.rerender(
    <ArtifactWallPanel
      open
      items={[...multiUploadItems]}
      surface="room"
      onClose={() => {}}
      onQuoteToComposer={() => {}}
      onExpandImage={onExpandImage}
    />,
  );
  const thumbsAfterDisconnect = screen.container.querySelectorAll(
    '[data-testid="artifact-wall-image-thumb"]',
  );
  expect(thumbsAfterDisconnect.length).toBe(2);
  onExpandImage.mockClear();
  await userEvent.click(thumbsAfterDisconnect[1]!);
  expect(onExpandImage).toHaveBeenCalledWith({
    images: [{ src: MOCK_CONNECTED_REPLICA_URL, name: "replica-failover.png" }],
    index: 0,
  });
  hoisted.connectedEnvironmentIds = [ENV_ID, ENV_ONLINE_ID];
});

it("recovers a mounted image card when a previously errored replica receives a refreshed asset URL", async () => {
  await page.viewport(1280, 800);
  hoisted.connectedEnvironmentIds = [ENV_ID, ENV_ONLINE_ID];
  hoisted.refreshableUrlA = "data:image/png;base64,INVALID_EXPIRED_BYTES";
  hoisted.refreshableBFails = false;
  const onExpandImage = vi.fn();

  const refreshItem: ArtifactWallItem = {
    id: "image:room-att:refresh-recover",
    kind: "image",
    title: "refreshed.png",
    subtitle: "image/png",
    previewText: null,
    content: null,
    filePath: null,
    url: null,
    language: null,
    mimeType: "image/png",
    attachmentId: "att-refresh-a",
    attachmentUploads: [
      { environmentId: ENV_ID, attachmentId: "att-refresh-a" },
      { environmentId: ENV_ONLINE_ID, attachmentId: "att-refresh-b" },
    ],
    environmentId: ENV_ID,
    threadId: null,
    sourceMessageId: "room-msg-refresh",
    sourceRole: "user",
    sourceAlias: null,
    sourceMemberKey: null,
    createdAt: "2026-11-28T10:15:00.000Z",
    updatedAt: "2026-11-28T10:15:00.000Z",
    mentionCount: 1,
  };

  await using screen = await render(
    <ArtifactWallPanel
      open
      items={[refreshItem]}
      surface="room"
      onClose={() => {}}
      onQuoteToComposer={() => {}}
      onExpandImage={onExpandImage}
    />,
  );

  // Replica A's broken data URL fires `<img>` onError -> automatically falls back to replica B.
  await vi.waitFor(() => {
    const img = screen.container.querySelector(
      '[data-testid="artifact-wall-image-thumb"] img',
    ) as HTMLImageElement | null;
    expect(img?.getAttribute("src")).toBe(MOCK_CONNECTED_REPLICA_URL);
  });

  // Now replica A refreshes to a new valid signed URL while replica B becomes unavailable.
  // The already-mounted card MUST recover using replica A's new URL without remounting.
  hoisted.refreshableUrlA = MOCK_ATTACHMENT_URL;
  hoisted.refreshableBFails = true;
  await screen.rerender(
    <ArtifactWallPanel
      open
      items={[refreshItem]}
      surface="room"
      onClose={() => {}}
      onQuoteToComposer={() => {}}
      onExpandImage={onExpandImage}
    />,
  );

  await vi.waitFor(() => {
    const img = screen.container.querySelector(
      '[data-testid="artifact-wall-image-thumb"] img',
    ) as HTMLImageElement | null;
    expect(img?.getAttribute("src")).toBe(MOCK_ATTACHMENT_URL);
  });

  await userEvent.click(screen.getByTestId("artifact-wall-image-thumb").element());
  expect(onExpandImage).toHaveBeenCalledWith({
    images: [{ src: MOCK_ATTACHMENT_URL, name: "refreshed.png" }],
    index: 0,
  });

  hoisted.refreshableBFails = false;
  hoisted.refreshableUrlA = "data:image/png;base64,INVALID_EXPIRED_BYTES";
});
