import { clampPinRatio, type PreviewPinViewport } from "~/lib/previewPins";

export interface PreviewPinContentRect {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

export interface DesktopSurfaceContentLike {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly scrollLeft: number;
  readonly scrollTop: number;
}

/**
 * Computes the rendered page rectangle inside a letterboxed ServerBrowser canvas box.
 * Matches `ServerBrowserSurface`'s `Math.min(rect.width / canvas.width, rect.height / canvas.height)`
 * centering so pin drop coordinates and crop markers align 1:1 with actual frame pixels.
 */
export function computeLetterboxedContentRect(input: {
  readonly containerWidth: number;
  readonly containerHeight: number;
  readonly topOffsetPx?: number | undefined;
  readonly frameWidth: number;
  readonly frameHeight: number;
}): PreviewPinContentRect | null {
  const topOffset = Math.max(0, input.topOffsetPx ?? 0);
  const availWidth = input.containerWidth;
  const availHeight = Math.max(0, input.containerHeight - topOffset);
  if (!(availWidth > 0 && availHeight > 0)) return null;

  if (!(input.frameWidth > 0 && input.frameHeight > 0)) {
    return {
      left: 0,
      top: topOffset,
      width: availWidth,
      height: availHeight,
    };
  }

  const fit = Math.min(availWidth / input.frameWidth, availHeight / input.frameHeight);
  const width = input.frameWidth * fit;
  const height = input.frameHeight * fit;
  if (!(width > 0 && height > 0)) return null;

  return {
    left: (availWidth - width) / 2,
    top: topOffset + (availHeight - height) / 2,
    width,
    height,
  };
}

/**
 * Resolves the Desktop Electron `<webview>` rendered viewport box inside the preview body,
 * accounting for HostedBrowserWebview's device toolbar, centering margins, and scroll offset.
 */
export function resolveDesktopSurfaceContentRect(
  content: DesktopSurfaceContentLike | null,
  fallback: { readonly width: number; readonly height: number } | null,
): PreviewPinContentRect | null {
  if (content && content.width > 0 && content.height > 0) {
    return {
      left: content.x - content.scrollLeft,
      top: content.y - content.scrollTop,
      width: content.width,
      height: content.height,
    };
  }
  if (fallback && fallback.width > 0 && fallback.height > 0) {
    return {
      left: 0,
      top: 0,
      width: fallback.width,
      height: fallback.height,
    };
  }
  return null;
}

/**
 * Maps a click local to the preview body onto normalized `[0, 1]` page ratios strictly inside
 * `contentRect`. Returns `null` for clicks on letterbox bars, margins, or device toolbars.
 */
export function resolvePinRatioFromContentRect(input: {
  readonly localX: number;
  readonly localY: number;
  readonly contentRect: PreviewPinContentRect;
}): {
  readonly xRatio: number;
  readonly yRatio: number;
  readonly viewport: PreviewPinViewport;
} | null {
  const { localX, localY, contentRect } = input;
  if (!(contentRect.width > 0 && contentRect.height > 0)) return null;
  const relX = (localX - contentRect.left) / contentRect.width;
  const relY = (localY - contentRect.top) / contentRect.height;
  if (relX < 0 || relX > 1 || relY < 0 || relY > 1) return null;

  return {
    xRatio: clampPinRatio(relX),
    yRatio: clampPinRatio(relY),
    viewport: {
      width: Math.max(1, Math.round(contentRect.width)),
      height: Math.max(1, Math.round(contentRect.height)),
    },
  };
}
