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

import { Button } from "~/components/ui/button";
import {
  filterPreviewPins,
  type PreviewPin,
  type PreviewPinCounts,
  type PreviewPinCrop,
  type PreviewPinFilter,
} from "~/lib/previewPins";
import { cn } from "~/lib/utils";

export interface PreviewPinDrawerProps {
  readonly open: boolean;
  readonly pageUrl: string;
  readonly pins: readonly PreviewPin[];
  readonly counts: PreviewPinCounts;
  readonly cropsByPinId: Readonly<Record<string, PreviewPinCrop | undefined>>;
  readonly filter: PreviewPinFilter;
  readonly selectedPinId: string | null;
  readonly pinMode: boolean;
  readonly topOffsetPx?: number;
  readonly canDispatchToComposer: boolean;
  readonly onFilterChange: (filter: PreviewPinFilter) => void;
  readonly onSelectPin: (pinId: string) => void;
  readonly onToggleStatus: (pinId: string) => void;
  readonly onRemovePin: (pinId: string) => void;
  readonly onDispatchPin: (pin: PreviewPin) => void;
  readonly onDispatchOpenPins: () => void;
  readonly onClearResolved: () => void;
  readonly onTogglePinMode: () => void;
  readonly onClose: () => void;
}

export function PreviewPinDrawer({
  open,
  pageUrl,
  pins,
  counts,
  cropsByPinId,
  filter,
  selectedPinId,
  pinMode,
  topOffsetPx = 0,
  canDispatchToComposer,
  onFilterChange,
  onSelectPin,
  onToggleStatus,
  onRemovePin,
  onDispatchPin,
  onDispatchOpenPins,
  onClearResolved,
  onTogglePinMode,
  onClose,
}: PreviewPinDrawerProps) {
  const gt = useGT();

  if (!open) {
    return null;
  }

  const visiblePins = filterPreviewPins(pins, { pageUrl, filter });

  const filterTabs: ReadonlyArray<{
    readonly id: PreviewPinFilter;
    readonly label: string;
    readonly count: number;
  }> = [
    { id: "all", label: gt("All", { $context: "preview pins filter" }), count: counts.total },
    { id: "open", label: gt("Open", { $context: "preview pins filter" }), count: counts.open },
    {
      id: "resolved",
      label: gt("Resolved", { $context: "preview pins filter" }),
      count: counts.resolved,
    },
  ];

  return (
    <aside
      data-preview-pin-drawer="true"
      aria-label={gt("Preview pin comments")}
      style={{ top: topOffsetPx }}
      className="pointer-events-auto absolute right-0 bottom-0 z-40 flex w-72 max-w-full flex-col border-l border-border bg-background/95 shadow-lg backdrop-blur-sm"
    >
      <div className="flex items-center justify-between gap-2 border-b border-border/70 px-3 py-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <MapPinIcon aria-hidden="true" className="size-3.5 shrink-0 text-destructive" />
          <span className="truncate text-xs font-medium text-foreground">
            <T>Pin comments</T>
          </span>
          <span className="rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground tabular-nums">
            {counts.total}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button
            type="button"
            size="xs"
            variant={pinMode ? "secondary" : "ghost"}
            onClick={onTogglePinMode}
          >
            <span>{pinMode ? gt("Done") : gt("Drop pin")}</span>
          </Button>
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label={gt("Close pin list")}
            onClick={onClose}
          >
            <XIcon />
          </Button>
        </div>
      </div>

      <div
        role="tablist"
        aria-label={gt("Filter pins")}
        className="flex items-center gap-1 border-b border-border/60 px-2.5 py-1.5"
      >
        {filterTabs.map((tab) => {
          const active = filter === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={active}
              data-preview-pin-filter={tab.id}
              onClick={() => onFilterChange(tab.id)}
              className={cn(
                "inline-flex h-6 flex-1 cursor-pointer items-center justify-center gap-1 rounded-md px-1.5 text-xs outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                active
                  ? "bg-secondary font-medium text-secondary-foreground"
                  : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
              )}
            >
              <span className="truncate">{tab.label}</span>
              <span className="tabular-nums opacity-75">{tab.count}</span>
            </button>
          );
        })}
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto p-2">
        {visiblePins.length === 0 ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 px-4 py-8 text-center text-xs text-muted-foreground">
            <span>
              {filter === "open"
                ? gt("No open pins on this page.")
                : filter === "resolved"
                  ? gt("No resolved pins on this page.")
                  : gt("No pins on this page yet.")}
            </span>
            {filter === "all" && !pinMode ? (
              <Button type="button" size="xs" variant="outline" onClick={onTogglePinMode}>
                <MapPinIcon aria-hidden="true" />
                <span>
                  <T>Drop a pin</T>
                </span>
              </Button>
            ) : null}
          </div>
        ) : (
          visiblePins.map((pin) => {
            const isSelected = pin.id === selectedPinId;
            const isResolved = pin.status === "resolved";
            const hasCrop = Boolean(cropsByPinId[pin.id]);
            const trimmedComment = pin.comment.trim();
            return (
              <div
                key={pin.id}
                data-preview-pin-list-item={pin.id}
                data-preview-pin-status={pin.status}
                className={cn(
                  "flex flex-col gap-1.5 rounded-md border p-2 text-xs transition-colors",
                  isSelected
                    ? "border-primary/60 bg-accent/60"
                    : "border-border/70 bg-card/60 hover:border-border hover:bg-accent/30",
                )}
              >
                <div className="flex items-start justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => onSelectPin(pin.id)}
                    className="flex min-w-0 flex-1 cursor-pointer items-start gap-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                  >
                    <span
                      className={cn(
                        "mt-0.5 inline-flex h-4.5 min-w-4.5 shrink-0 items-center justify-center rounded-full px-1 text-xs font-semibold text-white tabular-nums",
                        isResolved ? "bg-success" : "bg-destructive",
                      )}
                    >
                      #{pin.number}
                    </span>
                    <span
                      className={cn(
                        "line-clamp-2 min-w-0 flex-1 break-words",
                        trimmedComment.length > 0
                          ? "text-foreground"
                          : "italic text-muted-foreground",
                      )}
                    >
                      {trimmedComment.length > 0 ? trimmedComment : gt("No note yet")}
                    </span>
                  </button>
                  <div className="flex shrink-0 items-center gap-0.5">
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      aria-label={
                        isResolved
                          ? gt("Reopen pin #{number}", { number: pin.number })
                          : gt("Mark pin #{number} resolved", { number: pin.number })
                      }
                      onClick={() => onToggleStatus(pin.id)}
                    >
                      {isResolved ? <RotateCcwIcon /> : <CheckIcon />}
                    </Button>
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      aria-label={gt("Delete pin #{number}", { number: pin.number })}
                      onClick={() => onRemovePin(pin.id)}
                    >
                      <Trash2Icon />
                    </Button>
                  </div>
                </div>

                <div className="flex items-center justify-between gap-2 text-muted-foreground">
                  <div className="flex items-center gap-1.5 tabular-nums">
                    <span>
                      {Math.round(pin.xRatio * 100)}%, {Math.round(pin.yRatio * 100)}%
                    </span>
                    {hasCrop ? (
                      <span
                        className="inline-flex items-center gap-0.5 text-foreground/80"
                        aria-label={gt("Screenshot attached")}
                      >
                        <CameraIcon aria-hidden="true" className="size-3" />
                      </span>
                    ) : null}
                    {pin.sentAt ? (
                      <span className="rounded bg-muted px-1 py-0.5 text-muted-foreground">
                        <T context="preview pin sent to composer">Sent</T>
                      </span>
                    ) : null}
                  </div>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    disabled={!canDispatchToComposer}
                    onClick={() => onDispatchPin(pin)}
                  >
                    <SendHorizontalIcon aria-hidden="true" />
                    <span>
                      <T>Send</T>
                    </span>
                  </Button>
                </div>
              </div>
            );
          })
        )}
      </div>

      <div className="flex items-center justify-between gap-2 border-t border-border/70 px-2.5 py-2">
        <Button
          type="button"
          size="xs"
          variant="ghost"
          data-preview-pin-clear-resolved="true"
          disabled={counts.resolved === 0}
          onClick={onClearResolved}
        >
          <T>Clear resolved</T>
        </Button>
        <Button
          type="button"
          size="xs"
          variant="default"
          data-preview-pin-send-all-open="true"
          disabled={counts.open === 0 || !canDispatchToComposer}
          onClick={onDispatchOpenPins}
        >
          <SendHorizontalIcon aria-hidden="true" />
          <span>
            {gt("Send {count} open", {
              count: counts.open,
            })}
          </span>
        </Button>
      </div>
    </aside>
  );
}
