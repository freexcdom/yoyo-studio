import { expect, it } from "vite-plus/test";

import {
  hasMarkdownFilePrimaryAction,
  shouldUseMarkdownFileBrowserPrimaryAction,
} from "./MarkdownFileLink.logic";

it("opens PDFs in the file panel and uses the browser only when no other destination exists", () => {
  expect(
    shouldUseMarkdownFileBrowserPrimaryAction({
      canOpenInEditor: true,
      canOpenInBrowser: true,
      canOpenInPanel: true,
    }),
  ).toBe(false);
  expect(
    shouldUseMarkdownFileBrowserPrimaryAction({
      canOpenInEditor: false,
      canOpenInBrowser: true,
      canOpenInPanel: true,
    }),
  ).toBe(false);
  expect(
    shouldUseMarkdownFileBrowserPrimaryAction({
      canOpenInEditor: false,
      canOpenInBrowser: true,
      canOpenInPanel: false,
    }),
  ).toBe(true);
  expect(
    shouldUseMarkdownFileBrowserPrimaryAction({
      canOpenInEditor: false,
      canOpenInBrowser: true,
      canOpenInPanel: false,
      canOpenWithDefaultApp: true,
    }),
  ).toBe(false);
  expect(
    hasMarkdownFilePrimaryAction({
      canOpenInEditor: false,
      canOpenInBrowser: false,
      canOpenInPanel: false,
      canOpenWithDefaultApp: true,
    }),
  ).toBe(true);
});
