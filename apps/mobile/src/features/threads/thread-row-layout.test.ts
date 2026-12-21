import {
  MOBILE_DEFAULT_STORED_LAYOUT,
  resolveSidebarRowLayout,
  resolveSidebarRowLines,
  setSidebarRowLineKept,
  setSidebarRowTokenForm,
  withoutSidebarRowItem,
  type SidebarRowLayout,
} from "@t3tools/client-runtime/thread-row-layout";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("../../state/preferences", () => ({
  mobilePreferencesAtom: {},
}));

import { resolveThreadRowLineMinHeight } from "./thread-row-layout";

const TITLE_LINE_HEIGHT = 22;
const METADATA_LINE_HEIGHT = 16;

function computeSimulatedRowHeight(input: {
  readonly layout: SidebarRowLayout;
  readonly wrappedTitleLines: 1 | 2;
  readonly hasMetadata: boolean;
}): number {
  const titleLine =
    (["top", "middle", "bottom"] as const).find((line) =>
      input.layout[line].some((token) => token.id === "title"),
    ) ?? "top";
  const titleToken = input.layout[titleLine].find((token) => token.id === "title");
  const titleMaxLines = titleToken?.form === "truncate" ? 1 : 2;
  const renderedTitleLines = Math.min(input.wrappedTitleLines, titleMaxLines);
  const resolved = resolveSidebarRowLines({
    lines: input.layout,
    titleLine,
    keepLines: input.layout.keepLines,
    hasContent: (token) => {
      if (token.id === "title" || token.id === "time") return true;
      return input.hasMetadata;
    },
  });

  let total = 0;
  for (const line of ["top", "middle", "bottom"] as const) {
    if (resolved[line] === null) continue;
    const isTitleLine = line === titleLine;
    const minHeight = resolveThreadRowLineMinHeight({
      layout: input.layout,
      isTitleLine,
      titleLineHeight: TITLE_LINE_HEIGHT,
      metadataLineHeight: METADATA_LINE_HEIGHT,
    });
    const intrinsicHeight = isTitleLine
      ? renderedTitleLines * TITLE_LINE_HEIGHT
      : line === "top"
        ? Math.max(TITLE_LINE_HEIGHT, METADATA_LINE_HEIGHT)
        : METADATA_LINE_HEIGHT;
    total += Math.max(minHeight, intrinsicHeight);
  }
  return total;
}

describe("resolveThreadRowLineMinHeight", () => {
  const defaultMobileLayout = withoutSidebarRowItem(
    resolveSidebarRowLayout({}, MOBILE_DEFAULT_STORED_LAYOUT),
    "terminals",
  );

  it("reserves two title lines under Same height with wrapping titles so short and long titles have identical row height", () => {
    expect(
      resolveThreadRowLineMinHeight({
        layout: defaultMobileLayout,
        isTitleLine: true,
        titleLineHeight: TITLE_LINE_HEIGHT,
        metadataLineHeight: METADATA_LINE_HEIGHT,
      }),
    ).toBe(TITLE_LINE_HEIGHT * 2);

    expect(
      resolveThreadRowLineMinHeight({
        layout: defaultMobileLayout,
        isTitleLine: false,
        titleLineHeight: TITLE_LINE_HEIGHT,
        metadataLineHeight: METADATA_LINE_HEIGHT,
      }),
    ).toBe(METADATA_LINE_HEIGHT);

    const shortSparseHeight = computeSimulatedRowHeight({
      layout: defaultMobileLayout,
      wrappedTitleLines: 1,
      hasMetadata: false,
    });
    const longFullHeight = computeSimulatedRowHeight({
      layout: defaultMobileLayout,
      wrappedTitleLines: 2,
      hasMetadata: true,
    });
    expect(shortSparseHeight).toBe(TITLE_LINE_HEIGHT * 2 + METADATA_LINE_HEIGHT);
    expect(longFullHeight).toBe(shortSparseHeight);
  });

  it("reserves one title line under Same height when title is truncated to a single line", () => {
    const titleToken = defaultMobileLayout.top.find((token) => token.id === "title")!;
    const truncatedLayout = setSidebarRowTokenForm(defaultMobileLayout, titleToken.key, "truncate");

    expect(
      resolveThreadRowLineMinHeight({
        layout: truncatedLayout,
        isTitleLine: true,
        titleLineHeight: TITLE_LINE_HEIGHT,
        metadataLineHeight: METADATA_LINE_HEIGHT,
      }),
    ).toBe(TITLE_LINE_HEIGHT);

    const shortHeight = computeSimulatedRowHeight({
      layout: truncatedLayout,
      wrappedTitleLines: 1,
      hasMetadata: false,
    });
    const longHeight = computeSimulatedRowHeight({
      layout: truncatedLayout,
      wrappedTitleLines: 2,
      hasMetadata: true,
    });
    expect(shortHeight).toBe(TITLE_LINE_HEIGHT + METADATA_LINE_HEIGHT);
    expect(longHeight).toBe(shortHeight);
  });

  it("reserves one title line under Fit each thread so short titles stay compact while long wrapping titles grow", () => {
    const fitLayout = setSidebarRowLineKept(
      setSidebarRowLineKept(defaultMobileLayout, "middle", false),
      "bottom",
      false,
    );

    expect(
      resolveThreadRowLineMinHeight({
        layout: fitLayout,
        isTitleLine: true,
        titleLineHeight: TITLE_LINE_HEIGHT,
        metadataLineHeight: METADATA_LINE_HEIGHT,
      }),
    ).toBe(TITLE_LINE_HEIGHT);

    const shortSparseHeight = computeSimulatedRowHeight({
      layout: fitLayout,
      wrappedTitleLines: 1,
      hasMetadata: false,
    });
    const longFullHeight = computeSimulatedRowHeight({
      layout: fitLayout,
      wrappedTitleLines: 2,
      hasMetadata: true,
    });
    expect(shortSparseHeight).toBe(TITLE_LINE_HEIGHT);
    expect(longFullHeight).toBe(TITLE_LINE_HEIGHT * 2 + METADATA_LINE_HEIGHT);
  });

  it("still reserves two title lines when a wrapping title sits on middle or bottom under Same height", () => {
    for (const placement of ["middle", "bottom"] as const) {
      const customLayout = resolveSidebarRowLayout(
        placement === "middle"
          ? {
              top: ["projectIcon", "projectName", "spacer", "time"],
              middle: ["title:wrap"],
              bottom: ["environment:wide", "spacer", "agents"],
              keep: ["bottom"],
            }
          : {
              top: ["projectIcon", "projectName", "spacer", "time"],
              middle: ["environment:wide", "spacer", "agents"],
              bottom: ["title:wrap"],
              keep: ["middle", "bottom"],
            },
        MOBILE_DEFAULT_STORED_LAYOUT,
      );

      expect(
        resolveThreadRowLineMinHeight({
          layout: customLayout,
          isTitleLine: true,
          titleLineHeight: 28.5,
          metadataLineHeight: 18,
        }),
      ).toBe(57);
      expect(
        resolveThreadRowLineMinHeight({
          layout: customLayout,
          isTitleLine: false,
          titleLineHeight: 28.5,
          metadataLineHeight: 18,
        }),
      ).toBe(18);
    }
  });
});
