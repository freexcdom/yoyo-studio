export const FILE_PREVIEW_DIALOG_ID = "file-preview-dialog";

export function isPreviewFocused(doc: Document = document): boolean {
  // The file dialog is modal: keys pressed in a menu over it are not for the chat behind it either.
  // Looked up by id because this runs on key presses, where a selector would walk the whole thread.
  if (doc.getElementById(FILE_PREVIEW_DIALOG_ID)) return true;
  const activeElement = doc.activeElement;
  if (!(activeElement instanceof HTMLElement)) return false;
  if (!activeElement.isConnected) return false;
  if (activeElement.tagName.toLowerCase() === "webview") return true;
  return activeElement.closest("[data-preview-panel-mode]") !== null;
}

/** Narrower than isPreviewFocused, whose panel also hosts PR, diff, files and other surfaces. */
export function isBrowserSurfaceFocused(): boolean {
  const activeElement = document.activeElement;
  if (!(activeElement instanceof HTMLElement) || !activeElement.isConnected) return false;
  if (activeElement.tagName.toLowerCase() === "webview") return true;
  const panel = activeElement.closest("[data-preview-panel-mode]");
  return panel?.querySelector("[data-preview-view]") != null;
}
