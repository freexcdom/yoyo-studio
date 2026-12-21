import { useAtomValue } from "@effect/atom-react";
import {
  MOBILE_DEFAULT_STORED_LAYOUT,
  resolveSidebarRowLayout,
  withoutSidebarRowItem,
  type SidebarRowLayout,
} from "@t3tools/client-runtime/thread-row-layout";
import { AsyncResult } from "effect/reactivity";

import { mobilePreferencesAtom } from "../../state/preferences";

const EMPTY_LAYOUT = {};

function titleReservesTwoLines(layout: SidebarRowLayout): boolean {
  const titleToken = (["top", "middle", "bottom"] as const)
    .flatMap((line) => layout[line])
    .find((token) => token.id === "title");
  return titleToken?.form !== "truncate" && layout.keepLines.length > 0;
}

/**
 * Reserved minimum height for one rendered line inside a mobile thread row.
 * Under Same height with a wrapping title, the title line reserves two text lines so
 * short 1-line titles and wrapped 2-line titles render with identical row height.
 */
export function resolveThreadRowLineMinHeight(input: {
  readonly layout: SidebarRowLayout;
  readonly isTitleLine: boolean;
  readonly titleLineHeight: number;
  readonly metadataLineHeight: number;
}): number {
  if (!input.isTitleLine) {
    return input.metadataLineHeight;
  }
  return input.titleLineHeight * (titleReservesTwoLines(input.layout) ? 2 : 1);
}

/** The thread list card layout saved on this device, resolved against mobile's defaults. */
export function useThreadRowLayout() {
  const preferences = useAtomValue(mobilePreferencesAtom);
  const stored = AsyncResult.isSuccess(preferences)
    ? (preferences.value.threadRowLayout ?? EMPTY_LAYOUT)
    : EMPTY_LAYOUT;
  // The thread list does not track terminals, so the item never takes a line here.
  return withoutSidebarRowItem(
    resolveSidebarRowLayout(stored, MOBILE_DEFAULT_STORED_LAYOUT),
    "terminals",
  );
}
