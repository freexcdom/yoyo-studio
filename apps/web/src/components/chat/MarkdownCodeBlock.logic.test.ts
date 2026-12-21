import { describe, expect, it } from "vite-plus/test";

import {
  countCodeBlockLines,
  isCollapsibleCodeBlock,
  LONG_CODE_BLOCK_COLLAPSE_THRESHOLD_LINES,
} from "./MarkdownCodeBlock.logic";
import {
  resolveTimelineAdjacentTurnIndex,
  resolveTimelineTurnShortcutDirection,
} from "./MessagesTimeline.logic";

describe("MarkdownCodeBlock collapse logic", () => {
  it("counts code lines accurately ignoring trailing fence newline", () => {
    expect(countCodeBlockLines("")).toBe(0);
    expect(countCodeBlockLines("\n")).toBe(0);
    expect(countCodeBlockLines("a\n")).toBe(1);
    expect(countCodeBlockLines("a\nb\nc\n")).toBe(3);
    expect(countCodeBlockLines("a\r\nb\r\nc")).toBe(3);
  });

  it("only enables collapse when not streaming and at or above threshold", () => {
    const below = `${Array.from({ length: LONG_CODE_BLOCK_COLLAPSE_THRESHOLD_LINES - 1 }, () => "x").join("\n")}\n`;
    const exact = `${Array.from({ length: LONG_CODE_BLOCK_COLLAPSE_THRESHOLD_LINES }, () => "x").join("\n")}\n`;
    expect(isCollapsibleCodeBlock(below, false)).toBe(false);
    expect(isCollapsibleCodeBlock(exact, true)).toBe(false);
    expect(isCollapsibleCodeBlock(exact, false)).toBe(true);
  });
});

describe("TimelineMinimap Alt+Arrow shortcut logic", () => {
  it("resolves Alt+ArrowUp and Alt+ArrowDown while blocking conflicts and IME", () => {
    const base = {
      key: "ArrowUp",
      altKey: true,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      defaultPrevented: false,
      isComposing: false,
      keyCode: 38,
    };
    expect(resolveTimelineTurnShortcutDirection(base, false)).toBe(-1);
    expect(resolveTimelineTurnShortcutDirection({ ...base, key: "ArrowDown" }, false)).toBe(1);
    expect(resolveTimelineTurnShortcutDirection(base, true)).toBeNull();
    expect(resolveTimelineTurnShortcutDirection({ ...base, ctrlKey: true }, false)).toBeNull();
    expect(resolveTimelineTurnShortcutDirection({ ...base, metaKey: true }, false)).toBeNull();
    expect(resolveTimelineTurnShortcutDirection({ ...base, shiftKey: true }, false)).toBeNull();
    expect(resolveTimelineTurnShortcutDirection({ ...base, isComposing: true }, false)).toBeNull();
    expect(resolveTimelineTurnShortcutDirection({ ...base, keyCode: 229 }, false)).toBeNull();
    expect(
      resolveTimelineTurnShortcutDirection({ ...base, defaultPrevented: true }, false),
    ).toBeNull();
  });

  it("computes adjacent turn indices across boundaries", () => {
    expect(
      resolveTimelineAdjacentTurnIndex({
        currentIndex: 1,
        itemCount: 3,
        atEnd: false,
        direction: -1,
      }),
    ).toBe(0);
    expect(
      resolveTimelineAdjacentTurnIndex({
        currentIndex: 0,
        itemCount: 3,
        atEnd: false,
        direction: -1,
      }),
    ).toBeNull();
    expect(
      resolveTimelineAdjacentTurnIndex({
        currentIndex: 1,
        itemCount: 3,
        atEnd: false,
        direction: 1,
      }),
    ).toBe(2);
    expect(
      resolveTimelineAdjacentTurnIndex({
        currentIndex: 2,
        itemCount: 3,
        atEnd: true,
        direction: 1,
      }),
    ).toBeNull();
    expect(
      resolveTimelineAdjacentTurnIndex({
        currentIndex: null,
        itemCount: 3,
        atEnd: true,
        direction: -1,
      }),
    ).toBe(2);
    expect(
      resolveTimelineAdjacentTurnIndex({
        currentIndex: 0,
        itemCount: 1,
        atEnd: false,
        direction: 1,
      }),
    ).toBeNull();
  });
});
