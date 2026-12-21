import type { AssetResource } from "@t3tools/contracts";
import { useGT } from "gt-react";
import {
  AlertCircleIcon,
  DownloadIcon,
  FileCodeIcon,
  FileIcon,
  FileSpreadsheetIcon,
  FileTextIcon,
  FilmIcon,
  ImageIcon,
  MusicIcon,
  RotateCwIcon,
} from "lucide-react";
import { memo, useEffect, useRef, useState } from "react";

import { useAssetUrlRefresh, useAssetUrlState } from "~/assets/assetUrls";
import type {
  ExpandedImageItem,
  ExpandedImagePreview,
} from "~/components/chat/ExpandedImagePreview";
import { AttachmentImage } from "~/components/media/AttachmentImage";
import { cn } from "~/lib/utils";
import { useConnectedEnvironmentIds } from "~/state/environments";
import { formatRoomAttachmentSize } from "~/state/rooms/attachments";
import type { RoomMessageAttachment, RoomUploadedAttachmentRef } from "~/state/rooms/types";

function orderUploads(
  uploads: readonly RoomUploadedAttachmentRef[],
  connectedSet: ReadonlySet<string>,
): readonly RoomUploadedAttachmentRef[] {
  return [...uploads].sort((a, b) => {
    const aConnected = connectedSet.has(a.environmentId) ? 0 : 1;
    const bConnected = connectedSet.has(b.environmentId) ? 0 : 1;
    if (aConnected !== bConnected) return aConnected - bConnected;
    const aPermanent = a.attachmentId.startsWith("pending-") ? 1 : 0;
    const bPermanent = b.attachmentId.startsWith("pending-") ? 1 : 0;
    return aPermanent - bPermanent;
  });
}

function makeAttachmentResource(
  attachment: RoomMessageAttachment,
  upload: RoomUploadedAttachmentRef | null,
): AssetResource | null {
  if (!upload) return null;
  return {
    _tag: "attachment",
    attachmentId: upload.attachmentId,
    fileName: attachment.name,
    mimeType: attachment.mimeType,
  };
}

function fileIconKind(attachment: Pick<RoomMessageAttachment, "name" | "mimeType">) {
  const mime = attachment.mimeType.toLowerCase();
  const ext = attachment.name.slice(attachment.name.lastIndexOf(".") + 1).toLowerCase();
  if (mime.startsWith("video/") || ["mp4", "mov", "webm", "mkv"].includes(ext)) return "video";
  if (mime.startsWith("audio/") || ["mp3", "wav", "m4a", "ogg", "flac"].includes(ext))
    return "audio";
  if (
    mime.includes("spreadsheet") ||
    mime.includes("excel") ||
    ["csv", "tsv", "xls", "xlsx"].includes(ext)
  ) {
    return "sheet";
  }
  if (
    mime.startsWith("text/x-") ||
    mime.includes("json") ||
    mime.includes("javascript") ||
    mime.includes("typescript") ||
    [
      "ts",
      "tsx",
      "js",
      "jsx",
      "py",
      "rs",
      "go",
      "java",
      "c",
      "cpp",
      "css",
      "html",
      "json",
      "yaml",
      "yml",
      "toml",
      "sh",
    ].includes(ext)
  ) {
    return "code";
  }
  if (
    mime.startsWith("text/") ||
    mime === "application/pdf" ||
    ["md", "txt", "pdf", "doc", "docx", "rtf"].includes(ext)
  ) {
    return "doc";
  }
  return "generic";
}

function FileKindIcon({
  attachment,
  className,
}: {
  readonly attachment: Pick<RoomMessageAttachment, "name" | "mimeType">;
  readonly className?: string;
}) {
  switch (fileIconKind(attachment)) {
    case "video":
      return <FilmIcon className={className} />;
    case "audio":
      return <MusicIcon className={className} />;
    case "sheet":
      return <FileSpreadsheetIcon className={className} />;
    case "code":
      return <FileCodeIcon className={className} />;
    case "doc":
      return <FileTextIcon className={className} />;
    default:
      return <FileIcon className={className} />;
  }
}

const RoomAttachmentImageTile = memo(function RoomAttachmentImageTile({
  attachment,
  single,
  connectedSet,
  onResolveItem,
  onOpen,
}: {
  readonly attachment: RoomMessageAttachment;
  readonly single: boolean;
  readonly connectedSet: ReadonlySet<string>;
  readonly onResolveItem: (attachmentId: string, item: ExpandedImageItem | null) => void;
  readonly onOpen: (attachmentId: string, fallbackItem: ExpandedImageItem) => void;
}) {
  const gt = useGT();
  const [fallbackIndex, setFallbackIndex] = useState(0);
  const [imgFailed, setImgFailed] = useState(false);

  const ordered = orderUploads(attachment.uploads, connectedSet);
  const boundedIndex = ordered.length > 0 ? Math.min(fallbackIndex, ordered.length - 1) : 0;
  const activeUpload = ordered[boundedIndex] ?? null;
  const resource = makeAttachmentResource(attachment, activeUpload);
  const urlState = useAssetUrlState(activeUpload?.environmentId ?? null, resource);
  const refreshUrl = useAssetUrlRefresh(activeUpload?.environmentId ?? null, resource);
  const src = urlState._tag === "Success" ? urlState.url : null;

  const resolvedItem: ExpandedImageItem | null = src
    ? {
        src,
        name: attachment.name,
        mimeType: attachment.mimeType,
        ...(activeUpload && resource
          ? {
              actionsSource: {
                kind: "image",
                name: attachment.name,
                src,
                asset: {
                  environmentId: activeUpload.environmentId,
                  resource,
                },
              },
            }
          : {}),
      }
    : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers resolved image URLs with the parent gallery for multi-image lightbox navigation
  useEffect(() => {
    onResolveItem(attachment.id, resolvedItem);
    return () => onResolveItem(attachment.id, null);
  }, [attachment.id, onResolveItem, resolvedItem]);

  const hasMoreFallbacks = boundedIndex + 1 < ordered.length;
  const isFailure = urlState._tag === "Failure" || imgFailed;

  const handleRetry = () => {
    setImgFailed(false);
    if (hasMoreFallbacks) {
      setFallbackIndex((prev) => prev + 1);
      return;
    }
    setFallbackIndex(0);
    void refreshUrl().catch(() => undefined);
  };

  if (isFailure) {
    return (
      <div
        className={cn(
          "flex max-w-full flex-col items-center justify-center gap-1.5 rounded-xl border border-border/65 bg-muted/25 px-3 py-4 text-center text-2xs text-muted-foreground",
          single ? "h-40 w-52" : "size-32 sm:size-36",
        )}
      >
        <AlertCircleIcon className="size-4 text-destructive/80" />
        <span className="max-w-full truncate font-medium text-foreground/80">
          {attachment.name}
        </span>
        <button
          type="button"
          onClick={handleRetry}
          className="inline-flex items-center gap-1 rounded-full border border-border bg-card px-2 py-0.5 text-3xs font-medium text-foreground hover:bg-muted"
        >
          <RotateCwIcon className="size-2.5" />
          <span>{gt("Retry")}</span>
        </button>
      </div>
    );
  }

  return (
    <button
      type="button"
      disabled={!resolvedItem}
      onClick={() => {
        if (resolvedItem) onOpen(attachment.id, resolvedItem);
      }}
      aria-label={gt("Preview image {name}", { name: attachment.name })}
      className={cn(
        "group relative max-w-full overflow-hidden rounded-xl border border-border/65 bg-muted/25 text-left transition-colors hover:border-ring/50 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring disabled:cursor-default",
        single ? "max-h-72 sm:max-w-xs" : "aspect-square size-32 sm:size-36",
      )}
    >
      {src ? (
        <AttachmentImage
          src={src}
          alt={attachment.name}
          name={attachment.name}
          mimeType={attachment.mimeType}
          onError={() => {
            if (hasMoreFallbacks) setFallbackIndex((prev) => prev + 1);
            else setImgFailed(true);
          }}
          className={cn(
            "block w-full",
            single ? "max-h-72 object-cover" : "size-full object-cover",
          )}
        />
      ) : (
        <div className="flex size-full min-h-24 min-w-28 flex-col items-center justify-center gap-1.5 px-3 py-4 text-center text-2xs text-muted-foreground">
          <ImageIcon className="size-5 opacity-60" />
          <span className="max-w-full truncate">{attachment.name}</span>
        </div>
      )}
      <span className="pointer-events-none absolute inset-x-0 bottom-0 truncate bg-gradient-to-t from-black/65 to-transparent px-2.5 pt-4 pb-1.5 text-3xs font-medium text-white/95 transition-opacity pointer-fine:opacity-0 group-hover:opacity-100 group-focus-within:opacity-100">
        {attachment.name}
      </span>
    </button>
  );
});

const RoomAttachmentFileChip = memo(function RoomAttachmentFileChip({
  attachment,
  connectedSet,
}: {
  readonly attachment: RoomMessageAttachment;
  readonly connectedSet: ReadonlySet<string>;
}) {
  const gt = useGT();
  const [fallbackIndex, setFallbackIndex] = useState(0);
  const ordered = orderUploads(attachment.uploads, connectedSet);
  const boundedIndex = ordered.length > 0 ? Math.min(fallbackIndex, ordered.length - 1) : 0;
  const activeUpload = ordered[boundedIndex] ?? null;
  const resource = makeAttachmentResource(attachment, activeUpload);
  const urlState = useAssetUrlState(activeUpload?.environmentId ?? null, resource);
  const refreshUrl = useAssetUrlRefresh(activeUpload?.environmentId ?? null, resource);
  const href = urlState._tag === "Success" ? urlState.url : null;
  const hasMoreFallbacks = boundedIndex + 1 < ordered.length;

  const content = (
    <>
      <span className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted/60 text-muted-foreground">
        <FileKindIcon attachment={attachment} className="size-4" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-xs font-medium text-foreground">
          {attachment.name}
        </span>
        <span className="block text-3xs text-muted-foreground">
          {formatRoomAttachmentSize(attachment.sizeBytes)}
        </span>
      </span>
      {href ? <DownloadIcon className="size-3.5 shrink-0 text-muted-foreground" /> : null}
    </>
  );

  if (href) {
    return (
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        download={attachment.name}
        aria-label={gt("Open attachment {name}", { name: attachment.name })}
        className="inline-flex max-w-60 items-center gap-2.5 rounded-xl border border-border/65 bg-muted/20 px-3 py-2 text-left transition-colors hover:bg-muted/40"
      >
        {content}
      </a>
    );
  }

  if (urlState._tag === "Failure") {
    return (
      <button
        type="button"
        onClick={() => {
          if (hasMoreFallbacks) setFallbackIndex((prev) => prev + 1);
          else void refreshUrl().catch(() => undefined);
        }}
        aria-label={gt("Retry loading attachment {name}", { name: attachment.name })}
        className="inline-flex max-w-60 items-center gap-2.5 rounded-xl border border-destructive/30 bg-muted/20 px-3 py-2 text-left transition-colors hover:border-destructive/50"
      >
        {content}
        <RotateCwIcon className="size-3.5 shrink-0 text-destructive" />
      </button>
    );
  }

  return (
    <div className="inline-flex max-w-60 items-center gap-2.5 rounded-xl border border-border/65 bg-muted/20 px-3 py-2 text-left">
      {content}
    </div>
  );
});

export const RoomMessageAttachments = memo(function RoomMessageAttachments({
  attachments,
  onExpandImage,
}: {
  readonly attachments: readonly RoomMessageAttachment[];
  readonly onExpandImage: (preview: ExpandedImagePreview) => void;
}) {
  const connectedIds = useConnectedEnvironmentIds();
  const resolvedItemsRef = useRef<Map<string, ExpandedImageItem>>(new Map());

  if (attachments.length === 0) return null;
  const connectedSet = new Set<string>(connectedIds);
  const images = attachments.filter((item) => item.type === "image");
  const files = attachments.filter((item) => item.type === "file");

  const handleResolveItem = (attachmentId: string, item: ExpandedImageItem | null) => {
    if (item) resolvedItemsRef.current.set(attachmentId, item);
    else resolvedItemsRef.current.delete(attachmentId);
  };

  const handleOpenImage = (clickedId: string, fallbackItem: ExpandedImageItem) => {
    const gallery: ExpandedImageItem[] = [];
    let clickedIndex = 0;
    for (const image of images) {
      const resolved = resolvedItemsRef.current.get(image.id);
      if (resolved) {
        if (image.id === clickedId) clickedIndex = gallery.length;
        gallery.push(resolved);
      } else if (image.id === clickedId) {
        clickedIndex = gallery.length;
        gallery.push(fallbackItem);
      }
    }
    if (gallery.length === 0) {
      onExpandImage({ images: [fallbackItem], index: 0 });
      return;
    }
    onExpandImage({ images: gallery, index: clickedIndex });
  };

  return (
    <div className="flex max-w-full flex-col items-end gap-2">
      {images.length > 0 ? (
        <div className="flex flex-wrap justify-end gap-2">
          {images.map((image) => (
            <RoomAttachmentImageTile
              key={image.id}
              attachment={image}
              single={images.length === 1}
              connectedSet={connectedSet}
              onResolveItem={handleResolveItem}
              onOpen={handleOpenImage}
            />
          ))}
        </div>
      ) : null}

      {files.length > 0 ? (
        <div className="flex flex-wrap justify-end gap-1.5">
          {files.map((file) => (
            <RoomAttachmentFileChip key={file.id} attachment={file} connectedSet={connectedSet} />
          ))}
        </div>
      ) : null}
    </div>
  );
});
