import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import {
  AlertTriangleIcon,
  ArrowRightIcon,
  ArrowUpIcon,
  AtSignIcon,
  CornerDownRightIcon,
  CrownIcon,
  FileIcon,
  Loader2Icon,
  PaperclipIcon,
  SquareIcon,
  TrophyIcon,
  UploadIcon,
  WorkflowIcon,
  XIcon,
} from "lucide-react";
import {
  memo,
  useEffect,
  useId,
  useImperativeHandle,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  type RefObject,
} from "react";
import {
  clipboardHtmlImageContent,
  imagesToAttachBesidePastedText,
  shouldHandleComposerAttachmentPaste,
} from "~/components/chat/composerAttachmentFiles";
import type { ExpandedImagePreview } from "~/components/chat/ExpandedImagePreview";
import { AttachmentImage } from "~/components/media/AttachmentImage";
import { Button } from "~/components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { cn } from "~/lib/utils";
import {
  formatRoomAttachmentSize,
  prepareRoomDraftFiles,
  revokeRoomDraftAttachments,
} from "~/state/rooms/attachments";
import {
  formatRoomRouteBlockedReason,
  resolveRoomMessageRoutePreview,
} from "~/state/rooms/routePreview";
import type {
  MentionParseResult,
  RoomDraftAttachment,
  RoomMember,
  RoomMemberLiveInfo,
  RoomRacePresetId,
  RoomReplyReference,
  RoomSendInput,
} from "~/state/rooms/types";
import type { RoomWorkflowDefinition, RoomWorkflowRunState } from "~/state/rooms/workflowEngine";
import { ReplyStyleToolbarPicker } from "~/components/chat/ReplyStylePicker";
import type { ResolvedCharacterVisual } from "./characterIdentity";
import type { RoomsEntranceTone } from "./roomsEntrance";
import { RoomPelicanAvatar } from "./RoomPelicanAvatar";
import { RoomComposerRoutePreview } from "./RoomRoutePreview";

export interface RoomComposerHandle {
  readonly focus: () => void;
  readonly injectPrefix: (prefix: string) => void;
  readonly insertText: (updater: (current: string) => string) => void;
  readonly applyHandoffDraft: (handoffText: string) => boolean;
  readonly intakeFiles: (files: readonly File[]) => void;
}

export interface RoomComposerProps {
  readonly atlasId: string;
  readonly roomId: string;
  readonly composerRef?: RefObject<RoomComposerHandle | null>;
  readonly members: readonly RoomMemberLiveInfo[];
  readonly defaultOwnerKey: string | null;
  readonly visualByMemberKey?: ReadonlyMap<string, ResolvedCharacterVisual> | undefined;
  readonly replyTo: RoomReplyReference | null;
  readonly compactMaxHeight?: boolean;
  readonly entranceTone?: RoomsEntranceTone | null;
  readonly hasWorkflow?: boolean;
  readonly workflowName?: string;
  readonly workflow?: RoomWorkflowDefinition | undefined;
  readonly activeWorkflowRun?:
    | Pick<RoomWorkflowRunState, "workflowName" | "status">
    | null
    | undefined;
  readonly autoWorkflowEnabled?: boolean;
  readonly onToggleAutoWorkflow?: (enabled: boolean) => void;
  readonly parseDraftMentions: (text: string) => MentionParseResult;
  readonly onClearReply: (roomId: string, replyMessageId?: string) => void;
  readonly onExpandImage: (preview: ExpandedImagePreview) => void;
  readonly onMentionMember?: (memberKey: string) => void;
  readonly onSend: (
    input: RoomSendInput,
  ) => Promise<
    { ok: true; userMessageId?: string } | { ok: false; error: string; aborted?: boolean }
  >;
}

interface AutocompleteCandidate {
  readonly id: string;
  readonly insertValue: string;
  readonly label: string;
  readonly subtitle: string;
  readonly threadTitle?: string;
  readonly isAll?: boolean;
  readonly isOwner?: boolean;
  readonly member?: RoomMember;
}

function findActiveMentionToken(
  text: string,
  cursor: number,
): { start: number; query: string } | null {
  const before = text.slice(0, cursor);
  const match = before.match(/(?:^|[\s,，。；;、(!（→>])@([^\s@]*)$/);
  if (!match) return null;
  const query = match[1] ?? "";
  const start = cursor - query.length - 1;
  return { start, query };
}

function resizeTextarea(el: HTMLTextAreaElement | null): void {
  if (!el) return;
  el.style.height = "auto";
  const maxHeight =
    typeof window !== "undefined"
      ? Math.min(180, Math.max(44, Math.floor(window.innerHeight * 0.25)))
      : 180;
  el.style.height = `${Math.min(el.scrollHeight, maxHeight)}px`;
}

function extractClipboardFiles(data: DataTransfer): File[] {
  const files: File[] = [];
  if (data.items) {
    for (const item of Array.from(data.items)) {
      if (item.kind !== "file") continue;
      const file = item.getAsFile();
      if (file) files.push(file);
    }
  }
  if (files.length === 0 && data.files.length > 0) {
    files.push(...Array.from(data.files));
  }
  return files;
}

export const RoomComposer = memo(function RoomComposer({
  atlasId,
  roomId,
  composerRef,
  members,
  defaultOwnerKey,
  visualByMemberKey,
  replyTo,
  compactMaxHeight = false,
  entranceTone = null,
  hasWorkflow = false,
  workflowName,
  workflow,
  activeWorkflowRun = null,
  autoWorkflowEnabled = true,
  onToggleAutoWorkflow,
  parseDraftMentions,
  onClearReply,
  onExpandImage,
  onMentionMember,
  onSend,
}: RoomComposerProps) {
  const gt = useGT();
  const resolveMessages = useMessages();
  const [text, setText] = useState("");
  const [cursorPos, setCursorPos] = useState(0);
  const [dismissedMentionStart, setDismissedMentionStart] = useState<number | null>(null);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [textareaFocused, setTextareaFocused] = useState(false);
  const [attachments, setAttachments] = useState<readonly RoomDraftAttachment[]>([]);
  const [preparingFiles, setPreparingFiles] = useState(false);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [sendPulseNonce, setSendPulseNonce] = useState(0);
  const [isDragging, setIsDragging] = useState(false);
  const [racePreset, setRacePreset] = useState<RoomRacePresetId | null>(null);
  const dragDepthRef = useRef(0);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const mentionListId = useId();
  const attachmentsRef = useRef<readonly RoomDraftAttachment[]>([]);
  const preparingQueueRef = useRef<Promise<void>>(Promise.resolve());
  const preparingCountRef = useRef(0);
  const mountedRef = useRef(true);
  const sendAbortRef = useRef<AbortController | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks latest draft attachments for blob URL cleanup and serialized intake
  useEffect(() => {
    attachmentsRef.current = attachments;
  }, [attachments]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- aborts in-flight uploads and revokes owned blob URLs on unmount
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      sendAbortRef.current?.abort();
      sendAbortRef.current = null;
      revokeRoomDraftAttachments(attachmentsRef.current);
    };
  }, []);

  const focusWithText = (nextText: string, nextCursor: number) => {
    setText(nextText);
    setCursorPos(nextCursor);
    setDismissedMentionStart(null);
    setSelectedIndex(0);
    setSendError(null);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.setSelectionRange(nextCursor, nextCursor);
      el.focus();
      resizeTextarea(el);
    });
  };

  const intakeFiles = (files: readonly File[]) => {
    if (files.length === 0 || sending) return;
    if (members.length === 0) {
      setSendError(gt("Add members to this group chat before attaching files."));
      return;
    }
    preparingCountRef.current += 1;
    setPreparingFiles(true);
    setSendError(null);

    // Serialize file preparation so concurrent pastes/drops cannot bypass attachment limits.
    preparingQueueRef.current = preparingQueueRef.current
      .then(async () => {
        const prepared = await prepareRoomDraftFiles(files, attachmentsRef.current).catch(() => ({
          accepted: [] as readonly RoomDraftAttachment[],
          errors: [gt("Could not read selected files.")],
        }));
        if (!mountedRef.current) {
          revokeRoomDraftAttachments(prepared.accepted);
          return;
        }
        if (prepared.accepted.length > 0) {
          const merged = [...attachmentsRef.current, ...prepared.accepted];
          attachmentsRef.current = merged;
          setAttachments(merged);
        }
        if (prepared.errors.length > 0) {
          setSendError(prepared.errors[0] ?? null);
        }
      })
      .finally(() => {
        preparingCountRef.current = Math.max(0, preparingCountRef.current - 1);
        if (mountedRef.current && preparingCountRef.current === 0) {
          setPreparingFiles(false);
        }
      });
  };

  useImperativeHandle(composerRef, () => ({
    focus: () => {
      textareaRef.current?.focus();
    },
    injectPrefix: (prefix: string) => {
      if (sending) return;
      let nextText = text;
      let nextCursor = text.length;
      if (prefix === "@") {
        if (text.trim().length === 0) {
          nextText = "@";
          nextCursor = 1;
        } else {
          nextText = `@ ${text}`;
          nextCursor = 1;
        }
      } else if (text.startsWith(prefix)) {
        nextText = text;
        nextCursor = text.length;
      } else {
        nextText = `${prefix}${text}`;
        nextCursor = nextText.length;
      }
      focusWithText(nextText, nextCursor);
    },
    insertText: (updater: (current: string) => string) => {
      if (sending) return;
      const nextText = updater(text);
      focusWithText(nextText, nextText.length);
    },
    applyHandoffDraft: (handoffText: string) => {
      if (sending) return false;
      const existing = text.trim();
      // Escape @ in preserved draft notes so they cannot widen recipients or start a relay.
      const merged =
        existing.length > 0 ? `${handoffText}\n\n${existing.replaceAll("@", "＠")}` : handoffText;
      focusWithText(merged, merged.length);
      return true;
    },
    intakeFiles,
  }));

  const parsed = parseDraftMentions(text);
  const roomMembers = members.map((info) => info.member);
  const activeRacePreset = members.length >= 2 ? racePreset : null;
  const effectiveHasWorkflow = (workflow !== undefined && workflow.nodes.length > 0) || hasWorkflow;
  const effectiveWorkflowName = workflow?.name ?? workflowName;
  const routePreview = resolveRoomMessageRoutePreview({
    text,
    members: roomMembers,
    defaultOwnerKey,
    workflow,
    hasWorkflow: effectiveHasWorkflow,
    workflowName: effectiveWorkflowName,
    autoWorkflowEnabled,
    racePreset: activeRacePreset,
    parsedMentions: parsed,
    activeWorkflowRun,
  });

  const activeMention = findActiveMentionToken(text, cursorPos);

  const candidates: AutocompleteCandidate[] = [];
  if (
    textareaFocused &&
    !sending &&
    activeMention &&
    activeMention.start !== dismissedMentionStart
  ) {
    const q = activeMention.query.toLowerCase();
    if ("所有人".includes(q) || "all".includes(q) || q === "") {
      candidates.push({
        id: "__all__",
        insertValue: "所有人",
        label: `@${gt("Everyone")}`,
        subtitle: gt("Send to all members in this room"),
        isAll: true,
      });
    }

    for (const info of members) {
      const alias = info.member.alias;
      const hay = `${alias} ${info.title} ${info.projectTitle}`.toLowerCase();
      if (q === "" || hay.includes(q)) {
        candidates.push({
          id: info.member.key,
          insertValue: alias,
          label: `@${alias}`,
          subtitle: info.projectTitle ? `${info.projectTitle} · ${info.title}` : info.title,
          threadTitle: info.title,
          isOwner: info.member.key === defaultOwnerKey,
          member: info.member,
        });
      }
    }
  }

  const boundedSelectedIndex =
    candidates.length > 0 ? Math.min(selectedIndex, candidates.length - 1) : 0;
  const activeOptionId =
    candidates.length > 0 ? `${mentionListId}-${boundedSelectedIndex}` : undefined;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the active ARIA option visible as keyboard focus advances
  useEffect(() => {
    if (activeOptionId)
      document.getElementById(activeOptionId)?.scrollIntoView({ block: "nearest" });
  }, [activeOptionId]);

  const insertMentionToken = (
    aliasToInsert: string,
    replaceRange?: { start: number; end: number },
  ) => {
    const el = textareaRef.current;
    const start = replaceRange ? replaceRange.start : (el?.selectionStart ?? text.length);
    const end = replaceRange ? replaceRange.end : (el?.selectionEnd ?? text.length);
    const prefix = start > 0 && !/\s/.test(text[start - 1] ?? "") && !replaceRange ? " " : "";
    const inserted = `${prefix}@${aliasToInsert} `;
    const nextText = text.slice(0, start) + inserted + text.slice(end);
    const mentioned = members.find(({ member }) => member.alias === aliasToInsert)?.member;
    if (mentioned) onMentionMember?.(mentioned.key);
    focusWithText(nextText, start + inserted.length);
  };

  const insertRelayArrow = () => {
    const el = textareaRef.current;
    const start = el?.selectionStart ?? text.length;
    const end = el?.selectionEnd ?? text.length;
    const before = text.slice(0, start);
    const prefix = before.length > 0 && !/\s$/.test(before) ? " " : "";
    const inserted = `${prefix}→ @`;
    const nextText = before + inserted + text.slice(end);
    focusWithText(nextText, start + inserted.length);
  };

  const triggerAtPicker = () => {
    const el = textareaRef.current;
    const cursor = el?.selectionStart ?? text.length;
    if (findActiveMentionToken(text, cursor)) {
      focusWithText(text, cursor);
      return;
    }
    const start = el?.selectionStart ?? text.length;
    const end = el?.selectionEnd ?? text.length;
    const prefix = start > 0 && !/\s/.test(text[start - 1] ?? "") ? " " : "";
    const inserted = `${prefix}@`;
    const nextText = text.slice(0, start) + inserted + text.slice(end);
    focusWithText(nextText, start + inserted.length);
  };

  const removeAttachment = (attachmentId: string) => {
    const target = attachmentsRef.current.find((item) => item.id === attachmentId);
    if (target) revokeRoomDraftAttachments([target]);
    const remaining = attachmentsRef.current.filter((item) => item.id !== attachmentId);
    attachmentsRef.current = remaining;
    setAttachments(remaining);
    setSendError(null);
  };

  const openDraftImageGallery = (clickedId: string) => {
    const draftImages = attachments.filter(
      (item): item is RoomDraftAttachment & { readonly previewUrl: string } =>
        item.type === "image" && typeof item.previewUrl === "string",
    );
    if (draftImages.length === 0) return;
    const index = Math.max(
      0,
      draftImages.findIndex((item) => item.id === clickedId),
    );
    onExpandImage({
      images: draftImages.map((item) => ({
        src: item.previewUrl,
        name: item.name,
        mimeType: item.mimeType,
      })),
      index,
    });
  };

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = extractClipboardFiles(event.clipboardData);
    if (files.length === 0) return;
    const plainText = event.clipboardData.getData("text/plain");
    const htmlContent = clipboardHtmlImageContent(event.clipboardData.getData("text/html"));
    if (
      shouldHandleComposerAttachmentPaste({
        files,
        plainText,
        htmlIsOnlyImage: htmlContent === "only-image",
      })
    ) {
      event.preventDefault();
      intakeFiles(files);
      return;
    }
    const besideImages = imagesToAttachBesidePastedText({
      files,
      plainText,
      htmlHasImageAndText: htmlContent === "image-and-text",
    });
    if (besideImages.length > 0) {
      intakeFiles(besideImages);
    }
  };

  const handleDragEnter = (event: DragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    dragDepthRef.current += 1;
    setIsDragging(true);
  };

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  };

  const handleDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setIsDragging(false);
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    event.stopPropagation();
    dragDepthRef.current = 0;
    setIsDragging(false);
    const files = Array.from(event.dataTransfer.files);
    if (files.length > 0) {
      intakeFiles(files);
    }
  };

  const handleCancelSend = () => {
    sendAbortRef.current?.abort();
  };

  const handleSubmit = async () => {
    const trimmed = text.trim();
    const currentAttachments = attachmentsRef.current;
    if ((!trimmed && currentAttachments.length === 0) || sending || preparingFiles) return;
    if (!routePreview.canSend) {
      setSendError(formatRoomRouteBlockedReason(routePreview, resolveMessages));
      return;
    }
    const willStartWorkflow = routePreview.kind === "workflow";

    const abortController = new AbortController();
    sendAbortRef.current = abortController;
    const sentReplyId = replyTo?.messageId;
    setSending(true);
    setSendError(null);
    const result = await onSend({
      roomId,
      text: trimmed,
      attachments: currentAttachments,
      replyTo,
      signal: abortController.signal,
      ...(willStartWorkflow ? { startWorkflow: true } : {}),
      ...(activeRacePreset ? { racePreset: activeRacePreset } : {}),
    }).catch((error: unknown) => ({
      ok: false as const,
      aborted: false,
      error:
        error instanceof Error && error.message ? error.message : gt("Could not send message."),
    }));
    if (sendAbortRef.current === abortController) {
      sendAbortRef.current = null;
    }
    if (!mountedRef.current) return;
    setSending(false);
    if (result.ok) {
      setSendPulseNonce((nonce) => nonce + 1);
      revokeRoomDraftAttachments(currentAttachments);
      attachmentsRef.current = [];
      setAttachments([]);
      setText("");
      setCursorPos(0);
      setDismissedMentionStart(null);
      setRacePreset(null);
      onClearReply(roomId, sentReplyId);
      requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (!el) return;
        resizeTextarea(el);
        el.focus();
      });
    } else if (!result.aborted) {
      setSendError(result.error);
    }
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // Respect IME composition (e.g. Pinyin / Kana) before intercepting Enter, Tab, or arrows.
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;

    if (candidates.length > 0 && activeMention) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSelectedIndex((boundedSelectedIndex + 1) % candidates.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setSelectedIndex((boundedSelectedIndex - 1 + candidates.length) % candidates.length);
        return;
      }
      if (
        (e.key === "Enter" || e.key === "Tab") &&
        !e.shiftKey &&
        !e.ctrlKey &&
        !e.altKey &&
        !e.metaKey
      ) {
        e.preventDefault();
        const picked = candidates[boundedSelectedIndex];
        if (picked) {
          insertMentionToken(picked.insertValue, {
            start: activeMention.start,
            end: cursorPos,
          });
        }
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setDismissedMentionStart(activeMention.start);
        return;
      }
    }

    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void handleSubmit();
    }
  };

  const racePresetLabel =
    activeRacePreset === "standard"
      ? gt("Standard Race (GPT-6.2-Sol vs Gemini 4 Neon)")
      : activeRacePreset === "flagship"
        ? gt("Flagship Race (GPT-6.3-Astra xhigh vs Gemini 4 Neon xhigh)")
        : activeRacePreset === "members"
          ? gt("Room members parallel race")
          : null;

  const canSend =
    (text.trim().length > 0 || attachments.length > 0) &&
    !sending &&
    !preparingFiles &&
    routePreview.canSend;

  return (
    <div
      className="shrink-0 px-4 pt-1 pb-safe sm:px-8"
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <div className="relative mx-auto max-w-5xl pb-2 sm:pb-4">
        {candidates.length > 0 && activeMention ? (
          <div
            id={mentionListId}
            role="listbox"
            aria-label={gt("Mention a room member")}
            className="dropdown-glass absolute right-0 bottom-full left-0 z-30 mb-2 max-h-64 overflow-y-auto overscroll-contain rounded-2xl p-1.5 shadow-xl"
          >
            {candidates.map((item, idx) => (
              <button
                key={item.id}
                id={`${mentionListId}-${idx}`}
                type="button"
                role="option"
                tabIndex={-1}
                aria-selected={idx === boundedSelectedIndex}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  insertMentionToken(item.insertValue, {
                    start: activeMention.start,
                    end: cursorPos,
                  });
                }}
                className={cn(
                  "flex w-full cursor-pointer items-center gap-2.5 rounded-xl px-2.5 py-1.5 text-left text-xs transition-colors",
                  idx === boundedSelectedIndex
                    ? "bg-accent text-accent-foreground"
                    : "hover:bg-accent/50",
                )}
              >
                {item.isAll ? (
                  <span
                    aria-hidden
                    className="inline-flex size-6 shrink-0 items-center justify-center rounded-full border border-border/80 bg-muted text-foreground"
                  >
                    <AtSignIcon className="size-3.5" />
                  </span>
                ) : item.member ? (
                  (() => {
                    const visual = visualByMemberKey?.get(item.member.key);
                    return (
                      <RoomPelicanAvatar
                        memberKey={item.member.key}
                        accent={visual?.accent ?? item.member.accent}
                        alias={item.member.alias}
                        title={item.threadTitle}
                        isRoomLeader={item.isOwner}
                        characterId={visual?.characterId}
                        mirrorX={visual?.mirrorX}
                        hueRotateDeg={visual?.hueRotateDeg}
                        customAvatarDataUrl={visual?.customAvatarDataUrl}
                        atlasId={atlasId}
                      />
                    );
                  })()
                ) : null}
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5 font-medium">
                    <span className="truncate">{item.label}</span>
                    {item.isOwner ? (
                      <CrownIcon className="size-3 shrink-0 text-warning/80" />
                    ) : null}
                  </span>
                  <span className="block truncate text-2xs text-muted-foreground">
                    {item.subtitle}
                  </span>
                </span>
              </button>
            ))}
          </div>
        ) : null}

        <input
          ref={fileInputRef}
          type="file"
          multiple
          className="hidden"
          onChange={(event) => {
            const files = event.target.files ? Array.from(event.target.files) : [];
            event.target.value = "";
            if (files.length > 0) intakeFiles(files);
          }}
        />

        <div
          data-room-entrance-tone={entranceTone ?? undefined}
          className={cn(
            "relative flex flex-col rounded-2xl border bg-card/75 shadow-sm transition-colors focus-within:border-ring/50 focus-within:bg-card",
            compactMaxHeight
              ? "max-h-[min(calc(100dvh-6.25rem-var(--agent-island-narrow-reserve,0px)),28dvh)]"
              : "max-h-[calc(100dvh-6.25rem-var(--agent-island-narrow-reserve,0px))]",
            isDragging ? "border-dashed border-primary bg-primary/5" : "border-border/70",
          )}
        >
          {entranceTone ? (
            <>
              <span
                aria-hidden="true"
                data-testid="room-composer-ai-glow"
                className="room-composer-ai-glow"
              />
              <span aria-hidden="true" className="room-composer-ai-ring" />
            </>
          ) : null}
          {sendPulseNonce > 0 ? (
            <span
              key={sendPulseNonce}
              data-composer-pulse=""
              aria-hidden
              className="room-composer-pulse pointer-events-none absolute inset-x-4 top-0 h-px overflow-hidden"
            />
          ) : null}
          {isDragging ? (
            <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center gap-2 rounded-2xl bg-background/85 text-xs font-medium text-foreground backdrop-blur-xs">
              <UploadIcon className="size-4" />
              <span>{gt("Drop images or files to attach")}</span>
            </div>
          ) : null}

          <div className="min-h-0 flex-1 overflow-y-auto">
            {racePresetLabel ? (
              <div
                data-testid="room-composer-race-chip"
                className="flex items-center gap-2 border-b border-warning/30 bg-warning/8 px-3.5 py-1.5 text-2xs"
              >
                <TrophyIcon aria-hidden className="size-3.5 shrink-0 text-warning" />
                <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                  {racePresetLabel}
                </span>
                <button
                  type="button"
                  onClick={() => setRacePreset(null)}
                  aria-label={gt("Cancel race mode")}
                  className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground"
                >
                  <XIcon className="size-3" />
                </button>
              </div>
            ) : null}

            {replyTo ? (
              <div className="flex items-center gap-2 border-b border-border/50 px-3.5 py-2 text-2xs">
                <CornerDownRightIcon className="size-3 shrink-0 text-muted-foreground" />
                <span className="shrink-0 font-medium text-foreground">
                  {replyTo.kind === "assistant" && replyTo.alias ? `@${replyTo.alias}` : gt("You")}
                </span>
                <span className="min-w-0 flex-1 truncate text-muted-foreground">
                  {replyTo.excerpt}
                </span>
                <button
                  type="button"
                  onClick={() => onClearReply(roomId, replyTo.messageId)}
                  aria-label={gt("Cancel reply")}
                  className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground"
                >
                  <XIcon className="size-3" />
                </button>
              </div>
            ) : null}

            {attachments.length > 0 ? (
              <div className="flex items-center gap-2 overflow-x-auto px-3.5 pt-3 pb-1">
                {attachments.map((item) =>
                  item.type === "image" && item.previewUrl ? (
                    <div
                      key={item.id}
                      className="group relative size-15 shrink-0 overflow-hidden rounded-xl border border-border/70 bg-muted/40"
                    >
                      <button
                        type="button"
                        onClick={() => openDraftImageGallery(item.id)}
                        aria-label={gt("Preview image {name}", { name: item.name })}
                        className="size-full cursor-pointer"
                      >
                        <AttachmentImage
                          src={item.previewUrl}
                          alt={item.name}
                          name={item.name}
                          mimeType={item.mimeType}
                          className="size-full object-cover"
                        />
                      </button>
                      <button
                        type="button"
                        disabled={sending}
                        onClick={() => removeAttachment(item.id)}
                        aria-label={gt("Remove {name}", { name: item.name })}
                        className="absolute top-1 right-1 inline-flex size-4.5 cursor-pointer items-center justify-center rounded-full bg-black/70 text-white transition-colors hover:bg-black disabled:opacity-40"
                      >
                        <XIcon className="size-2.5" />
                      </button>
                    </div>
                  ) : (
                    <div
                      key={item.id}
                      className="relative flex h-13 max-w-52 shrink-0 items-center gap-2 rounded-xl border border-border/70 bg-muted/40 pr-7 pl-2.5"
                    >
                      <span className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg bg-background/80 text-muted-foreground">
                        <FileIcon className="size-3.5" />
                      </span>
                      <div className="min-w-0">
                        <div className="truncate text-2xs font-medium text-foreground">
                          {item.name}
                        </div>
                        <div className="text-3xs text-muted-foreground">
                          {formatRoomAttachmentSize(item.sizeBytes)}
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={sending}
                        onClick={() => removeAttachment(item.id)}
                        aria-label={gt("Remove {name}", { name: item.name })}
                        className="absolute top-1.5 right-1.5 inline-flex size-4 cursor-pointer items-center justify-center rounded-full text-muted-foreground hover:bg-background hover:text-foreground disabled:opacity-40"
                      >
                        <XIcon className="size-3" />
                      </button>
                    </div>
                  ),
                )}
              </div>
            ) : null}

            <textarea
              ref={textareaRef}
              aria-label={gt("Message")}
              aria-autocomplete="list"
              aria-controls={activeOptionId ? mentionListId : undefined}
              aria-activedescendant={activeOptionId}
              rows={1}
              value={text}
              readOnly={sending}
              disabled={members.length === 0}
              onFocus={(event) => {
                setTextareaFocused(true);
                setCursorPos(event.currentTarget.selectionStart);
              }}
              onBlur={() => setTextareaFocused(false)}
              onChange={(e) => {
                setText(e.target.value);
                setCursorPos(e.target.selectionStart ?? e.target.value.length);
                setDismissedMentionStart(null);
                setSelectedIndex(0);
                setSendError(null);
                resizeTextarea(e.currentTarget);
              }}
              onClick={(e) => setCursorPos(e.currentTarget.selectionStart ?? text.length)}
              onKeyUp={(e) => setCursorPos(e.currentTarget.selectionStart ?? text.length)}
              onKeyDown={handleKeyDown}
              onPaste={handlePaste}
              placeholder={
                members.length === 0
                  ? gt("Add members to this group chat to start messaging...")
                  : gt("Ask anything, paste screenshots or files, use @ to summon roles...")
              }
              className="min-h-9 max-h-[min(11.25rem,25dvh)] w-full resize-none overflow-y-auto bg-transparent px-4 pt-2 pb-1 text-base leading-relaxed text-foreground placeholder:text-muted-foreground/75 focus:outline-none disabled:opacity-60 sm:min-h-11 sm:pt-3.5 sm:pb-1.5 sm:text-sm"
            />

            {sendError ? (
              <div
                role="alert"
                className="flex items-start gap-1.5 px-4 pb-1 text-2xs font-medium wrap-anywhere text-destructive"
              >
                <AlertTriangleIcon className="size-3.5 shrink-0" />
                <span>{sendError}</span>
              </div>
            ) : null}
          </div>

          <div className="flex shrink-0 items-center border-t border-border/40 px-3.5 py-0.5 sm:pt-1.5 sm:pb-0.5">
            {sending ? (
              <span className="truncate font-mono text-2xs text-muted-foreground tabular-nums">
                {attachments.length > 0 ? gt("Uploading attachments...") : gt("Sending...")}
              </span>
            ) : (
              <RoomComposerRoutePreview preview={routePreview} />
            )}
          </div>

          <div className="flex shrink-0 items-center justify-between gap-2 px-2.5 pt-0.5 pb-1.5 sm:pb-2">
            <div className="flex min-w-0 flex-1 items-center gap-0.5">
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      variant="ghost-muted"
                      size="icon-sm-pill"
                      disabled={
                        members.length === 0 ||
                        sending ||
                        preparingFiles ||
                        attachments.length >= PROVIDER_SEND_TURN_MAX_ATTACHMENTS
                      }
                      onClick={() => fileInputRef.current?.click()}
                      aria-label={gt("Attach images or files")}
                    />
                  }
                >
                  {preparingFiles ? (
                    <Loader2Icon className="size-4 animate-spin" />
                  ) : (
                    <PaperclipIcon className="size-4" />
                  )}
                </TooltipTrigger>
                <TooltipPopup side="top">{gt("Attach images or files")}</TooltipPopup>
              </Tooltip>

              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      variant="ghost-muted"
                      size="icon-sm-pill"
                      disabled={members.length === 0 || sending}
                      onClick={triggerAtPicker}
                      aria-label={gt("Mention a room member")}
                    />
                  }
                >
                  <AtSignIcon className="size-4" />
                </TooltipTrigger>
                <TooltipPopup side="top">{gt("Mention a room member")}</TooltipPopup>
              </Tooltip>

              {members.length >= 2 ? (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        variant="ghost-muted"
                        size="icon-sm-pill"
                        disabled={sending}
                        onClick={insertRelayArrow}
                        aria-label={gt("Relay")}
                      />
                    }
                  >
                    <ArrowRightIcon className="size-4" />
                  </TooltipTrigger>
                  <TooltipPopup side="top">{gt("Relay")}</TooltipPopup>
                </Tooltip>
              ) : null}

              {members.length >= 2 ? (
                <Menu>
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <MenuTrigger
                          render={
                            <Button
                              variant={activeRacePreset ? "secondary" : "ghost-muted"}
                              size="icon-sm-pill"
                              disabled={sending}
                              data-testid="room-composer-race-trigger"
                              aria-label={gt("Race")}
                            />
                          }
                        >
                          <TrophyIcon className="size-4" />
                        </MenuTrigger>
                      }
                    />
                    <TooltipPopup side="top">{gt("Race")}</TooltipPopup>
                  </Tooltip>
                  <MenuPopup side="top" align="start" width="content">
                    <MenuItem
                      data-testid="room-race-preset-standard"
                      onClick={() => {
                        setRacePreset("standard");
                        setSendError(null);
                        textareaRef.current?.focus();
                      }}
                    >
                      <TrophyIcon aria-hidden className="size-3.5 text-warning" />
                      <span>{gt("Standard Race (GPT-6.2-Sol vs Gemini 4 Neon)")}</span>
                    </MenuItem>
                    <MenuItem
                      data-testid="room-race-preset-flagship"
                      onClick={() => {
                        setRacePreset("flagship");
                        setSendError(null);
                        textareaRef.current?.focus();
                      }}
                    >
                      <CrownIcon aria-hidden className="size-3.5 text-warning" />
                      <span>
                        {gt("Flagship Race (GPT-6.3-Astra xhigh vs Gemini 4 Neon xhigh)")}
                      </span>
                    </MenuItem>
                    <MenuItem
                      data-testid="room-race-preset-members"
                      onClick={() => {
                        setRacePreset("members");
                        setSendError(null);
                        textareaRef.current?.focus();
                      }}
                    >
                      <AtSignIcon aria-hidden className="size-3.5 text-info" />
                      <span>{gt("Room members parallel race")}</span>
                    </MenuItem>
                  </MenuPopup>
                </Menu>
              ) : null}

              {effectiveHasWorkflow ? (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <button
                        type="button"
                        data-testid="room-composer-auto-workflow"
                        aria-pressed={autoWorkflowEnabled}
                        disabled={sending}
                        onClick={() => onToggleAutoWorkflow?.(!autoWorkflowEnabled)}
                        className={cn(
                          "ml-1 inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-full border px-2 text-3xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-50",
                          autoWorkflowEnabled
                            ? "border-primary/40 bg-primary/12 text-primary"
                            : "border-border/70 bg-muted/35 text-muted-foreground hover:text-foreground",
                        )}
                      />
                    }
                  >
                    <WorkflowIcon aria-hidden className="size-3 shrink-0" />
                    <span>{gt("Auto-Workflow")}</span>
                  </TooltipTrigger>
                  <TooltipPopup side="top">
                    {effectiveWorkflowName ?? gt("Auto-Workflow")}
                  </TooltipPopup>
                </Tooltip>
              ) : null}

              <span className="ml-1 inline-flex shrink-0 items-center">
                <ReplyStyleToolbarPicker variant="room" disabled={sending} />
              </span>
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              {attachments.length > 0 ? (
                <span className="rounded-full bg-muted px-2 py-0.5 text-3xs font-medium text-muted-foreground tabular-nums">
                  {attachments.length}/{PROVIDER_SEND_TURN_MAX_ATTACHMENTS}
                </span>
              ) : null}

              {sending ? (
                <Button
                  size="icon-sm-pill"
                  variant="destructive"
                  onClick={handleCancelSend}
                  aria-label={gt("Cancel upload")}
                >
                  <SquareIcon className="size-3 fill-current" />
                </Button>
              ) : (
                <Button
                  size="icon-sm-pill"
                  variant={canSend ? "secondary" : "ghost-muted"}
                  disabled={!canSend}
                  onClick={() => void handleSubmit()}
                  aria-label={gt("Send")}
                >
                  <ArrowUpIcon className="size-4" />
                </Button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
});
