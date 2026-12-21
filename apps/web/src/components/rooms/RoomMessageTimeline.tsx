import type { ProviderDriverKind, ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import {
  AlertCircleIcon,
  ArrowRightIcon,
  AtSignIcon,
  BotIcon,
  CheckCircle2Icon,
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  ClockIcon,
  Columns2Icon,
  CopyIcon,
  CornerDownRightIcon,
  CrownIcon,
  ExternalLinkIcon,
  FileCode2Icon,
  ForwardIcon,
  MessageSquareDashedIcon,
  ReplyIcon,
  RotateCwIcon,
  SquareIcon,
  TrophyIcon,
} from "lucide-react";
import { memo, useEffect, useRef, useState } from "react";
import ChatMarkdown from "~/components/ChatMarkdown";
import type { ExpandedImagePreview } from "~/components/chat/ExpandedImagePreview";
import { ProviderInstanceIcon } from "~/components/chat/ProviderInstanceIcon";
import { Button } from "~/components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { useAssistantMessageText } from "~/state/entities";
import {
  classifyRoomTimelineAntiFlood,
  type RoomAssistantAntiFloodMeta,
} from "~/state/rooms/antiFlood";
import { truncateText } from "~/state/rooms/mentions";
import type {
  DeliveryStatus,
  RoomAssistantMessage,
  RoomMember,
  RoomRelayState,
  RoomReplyReference,
  RoomTimelineMessage,
  RoomUserMessage,
} from "~/state/rooms/types";
import type { ResolvedCharacterVisual } from "./characterIdentity";
import { RoomMessageAttachments } from "./RoomAttachmentPreview";
import { RoomPelicanAvatar } from "./RoomPelicanAvatar";
import type { PelicanRestingPose } from "./pelicanGenes";
import type { ActivePelicanCue, RoomPelicanPresentation } from "./useRoomPelicanCues";

export interface RoomMessageTimelineProps {
  readonly pelicans: RoomPelicanPresentation;
  readonly roomName: string;
  readonly members: readonly RoomMember[];
  readonly memberTitles?: ReadonlyMap<string, string> | undefined;
  readonly defaultOwnerKey: string | null;
  readonly visualByMemberKey?: ReadonlyMap<string, ResolvedCharacterVisual> | undefined;
  readonly timeline: readonly RoomTimelineMessage[];
  readonly compactWorkflowView?: boolean | undefined;
  readonly onRetryDelivery: (userMessageId: string, memberKey: string, commandId?: string) => void;
  readonly onCancelRelay?: (userMessageId: string) => void;
  readonly onOpenCompareRound?: (userMessageId: string) => void;
  readonly onOpenMemberThread: (ref: ScopedThreadRef) => void;
  readonly onPokeMember?: (memberKey: string) => void;
  readonly onReplyToMessage: (reply: RoomReplyReference, mentionPrefix?: string) => void;
  readonly onHandoffMessage?: (
    reply: RoomReplyReference,
    fromAlias: string,
    excerpt: string,
    targetAlias: string,
  ) => void;
  readonly onExpandImage: (preview: ExpandedImagePreview) => void;
}

const MENTION_SPLIT_RE = /(@[\p{L}\p{N}\p{M}_-]+)/gu;

function formatShortTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function makeReplyExcerpt(text: string, fallback: string): string {
  const compact = text.replace(/\s+/gu, " ").trim();
  if (compact.length === 0) return truncateText(fallback, 140);
  return truncateText(compact, 140);
}

function isKnownProviderKind(value: unknown): value is ProviderDriverKind {
  return (
    value === "codex" ||
    value === "claudeAgent" ||
    value === "antigravity" ||
    value === "cursor" ||
    value === "grok" ||
    value === "opencode" ||
    value === "fx" ||
    value === "kiro" ||
    value === "muse" ||
    value === "pi" ||
    value === "acpRegistry" ||
    value === "openaiCompatible"
  );
}

function HighlightedMentions({ text }: { readonly text: string }) {
  const tokens: Array<{
    readonly key: string;
    readonly value: string;
    readonly isMention: boolean;
  }> = [];
  let offset = 0;
  for (const part of text.split(MENTION_SPLIT_RE)) {
    tokens.push({
      key: `${offset}:${part}`,
      value: part,
      isMention: part.startsWith("@") && part.length > 1,
    });
    offset += part.length;
  }
  return (
    <>
      {tokens.map((token) =>
        token.isMention ? (
          <span
            key={token.key}
            className="rounded bg-foreground/10 px-1 py-0.5 font-medium text-foreground"
          >
            {token.value}
          </span>
        ) : (
          token.value
        ),
      )}
    </>
  );
}

function CopyTextButton({ text }: { readonly text: string }) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard({ timeout: 1600 });

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            size="icon-sm"
            variant="ghost-muted"
            onClick={() => {
              if (text) copyToClipboard(text);
            }}
            aria-label={isCopied ? gt("Copied") : gt("Copy message")}
          />
        }
      >
        {isCopied ? (
          <CheckIcon className="size-3.5 text-success" />
        ) : (
          <CopyIcon className="size-3.5" />
        )}
      </TooltipTrigger>
      <TooltipPopup side="top">{isCopied ? gt("Copied") : gt("Copy")}</TooltipPopup>
    </Tooltip>
  );
}

function RelayStatusStrip({
  relay,
  onCancel,
}: {
  readonly relay: RoomRelayState;
  readonly onCancel?: () => void;
}) {
  const gt = useGT();
  const stepSignature = relay.steps.map((step) => `${step.memberKey}:${step.status}`).join("|");
  const [transition, setTransition] = useState<{
    readonly prevSignature: string;
    readonly prevStatuses: ReadonlyArray<string>;
    readonly pulsedIndex: number | null;
    readonly nonce: number;
  }>(() => ({
    prevSignature: stepSignature,
    prevStatuses: relay.steps.map((step) => step.status),
    pulsedIndex: null,
    nonce: 0,
  }));
  if (transition.prevSignature !== stepSignature) {
    const nextStatuses = relay.steps.map((step) => step.status);
    let newlyRunningIndex: number | null = null;
    for (let i = 0; i < nextStatuses.length; i += 1) {
      if (nextStatuses[i] === "running" && transition.prevStatuses[i] !== "running") {
        newlyRunningIndex = i;
        break;
      }
    }
    setTransition({
      prevSignature: stepSignature,
      prevStatuses: nextStatuses,
      pulsedIndex: newlyRunningIndex,
      nonce: newlyRunningIndex !== null ? transition.nonce + 1 : transition.nonce,
    });
  }

  const seenCounts = new Map<string, number>();
  const stepEntries = relay.steps.map((step) => {
    const count = (seenCounts.get(step.memberKey) ?? 0) + 1;
    seenCounts.set(step.memberKey, count);
    return {
      key: `${step.memberKey}#${count}`,
      step,
    };
  });

  return (
    <div className="flex max-w-11/12 flex-wrap items-center justify-end gap-1.5 rounded-xl border border-border/60 bg-muted/30 px-2.5 py-1 text-2xs">
      <span className="font-mono font-medium text-muted-foreground">{gt("Relay")}</span>
      {stepEntries.map(({ key, step }, stepPos) => {
        const isPulsed = transition.pulsedIndex === stepPos && step.status === "running";
        const badgeClass =
          step.status === "completed"
            ? "text-muted-foreground"
            : step.status === "running"
              ? "rounded-md bg-success/10 px-1.5 py-0.5 text-success font-medium"
              : step.status === "failed"
                ? "text-destructive font-medium"
                : "text-muted-foreground/60";
        return (
          <span key={key} className="inline-flex items-center gap-1">
            {stepPos > 0 ? (
              <span
                aria-hidden
                className="relative inline-flex h-3 w-5 items-center justify-center overflow-hidden"
              >
                <span className="h-px w-full bg-border/80" />
                {isPulsed ? (
                  <span
                    key={`beam:${transition.nonce}:${key}`}
                    data-relay-pulse="beam"
                    className="room-relay-beam pointer-events-none absolute inset-x-0 top-1/2 h-0.5 -translate-y-1/2 overflow-hidden"
                  />
                ) : (
                  <ArrowRightIcon className="absolute right-0 size-2.5 text-muted-foreground/60" />
                )}
              </span>
            ) : null}
            <span
              key={isPulsed ? `node:${transition.nonce}:${key}` : undefined}
              data-relay-pulse={isPulsed ? "node" : undefined}
              className={cn(
                "inline-flex items-center gap-1 font-mono leading-none tabular-nums",
                badgeClass,
                isPulsed && "room-relay-lock",
              )}
            >
              {step.status === "completed" ? (
                <CheckCircle2Icon className="size-3 text-success/80" />
              ) : null}
              {step.status === "running" ? <BotIcon className="size-3" /> : null}
              {step.status === "failed" ? <AlertCircleIcon className="size-3" /> : null}
              <span>@{step.alias}</span>
            </span>
          </span>
        );
      })}
      {relay.status === "running" && onCancel ? (
        <button
          type="button"
          onClick={onCancel}
          className="ml-1 inline-flex cursor-pointer items-center gap-1 rounded-md border border-destructive/30 bg-destructive/10 px-1.5 py-0.5 font-medium text-destructive transition-colors hover:bg-destructive/15"
        >
          <SquareIcon className="size-2.5 fill-current" />
          <span>{gt("Stop relay")}</span>
        </button>
      ) : relay.status === "cancelled" ? (
        <span className="text-muted-foreground">· {gt("Stopped")}</span>
      ) : null}
    </div>
  );
}

function DeliveryBadge({
  alias,
  status,
  error,
  onRetry,
  onOpenThread,
}: {
  alias: string;
  status: DeliveryStatus;
  error?: string | undefined;
  onRetry: () => void;
  onOpenThread: () => void;
}) {
  const gt = useGT();

  const statusMeta: Record<DeliveryStatus, { label: string; className: string }> = {
    queued: {
      label: gt("Queued"),
      className: "border-border/60 bg-muted/40 text-muted-foreground",
    },
    running: {
      label: gt("Thinking"),
      className: "border-info/25 bg-info/8 text-info",
    },
    waiting: {
      label: gt("Needs input"),
      className: "border-warning/30 bg-warning-surface text-warning",
    },
    completed: {
      label: gt("Replied"),
      className: "border-border/50 bg-muted/30 text-muted-foreground",
    },
    failed: {
      label: gt("Failed"),
      className: "border-destructive/30 bg-destructive/10 text-destructive",
    },
    cancelled: {
      label: gt("Stopped"),
      className: "border-border/50 bg-muted/30 text-muted-foreground",
    },
  };

  const meta = statusMeta[status];

  return (
    <span
      aria-label={error ?? `@${alias}: ${meta.label}`}
      className={cn(
        "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-2xs leading-none",
        meta.className,
      )}
    >
      {status === "running" ? <BotIcon className="size-3" /> : null}
      {status === "queued" ? <ClockIcon className="size-3" /> : null}
      {status === "waiting" ? <AlertCircleIcon className="size-3" /> : null}
      {status === "failed" ? <AlertCircleIcon className="size-3" /> : null}
      <button
        type="button"
        onClick={onOpenThread}
        className="cursor-pointer font-medium hover:underline"
      >
        @{alias}
      </button>
      <span className="opacity-80">{meta.label}</span>
      {status === "failed" ? (
        <button
          type="button"
          onClick={onRetry}
          className="ml-0.5 inline-flex cursor-pointer items-center gap-0.5 rounded px-1 py-0.5 font-semibold underline hover:bg-destructive/15"
        >
          <RotateCwIcon className="size-2.5" />
          {gt("Retry")}
        </button>
      ) : null}
    </span>
  );
}

const UserMessageRow = memo(function UserMessageRow({
  message,
  memberMap,
  onRetryDelivery,
  onCancelRelay,
  onOpenCompareRound,
  onOpenMemberThread,
  onReplyToMessage,
  onExpandImage,
}: {
  message: RoomUserMessage;
  memberMap: ReadonlyMap<string, RoomMember>;
  onRetryDelivery: (userMessageId: string, memberKey: string, commandId?: string) => void;
  onCancelRelay?: ((userMessageId: string) => void) | undefined;
  onOpenCompareRound?: ((userMessageId: string) => void) | undefined;
  onOpenMemberThread: (ref: ScopedThreadRef) => void;
  onReplyToMessage: (reply: RoomReplyReference, mentionPrefix?: string) => void;
  onExpandImage: (preview: ExpandedImagePreview) => void;
}) {
  const gt = useGT();
  const attachments = message.attachments ?? [];
  const isRaceRound = message.relay === undefined && message.deliveries.length >= 2;
  const winnerAlias = message.winnerMemberKey
    ? (memberMap.get(message.winnerMemberKey)?.alias ??
      message.deliveries.find((d) => d.memberKey === message.winnerMemberKey)?.alias)
    : undefined;

  // Completed and cancelled deliveries are no longer actionable/in-flight; keep only active or failed ones.
  const activeDeliveries = message.deliveries.filter(
    (d) => d.status !== "completed" && d.status !== "cancelled",
  );

  return (
    <div className="group flex flex-col items-end gap-1.5">
      {message.replyTo ? (
        <div className="flex max-w-4/5 items-center gap-1.5 rounded-lg bg-muted/40 px-2.5 py-1 text-2xs text-muted-foreground">
          <CornerDownRightIcon className="size-3 shrink-0" />
          <span className="shrink-0 font-medium text-foreground/85">
            {message.replyTo.kind === "assistant" && message.replyTo.alias
              ? `@${message.replyTo.alias}`
              : gt("You")}
          </span>
          <span className="truncate">{message.replyTo.excerpt}</span>
        </div>
      ) : null}

      {attachments.length > 0 ? (
        <RoomMessageAttachments attachments={attachments} onExpandImage={onExpandImage} />
      ) : null}

      {message.text.trim().length > 0 ? (
        <div className="max-w-5/6 rounded-2xl rounded-tr-sm bg-secondary/75 px-4 py-2.5 text-sm leading-relaxed wrap-anywhere whitespace-pre-wrap text-foreground sm:max-w-3/4">
          <HighlightedMentions text={message.text} />
        </div>
      ) : null}

      {message.relay ? (
        <RelayStatusStrip
          relay={message.relay}
          {...(onCancelRelay ? { onCancel: () => onCancelRelay(message.id) } : {})}
        />
      ) : null}

      <div className="flex max-w-11/12 flex-wrap items-center justify-end gap-1.5">
        {activeDeliveries.map((d) => (
          <DeliveryBadge
            key={`${message.id}:${d.commandId}`}
            alias={d.alias}
            status={d.status}
            error={d.error}
            onRetry={() => onRetryDelivery(message.id, d.memberKey, d.commandId)}
            onOpenThread={() => onOpenMemberThread(d.ref)}
          />
        ))}
        {isRaceRound && onOpenCompareRound ? (
          <button
            type="button"
            onClick={() => onOpenCompareRound(message.id)}
            className={cn(
              "inline-flex cursor-pointer items-center gap-1 rounded-full border px-2 py-0.5 text-2xs font-medium transition-colors",
              winnerAlias
                ? "border-success/30 bg-success/10 text-success hover:bg-success/15"
                : "border-border/70 bg-muted/30 text-muted-foreground hover:border-border hover:text-foreground",
            )}
          >
            {winnerAlias ? (
              <>
                <TrophyIcon className="size-3" />
                <span>
                  {gt("Winner")}: @{winnerAlias}
                </span>
              </>
            ) : (
              <>
                <Columns2Icon className="size-3" />
                <span>{gt("Compare")}</span>
              </>
            )}
          </button>
        ) : null}
        <div className="flex items-center gap-0.5 text-2xs text-muted-foreground/70 transition-opacity pointer-fine:opacity-0 group-hover:opacity-100 group-focus-within:opacity-100">
          {message.broadcastAll ? <span>@{gt("Everyone")} ·</span> : null}
          <span className="pr-1">{formatShortTime(message.createdAt)}</span>
          {message.text.trim().length > 0 ? <CopyTextButton text={message.text} /> : null}
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  size="icon-sm"
                  variant="ghost-muted"
                  aria-label={gt("Quote")}
                  onClick={() =>
                    onReplyToMessage({
                      messageId: message.id,
                      kind: "user",
                      excerpt: makeReplyExcerpt(
                        message.text,
                        attachments.map((item) => item.name).join(", "),
                      ),
                    })
                  }
                />
              }
            >
              <ReplyIcon className="size-3.5" />
            </TooltipTrigger>
            <TooltipPopup side="top">{gt("Quote")}</TooltipPopup>
          </Tooltip>
        </div>
      </div>
    </div>
  );
});

const AssistantMessageRow = memo(function AssistantMessageRow({
  message,
  member,
  memberTitle,
  memberVisual,
  members,
  isOwner,
  isLatest,
  isLatestReply,
  atlasId,
  pelicanCue,
  restingPose,
  antiFloodMeta,
  onToggleCompactExpand,
  onCueEnd,
  onPokeMember,
  onOpenMemberThread,
  onReplyToMessage,
  onHandoffMessage,
  onExpandImage,
}: {
  message: RoomAssistantMessage;
  member: RoomMember | undefined;
  memberTitle?: string | undefined;
  memberVisual?: ResolvedCharacterVisual | undefined;
  members: readonly RoomMember[];
  isOwner: boolean;
  isLatest: boolean;
  isLatestReply: boolean;
  atlasId: string;
  pelicanCue: ActivePelicanCue | null;
  restingPose: PelicanRestingPose;
  antiFloodMeta?: RoomAssistantAntiFloodMeta | undefined;
  onToggleCompactExpand?: ((messageId: string) => void) | undefined;
  onCueEnd: RoomPelicanPresentation["onCueEnd"];
  onPokeMember?: ((memberKey: string) => void) | undefined;
  onOpenMemberThread: (ref: ScopedThreadRef) => void;
  onReplyToMessage: (reply: RoomReplyReference, mentionPrefix?: string) => void;
  onHandoffMessage?:
    | ((reply: RoomReplyReference, fromAlias: string, excerpt: string, targetAlias: string) => void)
    | undefined;
  onExpandImage: (preview: ExpandedImagePreview) => void;
}) {
  const gt = useGT();
  const otherMembers = members.filter((entry) => entry.key !== message.memberKey);
  const liveText = useAssistantMessageText(
    message.streaming ? message.ref : null,
    message.streaming ? message.sourceItemId : undefined,
  );
  const displayText = liveText !== null && liveText.length > 0 ? liveText : message.text;

  const rawInstanceId = message.modelSelection?.instanceId;
  const provider = rawInstanceId ? rawInstanceId.split("_")[0] : undefined;
  const modelId = message.modelSelection?.model;

  // Resolve the current alias by memberKey so a reassigned alias never misroutes replies.
  const activeAlias = member?.alias;
  const shownAlias = activeAlias ?? message.alias;
  const replyRef: RoomReplyReference = {
    messageId: message.id,
    kind: "assistant",
    alias: shownAlias,
    excerpt: makeReplyExcerpt(displayText, `@${shownAlias}`),
  };

  if (antiFloodMeta?.collapsed) {
    const stagePrefix =
      antiFloodMeta.stageIndex !== null && antiFloodMeta.totalStages !== null
        ? `${antiFloodMeta.stageIndex + 1}/${antiFloodMeta.totalStages}`
        : null;
    const stagePillText = [stagePrefix, antiFloodMeta.stageLabel].filter(Boolean).join(" · ");

    return (
      <div
        data-testid="room-message-compact-card"
        data-message-id={message.id}
        data-message-tier={antiFloodMeta.tier}
        className="flex min-w-0 items-center"
      >
        <button
          type="button"
          aria-expanded={false}
          onClick={() => onToggleCompactExpand?.(message.id)}
          className="group/compact flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-xl border border-border/55 bg-card/50 px-3 py-1.5 text-left text-xs transition-colors hover:border-border hover:bg-card/85 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none"
        >
          <RoomPelicanAvatar
            memberKey={message.memberKey}
            accent={memberVisual?.accent ?? member?.accent ?? "blue"}
            alias={shownAlias}
            title={memberTitle}
            isRoomLeader={isOwner}
            characterId={memberVisual?.characterId}
            mirrorX={memberVisual?.mirrorX}
            hueRotateDeg={memberVisual?.hueRotateDeg}
            customAvatarDataUrl={memberVisual?.customAvatarDataUrl}
            atlasId={atlasId}
            size="xs"
            restingPose="none"
          />
          <span className="shrink-0 font-medium text-foreground">@{shownAlias}</span>
          {stagePillText ? (
            <span className="hidden shrink-0 rounded-full border border-border/60 bg-muted/45 px-1.5 py-0.25 text-3xs font-medium text-muted-foreground sm:inline-flex">
              {stagePillText}
            </span>
          ) : null}
          {antiFloodMeta.isReviewRejected ? (
            <span className="shrink-0 rounded-full bg-warning/16 px-1.5 py-0.25 text-3xs font-medium text-warning">
              {gt("Changes requested")}
            </span>
          ) : null}
          <span
            data-testid="room-compact-summary"
            className="min-w-0 flex-1 truncate text-muted-foreground group-hover/compact:text-foreground/90"
          >
            {antiFloodMeta.oneLineSummary}
          </span>
          {antiFloodMeta.artifactCount > 0 ? (
            <span
              data-testid="room-compact-artifact-badge"
              className="inline-flex shrink-0 items-center gap-0.5 rounded-full border border-border/60 bg-muted/45 px-1.5 py-0.25 font-mono text-3xs text-muted-foreground tabular-nums"
            >
              <FileCode2Icon aria-hidden className="size-2.5" />
              <span>{antiFloodMeta.artifactCount}</span>
            </span>
          ) : null}
          {antiFloodMeta.formattedDuration ? (
            <span
              data-testid="room-compact-duration"
              className="hidden shrink-0 font-mono text-3xs text-muted-foreground/75 tabular-nums sm:inline"
            >
              {antiFloodMeta.formattedDuration}
            </span>
          ) : null}
          <span className="inline-flex shrink-0 items-center gap-0.5 text-3xs font-medium text-muted-foreground group-hover/compact:text-foreground">
            <span className="hidden sm:inline">{gt("Expand")}</span>
            <ChevronDownIcon aria-hidden className="size-3.5" />
          </span>
        </button>
      </div>
    );
  }

  return (
    <div
      className="group flex flex-col gap-1.5"
      data-testid="room-message-full-card"
      data-message-id={message.id}
      data-message-tier={antiFloodMeta?.tier}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs">
        <div className="inline-flex min-w-0 items-center gap-2">
          {isLatestReply && onPokeMember ? (
            <button
              type="button"
              data-pelican-poke=""
              aria-hidden="true"
              tabIndex={-1}
              onClick={() => onPokeMember(message.memberKey)}
              className="pelican-interactive inline-flex shrink-0 cursor-pointer items-center justify-center rounded-full"
            >
              <RoomPelicanAvatar
                memberKey={message.memberKey}
                accent={memberVisual?.accent ?? member?.accent ?? "blue"}
                alias={shownAlias}
                title={memberTitle}
                isRoomLeader={isOwner}
                characterId={memberVisual?.characterId}
                mirrorX={memberVisual?.mirrorX}
                hueRotateDeg={memberVisual?.hueRotateDeg}
                customAvatarDataUrl={memberVisual?.customAvatarDataUrl}
                atlasId={atlasId}
                stage="overscan"
                compactSlot
                restingPose={restingPose}
                {...(pelicanCue
                  ? {
                      cue: pelicanCue.cue,
                      cueNonce: pelicanCue.nonce,
                      onCueEnd: () => onCueEnd(pelicanCue.nonce),
                    }
                  : {})}
              />
            </button>
          ) : (
            <RoomPelicanAvatar
              memberKey={message.memberKey}
              accent={memberVisual?.accent ?? member?.accent ?? "blue"}
              alias={shownAlias}
              title={memberTitle}
              isRoomLeader={isOwner}
              characterId={memberVisual?.characterId}
              mirrorX={memberVisual?.mirrorX}
              hueRotateDeg={memberVisual?.hueRotateDeg}
              customAvatarDataUrl={memberVisual?.customAvatarDataUrl}
              atlasId={atlasId}
              stage={isLatestReply ? "overscan" : "static"}
              compactSlot={isLatestReply}
              restingPose={restingPose}
              {...(pelicanCue
                ? {
                    cue: pelicanCue.cue,
                    cueNonce: pelicanCue.nonce,
                    onCueEnd: () => onCueEnd(pelicanCue.nonce),
                  }
                : {})}
            />
          )}
          <button
            type="button"
            onClick={() => onOpenMemberThread(message.ref)}
            aria-description={gt("Open original thread")}
            className="inline-flex min-w-0 cursor-pointer items-center rounded-full font-medium text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none"
          >
            <span className="truncate">@{shownAlias}</span>
          </button>
        </div>

        {isOwner ? <CrownIcon aria-hidden className="size-3 shrink-0 text-warning/80" /> : null}

        {isKnownProviderKind(provider) ? (
          <span className="inline-flex items-center gap-1 text-2xs text-muted-foreground/75">
            <ProviderInstanceIcon
              driverKind={provider}
              displayName={modelId ?? provider}
              size="compact"
            />
            {modelId ? <span className="max-w-36 truncate">{modelId}</span> : null}
          </span>
        ) : modelId ? (
          <span className="max-w-36 truncate text-2xs text-muted-foreground/75">{modelId}</span>
        ) : null}

        {message.fromStandaloneThread ? (
          <span className="text-2xs text-muted-foreground/65">· {gt("From thread")}</span>
        ) : null}

        {message.streaming ? (
          <span className="inline-flex items-center gap-1 text-2xs font-medium text-info">
            <BotIcon className="size-3" />
            {gt("Replying...")}
          </span>
        ) : (
          <span className="text-2xs text-muted-foreground/55">
            {formatShortTime(message.createdAt)}
          </span>
        )}

        {antiFloodMeta?.collapsibleByDefault &&
        !antiFloodMeta.collapsed &&
        onToggleCompactExpand ? (
          <button
            type="button"
            data-testid="room-message-collapse"
            aria-expanded
            onClick={() => onToggleCompactExpand(message.id)}
            className="ml-auto inline-flex cursor-pointer items-center gap-0.5 rounded-full border border-border/60 bg-muted/35 px-2 py-0.25 text-3xs font-medium text-muted-foreground transition-colors hover:border-border hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none"
          >
            <ChevronUpIcon aria-hidden className="size-3" />
            <span>{gt("Collapse step")}</span>
          </button>
        ) : null}
      </div>

      <div className="ml-8 min-w-0 rounded-2xl rounded-tl-sm border border-border/55 bg-card/60 px-4 py-2.5 text-sm leading-7 text-foreground/95">
        {displayText ? (
          <ChatMarkdown
            text={displayText}
            cwd={undefined}
            environmentId={message.ref.environmentId}
            threadRef={message.ref}
            isStreaming={message.streaming}
            onImageExpand={onExpandImage}
          />
        ) : (
          <span className="text-muted-foreground">{message.streaming ? "..." : ""}</span>
        )}
      </div>

      <div
        className={cn(
          "flex items-center gap-0.5 pl-7 transition-opacity",
          isLatest
            ? "opacity-60 hover:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100"
            : "pointer-fine:opacity-0 group-hover:opacity-100 group-focus-within:opacity-100",
        )}
      >
        <CopyTextButton text={displayText} />

        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                size="icon-sm"
                variant="ghost-muted"
                aria-label={gt("Reply")}
                onClick={() => onReplyToMessage(replyRef, activeAlias ? `@${activeAlias} ` : "@")}
              />
            }
          >
            <ReplyIcon className="size-3.5" />
          </TooltipTrigger>
          <TooltipPopup side="top">{gt("Reply")}</TooltipPopup>
        </Tooltip>

        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                size="icon-sm"
                variant="ghost-muted"
                aria-label={gt("Ask another")}
                onClick={() => onReplyToMessage(replyRef, "@")}
              />
            }
          >
            <AtSignIcon className="size-3.5" />
          </TooltipTrigger>
          <TooltipPopup side="top">{gt("Ask another")}</TooltipPopup>
        </Tooltip>

        {otherMembers.length > 0 && onHandoffMessage && !message.streaming && displayText ? (
          <Menu>
            <Tooltip>
              <TooltipTrigger
                render={
                  <MenuTrigger
                    render={
                      <Button size="icon-sm" variant="ghost-muted" aria-label={gt("Hand off")} />
                    }
                  />
                }
              >
                <ForwardIcon className="size-3.5" />
              </TooltipTrigger>
              <TooltipPopup side="top">{gt("Hand off")}</TooltipPopup>
            </Tooltip>
            <MenuPopup side="top" align="start" width="content">
              {otherMembers.map((target) => (
                <MenuItem
                  key={target.key}
                  onClick={() => onHandoffMessage(replyRef, shownAlias, displayText, target.alias)}
                >
                  @{target.alias}
                </MenuItem>
              ))}
            </MenuPopup>
          </Menu>
        ) : null}

        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                size="icon-sm"
                variant="ghost-muted"
                aria-label={gt("Open original thread")}
                onClick={() => onOpenMemberThread(message.ref)}
              />
            }
          >
            <ExternalLinkIcon className="size-3.5" />
          </TooltipTrigger>
          <TooltipPopup side="top">{gt("Open original thread")}</TooltipPopup>
        </Tooltip>
      </div>
    </div>
  );
});

export const RoomMessageTimeline = memo(function RoomMessageTimeline({
  pelicans,
  roomName,
  members,
  memberTitles,
  defaultOwnerKey,
  visualByMemberKey,
  timeline,
  compactWorkflowView = true,
  onRetryDelivery,
  onCancelRelay,
  onOpenCompareRound,
  onOpenMemberThread,
  onPokeMember,
  onReplyToMessage,
  onHandoffMessage,
  onExpandImage,
}: RoomMessageTimelineProps) {
  const gt = useGT();
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);

  const [baselineIds] = useState(() => new Set(timeline.map((item) => item.id)));
  const [expandedMessageIds, setExpandedMessageIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const memberMap = new Map<string, RoomMember>();
  for (const m of members) memberMap.set(m.key, m);

  const antiFloodByMessageId = classifyRoomTimelineAntiFlood(timeline, {
    compactWorkflowView,
    expandedMessageIds,
  });

  const handleToggleCompactExpand = (messageId: string) => {
    setExpandedMessageIds((prev) => {
      const next = new Set(prev);
      if (next.has(messageId)) next.delete(messageId);
      else next.add(messageId);
      return next;
    });
  };

  const lastMessageId = timeline[timeline.length - 1]?.id ?? null;
  const hasMessages = timeline.length > 0;

  let latestAssistantId: string | null = null;
  const latestReplyByMember = new Map<string, string>();
  for (let i = timeline.length - 1; i >= 0; i -= 1) {
    const item = timeline[i];
    if (item?.kind === "assistant") {
      if (latestAssistantId === null) latestAssistantId = item.id;
      if (!latestReplyByMember.has(item.memberKey))
        latestReplyByMember.set(item.memberKey, item.id);
    }
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps DOM scrollTop pinned to latest room message when near bottom
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !stickToBottomRef.current || lastMessageId === null) return;
    el.scrollTop = el.scrollHeight;
  }, [lastMessageId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows streaming markdown growth and newly loaded attachment images via observeResize
  useEffect(() => {
    if (!hasMessages) return;
    const contentEl = contentRef.current;
    if (!contentEl) return;
    return observeResize(contentEl, () => {
      const scrollEl = scrollRef.current;
      if (!scrollEl || !stickToBottomRef.current) return;
      scrollEl.scrollTop = scrollEl.scrollHeight;
    });
  }, [hasMessages]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    stickToBottomRef.current = distanceFromBottom < 96;
  };

  if (timeline.length === 0) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 overflow-hidden p-4 text-center sm:p-8 [@media(max-height:420px)]:p-0">
        <div className="inline-flex size-11 items-center justify-center rounded-2xl border border-border/60 bg-muted/30 text-muted-foreground">
          <MessageSquareDashedIcon className="size-5" />
        </div>
        <div className="max-w-md space-y-1">
          <p className="text-sm font-medium text-foreground">{roomName}</p>
          <p className="text-xs leading-relaxed text-muted-foreground">
            {gt(
              "Type @alias to summon specific roles in parallel, @所有人 to broadcast to everyone, @A → @B for a relay chain, or attach screenshots and files directly.",
            )}
          </p>
        </div>
      </div>
    );
  }

  return (
    <div
      ref={scrollRef}
      onScroll={handleScroll}
      className="scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto px-4 sm:px-8"
    >
      <div ref={contentRef} className="mx-auto flex max-w-5xl flex-col gap-6 py-6">
        {timeline.map((item) => {
          const isNew = !baselineIds.has(item.id);
          const isLatestReply =
            item.kind === "assistant" && latestReplyByMember.get(item.memberKey) === item.id;
          const row =
            item.kind === "user" ? (
              <UserMessageRow
                message={item}
                memberMap={memberMap}
                onRetryDelivery={onRetryDelivery}
                onCancelRelay={onCancelRelay}
                onOpenCompareRound={onOpenCompareRound}
                onOpenMemberThread={onOpenMemberThread}
                onReplyToMessage={onReplyToMessage}
                onExpandImage={onExpandImage}
              />
            ) : (
              <AssistantMessageRow
                message={item}
                member={memberMap.get(item.memberKey)}
                memberTitle={memberTitles?.get(item.memberKey)}
                memberVisual={visualByMemberKey?.get(item.memberKey)}
                members={members}
                isOwner={item.memberKey === defaultOwnerKey}
                isLatest={item.id === latestAssistantId}
                isLatestReply={isLatestReply}
                atlasId={pelicans.atlasId}
                pelicanCue={
                  isLatestReply && pelicans.activeCue?.memberKey === item.memberKey
                    ? pelicans.activeCue
                    : null
                }
                restingPose={
                  isLatestReply ? (pelicans.restingPoses.get(item.memberKey) ?? "none") : "none"
                }
                antiFloodMeta={antiFloodByMessageId.get(item.id)}
                onToggleCompactExpand={handleToggleCompactExpand}
                onCueEnd={pelicans.onCueEnd}
                onPokeMember={onPokeMember}
                onOpenMemberThread={onOpenMemberThread}
                onReplyToMessage={onReplyToMessage}
                onHandoffMessage={onHandoffMessage}
                onExpandImage={onExpandImage}
              />
            );
          return (
            <div
              key={item.id}
              data-room-msg-arrive={isNew ? "true" : undefined}
              className={isNew ? "room-msg-arrive" : undefined}
            >
              {row}
            </div>
          );
        })}
      </div>
    </div>
  );
});
