import "../../index.css";

import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { setReplyStyleMode } from "../../lib/replyStyle";
import { render } from "../../../test/render";
import { ReplyStyleSettingsRow, ReplyStyleToolbarPicker } from "./ReplyStylePicker";

it("syncs reply style across Settings, thread composer toolbar, and room toolbar and resets cleanly to standard", async () => {
  await setReplyStyleMode("standard");

  await using screen = await render(
    <div className="flex flex-col gap-4 p-4">
      <ReplyStyleSettingsRow />
      <ReplyStyleToolbarPicker variant="composer" />
      <ReplyStyleToolbarPicker variant="room" />
    </div>,
  );

  const composerTrigger = screen.getByTestId("composer-reply-style-trigger");
  const roomTrigger = screen.getByTestId("room-composer-reply-style-trigger");
  const settingsTrigger = screen.getByTestId("settings-reply-style-trigger");

  expect(composerTrigger.element().getAttribute("data-reply-style")).toBe("standard");
  expect(roomTrigger.element().getAttribute("data-reply-style")).toBe("standard");
  await expect.element(settingsTrigger).toHaveTextContent("Standard");

  // Switch via thread composer toolbar to "plain".
  await userEvent.click(composerTrigger.element());
  await userEvent.click(page.getByTestId("reply-style-option-plain").element());

  expect(composerTrigger.element().getAttribute("data-reply-style")).toBe("plain");
  expect(roomTrigger.element().getAttribute("data-reply-style")).toBe("plain");
  await expect.element(settingsTrigger).toHaveTextContent("Plain & concise");

  // Switch via room toolbar to "boss".
  await userEvent.click(roomTrigger.element());
  await userEvent.click(page.getByTestId("reply-style-option-boss").element());

  expect(composerTrigger.element().getAttribute("data-reply-style")).toBe("boss");
  expect(roomTrigger.element().getAttribute("data-reply-style")).toBe("boss");
  await expect.element(settingsTrigger).toHaveTextContent("Boss summary");

  // One-click reset back to standard from Settings row.
  const resetButton = screen.getByRole("button", { name: "Reset reply style to default" });
  await userEvent.click(resetButton.element());

  expect(composerTrigger.element().getAttribute("data-reply-style")).toBe("standard");
  expect(roomTrigger.element().getAttribute("data-reply-style")).toBe("standard");
  await expect.element(settingsTrigger).toHaveTextContent("Standard");
});
