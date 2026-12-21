import { EnvironmentId, ThreadId, type ScopedThreadRef } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import type { ComposerImageAttachment } from "../composerDraftStore";
import {
  appendPreviewPinsToPrompt,
  dispatchPreviewPinsToComposer,
  formatPreviewPinsPrompt,
  PREVIEW_PIN_DISPATCH_MAX_IMAGES,
  type DispatchPreviewPinsComposerBridge,
} from "./previewPinDispatch";
import type { PreviewPin, PreviewPinCrop } from "./previewPins";

const THREAD_REF: ScopedThreadRef = {
  environmentId: EnvironmentId.make("env-local"),
  threadId: ThreadId.make("thread-preview-1"),
};

function makePin(
  overrides: Partial<PreviewPin> & { readonly id: string; readonly number: number },
): PreviewPin {
  return {
    xRatio: 0.42,
    yRatio: 0.28,
    pageUrl: "http://localhost:5173/pricing",
    pageKey: "http://localhost:5173/pricing",
    viewport: { width: 1280, height: 720 },
    comment: "Adjust CTA spacing",
    status: "open",
    createdAt: "2026-11-28T10:00:00.000Z",
    updatedAt: "2026-11-28T10:00:00.000Z",
    sentAt: null,
    ...overrides,
  };
}

function makeCrop(pinNumber: number): PreviewPinCrop {
  return {
    file: new File([new Uint8Array([137, 80, 78, 71, pinNumber])], `preview-pin-${pinNumber}.png`, {
      type: "image/png",
    }),
    previewUrl: `blob:pin-store/pin-${pinNumber}`,
    width: 400,
    height: 300,
    capturedAt: "2026-11-28T10:00:00.000Z",
  };
}

describe("previewPinDispatch", () => {
  it("formats single and multi-pin instructions clearly and preserves existing draft text", () => {
    const pin1 = makePin({ id: "p1", number: 1, comment: "Tighten button padding" });
    const pin2 = makePin({
      id: "p2",
      number: 2,
      xRatio: 0.78,
      yRatio: 0.14,
      comment: "Header contrast is too low",
    });

    const singleWithShot = formatPreviewPinsPrompt([pin1], {
      attachedPinIds: new Set(["p1"]),
    });
    expect(singleWithShot).toContain("[Preview Pin #1]");
    expect(singleWithShot).toContain("URL: http://localhost:5173/pricing");
    expect(singleWithShot).toContain("Position: (42%, 28%) on 1280x720 viewport");
    expect(singleWithShot).toContain("Screenshot: attached (Pin #1)");
    expect(singleWithShot).toContain("Feedback: Tighten button padding");

    // Never claim an attachment when screenshot was not attached.
    const singleNoShot = formatPreviewPinsPrompt([pin1]);
    expect(singleNoShot).not.toContain("Screenshot:");

    // Multi-pin batch sorts by number ascending and marks only pins with screenshots.
    const batch = formatPreviewPinsPrompt([pin2, pin1], {
      attachedPinIds: new Set(["p1"]),
    });
    expect(batch).toContain("[Preview Pins · 2 items]");
    expect(batch.indexOf("Pin #1")).toBeLessThan(batch.indexOf("Pin #2"));
    expect(batch).toContain("Pin #1 (42%, 28% · 1280x720) [screenshot attached]:");
    expect(batch).toContain("Pin #2 (78%, 14% · 1280x720):");

    // Preserves existing user draft text when appending.
    expect(appendPreviewPinsToPrompt("", singleNoShot)).toBe(singleNoShot);
    expect(appendPreviewPinsToPrompt("Please also check mobile layout.  \n", singleNoShot)).toBe(
      `Please also check mobile layout.\n\n${singleNoShot}`,
    );
  });

  it("dispatches pins with capped screenshot attachments, preserves draft, marks sentAt, and focuses composer", async () => {
    let prompt = "Existing user notes";
    const addedImages: ComposerImageAttachment[] = [];
    const composer: DispatchPreviewPinsComposerBridge = {
      getPrompt: () => prompt,
      getExistingAttachmentCount: () => addedImages.length,
      setPrompt: (_ref, next) => {
        prompt = next;
      },
      addImage: (_ref, image) => {
        addedImages.push(image);
        return true;
      },
    };
    const markPinsSent = vi.fn();
    const focusComposer = vi.fn();

    const pins = Array.from({ length: PREVIEW_PIN_DISPATCH_MAX_IMAGES + 2 }, (_, idx) =>
      makePin({
        id: `p-${idx + 1}`,
        number: idx + 1,
        comment: `Fix item ${idx + 1}`,
      }),
    );
    const cropsByPinId: Record<string, PreviewPinCrop> = {};
    for (const pin of pins) {
      cropsByPinId[pin.id] = makeCrop(pin.number);
    }

    const result = await dispatchPreviewPinsToComposer({
      threadRef: THREAD_REF,
      pins,
      cropsByPinId,
      nowIso: "2026-11-28T12:00:00.000Z",
      composer,
      markPinsSent,
      focusComposer,
    });

    expect(result.dispatchedCount).toBe(PREVIEW_PIN_DISPATCH_MAX_IMAGES + 2);
    expect(result.attachedImageCount).toBe(PREVIEW_PIN_DISPATCH_MAX_IMAGES);
    expect(result.skippedImageCount).toBe(2);
    expect(addedImages).toHaveLength(PREVIEW_PIN_DISPATCH_MAX_IMAGES);
    // Independent blob URLs minted for composer attachments so deleting a pin won't break thumbnails.
    expect(addedImages[0]!.previewUrl).not.toBe(cropsByPinId["p-1"]!.previewUrl);
    // Existing draft text preserved at the top, followed by structured pins.
    expect(prompt.startsWith("Existing user notes\n\n[Preview Pins")).toBe(true);
    // Only attached pins claim [screenshot attached]; capped pins omit the claim.
    expect(prompt).toContain(
      `Pin #${PREVIEW_PIN_DISPATCH_MAX_IMAGES} (42%, 28% · 1280x720) [screenshot attached]:`,
    );
    expect(prompt).not.toContain(
      `Pin #${PREVIEW_PIN_DISPATCH_MAX_IMAGES + 1} (42%, 28% · 1280x720) [screenshot attached]:`,
    );
    expect(markPinsSent).toHaveBeenCalledWith(
      THREAD_REF,
      pins.map((p) => p.id),
      "2026-11-28T12:00:00.000Z",
    );
    expect(focusComposer).toHaveBeenCalledOnce();

    // Empty pin list is a clean no-op.
    const emptyResult = await dispatchPreviewPinsToComposer({
      threadRef: THREAD_REF,
      pins: [],
      composer,
      markPinsSent,
      focusComposer,
    });
    expect(emptyResult.dispatchedCount).toBe(0);
    expect(focusComposer).toHaveBeenCalledOnce();
  });
});
