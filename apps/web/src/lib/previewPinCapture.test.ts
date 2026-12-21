import { describe, expect, it, vi } from "vite-plus/test";

import {
  capturePreviewPinCrop,
  computePreviewPinCropRect,
  PREVIEW_PIN_CROP_MAX_EDGE,
  renderPreviewPinCropFromImageSource,
  type PreviewPinCanvasLike,
} from "./previewPinCapture";

const ONE_PIXEL_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

function makeMockCanvasFactory(options?: {
  readonly throwOnDraw?: boolean;
  readonly throwOnExport?: boolean;
}) {
  const drawImage = vi.fn(() => {
    if (options?.throwOnDraw) {
      throw new DOMException("The canvas has been tainted by cross-origin data.", "SecurityError");
    }
  });
  const fillText = vi.fn();
  const mockCtx = {
    drawImage,
    save: vi.fn(),
    restore: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    arc: vi.fn(),
    fill: vi.fn(),
    stroke: vi.fn(),
    fillText,
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    shadowColor: "",
    shadowBlur: 0,
    shadowOffsetY: 0,
    font: "",
    textAlign: "center",
    textBaseline: "middle",
  } as unknown as CanvasRenderingContext2D;

  const createCanvas = vi.fn((width: number, height: number): PreviewPinCanvasLike => ({
    width,
    height,
    getContext: () => mockCtx,
    toBlob: (callback) => {
      if (options?.throwOnExport) {
        throw new DOMException("Tainted canvas", "SecurityError");
      }
      callback(
        new Blob([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], { type: "image/png" }),
      );
    },
    toDataURL: () => {
      if (options?.throwOnExport) {
        throw new DOMException("Tainted canvas", "SecurityError");
      }
      return ONE_PIXEL_PNG_DATA_URL;
    },
  }));

  return { createCanvas, drawImage, fillText };
}

describe("previewPinCapture", () => {
  it("computes clamped crop rectangles across center, corners, small frames, and 4K viewports", () => {
    const center = computePreviewPinCropRect({
      sourceWidth: 1280,
      sourceHeight: 720,
      xRatio: 0.5,
      yRatio: 0.5,
    });
    expect(center).not.toBeNull();
    expect(center!.sw).toBe(538);
    expect(center!.sh).toBe(302);
    expect(center!.sx).toBe(371);
    expect(center!.sy).toBe(209);
    expect(center!.markerX).toBeCloseTo(center!.outputWidth / 2, 0);
    expect(center!.markerY).toBeCloseTo(center!.outputHeight / 2, 0);

    // Top-left corner stays inside bounds and shifts badge inward so #N is never clipped.
    const topLeft = computePreviewPinCropRect({
      sourceWidth: 1280,
      sourceHeight: 720,
      xRatio: 0,
      yRatio: 0,
    });
    expect(topLeft).toMatchObject({ sx: 0, sy: 0, markerX: 0, markerY: 0 });
    expect(topLeft!.badgeX).toBeGreaterThanOrEqual(16);
    expect(topLeft!.badgeY).toBeGreaterThanOrEqual(16);

    // Bottom-right corner stays inside bounds.
    const bottomRight = computePreviewPinCropRect({
      sourceWidth: 1280,
      sourceHeight: 720,
      xRatio: 1,
      yRatio: 1,
    });
    expect(bottomRight!.sx + bottomRight!.sw).toBe(1280);
    expect(bottomRight!.sy + bottomRight!.sh).toBe(720);
    expect(bottomRight!.badgeX).toBeLessThanOrEqual(bottomRight!.outputWidth - 16);
    expect(bottomRight!.badgeY).toBeLessThanOrEqual(bottomRight!.outputHeight - 16);

    // 4K viewport stays bounded under PREVIEW_PIN_CROP_MAX_EDGE.
    const fourK = computePreviewPinCropRect({
      sourceWidth: 3840,
      sourceHeight: 2160,
      xRatio: 0.75,
      yRatio: 0.25,
    });
    expect(Math.max(fourK!.outputWidth, fourK!.outputHeight)).toBeLessThanOrEqual(
      PREVIEW_PIN_CROP_MAX_EDGE,
    );

    // Small viewport never exceeds source dimensions; invalid frame returns null.
    const small = computePreviewPinCropRect({
      sourceWidth: 200,
      sourceHeight: 150,
      xRatio: 0.5,
      yRatio: 0.5,
    });
    expect(small).toMatchObject({ sx: 0, sy: 0, sw: 200, sh: 150 });
    expect(
      computePreviewPinCropRect({ sourceWidth: 0, sourceHeight: 720, xRatio: 0.5, yRatio: 0.5 }),
    ).toBeNull();
  });

  it("captures from a ServerBrowser canvas and stamps the #N pin marker onto the PNG file", async () => {
    const { createCanvas, drawImage, fillText } = makeMockCanvasFactory();
    const fakeServerCanvas = { width: 1280, height: 720 } as HTMLCanvasElement;

    const result = await capturePreviewPinCrop({
      pinId: "pin-abc12345-xyz",
      pinNumber: 3,
      xRatio: 0.5,
      yRatio: 0.5,
      nowIso: "2026-11-28T11:00:00.000Z",
      source: {
        getServerCanvas: () => fakeServerCanvas,
        createCanvas,
      },
    });

    expect(result.status).toBe("captured");
    if (result.status !== "captured") return;
    expect(result.crop.file.name).toBe("preview-pin-3-pin-abc1.png");
    expect(result.crop.file.type).toBe("image/png");
    expect(result.crop.width).toBe(538);
    expect(result.crop.height).toBe(302);
    expect(result.crop.capturedAt).toBe("2026-11-28T11:00:00.000Z");
    expect(drawImage).toHaveBeenCalledOnce();
    expect(fillText).toHaveBeenCalledWith("#3", expect.any(Number), expect.any(Number));
  });

  it("captures from Desktop captureFrame PNG data URL without fetch() and degrades gracefully on errors or taint", async () => {
    const { createCanvas, fillText } = makeMockCanvasFactory();
    const closeSpy = vi.fn();
    const originalCreateImageBitmap = globalThis.createImageBitmap;
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(async () => ({ width: 1000, height: 600, close: closeSpy })),
    );
    try {
      const desktopResult = await capturePreviewPinCrop({
        pinId: "pin-desktop",
        pinNumber: 2,
        xRatio: 0.2,
        yRatio: 0.8,
        nowIso: "2026-11-28T11:05:00.000Z",
        source: {
          runtimeTabId: "tab-desktop-1",
          captureDesktopFrame: async () => ({
            dataUrl: ONE_PIXEL_PNG_DATA_URL,
            width: 1000,
            height: 600,
          }),
          createCanvas,
        },
      });
      expect(desktopResult.status).toBe("captured");
      expect(closeSpy).toHaveBeenCalledOnce();
      expect(fillText).toHaveBeenCalledWith("#2", expect.any(Number), expect.any(Number));
    } finally {
      vi.stubGlobal("createImageBitmap", originalCreateImageBitmap);
    }

    // Desktop capture rejection degrades cleanly without throwing.
    const desktopFail = await capturePreviewPinCrop({
      pinId: "pin-fail",
      pinNumber: 1,
      xRatio: 0.5,
      yRatio: 0.5,
      source: {
        runtimeTabId: "tab-desktop-1",
        captureDesktopFrame: async () => {
          throw new Error("Current display surface not available for capture");
        },
      },
    });
    expect(desktopFail).toEqual({
      status: "failed",
      crop: null,
      reason: "desktop-capture-failed",
    });

    // Tainted canvas export returns failed with crop: null instead of throwing.
    const tainted = makeMockCanvasFactory({ throwOnExport: true });
    const taintedResult = await renderPreviewPinCropFromImageSource({
      pinId: "pin-taint",
      pinNumber: 4,
      xRatio: 0.5,
      yRatio: 0.5,
      source: {} as CanvasImageSource,
      sourceWidth: 800,
      sourceHeight: 600,
      createCanvas: tainted.createCanvas,
    });
    expect(taintedResult).toEqual({
      status: "failed",
      crop: null,
      reason: "tainted-or-export-failed",
    });

    // Missing frame source or 0x0 canvas returns unavailable cleanly.
    const noSource = await capturePreviewPinCrop({
      pinId: "pin-none",
      pinNumber: 1,
      xRatio: 0.5,
      yRatio: 0.5,
      source: {},
    });
    expect(noSource).toEqual({
      status: "unavailable",
      crop: null,
      reason: "no-frame-source",
    });

    const emptyCanvas = await capturePreviewPinCrop({
      pinId: "pin-empty",
      pinNumber: 1,
      xRatio: 0.5,
      yRatio: 0.5,
      source: { getServerCanvas: () => ({ width: 0, height: 0 }) as HTMLCanvasElement },
    });
    expect(emptyCanvas).toEqual({
      status: "unavailable",
      crop: null,
      reason: "empty-frame",
    });
  });
});
