import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS, type ScopedThreadRef } from "@t3tools/contracts";

import { readComposerImageBytes } from "../components/chat/composerAttachmentFiles";
import { type ComposerImageAttachment, useComposerDraftStore } from "../composerDraftStore";
import { previewPinsStore } from "../previewPinsStore";
import type { PreviewPin, PreviewPinCrop } from "./previewPins";

export const PREVIEW_PIN_DISPATCH_MAX_IMAGES = 6;

export interface FormatPreviewPinsPromptOptions {
  /** Pin ids whose crop screenshot was actually attached to the composer draft. */
  readonly attachedPinIds?: ReadonlySet<string> | undefined;
}

function formatRatioPercent(ratio: number): string {
  return `${Math.round(Math.max(0, Math.min(1, ratio)) * 100)}%`;
}

export function formatPreviewPinsPrompt(
  pins: readonly PreviewPin[],
  options: FormatPreviewPinsPromptOptions = {},
): string {
  if (pins.length === 0) return "";
  const ordered = [...pins].sort((left, right) => left.number - right.number);
  const attached = options.attachedPinIds ?? new Set<string>();

  if (ordered.length === 1) {
    const pin = ordered[0]!;
    const trimmedComment = pin.comment.trim();
    const lines = [
      `[Preview Pin #${pin.number}]`,
      ...(pin.pageUrl ? [`URL: ${pin.pageUrl}`] : []),
      `Position: (${formatRatioPercent(pin.xRatio)}, ${formatRatioPercent(pin.yRatio)}) on ${pin.viewport.width}x${pin.viewport.height} viewport`,
      ...(attached.has(pin.id) ? [`Screenshot: attached (Pin #${pin.number})`] : []),
      ...(trimmedComment.length > 0 ? [`Feedback: ${trimmedComment}`] : []),
    ];
    return lines.join("\n");
  }

  const distinctPageKeys = new Set(ordered.map((pin) => pin.pageKey));
  const sharedUrl = distinctPageKeys.size === 1 ? ordered[0]!.pageUrl : "";

  const lines: string[] = [`[Preview Pins · ${ordered.length} items]`];
  if (sharedUrl) {
    lines.push(`URL: ${sharedUrl}`);
  }
  lines.push("");

  for (let index = 0; index < ordered.length; index += 1) {
    const pin = ordered[index]!;
    const trimmedComment = pin.comment.trim();
    const coords = `(${formatRatioPercent(pin.xRatio)}, ${formatRatioPercent(pin.yRatio)} · ${pin.viewport.width}x${pin.viewport.height})`;
    const urlPart = !sharedUrl && pin.pageUrl ? ` · ${pin.pageUrl}` : "";
    const shotPart = attached.has(pin.id) ? " [screenshot attached]" : "";
    if (trimmedComment.length > 0) {
      lines.push(`${index + 1}. Pin #${pin.number} ${coords}${urlPart}${shotPart}:`);
      lines.push(`   ${trimmedComment.replace(/\r?\n/gu, "\n   ")}`);
    } else {
      lines.push(`${index + 1}. Pin #${pin.number} ${coords}${urlPart}${shotPart}`);
    }
  }

  return lines.join("\n");
}

export function appendPreviewPinsToPrompt(existingPrompt: string, formattedPins: string): string {
  const addition = formattedPins.trim();
  if (addition.length === 0) return existingPrompt;
  if (existingPrompt.trim().length === 0) return addition;
  return `${existingPrompt.replace(/\s+$/u, "")}\n\n${addition}`;
}

export interface DispatchPreviewPinsComposerBridge {
  readonly getPrompt: (threadRef: ScopedThreadRef) => string;
  readonly getExistingAttachmentCount: (threadRef: ScopedThreadRef) => number;
  readonly setPrompt: (threadRef: ScopedThreadRef, prompt: string) => void;
  readonly addImage: (threadRef: ScopedThreadRef, image: ComposerImageAttachment) => boolean;
}

export interface DispatchPreviewPinsInput {
  readonly threadRef: ScopedThreadRef;
  readonly pins: readonly PreviewPin[];
  readonly cropsByPinId?: Readonly<Record<string, PreviewPinCrop | undefined>> | undefined;
  readonly maxImages?: number | undefined;
  readonly nowIso?: string | undefined;
  readonly focusComposer?: (() => void) | undefined;
  readonly composer?: DispatchPreviewPinsComposerBridge | undefined;
  readonly markPinsSent?:
    | ((threadRef: ScopedThreadRef, pinIds: readonly string[], sentAtIso: string) => void)
    | undefined;
}

export interface DispatchPreviewPinsResult {
  readonly dispatchedCount: number;
  readonly attachedImageCount: number;
  readonly skippedImageCount: number;
  readonly promptText: string;
  readonly dispatchedPinIds: readonly string[];
}

function defaultComposerBridge(): DispatchPreviewPinsComposerBridge {
  return {
    getPrompt: (threadRef) =>
      useComposerDraftStore.getState().getComposerDraft(threadRef)?.prompt ?? "",
    getExistingAttachmentCount: (threadRef) => {
      const draft = useComposerDraftStore.getState().getComposerDraft(threadRef);
      if (!draft) return 0;
      return draft.images.length + draft.files.length;
    },
    setPrompt: (threadRef, prompt) => {
      useComposerDraftStore.getState().setPrompt(threadRef, prompt);
    },
    addImage: (threadRef, image) => useComposerDraftStore.getState().addImage(threadRef, image),
  };
}

export async function dispatchPreviewPinsToComposer(
  input: DispatchPreviewPinsInput,
): Promise<DispatchPreviewPinsResult> {
  if (input.pins.length === 0) {
    return {
      dispatchedCount: 0,
      attachedImageCount: 0,
      skippedImageCount: 0,
      promptText: "",
      dispatchedPinIds: [],
    };
  }

  const ordered = [...input.pins].sort((left, right) => left.number - right.number);
  const composer = input.composer ?? defaultComposerBridge();
  const crops = input.cropsByPinId ?? previewPinsStore.getState().cropsByPinId;
  const maxImages = Math.max(
    0,
    Math.min(
      input.maxImages ?? PREVIEW_PIN_DISPATCH_MAX_IMAGES,
      PROVIDER_SEND_TURN_MAX_ATTACHMENTS - composer.getExistingAttachmentCount(input.threadRef),
    ),
  );

  const attachedPinIds = new Set<string>();
  let skippedImageCount = 0;

  for (const pin of ordered) {
    const crop = crops[pin.id];
    if (!crop) continue;
    if (attachedPinIds.size >= maxImages) {
      skippedImageCount += 1;
      continue;
    }
    await readComposerImageBytes(crop.file);
    // Mint an independent blob URL for the composer draft so deleting or clearing the pin later
    // cannot revoke a thumbnail still staged in the composer.
    const attachmentPreviewUrl =
      crop.previewUrl.startsWith("blob:") &&
      typeof URL !== "undefined" &&
      typeof URL.createObjectURL === "function"
        ? URL.createObjectURL(crop.file)
        : crop.previewUrl;
    const attachment: ComposerImageAttachment = {
      type: "image",
      id: `preview-pin-${pin.id}`,
      name: crop.file.name,
      mimeType: crop.file.type || "image/png",
      sizeBytes: crop.file.size,
      previewUrl: attachmentPreviewUrl,
      file: crop.file,
    };
    const accepted = composer.addImage(input.threadRef, attachment);
    if (accepted) {
      attachedPinIds.add(pin.id);
    } else {
      if (
        attachmentPreviewUrl !== crop.previewUrl &&
        attachmentPreviewUrl.startsWith("blob:") &&
        typeof URL !== "undefined" &&
        typeof URL.revokeObjectURL === "function"
      ) {
        URL.revokeObjectURL(attachmentPreviewUrl);
      }
      skippedImageCount += 1;
    }
  }

  const formatted = formatPreviewPinsPrompt(ordered, { attachedPinIds });
  const existingPrompt = composer.getPrompt(input.threadRef);
  const nextPrompt = appendPreviewPinsToPrompt(existingPrompt, formatted);
  composer.setPrompt(input.threadRef, nextPrompt);

  const dispatchedPinIds = ordered.map((pin) => pin.id);
  const sentAtIso = input.nowIso ?? new Date().toISOString();
  const markSent =
    input.markPinsSent ??
    ((threadRef, pinIds, timestamp) =>
      previewPinsStore.getState().markPinsSent(threadRef, pinIds, timestamp));
  markSent(input.threadRef, dispatchedPinIds, sentAtIso);

  input.focusComposer?.();

  return {
    dispatchedCount: ordered.length,
    attachedImageCount: attachedPinIds.size,
    skippedImageCount,
    promptText: nextPrompt,
    dispatchedPinIds,
  };
}
