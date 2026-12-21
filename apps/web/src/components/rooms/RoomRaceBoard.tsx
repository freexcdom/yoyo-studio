import { checkpointFileTotals } from "@t3tools/client-runtime/state/thread-checkpoints";
import type { ProviderDriverKind, ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import {
  CheckCircle2Icon,
  CombineIcon,
  ExternalLinkIcon,
  EyeIcon,
  EyeOffIcon,
  ForwardIcon,
  TrophyIcon,
} from "lucide-react";
import { memo, useEffect, useRef, useState } from "react";

import ChatMarkdown from "~/components/ChatMarkdown";
import { DiffStatLabel, hasNonZeroStat } from "~/components/chat/DiffStatLabel";
import type { ExpandedImagePreview } from "~/components/chat/ExpandedImagePreview";
import { ProviderInstanceIcon } from "~/components/chat/ProviderInstanceIcon";
import { Button } from "~/components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { getClientSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { useAssistantMessageText, useThreadCheckpointSummaries } from "~/state/entities";
import { truncateText } from "~/state/rooms/mentions";
import type {
  RoomMember,
  RoomRaceMemberResult,
  RoomRaceRound,
  RoomUserMessage,
} from "~/state/rooms/types";
import { hasNotificationSound, playUiFeedbackSound } from "~/threadNotifications";
import type { ResolvedCharacterVisual } from "./characterIdentity";
import { RoomPelicanAvatar, type RoomPelicanAvatarProps } from "./RoomPelicanAvatar";
import { pelicanAvatarCueProps, type RoomPelicanPresentation } from "./useRoomPelicanCues";

export interface RoomRaceBoardProps {
  readonly pelicans: RoomPelicanPresentation;
  readonly triggerWinner: (memberKey: string) => void;
  readonly onPokeMember?: (memberKey: string) => void;
  readonly rounds: readonly RoomRaceRound[];
  readonly userMessagesById: ReadonlyMap<string, RoomUserMessage>;
  readonly members: readonly RoomMember[];
  readonly memberTitles?: ReadonlyMap<string, string> | undefined;
  readonly defaultOwnerKey?: string | null | undefined;
  readonly visualByMemberKey?: ReadonlyMap<string, ResolvedCharacterVisual> | undefined;
  readonly selectedRoundId: string | null;
  readonly onSelectRound: (roundKey: string) => void;
  readonly onSelectWinner: (
    userMessageId: string,
    memberKey: string | null,
    raceStepTag?: string,
  ) => void;
  readonly onSynthesize?: (userMessageId: string, raceStepTag?: string) => void;
  readonly onHandoff: (fromAlias: string, excerpt: string, targetAlias: string) => void;
  readonly onOpenMemberThread: (ref: ScopedThreadRef) => void;
  readonly onExpandImage: (preview: ExpandedImagePreview) => void;
}

const playWinnerWhoosh = () =>
  void playUiFeedbackSound("whoosh", () =>
    hasNotificationSound(getClientSettings().notificationMode),
  );

function formatDurationMs(durationMs: number | null): string | null {
  if (durationMs === null) return null;
  const totalSeconds = Math.max(0, Math.round(durationMs / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes > 0 ? `${minutes}m ${String(seconds).padStart(2, "0")}s` : `${seconds}s`;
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

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target instanceof HTMLElement && target.isContentEditable) return true;
  if (
    target.closest(
      'input, textarea, select, [contenteditable="true"], [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]',
    )
  ) {
    return true;
  }
  return false;
}

const RaceMemberCard = memo(function RaceMemberCard({
  index,
  result,
  member,
  allMembers,
  isWinner,
  blindHidden,
  confirmNonce,
  pelican,
  onPokeMember,
  onPickWinner,
  onHandoff,
  onOpenMemberThread,
  onExpandImage,
}: {
  readonly index: number;
  readonly result: RoomRaceMemberResult;
  readonly member: RoomMember | undefined;
  readonly allMembers: readonly RoomMember[];
  readonly isWinner: boolean;
  readonly blindHidden: boolean;
  readonly confirmNonce: number | null;
  readonly pelican: RoomPelicanAvatarProps;
  readonly onPokeMember?: ((memberKey: string) => void) | undefined;
  readonly onPickWinner: (memberKey: string) => void;
  readonly onHandoff: (fromAlias: string, excerpt: string, targetAlias: string) => void;
  readonly onOpenMemberThread: (ref: ScopedThreadRef) => void;
  readonly onExpandImage: (preview: ExpandedImagePreview) => void;
}) {
  const gt = useGT();

  const latestReply = result.assistantMessages.at(-1) ?? null;
  const isStreaming = latestReply?.streaming ?? false;
  const liveText = useAssistantMessageText(
    isStreaming ? (latestReply?.ref ?? null) : null,
    isStreaming ? latestReply?.sourceItemId : undefined,
  );
  const displayText =
    result.assistantMessages
      .map((msg, idx) => {
        if (
          idx === result.assistantMessages.length - 1 &&
          liveText !== null &&
          liveText.length > 0
        ) {
          return liveText;
        }
        return msg.text;
      })
      .filter((chunk) => chunk.trim().length > 0)
      .join("\n\n") || "";

  const memberRef = latestReply?.ref ?? member?.ref ?? null;
  const checkpoints = useThreadCheckpointSummaries(memberRef);
  const roundRunId = result.runId ?? latestReply?.runId;
  const roundCheckpoint = roundRunId
    ? checkpoints.findLast((checkpoint) => checkpoint.runId === roundRunId)
    : undefined;
  const diffTotals = roundCheckpoint ? checkpointFileTotals(roundCheckpoint) : null;

  const rawInstanceId = latestReply?.modelSelection?.instanceId;
  const provider = rawInstanceId ? rawInstanceId.split("_")[0] : undefined;
  const modelId = latestReply?.modelSelection?.model;
  const durationLabel = formatDurationMs(result.durationMs);
  const otherMembers = allMembers.filter((entry) => entry.key !== result.memberKey);

  return (
    <article
      className={cn(
        "relative flex min-h-72 min-w-0 flex-col overflow-hidden rounded-2xl border bg-card/45 transition-colors",
        isWinner ? "border-success/55" : "border-border/65",
      )}
    >
      {isWinner && confirmNonce !== null ? (
        <span
          key={confirmNonce}
          data-winner-sweep=""
          aria-hidden
          className="room-winner-sweep pointer-events-none absolute inset-x-0 top-0 h-0.5 overflow-hidden"
        />
      ) : null}
      <div className="flex items-center justify-between gap-2 border-b border-border/70 px-3.5 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          {blindHidden ? (
            <span
              data-testid={`race-blind-badge-${index}`}
              className="inline-flex size-8 shrink-0 items-center justify-center rounded-full border border-border/80 bg-muted font-mono text-xs font-semibold text-muted-foreground"
            >
              {String.fromCharCode(65 + (index % 26))}
            </span>
          ) : (
            <button
              type="button"
              data-pelican-poke=""
              aria-hidden="true"
              tabIndex={-1}
              onClick={() => onPokeMember?.(result.memberKey)}
              className="pelican-interactive inline-flex shrink-0 cursor-pointer items-center justify-center rounded-full"
            >
              <RoomPelicanAvatar {...pelican} size="md" stage="overscan" />
            </button>
          )}
          <div className="min-w-0">
            <div className="flex items-center gap-1.5 text-xs">
              <span className="truncate font-mono font-semibold text-foreground">
                {blindHidden
                  ? gt("Contestant {label}", { label: String.fromCharCode(65 + (index % 26)) })
                  : `@${member?.alias ?? result.alias}`}
              </span>
              {result.rank !== null ? (
                <span className="rounded-full bg-muted px-1.5 py-0.5 font-mono text-3xs font-semibold text-foreground tabular-nums">
                  #{result.rank}
                </span>
              ) : null}
              {isWinner ? (
                <span className="inline-flex items-center gap-0.5 rounded-full bg-success/15 px-1.5 py-0.5 text-3xs font-semibold text-success">
                  <TrophyIcon className="size-2.5" />
                  <span>{gt("Winner")}</span>
                </span>
              ) : null}
            </div>
            <div className="flex flex-wrap items-center gap-1.5 text-3xs text-muted-foreground">
              {blindHidden ? (
                <span>{gt("Identity hidden")}</span>
              ) : isKnownProviderKind(provider) ? (
                <span className="inline-flex items-center gap-1">
                  <ProviderInstanceIcon
                    driverKind={provider}
                    displayName={modelId ?? provider}
                    size="compact"
                  />
                  {modelId ? <span className="max-w-28 truncate">{modelId}</span> : null}
                </span>
              ) : modelId ? (
                <span className="max-w-28 truncate">{modelId}</span>
              ) : null}
              {durationLabel ? <span className="tabular-nums">{durationLabel}</span> : null}
              {diffTotals && hasNonZeroStat(diffTotals) ? (
                <DiffStatLabel
                  additions={diffTotals.additions}
                  deletions={diffTotals.deletions}
                  layout="inline"
                  className="text-3xs"
                />
              ) : null}
            </div>
          </div>
        </div>

        {index < 4 ? (
          <span className="hidden shrink-0 rounded-full border border-border/70 bg-muted/50 px-2 py-0.5 font-mono text-3xs text-muted-foreground tabular-nums pointer-fine:inline-flex">
            {index + 1}
          </span>
        ) : null}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-3.5 py-3 text-sm leading-relaxed">
        {displayText ? (
          <ChatMarkdown
            text={displayText}
            cwd={undefined}
            environmentId={memberRef?.environmentId}
            threadRef={memberRef ?? undefined}
            isStreaming={isStreaming}
            onImageExpand={onExpandImage}
          />
        ) : (
          <p className="text-xs text-muted-foreground">
            {result.status === "failed"
              ? gt("This member failed to reply.")
              : result.status === "completed"
                ? gt("Completed without text output.")
                : gt("Waiting for reply...")}
          </p>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-1.5 border-t border-border/60 px-3 py-2">
        <div className="flex items-center gap-1.5">
          <Button
            size="xs"
            variant={isWinner ? "secondary" : "outline"}
            onClick={() => onPickWinner(result.memberKey)}
            aria-pressed={isWinner}
          >
            {isWinner ? <CheckCircle2Icon className="size-3" /> : <TrophyIcon className="size-3" />}
            <span>{isWinner ? gt("Selected") : gt("Pick winner")}</span>
          </Button>

          {!blindHidden && otherMembers.length > 0 && !isStreaming && displayText.length > 0 ? (
            <Menu>
              <MenuTrigger render={<Button size="xs" variant="ghost-muted" />}>
                <ForwardIcon className="size-3" />
                <span>{gt("Hand off")}</span>
              </MenuTrigger>
              <MenuPopup side="top" align="start" width="content">
                {otherMembers.map((target) => (
                  <MenuItem
                    key={target.key}
                    onClick={() =>
                      onHandoff(member?.alias ?? result.alias, displayText, target.alias)
                    }
                  >
                    @{target.alias}
                  </MenuItem>
                ))}
              </MenuPopup>
            </Menu>
          ) : null}
        </div>

        {!blindHidden && memberRef ? (
          <Button size="xs" variant="ghost-muted" onClick={() => onOpenMemberThread(memberRef)}>
            <ExternalLinkIcon className="size-3" />
            <span>{gt("Open thread")}</span>
          </Button>
        ) : null}
      </div>
    </article>
  );
});

export const RoomRaceBoard = memo(function RoomRaceBoard({
  pelicans,
  triggerWinner,
  onPokeMember,
  rounds,
  userMessagesById,
  members,
  memberTitles,
  defaultOwnerKey,
  visualByMemberKey,
  selectedRoundId,
  onSelectRound,
  onSelectWinner,
  onSynthesize,
  onHandoff,
  onOpenMemberThread,
  onExpandImage,
}: RoomRaceBoardProps) {
  const gt = useGT();
  const boardRef = useRef<HTMLElement>(null);
  const [blindMode, setBlindMode] = useState(false);
  const [revealedRoundIds, setRevealedRoundIds] = useState<ReadonlySet<string>>(() => new Set());
  const [confirmedWinner, setConfirmedWinner] = useState<{
    readonly roundId: string;
    readonly memberKey: string;
    readonly nonce: number;
  } | null>(null);
  const activeRound =
    rounds.find((round) => round.roundKey === selectedRoundId) ??
    rounds.findLast((round) => round.userMessageId === selectedRoundId) ??
    rounds.at(-1) ??
    null;
  const hasRound = activeRound !== null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- activates board shortcuts when the user opens Compare
  useEffect(() => {
    if (hasRound) boardRef.current?.focus({ preventScroll: true });
  }, [hasRound]);

  if (!activeRound) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
        <TrophyIcon className="size-8 text-muted-foreground/60" />
        <p className="text-sm font-semibold text-foreground">{gt("No parallel rounds yet")}</p>
        <p className="max-w-md text-xs text-muted-foreground">
          {gt(
            "Mention two or more members or @Everyone in one message to compare their replies side by side.",
          )}
        </p>
      </div>
    );
  }

  const memberMap = new Map(members.map((member) => [member.key, member]));
  const promptMessage = userMessagesById.get(activeRound.userMessageId);
  const isBlindHidden =
    blindMode &&
    activeRound.winnerMemberKey === null &&
    !revealedRoundIds.has(activeRound.roundKey);
  const completedReplyCount = activeRound.members.filter((entry) =>
    entry.assistantMessages.some((msg) => !msg.streaming && msg.text.trim().length > 0),
  ).length;
  const roundPelicans =
    pelicans.activeCue?.cue === "winner" && confirmedWinner?.roundId !== activeRound.roundKey
      ? { ...pelicans, activeCue: null }
      : pelicans;

  const handlePickMember = (memberKey: string) => {
    const nextWinner = activeRound.winnerMemberKey === memberKey ? null : memberKey;
    if (nextWinner !== null) {
      playWinnerWhoosh();
      triggerWinner(nextWinner);
      setConfirmedWinner((prev) => ({
        roundId: activeRound.roundKey,
        memberKey: nextWinner,
        nonce: (prev?.nonce ?? 0) + 1,
      }));
    } else {
      if (pelicans.activeCue?.cue === "winner" && pelicans.activeCue.memberKey === memberKey) {
        pelicans.onCueEnd(pelicans.activeCue.nonce);
      }
      setConfirmedWinner(null);
    }
    onSelectWinner(activeRound.userMessageId, nextWinner, activeRound.raceStepTag);
  };

  return (
    <section
      ref={boardRef}
      aria-label={gt("Compare")}
      tabIndex={0}
      className="scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto px-4 py-4 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none sm:px-8"
      onKeyDown={(event) => {
        if (
          event.repeat ||
          event.metaKey ||
          event.ctrlKey ||
          event.altKey ||
          event.defaultPrevented ||
          isEditableElement(event.target)
        )
          return;
        if (!/^[1-4]$/.test(event.key)) return;
        const candidate = activeRound.members[Number(event.key) - 1];
        if (!candidate) return;
        event.preventDefault();
        handlePickMember(candidate.memberKey);
      }}
    >
      <div className="mx-auto flex max-w-6xl flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-border/60 pb-3">
          <div className="min-w-0 flex-1">
            <div className="text-2xs font-medium text-muted-foreground">
              <span>{gt("Race prompt")}</span>
              <span className="hidden pointer-fine:inline">
                {" · "}
                {gt("Press 1–4 to pick winner")}
              </span>
            </div>
            <p className="truncate text-sm font-medium text-foreground">
              {promptMessage?.text
                ? truncateText(promptMessage.text, 140)
                : gt("Attachment-only prompt")}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              size="xs"
              variant={blindMode ? "secondary" : "outline"}
              data-testid="race-blind-mode-toggle"
              aria-pressed={blindMode}
              onClick={() => setBlindMode((prev) => !prev)}
            >
              {blindMode ? (
                <EyeOffIcon aria-hidden className="size-3" />
              ) : (
                <EyeIcon aria-hidden className="size-3" />
              )}
              <span>{gt("Blind mode")}</span>
            </Button>

            {isBlindHidden ? (
              <Button
                size="xs"
                variant="outline"
                data-testid="race-reveal-identities"
                onClick={() =>
                  setRevealedRoundIds((prev) => new Set(prev).add(activeRound.roundKey))
                }
              >
                <EyeIcon aria-hidden className="size-3" />
                <span>{gt("Reveal")}</span>
              </Button>
            ) : null}

            {onSynthesize ? (
              <Button
                size="xs"
                variant="default"
                data-testid="race-synthesize-button"
                disabled={completedReplyCount < 2}
                onClick={() => onSynthesize(activeRound.userMessageId, activeRound.raceStepTag)}
              >
                <CombineIcon aria-hidden className="size-3" />
                <span>{gt("Synthesize best of both")}</span>
              </Button>
            ) : null}

            {rounds.length > 1 ? (
              <div className="flex max-w-full flex-wrap items-center gap-1">
                {rounds.map((round, idx) => {
                  const isSelected = round.roundKey === activeRound.roundKey;
                  return (
                    <button
                      key={round.roundKey}
                      type="button"
                      aria-pressed={isSelected}
                      onClick={() => onSelectRound(round.roundKey)}
                      className={cn(
                        "rounded-full border px-2.5 py-1 text-2xs font-medium tabular-nums transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none",
                        isSelected
                          ? "border-primary/40 bg-primary/10 text-primary"
                          : "border-border bg-card text-muted-foreground hover:text-foreground",
                      )}
                    >
                      #{idx + 1}
                    </button>
                  );
                })}
              </div>
            ) : null}
          </div>
        </div>

        <div
          className={cn(
            "grid gap-3",
            activeRound.members.length === 2
              ? "grid-cols-1 lg:grid-cols-2"
              : "grid-cols-1 lg:grid-cols-2 xl:grid-cols-3",
          )}
        >
          {activeRound.members.map((result, index) => {
            const visual = visualByMemberKey?.get(result.memberKey);
            return (
              <RaceMemberCard
                key={result.memberKey}
                index={index}
                result={result}
                member={memberMap.get(result.memberKey)}
                allMembers={members}
                isWinner={activeRound.winnerMemberKey === result.memberKey}
                blindHidden={isBlindHidden}
                pelican={{
                  ...pelicanAvatarCueProps(result.memberKey, roundPelicans),
                  memberKey: result.memberKey,
                  accent: visual?.accent ?? memberMap.get(result.memberKey)?.accent ?? "blue",
                  alias: memberMap.get(result.memberKey)?.alias ?? result.alias,
                  title: memberTitles?.get(result.memberKey),
                  isRoomLeader: result.memberKey === defaultOwnerKey,
                  characterId: visual?.characterId,
                  mirrorX: visual?.mirrorX,
                  hueRotateDeg: visual?.hueRotateDeg,
                  customAvatarDataUrl: visual?.customAvatarDataUrl,
                }}
                confirmNonce={
                  confirmedWinner &&
                  confirmedWinner.roundId === activeRound.roundKey &&
                  confirmedWinner.memberKey === result.memberKey
                    ? confirmedWinner.nonce
                    : null
                }
                onPokeMember={onPokeMember}
                onPickWinner={handlePickMember}
                onHandoff={onHandoff}
                onOpenMemberThread={onOpenMemberThread}
                onExpandImage={onExpandImage}
              />
            );
          })}
        </div>
      </div>
    </section>
  );
});
