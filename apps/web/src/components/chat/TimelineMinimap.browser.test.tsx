import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import "../../index.css";

import { TimelineMinimap } from "./TimelineMinimap";
import type { TimelineMinimapItem } from "./timelineMinimapItems";

const ITEMS: ReadonlyArray<TimelineMinimapItem> = [
  { id: "turn-1", rowIndex: 0, userText: "First prompt", assistantText: "First answer" },
  {
    id: "turn-2",
    rowIndex: 2,
    userText: "Second prompt with more details",
    assistantText: "Second answer",
  },
  { id: "turn-3", rowIndex: 4, userText: "Third prompt", assistantText: "Third answer" },
];

it("jumps turns with Alt+ArrowUp and Alt+ArrowDown and ignores editable or modified keys", async () => {
  const onSelect = vi.fn();
  const stripMap = new Map<string, HTMLSpanElement>();

  await using screen = await render(
    <div>
      <input aria-label="Prompt input" />
      <TimelineMinimap
        hasPersistentGutter={true}
        hitStripWidth={28}
        currentIndex={1}
        atEnd={false}
        items={ITEMS}
        stripMap={stripMap}
        onWheel={() => {}}
        onSelect={onSelect}
      />
    </div>,
    { router: false },
  );

  // Alt+ArrowUp jumps to previous turn (index 0).
  window.dispatchEvent(
    new KeyboardEvent("keydown", { key: "ArrowUp", altKey: true, bubbles: true, cancelable: true }),
  );
  expect(onSelect).toHaveBeenLastCalledWith(ITEMS[0]);

  // Alt+ArrowDown jumps to next turn (index 2).
  window.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "ArrowDown",
      altKey: true,
      bubbles: true,
      cancelable: true,
    }),
  );
  expect(onSelect).toHaveBeenLastCalledWith(ITEMS[2]);
  expect(onSelect).toHaveBeenCalledTimes(2);

  // Ctrl+Alt+ArrowUp and IME composition must not hijack.
  window.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "ArrowUp",
      altKey: true,
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    }),
  );
  window.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "ArrowUp",
      altKey: true,
      isComposing: true,
      bubbles: true,
      cancelable: true,
    }),
  );
  expect(onSelect).toHaveBeenCalledTimes(2);

  // Focus inside an editable input must not trigger turn jumping.
  const input = screen.container.querySelector("input") as HTMLInputElement;
  input.focus();
  input.dispatchEvent(
    new KeyboardEvent("keydown", { key: "ArrowUp", altKey: true, bubbles: true, cancelable: true }),
  );
  expect(onSelect).toHaveBeenCalledTimes(2);
});

it("displays the turn index counter in the hover/focus preview card", async () => {
  const stripMap = new Map<string, HTMLSpanElement>();
  await using screen = await render(
    <div style={{ position: "relative", height: "400px" }}>
      <TimelineMinimap
        hasPersistentGutter={true}
        hitStripWidth={28}
        currentIndex={1}
        atEnd={false}
        items={ITEMS}
        stripMap={stripMap}
        onWheel={() => {}}
        onSelect={() => {}}
      />
    </div>,
    { router: false },
  );

  const railButton = screen.container.querySelector(
    'button[aria-label^="Jump to message"]',
  ) as HTMLButtonElement;
  railButton.focus();

  const indexBadge = screen.getByTestId("timeline-minimap-preview-index");
  await expect.element(indexBadge).toHaveTextContent("2 / 3");
});
