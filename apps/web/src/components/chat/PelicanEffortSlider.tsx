import { useGT } from "gt-react";
import { LockIcon } from "lucide-react";
import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";

import characterBossPelicanUrl from "~/assets/rooms/office/character-boss-pelican.png";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import {
  PELICAN_EFFORT_IDLE_SLEEP_MS,
  resolvePelicanEffortIndexFromRatio,
  shouldRunPelicanEffortMotion,
  stepPelicanEffortByKey,
  type PelicanEffortSliderModel,
  type PelicanEffortTier,
} from "~/lib/pelicanEffort";
import { cn } from "~/lib/utils";

const TIER_VISUALS: Readonly<
  Record<
    PelicanEffortTier,
    {
      readonly fillClass: string;
      readonly thumbClass: string;
      readonly badgeClass: string;
      readonly auraClass: string;
      readonly restTiltDeg: number;
      readonly restScale: number;
      readonly energy: number;
    }
  >
> = {
  chill: {
    fillClass: "bg-success",
    thumbClass: "border-success bg-background shadow-xs",
    badgeClass: "bg-success/10 text-success-foreground",
    auraClass: "border-success/25 bg-success/10",
    restTiltDeg: -4,
    restScale: 0.96,
    energy: 0.35,
  },
  focused: {
    fillClass: "bg-info",
    thumbClass: "border-info bg-background shadow-xs",
    badgeClass: "bg-info/10 text-info-foreground",
    auraClass: "border-info/25 bg-info/10",
    restTiltDeg: 0,
    restScale: 1,
    energy: 0.55,
  },
  deep: {
    fillClass: "bg-primary",
    thumbClass: "border-primary bg-background shadow-xs",
    badgeClass: "bg-primary/12 text-foreground",
    auraClass: "border-primary/30 bg-primary/10",
    restTiltDeg: 3,
    restScale: 1.03,
    energy: 0.75,
  },
  turbo: {
    fillClass: "bg-warning",
    thumbClass: "border-warning bg-background shadow-xs",
    badgeClass: "bg-warning/15 text-warning-foreground",
    auraClass: "border-warning/35 bg-warning/12",
    restTiltDeg: 6,
    restScale: 1.06,
    energy: 0.95,
  },
  overdrive: {
    fillClass: "bg-destructive",
    thumbClass: "border-destructive bg-background shadow-xs",
    badgeClass: "bg-destructive/15 text-destructive-foreground",
    auraClass: "border-destructive/40 bg-destructive/12",
    restTiltDeg: 9,
    restScale: 1.09,
    energy: 1.2,
  },
};

export interface PelicanEffortSliderProps {
  readonly model: PelicanEffortSliderModel;
  readonly onSelectStop: (stopId: string) => void;
  readonly className?: string;
}

export function PelicanEffortSlider({ model, onSelectStop, className }: PelicanEffortSliderProps) {
  const gt = useGT();
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const trackRef = useRef<HTMLDivElement>(null);
  const mascotRef = useRef<HTMLDivElement>(null);
  const rafIdRef = useRef<number | null>(null);
  const isInteractingRef = useRef(false);
  const lastInteractionAtRef = useRef<number | null>(null);
  const motionTargetRef = useRef<{
    readonly energy: number;
    readonly restScale: number;
    readonly restTiltDeg: number;
    readonly restTransform: string;
  } | null>(null);
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [isMotionActive, setIsMotionActive] = useState(false);

  const effectiveIndex =
    dragIndex !== null && dragIndex >= 0 && dragIndex < model.stops.length
      ? dragIndex
      : model.activeIndex;
  const activeStop =
    effectiveIndex >= 0 ? (model.stops[effectiveIndex] ?? model.activeStop) : model.activeStop;
  const activeTier: PelicanEffortTier = activeStop?.tier ?? "focused";
  const visual = TIER_VISUALS[activeTier];
  const restTransform = `scale(${visual.restScale}) rotate(${visual.restTiltDeg}deg)`;
  const fillPercent = activeStop ? activeStop.percent : model.stops.length === 1 ? 100 : 0;
  const motionActive = isMotionActive && !prefersReducedMotion;

  const kickMotionLoop = (tier: PelicanEffortTier) => {
    const nextVisual = TIER_VISUALS[tier];
    const nextTarget = {
      energy: nextVisual.energy,
      restScale: nextVisual.restScale,
      restTiltDeg: nextVisual.restTiltDeg,
      restTransform: `scale(${nextVisual.restScale}) rotate(${nextVisual.restTiltDeg}deg)`,
    };
    motionTargetRef.current = nextTarget;

    if (prefersReducedMotion) {
      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
      if (mascotRef.current) {
        mascotRef.current.style.transform = nextTarget.restTransform;
      }
      setIsMotionActive(false);
      return;
    }
    lastInteractionAtRef.current = performance.now();
    setIsMotionActive(true);
    if (rafIdRef.current !== null) return;

    const tick = (now: number) => {
      const target = motionTargetRef.current ?? nextTarget;
      const startedAt = lastInteractionAtRef.current ?? now;
      const elapsed = Math.max(0, now - startedAt);
      const keepRunning = shouldRunPelicanEffortMotion({
        isInteracting: isInteractingRef.current,
        elapsedSinceInteractionMs: elapsed,
        prefersReducedMotion,
      });
      if (!keepRunning) {
        rafIdRef.current = null;
        if (mascotRef.current) {
          mascotRef.current.style.transform = target.restTransform;
        }
        setIsMotionActive(false);
        return;
      }

      if (mascotRef.current) {
        const decay = isInteractingRef.current
          ? 1
          : Math.max(0, 1 - elapsed / PELICAN_EFFORT_IDLE_SLEEP_MS);
        const phase = (elapsed / 1_000) * (7 + target.energy * 5);
        const bobY = -Math.sin(phase) * (2.2 * target.energy * decay);
        const wobbleDeg = Math.cos(phase * 1.15) * (4.5 * target.energy * decay);
        const pulseScale = target.restScale + Math.sin(phase) * (0.03 * target.energy * decay);
        mascotRef.current.style.transform = `translateY(${bobY.toFixed(2)}px) scale(${pulseScale.toFixed(3)}) rotate(${(target.restTiltDeg + wobbleDeg).toFixed(2)}deg)`;
      }
      rafIdRef.current = requestAnimationFrame(tick);
    };

    rafIdRef.current = requestAnimationFrame(tick);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- stops any active requestAnimationFrame loop immediately when prefers-reduced-motion turns on
  useEffect(() => {
    if (!prefersReducedMotion) return;
    if (rafIdRef.current !== null) {
      cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
    if (mascotRef.current && motionTargetRef.current) {
      mascotRef.current.style.transform = motionTargetRef.current.restTransform;
    }
  }, [prefersReducedMotion]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels any in-flight requestAnimationFrame loop on unmount
  useEffect(() => {
    return () => {
      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
    };
  }, []);

  const indexFromPointerClientX = (clientX: number): number => {
    const rect = trackRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return effectiveIndex >= 0 ? effectiveIndex : 0;
    const ratio = (clientX - rect.left) / rect.width;
    return resolvePelicanEffortIndexFromRatio(ratio, model.stops.length);
  };

  const commitStopByIndex = (nextIndex: number) => {
    const stop = model.stops[nextIndex];
    if (!stop) return;
    kickMotionLoop(stop.tier);
    if (stop.id !== model.activeValue) {
      onSelectStop(stop.id);
    }
  };

  const handleTrackPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!model.canSlide || event.button !== 0) return;
    event.preventDefault();
    isInteractingRef.current = true;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    const nextIndex = indexFromPointerClientX(event.clientX);
    setDragIndex(nextIndex);
    commitStopByIndex(nextIndex);
    event.currentTarget.focus({ preventScroll: true });
  };

  const handleTrackPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!isInteractingRef.current || !model.canSlide) return;
    const nextIndex = indexFromPointerClientX(event.clientX);
    setDragIndex(nextIndex);
    commitStopByIndex(nextIndex);
  };

  const endPointerDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!isInteractingRef.current) return;
    isInteractingRef.current = false;
    setDragIndex(null);
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    lastInteractionAtRef.current = performance.now();
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!model.canSlide) return;
    const nextStop = stepPelicanEffortByKey(model, event.key);
    if (!nextStop) return;
    event.preventDefault();
    event.stopPropagation();
    kickMotionLoop(nextStop.tier);
    onSelectStop(nextStop.id);
  };

  const displayLabel = activeStop?.label ?? model.fallbackLabel ?? model.descriptorLabel;
  const moodLabel = model.lockedByPrompt
    ? gt("Prompt locked", { $context: "effort level locked by prompt text" })
    : (activeStop?.moodLabel ?? gt("Fixed", { $context: "single fixed effort level" }));

  return (
    <div
      data-pelican-effort-slider="true"
      data-pelican-tier={activeTier}
      data-pelican-motion-active={motionActive ? "true" : "false"}
      data-pelican-locked={model.lockedByPrompt ? "true" : undefined}
      className={cn(
        "mt-1.5 flex flex-col gap-2 rounded-lg border border-border/70 bg-background/70 p-2.5",
        model.disabled && "opacity-75",
        className,
      )}
    >
      <div className="flex items-center gap-2.5">
        <div
          className={cn(
            "relative flex size-10 shrink-0 items-center justify-center overflow-hidden rounded-lg border transition-colors duration-200",
            visual.auraClass,
          )}
        >
          <div
            ref={mascotRef}
            data-pelican-mascot="true"
            className="flex size-8 items-center justify-center transition-transform duration-150 motion-reduce:transition-none"
            style={{ transform: restTransform }}
          >
            <img
              src={characterBossPelicanUrl}
              alt=""
              aria-hidden="true"
              draggable={false}
              className="size-8 select-none object-contain"
            />
          </div>
        </div>

        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-1.5">
            <span className="truncate text-xs font-medium text-foreground">{displayLabel}</span>
            <span
              data-pelican-mood-badge="true"
              className={cn(
                "inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-xs font-medium leading-none",
                visual.badgeClass,
              )}
            >
              {model.lockedByPrompt ? <LockIcon aria-hidden="true" className="size-2.5" /> : null}
              <span>{moodLabel}</span>
            </span>
          </div>
          <div className="mt-0.5 truncate text-xs text-muted-foreground">
            {model.lockedByPrompt
              ? gt("Controlled by prompt")
              : model.stops.length <= 1
                ? gt("Single level supported")
                : gt("Drag or use arrow keys")}
          </div>
        </div>
      </div>

      <div
        ref={trackRef}
        role="slider"
        tabIndex={model.canSlide ? 0 : -1}
        aria-label={gt("{label} slider", { label: model.descriptorLabel })}
        aria-valuemin={0}
        aria-valuemax={Math.max(0, model.stops.length - 1)}
        aria-valuenow={Math.max(0, effectiveIndex)}
        aria-valuetext={`${displayLabel} (${moodLabel})`}
        aria-disabled={model.canSlide ? undefined : true}
        data-pelican-slider-track="true"
        className={cn(
          "relative flex h-6 touch-none items-center rounded-md px-1 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
          model.canSlide ? "cursor-pointer" : "cursor-not-allowed",
        )}
        onPointerDown={handleTrackPointerDown}
        onPointerMove={handleTrackPointerMove}
        onPointerUp={endPointerDrag}
        onPointerCancel={endPointerDrag}
        onKeyDown={handleKeyDown}
      >
        <div className="relative h-1.5 w-full rounded-full bg-muted">
          <div
            data-pelican-slider-fill="true"
            className={cn(
              "absolute inset-y-0 left-0 rounded-full transition-[width,background-color] duration-150 motion-reduce:transition-none",
              visual.fillClass,
            )}
            style={{ width: `${fillPercent}%` }}
          />
          {model.stops.map((stop) => {
            const isSelected = stop.index === effectiveIndex;
            const isReached = effectiveIndex >= 0 && stop.index <= effectiveIndex;
            return (
              <span
                key={stop.id}
                data-pelican-stop={stop.id}
                data-pelican-stop-active={isSelected ? "true" : undefined}
                aria-hidden="true"
                className={cn(
                  "pointer-events-none absolute top-1/2 size-2 -translate-x-1/2 -translate-y-1/2 rounded-full border transition-colors duration-150",
                  isReached ? "border-background bg-foreground/70" : "border-border bg-background",
                )}
                style={{ left: `${stop.percent}%` }}
              />
            );
          })}
          {model.stops.length > 0 ? (
            <span
              data-pelican-slider-thumb="true"
              aria-hidden="true"
              className={cn(
                "pointer-events-none absolute top-1/2 size-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 transition-[left,border-color] duration-150 motion-reduce:transition-none",
                visual.thumbClass,
              )}
              style={{ left: `${fillPercent}%` }}
            />
          ) : null}
        </div>
      </div>

      {model.stops.length > 1 ? (
        <div className="flex items-center justify-between gap-1 text-xs text-muted-foreground">
          <span className="truncate">{model.stops[0]?.label}</span>
          <span className="truncate text-right">{model.stops.at(-1)?.label}</span>
        </div>
      ) : null}
    </div>
  );
}
