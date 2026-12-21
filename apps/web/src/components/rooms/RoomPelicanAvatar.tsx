import { memo, type CSSProperties } from "react";
import { cn } from "~/lib/utils";
import type { RoomMemberAccent } from "~/state/rooms/types";
import {
  CHARACTER_BY_ID,
  isSafeCustomAvatarDataUrl,
  resolveCharacterIdentity,
  type CharacterId,
} from "./characterIdentity";
import {
  PELICAN_ACCENT_PALETTES,
  derivePelicanGenes,
  type PelicanActionCue,
  type PelicanRestingPose,
} from "./pelicanGenes";

export type PelicanAvatarSize = "xs" | "sm" | "md" | "lg";
export type PelicanAvatarStage = "static" | "overscan";

const STATIC_BOX_CLASS: Readonly<Record<PelicanAvatarSize, string>> = {
  xs: "size-4.5",
  sm: "size-6",
  md: "size-7",
  lg: "size-11",
};

const STATIC_SIZE_PX = { xs: 18, sm: 24, md: 28, lg: 44 } as const;

const OVERSCAN_BOX_CLASS: Readonly<Record<PelicanAvatarSize, string>> = {
  xs: "size-5",
  sm: "size-7",
  md: "size-8",
  lg: "size-12",
};

const ACTIVE_WORK_POSES: ReadonlySet<PelicanRestingPose> = new Set([
  "file_search",
  "web_search",
  "file_change",
  "command_execution",
  "reasoning",
  "subagent",
  "compaction",
  "streaming",
  "relay",
]);

function renderStatusBadge(pose: PelicanRestingPose, size: PelicanAvatarSize, accentColor: string) {
  if (pose === "none") return null;

  const isTiny = size === "xs";
  if (pose === "approval" || pose === "input") {
    return (
      <span
        aria-hidden="true"
        data-pelican-status-badge={pose}
        className={cn(
          "absolute -right-0.5 -bottom-0.5 inline-flex items-center justify-center rounded-full bg-warning font-bold text-warning-foreground ring-1 ring-background",
          isTiny ? "size-2" : "size-3 text-3xs leading-none",
        )}
      >
        {isTiny ? null : pose === "approval" ? "!" : "?"}
      </span>
    );
  }

  if (pose === "error") {
    return (
      <span
        aria-hidden="true"
        data-pelican-status-badge="error"
        className={cn(
          "absolute -right-0.5 -bottom-0.5 inline-flex items-center justify-center rounded-full bg-error font-bold text-error-foreground ring-1 ring-background",
          isTiny ? "size-2" : "size-3 text-3xs leading-none",
        )}
      >
        {isTiny ? null : "×"}
      </span>
    );
  }

  if (pose === "offline") {
    return (
      <span
        aria-hidden="true"
        data-pelican-status-badge="offline"
        className={cn(
          "absolute -right-0.5 -bottom-0.5 rounded-full bg-muted-foreground/75 ring-1 ring-background",
          isTiny ? "size-1.5" : "size-2",
        )}
      />
    );
  }

  if (ACTIVE_WORK_POSES.has(pose)) {
    return (
      <span
        aria-hidden="true"
        data-pelican-status-badge={pose}
        className={cn(
          "absolute -right-0.5 -bottom-0.5 rounded-full ring-1 ring-background",
          isTiny ? "size-1.5" : "size-2",
        )}
        style={{ backgroundColor: accentColor }}
      />
    );
  }

  return null;
}

export interface RoomPelicanAvatarProps {
  readonly memberKey: string;
  readonly accent?: RoomMemberAccent | undefined;
  readonly alias?: string | null | undefined;
  readonly title?: string | null | undefined;
  readonly isRoomLeader?: boolean | undefined;
  readonly characterId?: CharacterId | undefined;
  readonly mirrorX?: boolean | undefined;
  readonly hueRotateDeg?: number | undefined;
  readonly customAvatarDataUrl?: string | undefined;
  readonly size?: PelicanAvatarSize;
  readonly stage?: PelicanAvatarStage;
  readonly cue?: PelicanActionCue;
  readonly cueNonce?: number;
  readonly restingPose?: PelicanRestingPose;
  readonly compactSlot?: boolean;
  readonly sidebarThumbnail?: boolean;
  readonly atlasId?: string;
  readonly onCueEnd?: () => void;
  readonly className?: string;
}

export const RoomPelicanAvatar = memo(function RoomPelicanAvatar({
  memberKey,
  accent,
  alias,
  title,
  isRoomLeader,
  characterId,
  mirrorX = false,
  hueRotateDeg = 0,
  customAvatarDataUrl,
  size = "sm",
  stage = "static",
  cue = "idle",
  cueNonce = 0,
  restingPose = "none",
  compactSlot = false,
  sidebarThumbnail = false,
  onCueEnd,
  className,
}: RoomPelicanAvatarProps) {
  const character =
    characterId !== undefined
      ? CHARACTER_BY_ID[characterId]
      : resolveCharacterIdentity({ memberKey, alias, title, isRoomLeader });
  const safeCustomUrl = isSafeCustomAvatarDataUrl(customAvatarDataUrl)
    ? customAvatarDataUrl
    : undefined;
  const effectiveAccent = accent ?? character.accent;
  const palette = PELICAN_ACCENT_PALETTES[effectiveAccent];
  const isOffline = cue === "offline" || restingPose === "offline";
  const isAnimated = stage === "overscan" && cue !== "idle" && cue !== "offline";
  const effectiveRestingPose: PelicanRestingPose = isAnimated
    ? "none"
    : isOffline
      ? "offline"
      : restingPose;

  const overscan = stage === "overscan";
  const boxClass = overscan && !compactSlot ? OVERSCAN_BOX_CLASS[size] : STATIC_BOX_CLASS[size];
  const tempoScale = isAnimated ? derivePelicanGenes(memberKey).tempoScale : 1;

  const ringColor = isOffline
    ? "#64748b"
    : effectiveRestingPose === "error"
      ? "#fb7185"
      : effectiveRestingPose === "approval" || effectiveRestingPose === "input"
        ? "#fbbf24"
        : palette.ring;

  const portholeStyle: CSSProperties = {
    background: `radial-gradient(circle at 50% 34%, ${palette.bgInner} 0%, ${palette.bgOuter} 100%)`,
    boxShadow: `inset 0 0 0 1.5px ${ringColor}`,
  };

  const applySpriteVariant = safeCustomUrl === undefined;
  const imgFilters: string[] = [];
  if (isOffline && !sidebarThumbnail) imgFilters.push("grayscale(1)");
  if (!sidebarThumbnail && applySpriteVariant && hueRotateDeg !== 0) {
    imgFilters.push(`hue-rotate(${hueRotateDeg}deg)`);
  }
  const imgStyle: CSSProperties | undefined =
    (applySpriteVariant && mirrorX) || imgFilters.length > 0
      ? {
          ...(applySpriteVariant && mirrorX ? { transform: "scaleX(-1)" } : {}),
          ...(imgFilters.length > 0 ? { filter: imgFilters.join(" ") } : {}),
        }
      : undefined;
  const image = (
    <img
      src={safeCustomUrl ?? character.imageUrl}
      alt=""
      decoding="async"
      loading={sidebarThumbnail ? "lazy" : undefined}
      width={sidebarThumbnail ? STATIC_SIZE_PX[size] : undefined}
      height={sidebarThumbnail ? STATIC_SIZE_PX[size] : undefined}
      draggable={false}
      style={imgStyle}
      className={cn(
        "size-full object-cover",
        sidebarThumbnail && "rounded-full",
        safeCustomUrl ? "object-center" : "object-top",
        isOffline && "opacity-55",
      )}
    />
  );

  return (
    <span
      aria-hidden="true"
      data-pelican-avatar=""
      data-character-id={character.id}
      data-member-key={memberKey}
      data-mirror-x={applySpriteVariant && mirrorX ? "true" : undefined}
      data-custom-avatar={safeCustomUrl ? "true" : undefined}
      data-pelican-cue={isAnimated ? cue : isOffline ? "offline" : "idle"}
      data-pelican-stage={stage}
      data-pelican-pose={effectiveRestingPose}
      style={
        sidebarThumbnail
          ? ({ background: portholeStyle.background, "--pelican-ring": ringColor } as CSSProperties)
          : undefined
      }
      className={cn(
        "relative inline-flex shrink-0 items-center justify-center select-none pointer-events-none",
        boxClass,
        sidebarThumbnail &&
          "rounded-full after:absolute after:inset-0 after:rounded-full after:ring-1 after:ring-inset after:ring-(--pelican-ring)",
        className,
      )}
    >
      {sidebarThumbnail ? (
        image
      ) : (
        <span
          key={isAnimated ? `${cue}-${cueNonce}` : "static"}
          className={cn(
            "relative inline-flex size-full items-center justify-center",
            isAnimated && "pelican-rig",
          )}
          data-cue={isAnimated ? cue : undefined}
          style={
            isAnimated ? ({ "--pelican-tempo": String(tempoScale) } as CSSProperties) : undefined
          }
          onAnimationEnd={
            isAnimated && onCueEnd
              ? (event) => {
                  if (
                    event.target instanceof Element &&
                    event.target.classList.contains("pelican-actor")
                  ) {
                    onCueEnd();
                  }
                }
              : undefined
          }
        >
          <span
            className="pelican-actor relative inline-flex size-full overflow-hidden rounded-full"
            style={portholeStyle}
          >
            {image}
          </span>
        </span>
      )}
      {renderStatusBadge(effectiveRestingPose, size, palette.fx)}
    </span>
  );
});
