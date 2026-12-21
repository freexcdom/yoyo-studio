import { T, useGT } from "gt-react";
import {
  CameraIcon,
  CheckIcon,
  MapPinIcon,
  RotateCcwIcon,
  SendHorizontalIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, type KeyboardEvent, type MouseEvent } from "react";

import { Button } from "~/components/ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { type PreviewPin, type PreviewPinCrop, type PreviewPinViewport } from "~/lib/previewPins";
import { cn } from "~/lib/utils";
import { resolvePinRatioFromContentRect, type PreviewPinContentRect } from "./previewPinGeometry";

export interface PreviewPinOverlayProps {
  readonly pins: readonly PreviewPin[];
  readonly cropsByPinId: Readonly<Record<string, PreviewPinCrop | undefined>>;
  readonly pinMode: boolean;
  readonly selectedPinId: string | null;
  readonly topOffsetPx?: number;
  /** Exact rendered page rectangle inside the preview body (excludes letterbox bars and device toolbars). */
  readonly contentRect?: PreviewPinContentRect | null;
  /** Live reader invoked at click time so rapid resizes/frame updates never stale-map coordinates. */
  readonly getLiveContentRect?: (() => PreviewPinContentRect | null) | undefined;
  readonly canDispatchToComposer: boolean;
  readonly onDropPin: (input: {
    readonly xRatio: number;
    readonly yRatio: number;
    readonly viewport: PreviewPinViewport;
  }) => void;
  readonly onSelectPin: (pinId: string | null) => void;
  readonly onExitPinMode: () => void;
  readonly onUpdateComment: (pinId: string, comment: string) => void;
  readonly onToggleStatus: (pinId: string) => void;
  readonly onRemovePin: (pinId: string) => void;
  readonly onDispatchPin: (pin: PreviewPin) => void;
  readonly onRecapturePin?: ((pin: PreviewPin) => void) | undefined;
}

function PinCommentBubble(props: {
  readonly pin: PreviewPin;
  readonly crop: PreviewPinCrop | null;
  readonly canDispatchToComposer: boolean;
  readonly onClose: () => void;
  readonly onUpdateComment: (pinId: string, comment: string) => void;
  readonly onToggleStatus: (pinId: string) => void;
  readonly onRemovePin: (pinId: string) => void;
  readonly onDispatchPin: (pin: PreviewPin) => void;
  readonly onRecapturePin?: ((pin: PreviewPin) => void) | undefined;
}) {
  const gt = useGT();
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const { pin, crop } = props;
  const isResolved = pin.status === "resolved";
  const placeAbove = pin.yRatio > 0.55;
  const xPercent = `${pin.xRatio * 100}%`;
  const yPercent = `${pin.yRatio * 100}%`;
  const yFromBottomPercent = `${(1 - pin.yRatio) * 100}%`;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- focuses the pin comment textarea when the bubble mounts for a pin
  useEffect(() => {
    textareaRef.current?.focus({ preventScroll: true });
  }, []);

  const handleTextareaKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      props.onClose();
      return;
    }
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      event.stopPropagation();
      if (props.canDispatchToComposer) {
        props.onDispatchPin(pin);
      }
    }
  };

  return (
    <div
      data-preview-pin-bubble={pin.id}
      role="dialog"
      aria-label={gt("Pin #{number} note", { number: pin.number })}
      onClick={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
      style={{
        width: "min(18rem, calc(100% - 16px))",
        maxHeight: "calc(100% - 24px)",
        left: `clamp(8px, calc(${xPercent} - 9rem), calc(100% - min(18rem, calc(100% - 16px)) - 8px))`,
        ...(placeAbove
          ? { bottom: `max(8px, calc(${yFromBottomPercent} + 18px))` }
          : { top: `max(8px, calc(${yPercent} + 18px))` }),
      }}
      className="pointer-events-auto absolute z-50 overflow-y-auto rounded-lg border border-border bg-popover text-popover-foreground shadow-lg"
    >
      <div className="flex items-center justify-between gap-2 border-b border-border/60 px-2.5 py-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <span
            className={cn(
              "inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full px-1.5 text-xs font-semibold text-white tabular-nums",
              isResolved ? "bg-success" : "bg-destructive",
            )}
          >
            #{pin.number}
          </span>
          <span className="truncate text-xs font-medium text-foreground">
            {isResolved ? (
              <T context="preview pin status">Resolved</T>
            ) : (
              <T context="preview pin status">Open</T>
            )}
          </span>
          {pin.sentAt ? (
            <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
              <T context="preview pin sent to composer">Sent</T>
            </span>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  aria-label={
                    isResolved
                      ? gt("Reopen pin #{number}", { number: pin.number })
                      : gt("Mark pin #{number} resolved", { number: pin.number })
                  }
                  onClick={() => props.onToggleStatus(pin.id)}
                />
              }
            >
              {isResolved ? <RotateCcwIcon /> : <CheckIcon />}
            </TooltipTrigger>
            <TooltipPopup side="top">
              {isResolved ? gt("Reopen pin") : gt("Mark resolved")}
            </TooltipPopup>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  aria-label={gt("Delete pin #{number}", { number: pin.number })}
                  onClick={() => props.onRemovePin(pin.id)}
                />
              }
            >
              <Trash2Icon />
            </TooltipTrigger>
            <TooltipPopup side="top">
              <T>Delete pin</T>
            </TooltipPopup>
          </Tooltip>
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label={gt("Close pin note")}
            onClick={props.onClose}
          >
            <XIcon />
          </Button>
        </div>
      </div>

      <div className="flex flex-col gap-2 p-2.5">
        {crop ? (
          <div
            data-preview-pin-crop-preview={pin.id}
            className="overflow-hidden rounded-md border border-border/70 bg-muted/40"
          >
            <img
              src={crop.previewUrl}
              alt={gt("Cropped preview around pin #{number}", { number: pin.number })}
              className="max-h-28 w-full object-contain"
              draggable={false}
            />
          </div>
        ) : props.onRecapturePin ? (
          <div className="flex items-center justify-between gap-2 rounded-md border border-border/60 bg-muted/30 px-2 py-1.5 text-xs text-muted-foreground">
            <span className="truncate">
              <T>No screenshot attached</T>
            </span>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => props.onRecapturePin?.(pin)}
            >
              <CameraIcon aria-hidden="true" />
              <span>
                <T>Capture</T>
              </span>
            </Button>
          </div>
        ) : null}

        <textarea
          ref={textareaRef}
          data-preview-pin-textarea={pin.id}
          value={pin.comment}
          onChange={(event) => props.onUpdateComment(pin.id, event.target.value)}
          onKeyDown={handleTextareaKeyDown}
          rows={3}
          placeholder={gt("Describe what should change here...")}
          aria-label={gt("Pin #{number} comment", { number: pin.number })}
          className="w-full resize-none rounded-md border border-input bg-background px-2 py-1.5 text-xs text-foreground outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
        />

        <div className="flex items-center justify-between gap-2">
          <span className="text-xs text-muted-foreground tabular-nums">
            {Math.round(pin.xRatio * 100)}%, {Math.round(pin.yRatio * 100)}%
          </span>
          <Button
            type="button"
            size="xs"
            variant="default"
            data-preview-pin-send={pin.id}
            disabled={!props.canDispatchToComposer}
            onClick={() => props.onDispatchPin(pin)}
          >
            <SendHorizontalIcon aria-hidden="true" />
            <span>
              <T>Send to AI</T>
            </span>
          </Button>
        </div>
      </div>
    </div>
  );
}

export function PreviewPinOverlay({
  pins,
  cropsByPinId,
  pinMode,
  selectedPinId,
  topOffsetPx = 0,
  contentRect = null,
  getLiveContentRect,
  canDispatchToComposer,
  onDropPin,
  onSelectPin,
  onExitPinMode,
  onUpdateComment,
  onToggleStatus,
  onRemovePin,
  onDispatchPin,
  onRecapturePin,
}: PreviewPinOverlayProps) {
  const gt = useGT();
  const layerRef = useRef<HTMLDivElement | null>(null);

  if (!pinMode && pins.length === 0) {
    return null;
  }

  const handleSurfaceClick = (event: MouseEvent<HTMLDivElement>) => {
    if (!pinMode) return;
    if (event.button !== 0) return;
    const overlayRect = layerRef.current?.getBoundingClientRect();
    if (!overlayRect || overlayRect.width <= 0 || overlayRect.height <= 0) return;
    const effectiveContentRect = getLiveContentRect?.() ??
      contentRect ?? {
        left: 0,
        top: topOffsetPx,
        width: overlayRect.width,
        height: Math.max(0, overlayRect.height - topOffsetPx),
      };
    const mapped = resolvePinRatioFromContentRect({
      localX: event.clientX - overlayRect.left,
      localY: event.clientY - overlayRect.top,
      contentRect: effectiveContentRect,
    });
    if (!mapped) return;
    onDropPin(mapped);
  };

  const selectedPin = selectedPinId ? (pins.find((pin) => pin.id === selectedPinId) ?? null) : null;
  const stageStyle = contentRect
    ? {
        left: contentRect.left,
        top: contentRect.top,
        width: contentRect.width,
        height: contentRect.height,
      }
    : {
        left: 0,
        top: topOffsetPx,
        right: 0,
        bottom: 0,
      };

  return (
    <div
      ref={layerRef}
      data-preview-pin-overlay="true"
      data-preview-pin-mode={pinMode ? "active" : "idle"}
      className="pointer-events-none absolute inset-0 z-40 overflow-hidden"
    >
      <div
        data-preview-pin-stage="true"
        onClick={handleSurfaceClick}
        style={stageStyle}
        className={cn(
          "absolute overflow-hidden",
          pinMode
            ? "pointer-events-auto cursor-crosshair bg-primary/5 ring-2 ring-inset ring-primary/50"
            : "pointer-events-none",
        )}
      >
        {pinMode ? (
          <div
            data-preview-pin-mode-banner="true"
            onClick={(event) => event.stopPropagation()}
            className="pointer-events-auto absolute top-2.5 left-1/2 z-50 flex -translate-x-1/2 items-center gap-2 rounded-full border border-border bg-popover/95 px-3 py-1 text-xs text-popover-foreground shadow-md"
          >
            <MapPinIcon aria-hidden="true" className="size-3.5 shrink-0 text-destructive" />
            <span className="whitespace-nowrap">
              <T>Click preview to drop a pin</T>
            </span>
            <Button type="button" size="xs" variant="ghost" onClick={onExitPinMode}>
              <T>Done</T>
            </Button>
          </div>
        ) : null}

        {pins.map((pin) => {
          const isSelected = pin.id === selectedPinId;
          const isResolved = pin.status === "resolved";

          return (
            <div
              key={pin.id}
              data-preview-pin-anchor={pin.id}
              className="pointer-events-none absolute"
              style={{
                left: `${pin.xRatio * 100}%`,
                top: `${pin.yRatio * 100}%`,
              }}
            >
              <button
                type="button"
                data-preview-pin-marker={pin.id}
                data-preview-pin-number={pin.number}
                data-preview-pin-status={pin.status}
                aria-label={gt("Pin #{number} ({status})", {
                  number: pin.number,
                  status: isResolved
                    ? gt("Resolved", { $context: "preview pin status" })
                    : gt("Open", { $context: "preview pin status" }),
                })}
                aria-expanded={isSelected}
                onClick={(event) => {
                  event.stopPropagation();
                  onSelectPin(isSelected ? null : pin.id);
                }}
                className={cn(
                  "pointer-events-auto flex size-6 -translate-x-1/2 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full border-2 border-background text-xs font-bold text-white tabular-nums shadow-md outline-none transition-transform duration-150 motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                  isResolved ? "bg-success/90 opacity-85 hover:opacity-100" : "bg-destructive",
                  isSelected ? "z-50 scale-110" : "z-40 hover:scale-105",
                )}
              >
                {isResolved ? <CheckIcon aria-hidden="true" className="size-3.5" /> : pin.number}
              </button>
            </div>
          );
        })}

        {selectedPin ? (
          <PinCommentBubble
            key={selectedPin.id}
            pin={selectedPin}
            crop={cropsByPinId[selectedPin.id] ?? null}
            canDispatchToComposer={canDispatchToComposer}
            onClose={() => onSelectPin(null)}
            onUpdateComment={onUpdateComment}
            onToggleStatus={onToggleStatus}
            onRemovePin={onRemovePin}
            onDispatchPin={onDispatchPin}
            onRecapturePin={onRecapturePin}
          />
        ) : null}
      </div>
    </div>
  );
}
