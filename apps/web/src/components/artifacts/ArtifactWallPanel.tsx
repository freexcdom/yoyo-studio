import type { AssetResource } from "@t3tools/contracts";
import { useGT } from "gt-react";
import {
  CheckIcon,
  Code2Icon,
  CopyIcon,
  CornerUpLeftIcon,
  ExternalLinkIcon,
  FileCode2Icon,
  FileTextIcon,
  ImageIcon,
  LayersIcon,
  Link2Icon,
  SearchIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useAssetUrlState } from "~/assets/assetUrls";
import ChatMarkdown from "~/components/ChatMarkdown";
import type { ExpandedImagePreview } from "~/components/chat/ExpandedImagePreview";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { ScrollArea } from "~/components/ui/scroll-area";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import {
  countArtifactWallItems,
  filterArtifactWallItems,
  orderArtifactAttachmentUploads,
  type ArtifactAttachmentUpload,
  type ArtifactCategoryFilter,
  type ArtifactWallItem,
} from "~/lib/artifactWall";
import { cn } from "~/lib/utils";
import { useConnectedEnvironmentIds } from "~/state/environments";

export interface ArtifactWallPanelProps {
  readonly open: boolean;
  readonly items: readonly ArtifactWallItem[];
  readonly surface: "thread" | "room";
  readonly workspaceRoot?: string | undefined;
  readonly onClose: () => void;
  readonly onQuoteToComposer: (item: ArtifactWallItem) => void;
  readonly onOpenFile?: ((filePath: string, item: ArtifactWallItem) => void) | undefined;
  readonly onExpandImage?: ((preview: ExpandedImagePreview) => void) | undefined;
  readonly onSelectSourceMember?: ((item: ArtifactWallItem) => void) | undefined;
}

function ArtifactKindIcon({ kind }: { readonly kind: ArtifactWallItem["kind"] }) {
  switch (kind) {
    case "file":
      return <FileCode2Icon aria-hidden className="size-3.5 shrink-0 text-info" />;
    case "image":
      return <ImageIcon aria-hidden className="size-3.5 shrink-0 text-success" />;
    case "report":
      return <FileTextIcon aria-hidden className="size-3.5 shrink-0 text-primary" />;
    case "code":
      return <Code2Icon aria-hidden className="size-3.5 shrink-0 text-warning" />;
    case "link":
      return <Link2Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />;
  }
}

function formatArtifactTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function ArtifactPreviewDialog({
  item,
  workspaceRoot,
  onClose,
  onQuoteToComposer,
}: {
  readonly item: ArtifactWallItem | null;
  readonly workspaceRoot?: string | undefined;
  readonly onClose: () => void;
  readonly onQuoteToComposer: (item: ArtifactWallItem) => void;
}) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard({ timeout: 1500 });

  return (
    <Dialog open={item !== null} onOpenChange={(nextOpen) => !nextOpen && onClose()}>
      <DialogPopup className="max-w-2xl">
        {item ? (
          <>
            <DialogHeader>
              <div className="flex min-w-0 items-center justify-between gap-2 pr-6">
                <div className="flex min-w-0 items-center gap-2">
                  <ArtifactKindIcon kind={item.kind} />
                  <DialogTitle>
                    <span className="block truncate">{item.title}</span>
                  </DialogTitle>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  {item.content ? (
                    <Button
                      size="xs"
                      variant="ghost"
                      onClick={() => copyToClipboard(item.content!)}
                    >
                      {isCopied ? (
                        <CheckIcon aria-hidden className="size-3 text-success" />
                      ) : (
                        <CopyIcon aria-hidden className="size-3" />
                      )}
                      {isCopied ? gt("Copied") : gt("Copy")}
                    </Button>
                  ) : null}
                  <Button
                    size="xs"
                    variant="outline"
                    data-testid="artifact-preview-quote"
                    onClick={() => {
                      onQuoteToComposer(item);
                      onClose();
                    }}
                  >
                    <CornerUpLeftIcon aria-hidden className="size-3" />
                    {gt("Quote to composer")}
                  </Button>
                </div>
              </div>
              {item.subtitle ? (
                <p className="truncate font-mono text-2xs text-muted-foreground">{item.subtitle}</p>
              ) : null}
            </DialogHeader>
            <DialogPanel className="max-h-[65vh] overflow-auto">
              {item.kind === "code" ? (
                <pre className="overflow-x-auto rounded-lg border border-border/60 bg-muted/40 p-3 font-mono text-xs leading-relaxed text-foreground">
                  <code>{item.content ?? item.previewText ?? ""}</code>
                </pre>
              ) : (
                <ChatMarkdown
                  text={item.content ?? item.previewText ?? ""}
                  cwd={workspaceRoot}
                  className="text-sm leading-relaxed text-foreground"
                />
              )}
            </DialogPanel>
          </>
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

function uploadUrlKey(upload: ArtifactAttachmentUpload, url: string): string {
  return `${upload.environmentId}:${upload.attachmentId}:${url}`;
}

function ArtifactWallCardBody({
  item,
  resolvedImageUrl,
  onImageError,
  isQuoted,
  onQuote,
  onPreviewTextItem,
  onOpenFile,
  onExpandImage,
  onSelectSourceMember,
}: {
  readonly item: ArtifactWallItem;
  readonly resolvedImageUrl: string | null;
  readonly onImageError?: (() => void) | undefined;
  readonly isQuoted: boolean;
  readonly onQuote: (item: ArtifactWallItem) => void;
  readonly onPreviewTextItem: (item: ArtifactWallItem) => void;
  readonly onOpenFile?: ((filePath: string, item: ArtifactWallItem) => void) | undefined;
  readonly onExpandImage?: ((preview: ExpandedImagePreview) => void) | undefined;
  readonly onSelectSourceMember?: ((item: ArtifactWallItem) => void) | undefined;
}) {
  const gt = useGT();

  const canOpen = Boolean(
    (item.kind === "image" && resolvedImageUrl && onExpandImage) ||
    (item.filePath && onOpenFile) ||
    (item.kind === "link" && item.url) ||
    item.content ||
    item.previewText,
  );

  const openActionLabel =
    item.kind === "link"
      ? gt("Open link")
      : item.kind === "image" && resolvedImageUrl && onExpandImage
        ? gt("Preview")
        : item.filePath && onOpenFile
          ? gt("Open file")
          : gt("Preview");

  const handleOpen = () => {
    if (item.kind === "image" && resolvedImageUrl && onExpandImage) {
      onExpandImage({
        images: [{ src: resolvedImageUrl, name: item.title }],
        index: 0,
      });
      return;
    }
    if (item.filePath && onOpenFile) {
      onOpenFile(item.filePath, item);
      return;
    }
    if (item.kind === "link" && item.url) {
      window.open(item.url, "_blank", "noopener,noreferrer");
      return;
    }
    if (item.content || item.previewText) {
      onPreviewTextItem(item);
    }
  };

  const sourceRoleLabel = item.sourceAlias
    ? `@${item.sourceAlias}`
    : item.sourceRole === "tool"
      ? gt("Tool")
      : item.sourceRole === "user"
        ? gt("You")
        : gt("Agent");

  return (
    <article
      data-testid="artifact-wall-item"
      data-artifact-kind={item.kind}
      className="flex flex-col gap-1.5 rounded-xl border border-border/60 bg-card/75 p-2.5 transition-colors hover:border-border"
    >
      <div className="flex items-start gap-2">
        <span className="mt-0.5 inline-flex size-6 shrink-0 items-center justify-center rounded-lg bg-muted/60">
          <ArtifactKindIcon kind={item.kind} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-1.5">
            <span className="truncate text-xs font-medium text-foreground">{item.title}</span>
            <span className="shrink-0 font-mono text-3xs text-muted-foreground/75 tabular-nums">
              {formatArtifactTime(item.updatedAt)}
            </span>
          </div>
          {item.subtitle ? (
            <p className="truncate font-mono text-3xs text-muted-foreground">{item.subtitle}</p>
          ) : null}
        </div>
      </div>

      {item.kind === "image" && resolvedImageUrl ? (
        <button
          type="button"
          data-testid="artifact-wall-image-thumb"
          aria-label={gt("Preview")}
          onClick={handleOpen}
          className="cursor-pointer overflow-hidden rounded-lg border border-border/50 bg-muted/30 text-left focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none"
        >
          <img
            src={resolvedImageUrl}
            alt={item.title}
            className="max-h-28 w-full object-cover"
            onError={onImageError}
          />
        </button>
      ) : item.previewText ? (
        <p className="line-clamp-2 rounded-md bg-muted/35 px-2 py-1 text-2xs leading-relaxed text-muted-foreground">
          {item.previewText}
        </p>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-1.5 pt-0.5">
        <div className="flex min-w-0 items-center gap-1">
          {item.sourceAlias && onSelectSourceMember ? (
            <button
              type="button"
              onClick={() => onSelectSourceMember(item)}
              className="inline-flex max-w-28 cursor-pointer items-center truncate rounded-full bg-muted/65 px-1.5 py-0.5 text-3xs font-medium text-foreground/85 hover:bg-muted"
            >
              {sourceRoleLabel}
            </button>
          ) : (
            <span className="inline-flex max-w-28 items-center truncate rounded-full bg-muted/55 px-1.5 py-0.5 text-3xs font-medium text-muted-foreground">
              {sourceRoleLabel}
            </span>
          )}
          {item.mentionCount > 1 ? (
            <span className="font-mono text-3xs text-muted-foreground/75 tabular-nums">
              ×{item.mentionCount}
            </span>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {canOpen ? (
            <Button size="xs" variant="ghost" data-testid="artifact-wall-open" onClick={handleOpen}>
              <ExternalLinkIcon aria-hidden className="size-3" />
              {openActionLabel}
            </Button>
          ) : null}
          <Button
            size="xs"
            variant="outline"
            data-testid="artifact-wall-quote"
            onClick={() => onQuote(item)}
          >
            {isQuoted ? (
              <CheckIcon aria-hidden className="size-3 text-success" />
            ) : (
              <CornerUpLeftIcon aria-hidden className="size-3" />
            )}
            {isQuoted ? gt("Quoted") : gt("Quote")}
          </Button>
        </div>
      </div>
    </article>
  );
}

/**
 * Resolves attachment image replicas in priority order without positional state indices so
 * connectivity changes cannot jump back onto an already-failed replica.
 */
function ArtifactAttachmentImageCard({
  item,
  uploads,
  index,
  failedImgKeys,
  onMarkImgFailed,
  isQuoted,
  onQuote,
  onPreviewTextItem,
  onOpenFile,
  onExpandImage,
  onSelectSourceMember,
}: {
  readonly item: ArtifactWallItem;
  readonly uploads: ReadonlyArray<ArtifactAttachmentUpload>;
  readonly index: number;
  readonly failedImgKeys: ReadonlySet<string>;
  readonly onMarkImgFailed: (key: string) => void;
  readonly isQuoted: boolean;
  readonly onQuote: (item: ArtifactWallItem) => void;
  readonly onPreviewTextItem: (item: ArtifactWallItem) => void;
  readonly onOpenFile?: ((filePath: string, item: ArtifactWallItem) => void) | undefined;
  readonly onExpandImage?: ((preview: ExpandedImagePreview) => void) | undefined;
  readonly onSelectSourceMember?: ((item: ArtifactWallItem) => void) | undefined;
}) {
  const activeUpload = uploads[index] ?? null;
  const attachmentMimeType =
    item.mimeType ?? (item.subtitle?.startsWith("image/") ? item.subtitle : undefined);
  const resource: AssetResource | null = activeUpload
    ? {
        _tag: "attachment",
        attachmentId: activeUpload.attachmentId,
        fileName: item.title,
        ...(attachmentMimeType ? { mimeType: attachmentMimeType } : {}),
      }
    : null;
  const asset = useAssetUrlState(activeUpload ? activeUpload.environmentId : null, resource);
  // Key `<img>` load failures by `(environmentId, attachmentId, url)` so a refreshed signed URL
  // for the same attachment automatically recovers without remounting the card.
  const activeUrlKey =
    activeUpload !== null && asset._tag === "Success"
      ? uploadUrlKey(activeUpload, asset.url)
      : null;
  const currentFailed =
    activeUpload !== null &&
    (asset._tag === "Failure" || (activeUrlKey !== null && failedImgKeys.has(activeUrlKey)));

  if (currentFailed && index + 1 < uploads.length) {
    return (
      <ArtifactAttachmentImageCard
        item={item}
        uploads={uploads}
        index={index + 1}
        failedImgKeys={failedImgKeys}
        onMarkImgFailed={onMarkImgFailed}
        isQuoted={isQuoted}
        onQuote={onQuote}
        onPreviewTextItem={onPreviewTextItem}
        onOpenFile={onOpenFile}
        onExpandImage={onExpandImage}
        onSelectSourceMember={onSelectSourceMember}
      />
    );
  }

  const resolvedImageUrl = !currentFailed && asset._tag === "Success" ? asset.url : null;
  return (
    <ArtifactWallCardBody
      item={item}
      resolvedImageUrl={resolvedImageUrl}
      onImageError={activeUrlKey ? () => onMarkImgFailed(activeUrlKey) : undefined}
      isQuoted={isQuoted}
      onQuote={onQuote}
      onPreviewTextItem={onPreviewTextItem}
      onOpenFile={onOpenFile}
      onExpandImage={onExpandImage}
      onSelectSourceMember={onSelectSourceMember}
    />
  );
}

function ArtifactWallCard({
  item,
  connectedSet,
  isQuoted,
  onQuote,
  onPreviewTextItem,
  onOpenFile,
  onExpandImage,
  onSelectSourceMember,
}: {
  readonly item: ArtifactWallItem;
  readonly connectedSet: ReadonlySet<string>;
  readonly isQuoted: boolean;
  readonly onQuote: (item: ArtifactWallItem) => void;
  readonly onPreviewTextItem: (item: ArtifactWallItem) => void;
  readonly onOpenFile?: ((filePath: string, item: ArtifactWallItem) => void) | undefined;
  readonly onExpandImage?: ((preview: ExpandedImagePreview) => void) | undefined;
  readonly onSelectSourceMember?: ((item: ArtifactWallItem) => void) | undefined;
}) {
  const [failedImgKeys, setFailedImgKeys] = useState<ReadonlySet<string>>(() => new Set());
  const rawUploads: ReadonlyArray<ArtifactAttachmentUpload> =
    item.attachmentUploads && item.attachmentUploads.length > 0
      ? item.attachmentUploads
      : item.attachmentId && item.environmentId
        ? [{ environmentId: item.environmentId, attachmentId: item.attachmentId }]
        : [];
  const orderedUploads = orderArtifactAttachmentUploads(rawUploads, connectedSet);

  if (item.kind === "image" && !item.url && orderedUploads.length > 0) {
    return (
      <ArtifactAttachmentImageCard
        item={item}
        uploads={orderedUploads}
        index={0}
        failedImgKeys={failedImgKeys}
        onMarkImgFailed={(key) => {
          setFailedImgKeys((previous) =>
            previous.has(key) ? previous : new Set([...previous, key]),
          );
        }}
        isQuoted={isQuoted}
        onQuote={onQuote}
        onPreviewTextItem={onPreviewTextItem}
        onOpenFile={onOpenFile}
        onExpandImage={onExpandImage}
        onSelectSourceMember={onSelectSourceMember}
      />
    );
  }

  return (
    <ArtifactWallCardBody
      item={item}
      resolvedImageUrl={item.kind === "image" ? item.url : null}
      isQuoted={isQuoted}
      onQuote={onQuote}
      onPreviewTextItem={onPreviewTextItem}
      onOpenFile={onOpenFile}
      onExpandImage={onExpandImage}
      onSelectSourceMember={onSelectSourceMember}
    />
  );
}

export function ArtifactWallPanel({
  open,
  items,
  surface,
  workspaceRoot,
  onClose,
  onQuoteToComposer,
  onOpenFile,
  onExpandImage,
  onSelectSourceMember,
}: ArtifactWallPanelProps) {
  const gt = useGT();
  const connectedEnvironmentIds = useConnectedEnvironmentIds();
  const connectedSet = new Set<string>(connectedEnvironmentIds);
  const isWideViewport = useMediaQuery("(min-width: 1024px)");
  const [filter, setFilter] = useState<ArtifactCategoryFilter>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [previewItem, setPreviewItem] = useState<ArtifactWallItem | null>(null);
  const [quotedId, setQuotedId] = useState<string | null>(null);
  const quotedTimerRef = useRef<number | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears transient quote confirmation timer on unmount
  useEffect(() => {
    return () => {
      if (quotedTimerRef.current !== null) {
        window.clearTimeout(quotedTimerRef.current);
      }
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the drawer on Escape when no preview dialog is open
  useEffect(() => {
    if (!open || previewItem !== null) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [open, previewItem, onClose]);

  if (!open) {
    return null;
  }

  const counts = countArtifactWallItems(items);
  const filteredItems = filterArtifactWallItems(items, filter, searchQuery);

  const filterTabs: ReadonlyArray<{
    readonly id: ArtifactCategoryFilter;
    readonly label: string;
    readonly count: number;
  }> = [
    { id: "all", label: gt("All"), count: counts.all },
    { id: "file", label: gt("Files"), count: counts.file },
    { id: "image", label: gt("Images"), count: counts.image },
    { id: "report", label: gt("Reports & code"), count: counts.report },
  ];

  const handleQuote = (item: ArtifactWallItem) => {
    onQuoteToComposer(item);
    setQuotedId(item.id);
    if (quotedTimerRef.current !== null) {
      window.clearTimeout(quotedTimerRef.current);
    }
    quotedTimerRef.current = window.setTimeout(() => {
      setQuotedId(null);
      quotedTimerRef.current = null;
    }, 1500);
  };

  const panelBody = (
    <aside
      data-testid="artifact-wall-panel"
      data-artifact-surface={surface}
      aria-label={gt("Artifact wall")}
      className="flex h-full min-h-0 w-full flex-col border-l border-border/65 bg-background/95 backdrop-blur-xs lg:w-80 xl:w-88"
    >
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 px-3 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <LayersIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
          <h2 className="truncate text-xs font-semibold text-foreground">{gt("Artifact wall")}</h2>
          <span
            data-testid="artifact-wall-total-count"
            className="inline-flex h-4.5 min-w-4.5 shrink-0 items-center justify-center rounded-full bg-muted px-1.5 font-mono text-3xs font-medium text-muted-foreground tabular-nums"
          >
            {counts.all}
          </span>
        </div>
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                size="icon-xs"
                variant="ghost-muted"
                data-testid="artifact-wall-close"
                aria-label={gt("Close artifact wall")}
                onClick={onClose}
              />
            }
          >
            <XIcon className="size-3.5" />
          </TooltipTrigger>
          <TooltipPopup side="left">{gt("Close artifact wall")}</TooltipPopup>
        </Tooltip>
      </div>

      <div className="flex shrink-0 flex-col gap-2 border-b border-border/50 px-3 py-2">
        <div
          role="group"
          aria-label={gt("Filter artifacts")}
          className="flex flex-wrap items-center gap-1"
        >
          {filterTabs.map((tab) => {
            const active = filter === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                data-testid={`artifact-filter-${tab.id}`}
                aria-pressed={active}
                onClick={() => setFilter(tab.id)}
                className={cn(
                  "inline-flex cursor-pointer items-center gap-1 rounded-full border px-2 py-0.5 text-3xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  active
                    ? "border-primary/40 bg-primary/12 text-foreground"
                    : "border-border/60 bg-muted/30 text-muted-foreground hover:text-foreground",
                )}
              >
                <span>{tab.label}</span>
                <span className="font-mono text-3xs opacity-75 tabular-nums">{tab.count}</span>
              </button>
            );
          })}
        </div>

        {items.length > 0 ? (
          <div className="flex items-center gap-1.5 rounded-lg border border-border/60 bg-muted/25 px-2 py-1 focus-within:border-ring">
            <SearchIcon aria-hidden className="size-3 shrink-0 text-muted-foreground" />
            <input
              type="text"
              data-testid="artifact-wall-search"
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              placeholder={gt("Filter by filename, role, or keyword...")}
              aria-label={gt("Filter artifacts")}
              className="min-w-0 flex-1 bg-transparent text-xs text-foreground placeholder:text-muted-foreground/75 focus:outline-none"
            />
            {searchQuery.length > 0 ? (
              <button
                type="button"
                aria-label={gt("Clear search")}
                onClick={() => setSearchQuery("")}
                className="inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <XIcon className="size-3" />
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      <ScrollArea className="min-h-0 flex-1" viewportTabIndex={-1}>
        {items.length === 0 ? (
          <div
            data-testid="artifact-wall-empty"
            className="flex flex-col items-center justify-center gap-2.5 px-5 py-12 text-center"
          >
            <div className="inline-flex size-9 items-center justify-center rounded-xl border border-border/60 bg-muted/35 text-muted-foreground">
              <LayersIcon className="size-4" />
            </div>
            <p className="text-xs font-medium text-foreground">{gt("No artifacts yet")}</p>
            <p className="max-w-56 text-2xs leading-relaxed text-muted-foreground">
              {gt(
                "Files, images, reports, and code blocks created in this conversation will appear here for quick preview or quoting.",
              )}
            </p>
          </div>
        ) : filteredItems.length === 0 ? (
          <div
            data-testid="artifact-wall-no-matches"
            className="flex flex-col items-center justify-center gap-2 px-5 py-10 text-center"
          >
            <p className="text-xs text-muted-foreground">
              {gt("No artifacts match the current filter.")}
            </p>
            <Button
              size="xs"
              variant="outline"
              data-testid="artifact-wall-reset-filters"
              onClick={() => {
                setFilter("all");
                setSearchQuery("");
              }}
            >
              {gt("Reset filters")}
            </Button>
          </div>
        ) : (
          <div className="flex flex-col gap-2 p-2.5">
            {filteredItems.map((item) => (
              <ArtifactWallCard
                key={item.id}
                item={item}
                connectedSet={connectedSet}
                isQuoted={quotedId === item.id}
                onQuote={handleQuote}
                onPreviewTextItem={setPreviewItem}
                onOpenFile={onOpenFile}
                onExpandImage={onExpandImage}
                onSelectSourceMember={onSelectSourceMember}
              />
            ))}
          </div>
        )}
      </ScrollArea>

      <ArtifactPreviewDialog
        item={previewItem}
        workspaceRoot={workspaceRoot}
        onClose={() => setPreviewItem(null)}
        onQuoteToComposer={handleQuote}
      />
    </aside>
  );

  if (isWideViewport) {
    return <div className="flex min-h-0 shrink-0">{panelBody}</div>;
  }

  return (
    <div className="fixed inset-0 z-40 flex justify-end">
      <button
        type="button"
        aria-label={gt("Close artifact wall")}
        onClick={onClose}
        className="flex-1 bg-black/35"
      />
      <div className="flex h-full w-full max-w-sm shrink-0 shadow-xl">{panelBody}</div>
    </div>
  );
}
