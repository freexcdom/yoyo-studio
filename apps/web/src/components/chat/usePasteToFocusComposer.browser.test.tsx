import { ThreadId } from "@t3tools/contracts";
import { useRef } from "react";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import type { ChatComposerHandle } from "./ChatComposer";
import { usePasteToFocusComposer } from "./usePasteToFocusComposer";

const threadId = ThreadId.make("paste-test");

function PasteSurface({ pasteClipboardAtEnd }: Pick<ChatComposerHandle, "pasteClipboardAtEnd">) {
  const composer = useRef({
    isModelPickerOpen: () => false,
    pasteClipboardAtEnd,
  } as ChatComposerHandle);
  usePasteToFocusComposer(threadId, composer);
  return (
    <div>
      <div data-testid="timeline">Timeline</div>
      <textarea aria-label="Other editor" />
    </div>
  );
}

it.each([
  ["image", "image/png"],
  ["file", "application/pdf"],
])("routes a blurred %s paste and leaves editable targets alone", async (name, type) => {
  const pasteClipboardAtEnd = vi.fn(() => true);
  await using screen = await render(<PasteSurface pasteClipboardAtEnd={pasteClipboardAtEnd} />);
  const clipboardData = new DataTransfer();
  clipboardData.items.add(new File(["bytes"], name, { type }));
  const paste = () =>
    new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData });

  const timelinePaste = paste();
  await act(() => screen.getByTestId("timeline").element().dispatchEvent(timelinePaste));
  expect(timelinePaste.defaultPrevented).toBe(true);
  expect(pasteClipboardAtEnd).toHaveBeenCalledExactlyOnceWith(clipboardData, {
    bypassAutoAttachment: false,
  });

  const editorPaste = paste();
  await act(() =>
    screen.getByRole("textbox", { name: "Other editor" }).element().dispatchEvent(editorPaste),
  );
  expect(editorPaste.defaultPrevented).toBe(false);
  expect(pasteClipboardAtEnd).toHaveBeenCalledTimes(1);
});
