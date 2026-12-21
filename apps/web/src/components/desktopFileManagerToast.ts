import type { DesktopOpenInFileManagerResult } from "@t3tools/contracts";
import { msg } from "gt-react";

import { toastManager } from "~/components/ui/toast";
import { editorLabelForPlatform } from "~/editorLabels";
import type { MessageResolver } from "~/i18n/messages";

export function formatMissingFileManagerPathMessage(
  targetPath: string,
  resolve: MessageResolver,
): string {
  return resolve(msg("No file or folder exists at {path}", { path: targetPath }));
}

export function showDesktopFileManagerErrorToast(input: {
  readonly result: Extract<DesktopOpenInFileManagerResult, { readonly ok: false }>;
  readonly targetPath: string;
  readonly reveal?: boolean;
  readonly platform: string;
  readonly resolve: MessageResolver;
}): void {
  const title = input.reveal
    ? input.resolve(msg("Unable to reveal file"))
    : input.resolve(
        msg("Could not open in {editor}", {
          editor: editorLabelForPlatform("file-manager", input.platform, input.resolve),
        }),
      );
  const description =
    input.result.code === "not-found"
      ? formatMissingFileManagerPathMessage(input.targetPath, input.resolve)
      : input.result.message || input.targetPath;
  toastManager.add({
    type: "error",
    title,
    description,
  });
}
