import type { DesktopPreviewFrameCapture } from "@t3tools/contracts";

import { previewBridge } from "../components/preview/previewBridge";
import { dataUrlToFile } from "./imageCompression";
import { clampPinRatio, type PreviewPinCrop } from "./previewPins";

export const PREVIEW_PIN_CROP_MAX_EDGE = 960;
const CROP_VIEWPORT_FRACTION = 0.42;
const CROP_MIN_WIDTH = 280;
const CROP_MAX_WIDTH = 720;
const CROP_MIN_HEIGHT = 220;
const CROP_MAX_HEIGHT = 540;
const PNG_DATA_URL_PREFIX = "data:image/png;base64,";

export interface PreviewPinCropRect {
  readonly sx: number;
  readonly sy: number;
  readonly sw: number;
  readonly sh: number;
  readonly outputWidth: number;
  readonly outputHeight: number;
  /** Exact clicked point inside output coordinates. */
  readonly markerX: number;
  readonly markerY: number;
  /** Edge-clamped center for the numbered pin badge so `#N` is never clipped off-canvas. */
  readonly badgeX: number;
  readonly badgeY: number;
}

export type PreviewPinCaptureFailureReason =
  | "no-frame-source"
  | "empty-frame"
  | "desktop-capture-failed"
  | "decode-failed"
  | "canvas-unavailable"
  | "tainted-or-export-failed";

export type PreviewPinCaptureResult =
  | {
      readonly status: "captured";
      readonly crop: PreviewPinCrop;
    }
  | {
      readonly status: "unavailable" | "failed";
      readonly crop: null;
      readonly reason: PreviewPinCaptureFailureReason;
    };

export interface PreviewPinCanvasLike {
  width: number;
  height: number;
  getContext: (contextId: "2d") => CanvasRenderingContext2D | null;
  toBlob?: (callback: BlobCallback, type?: string) => void;
  toDataURL: (type?: string) => string;
}

export interface PreviewPinCaptureSource {
  /** Live ServerBrowser canvas (Web / remote / relay / server-rendered preview tabs). */
  readonly getServerCanvas?: (() => HTMLCanvasElement | null) | undefined;
  /** Optional explicit image source (for tests or custom preview renderers). */
  readonly imageSource?:
    | {
        readonly source: CanvasImageSource;
        readonly width: number;
        readonly height: number;
      }
    | undefined;
  /** Runtime tab id for Electron desktop webview frame capture. */
  readonly runtimeTabId?: string | null | undefined;
  /** Override for desktop frame capture (defaults to `previewBridge?.captureFrame`). */
  readonly captureDesktopFrame?:
    | ((tabId: string) => Promise<DesktopPreviewFrameCapture | null>)
    | undefined;
  /** Optional canvas factory override for unit testing. */
  readonly createCanvas?:
    | ((width: number, height: number) => PreviewPinCanvasLike | null)
    | undefined;
}

export interface CapturePreviewPinCropInput {
  readonly pinId: string;
  readonly pinNumber: number;
  readonly xRatio: number;
  readonly yRatio: number;
  readonly source: PreviewPinCaptureSource;
  readonly nowIso?: string | undefined;
}

export function computePreviewPinCropRect(input: {
  readonly sourceWidth: number;
  readonly sourceHeight: number;
  readonly xRatio: number;
  readonly yRatio: number;
  readonly maxEdge?: number | undefined;
}): PreviewPinCropRect | null {
  const { sourceWidth, sourceHeight } = input;
  if (
    !Number.isFinite(sourceWidth) ||
    !Number.isFinite(sourceHeight) ||
    sourceWidth < 1 ||
    sourceHeight < 1
  ) {
    return null;
  }

  const xRatio = clampPinRatio(input.xRatio);
  const yRatio = clampPinRatio(input.yRatio);
  const maxEdge = Math.max(64, Math.round(input.maxEdge ?? PREVIEW_PIN_CROP_MAX_EDGE));

  const targetW = Math.min(
    sourceWidth,
    Math.max(
      Math.min(sourceWidth, CROP_MIN_WIDTH),
      Math.min(CROP_MAX_WIDTH, Math.round(sourceWidth * CROP_VIEWPORT_FRACTION)),
    ),
  );
  const targetH = Math.min(
    sourceHeight,
    Math.max(
      Math.min(sourceHeight, CROP_MIN_HEIGHT),
      Math.min(CROP_MAX_HEIGHT, Math.round(sourceHeight * CROP_VIEWPORT_FRACTION)),
    ),
  );

  const pinX = xRatio * sourceWidth;
  const pinY = yRatio * sourceHeight;

  const maxSx = Math.max(0, sourceWidth - targetW);
  const maxSy = Math.max(0, sourceHeight - targetH);
  const sx = Math.round(Math.max(0, Math.min(maxSx, pinX - targetW / 2)));
  const sy = Math.round(Math.max(0, Math.min(maxSy, pinY - targetH / 2)));
  const sw = Math.max(1, Math.min(sourceWidth - sx, Math.round(targetW)));
  const sh = Math.max(1, Math.min(sourceHeight - sy, Math.round(targetH)));

  const scale = Math.min(1, maxEdge / Math.max(sw, sh));
  const outputWidth = Math.max(1, Math.round(sw * scale));
  const outputHeight = Math.max(1, Math.round(sh * scale));

  const markerX = Math.max(0, Math.min(outputWidth, ((pinX - sx) / sw) * outputWidth));
  const markerY = Math.max(0, Math.min(outputHeight, ((pinY - sy) / sh) * outputHeight));

  const badgeMargin = Math.min(20, Math.floor(Math.min(outputWidth, outputHeight) / 4));
  const badgeX = Math.max(badgeMargin, Math.min(outputWidth - badgeMargin, markerX));
  const badgeY = Math.max(badgeMargin, Math.min(outputHeight - badgeMargin, markerY));

  return {
    sx,
    sy,
    sw,
    sh,
    outputWidth,
    outputHeight,
    markerX,
    markerY,
    badgeX,
    badgeY,
  };
}

function defaultCreateCanvas(width: number, height: number): PreviewPinCanvasLike | null {
  if (typeof document === "undefined") return null;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

function drawPinMarker(
  ctx: CanvasRenderingContext2D,
  rect: PreviewPinCropRect,
  pinNumber: number,
): void {
  const label = `#${pinNumber}`;
  const radius = Math.max(
    13,
    Math.min(16, Math.round(Math.min(rect.outputWidth, rect.outputHeight) * 0.045)),
  );

  ctx.save();

  // Exact click anchor ring if badge shifted away from the frame edge.
  if (Math.hypot(rect.badgeX - rect.markerX, rect.badgeY - rect.markerY) > 4) {
    ctx.beginPath();
    ctx.moveTo(rect.markerX, rect.markerY);
    ctx.lineTo(rect.badgeX, rect.badgeY);
    ctx.strokeStyle = "rgba(15, 23, 42, 0.72)";
    ctx.lineWidth = 2;
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(rect.markerX, rect.markerY, 4, 0, Math.PI * 2);
    ctx.fillStyle = "#ef4444";
    ctx.fill();
    ctx.strokeStyle = "#ffffff";
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }

  // Outer contrast ring + pill circle so #N reads cleanly on both light and dark UIs.
  ctx.shadowColor = "rgba(0, 0, 0, 0.35)";
  ctx.shadowBlur = 8;
  ctx.shadowOffsetY = 2;

  ctx.beginPath();
  ctx.arc(rect.badgeX, rect.badgeY, radius, 0, Math.PI * 2);
  ctx.fillStyle = "#e11d48";
  ctx.fill();

  ctx.shadowColor = "transparent";
  ctx.lineWidth = 2.5;
  ctx.strokeStyle = "#ffffff";
  ctx.stroke();

  ctx.fillStyle = "#ffffff";
  ctx.font = `700 ${label.length >= 3 ? 10 : 11}px system-ui, -apple-system, sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(label, rect.badgeX, rect.badgeY + 0.5);

  ctx.restore();
}

async function exportCanvasToPngFile(
  canvas: PreviewPinCanvasLike,
  fileName: string,
): Promise<{ readonly file: File; readonly previewUrl: string } | null> {
  if (typeof canvas.toBlob === "function") {
    const blob = await new Promise<Blob | null>((resolve) => {
      try {
        canvas.toBlob?.((result) => resolve(result), "image/png");
      } catch {
        resolve(null);
      }
    });
    if (blob && blob.size > 0) {
      const file = new File([blob], fileName, { type: "image/png" });
      const previewUrl =
        typeof URL !== "undefined" && typeof URL.createObjectURL === "function"
          ? URL.createObjectURL(file)
          : "";
      if (previewUrl.length > 0) {
        return { file, previewUrl };
      }
      try {
        const dataUrl = canvas.toDataURL("image/png");
        if (dataUrl.startsWith(PNG_DATA_URL_PREFIX)) {
          return { file, previewUrl: dataUrl };
        }
      } catch {
        return null;
      }
    }
  }

  try {
    const dataUrl = canvas.toDataURL("image/png");
    if (!dataUrl.startsWith(PNG_DATA_URL_PREFIX)) return null;
    const file = dataUrlToFile(dataUrl, fileName, "image/png");
    if (file.size <= 0) return null;
    const previewUrl =
      typeof URL !== "undefined" && typeof URL.createObjectURL === "function"
        ? URL.createObjectURL(file)
        : dataUrl;
    return { file, previewUrl };
  } catch {
    return null;
  }
}

export async function renderPreviewPinCropFromImageSource(input: {
  readonly pinId: string;
  readonly pinNumber: number;
  readonly xRatio: number;
  readonly yRatio: number;
  readonly source: CanvasImageSource;
  readonly sourceWidth: number;
  readonly sourceHeight: number;
  readonly nowIso?: string | undefined;
  readonly createCanvas?:
    | ((width: number, height: number) => PreviewPinCanvasLike | null)
    | undefined;
}): Promise<PreviewPinCaptureResult> {
  const rect = computePreviewPinCropRect({
    sourceWidth: input.sourceWidth,
    sourceHeight: input.sourceHeight,
    xRatio: input.xRatio,
    yRatio: input.yRatio,
  });
  if (!rect) {
    return { status: "unavailable", crop: null, reason: "empty-frame" };
  }

  const createCanvas = input.createCanvas ?? defaultCreateCanvas;
  const canvas = createCanvas(rect.outputWidth, rect.outputHeight);
  if (!canvas) {
    return { status: "unavailable", crop: null, reason: "canvas-unavailable" };
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    return { status: "unavailable", crop: null, reason: "canvas-unavailable" };
  }

  try {
    ctx.drawImage(
      input.source,
      rect.sx,
      rect.sy,
      rect.sw,
      rect.sh,
      0,
      0,
      rect.outputWidth,
      rect.outputHeight,
    );
    drawPinMarker(ctx, rect, input.pinNumber);
  } catch {
    return { status: "failed", crop: null, reason: "tainted-or-export-failed" };
  }

  const safeId = input.pinId.replace(/[^a-zA-Z0-9_-]/gu, "").slice(0, 8) || "pin";
  const fileName = `preview-pin-${input.pinNumber}-${safeId}.png`;
  const exported = await exportCanvasToPngFile(canvas, fileName);
  if (!exported) {
    return { status: "failed", crop: null, reason: "tainted-or-export-failed" };
  }

  return {
    status: "captured",
    crop: {
      file: exported.file,
      previewUrl: exported.previewUrl,
      width: rect.outputWidth,
      height: rect.outputHeight,
      capturedAt: input.nowIso ?? new Date().toISOString(),
    },
  };
}

/** Decode PNG data URL locally without fetch() so Desktop connect-src CSP is never violated. */
async function decodePngDataUrlToImageSource(dataUrl: string): Promise<{
  readonly source: CanvasImageSource;
  readonly width: number;
  readonly height: number;
  readonly dispose: () => void;
} | null> {
  if (!dataUrl.startsWith(PNG_DATA_URL_PREFIX)) return null;

  if (typeof createImageBitmap === "function") {
    try {
      const file = dataUrlToFile(dataUrl, "preview-frame.png", "image/png");
      if (file.size <= 0) return null;
      const bitmap = await createImageBitmap(file);
      if (bitmap.width < 1 || bitmap.height < 1) {
        bitmap.close();
        return null;
      }
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        dispose: () => bitmap.close(),
      };
    } catch {
      // Fall through to HTMLImageElement decode.
    }
  }

  if (typeof Image !== "undefined") {
    return await new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        if (img.naturalWidth < 1 || img.naturalHeight < 1) {
          resolve(null);
          return;
        }
        resolve({
          source: img,
          width: img.naturalWidth,
          height: img.naturalHeight,
          dispose: () => {},
        });
      };
      img.onerror = () => resolve(null);
      img.src = dataUrl;
    });
  }

  return null;
}

export async function capturePreviewPinCrop(
  input: CapturePreviewPinCropInput,
): Promise<PreviewPinCaptureResult> {
  const { source } = input;

  if (source.imageSource) {
    return renderPreviewPinCropFromImageSource({
      pinId: input.pinId,
      pinNumber: input.pinNumber,
      xRatio: input.xRatio,
      yRatio: input.yRatio,
      source: source.imageSource.source,
      sourceWidth: source.imageSource.width,
      sourceHeight: source.imageSource.height,
      nowIso: input.nowIso,
      createCanvas: source.createCanvas,
    });
  }

  const serverCanvas = source.getServerCanvas?.() ?? null;
  if (serverCanvas) {
    if (serverCanvas.width < 1 || serverCanvas.height < 1) {
      return { status: "unavailable", crop: null, reason: "empty-frame" };
    }
    return renderPreviewPinCropFromImageSource({
      pinId: input.pinId,
      pinNumber: input.pinNumber,
      xRatio: input.xRatio,
      yRatio: input.yRatio,
      source: serverCanvas,
      sourceWidth: serverCanvas.width,
      sourceHeight: serverCanvas.height,
      nowIso: input.nowIso,
      createCanvas: source.createCanvas,
    });
  }

  const captureDesktopFrame = source.captureDesktopFrame ?? previewBridge?.captureFrame;
  if (source.runtimeTabId && captureDesktopFrame) {
    let frame: DesktopPreviewFrameCapture | null = null;
    try {
      frame = await captureDesktopFrame(source.runtimeTabId);
    } catch {
      return { status: "failed", crop: null, reason: "desktop-capture-failed" };
    }
    if (!frame || frame.width < 1 || frame.height < 1) {
      return { status: "unavailable", crop: null, reason: "empty-frame" };
    }
    const decoded = await decodePngDataUrlToImageSource(frame.dataUrl);
    if (!decoded) {
      return { status: "failed", crop: null, reason: "decode-failed" };
    }
    try {
      return await renderPreviewPinCropFromImageSource({
        pinId: input.pinId,
        pinNumber: input.pinNumber,
        xRatio: input.xRatio,
        yRatio: input.yRatio,
        source: decoded.source,
        sourceWidth: decoded.width,
        sourceHeight: decoded.height,
        nowIso: input.nowIso,
        createCanvas: source.createCanvas,
      });
    } finally {
      decoded.dispose();
    }
  }

  return { status: "unavailable", crop: null, reason: "no-frame-source" };
}
