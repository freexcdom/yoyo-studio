import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { markdownTree } from "~/markdown/wordsHast";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import "../../index.css";
import { ChatMarkdownAssetImage, ChatMarkdownImage, markdownImageCopy } from "./ChatMarkdownMedia";

// Every evaluation of the URL query is one mint: the first read, then one per refresh.
const assetQuery = vi.hoisted(() => ({ mints: 0 }));
vi.mock(import("~/state/assets"), async (original) => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const createUrl = Atom.family((_key: string) =>
    Atom.make(() => {
      assetQuery.mints += 1;
      return AsyncResult.success({
        relativeUrl:
          "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
        expiresAt: Number.MAX_SAFE_INTEGER,
      });
    }).pipe(Atom.keepAlive),
  );
  const actual = await original();
  return {
    ...actual,
    assetEnvironment: {
      ...actual.assetEnvironment,
      createUrl: (target: { readonly input: unknown }) => createUrl(JSON.stringify(target.input)),
    },
  };
});
vi.mock(import("~/state/session"), async (original) => {
  const { Option } = await import("effect");
  const { PrimaryConnectionTarget } = await import("@t3tools/client-runtime/connection");
  const { EnvironmentId } = await import("@t3tools/contracts");
  const target = new PrimaryConnectionTarget({
    environmentId: EnvironmentId.make("environment-1"),
    label: "Local",
    httpBaseUrl: "http://localhost:1",
    wsBaseUrl: "ws://localhost:1",
  });
  const prepared: PreparedConnection = {
    environmentId: target.environmentId,
    label: target.label,
    httpBaseUrl: target.httpBaseUrl,
    socketUrl: target.wsBaseUrl,
    httpAuthorization: null,
    target,
  };
  return {
    ...(await original()),
    usePreparedConnection: () => Option.some(prepared),
  };
});
vi.mock(import("~/state/filesystem"), async (original) => ({
  ...(await original()),
  useFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
}));

describe("ChatMarkdownAssetImage", () => {
  it("does not re-mint an unchanged workspace image's URL on remount", async () => {
    assetQuery.mints = 0;
    const image = (
      <ChatMarkdownAssetImage
        environmentId={EnvironmentId.make("environment-1")}
        resource={{
          _tag: "workspace-file",
          threadId: ThreadId.make("thread-1"),
          path: "docs/diagram.png",
        }}
        alt="diagram"
        workspaceMutationId="mutation-1"
      />
    );

    {
      await using screen = await render(image);
      await expect.element(screen.getByRole("img", { name: "diagram" })).toBeInTheDocument();
    }
    // The first mount at a known revision re-mints the cached URL once.
    expect(assetQuery.mints).toBe(2);

    await using screen = await render(<ChatMarkdownAssetImage {...image.props} />);
    await expect.element(screen.getByRole("img", { name: "diagram" })).toBeInTheDocument();
    expect(assetQuery.mints).toBe(2);
  });
});

describe("ChatMarkdownImage", () => {
  it("collapses a failed standalone image into a compact chip instead of a 16:9 frame", async () => {
    await using screen = await render(
      <div className="flex w-[800px] flex-wrap items-start gap-2">
        {["oldDesktop.png", "approvedWide.png", "newDetail.png"].map((name) => (
          <ChatMarkdownImage
            key={name}
            src={null}
            sourceFailed
            alt={name}
            copyMarkdown={`![${name}](/tmp/${name})`}
            standalone
            style={{ width: 800, aspectRatio: "800 / 600", maxHeight: "10rem" }}
            imageProps={{ id: `img-${name}` }}
            actionsSource={{ kind: "image", name, src: null }}
          />
        ))}
      </div>,
    );

    const alerts = [...screen.container.querySelectorAll<HTMLElement>('[role="alert"]')];
    expect(alerts).toHaveLength(3);
    for (const alert of alerts) {
      const rect = alert.getBoundingClientRect();
      expect(rect.height).toBeGreaterThan(0);
      expect(rect.height).toBeLessThan(48);
      expect(rect.width).toBeLessThan(260);
    }
    expect(alerts[0]?.id).toBe("img-oldDesktop.png");
    expect(alerts[0]?.getAttribute("data-markdown-copy")).toBe(
      "![oldDesktop.png](/tmp/oldDesktop.png)",
    );
    // All three compact chips sit on the same row instead of stacking vertically.
    expect(
      Math.abs(alerts[0]!.getBoundingClientRect().top - alerts[2]!.getBoundingClientRect().top),
    ).toBeLessThan(4);
  });

  it("wraps a long unavailable image filename without overflowing a narrow container", async () => {
    await using screen = await render(
      <div data-narrow className="w-[220px]">
        <ChatMarkdownImage
          src={null}
          sourceFailed
          alt="very-long-temporary-screenshot-name-without-spaces-20261227.png"
          copyMarkdown="![long](/tmp/long.png)"
          standalone
          actionsSource={{ kind: "image", name: "long.png", src: null }}
        />
      </div>,
    );

    const box = screen.container.querySelector<HTMLElement>("[data-narrow]")!;
    const alert = screen.container.querySelector<HTMLElement>('[role="alert"]')!;
    expect(alert.getBoundingClientRect().right).toBeLessThanOrEqual(
      box.getBoundingClientRect().right + 1,
    );
  });

  it("keeps the 16:9 loading frame while a standalone image is still loading", async () => {
    await using screen = await render(
      <div className="w-[640px]">
        <ChatMarkdownImage
          src={null}
          sourceFailed={false}
          alt="pending.png"
          copyMarkdown="![pending.png](/tmp/pending.png)"
          standalone
          actionsSource={{ kind: "image", name: "pending.png", src: null }}
        />
      </div>,
    );

    const loading = screen.container.querySelector<HTMLElement>('[role="status"]');
    expect(loading).not.toBeNull();
    expect(loading!.getBoundingClientRect().height).toBeGreaterThan(100);
  });
});

describe("markdownImageCopy", () => {
  it("copies an image whose path has a space as Markdown that is still that image", () => {
    // Raw HTML <img> and <picture> sources reach the copy with the space unencoded.
    const copied = markdownImageCopy("Shot", "/work/my shot.png", undefined);
    const [block] = markdownTree(copied).children;
    const images =
      block?.type === "element" && block.tagName === "p"
        ? block.children.filter((node) => node.type === "element" && node.tagName === "img")
        : [];
    expect(
      images.map((image) => image.type === "element" && decodeURI(String(image.properties.src))),
    ).toEqual(["/work/my shot.png"]);
  });
});
