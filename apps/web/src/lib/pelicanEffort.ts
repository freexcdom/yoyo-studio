import {
  getDescriptorStringValue,
  isReasoningSelect,
  selectableProviderOptionChoices,
} from "@t3tools/client-runtime/model-traits";
import type { ModelSelection, ProviderOptionDescriptor } from "@t3tools/contracts";
import { msg } from "gt-react";

import { m, type MessageResolver } from "../i18n/messages";

export type PelicanEffortTier = "chill" | "focused" | "deep" | "turbo" | "overdrive";

export const PELICAN_EFFORT_TIERS: readonly PelicanEffortTier[] = [
  "chill",
  "focused",
  "deep",
  "turbo",
  "overdrive",
];

/**
 * Interactive animation sleeps within 2 seconds after pointer/keyboard input ends so the
 * composer never runs a continuous requestAnimationFrame loop on high-refresh displays.
 */
export const PELICAN_EFFORT_IDLE_SLEEP_MS = 1_800;

export interface PelicanEffortMotionInput {
  readonly isInteracting: boolean;
  readonly elapsedSinceInteractionMs: number;
  readonly prefersReducedMotion: boolean;
}

export function shouldRunPelicanEffortMotion(input: PelicanEffortMotionInput): boolean {
  if (input.prefersReducedMotion) return false;
  if (input.isInteracting) return true;
  return (
    Number.isFinite(input.elapsedSinceInteractionMs) &&
    input.elapsedSinceInteractionMs >= 0 &&
    input.elapsedSinceInteractionMs < PELICAN_EFFORT_IDLE_SLEEP_MS
  );
}

export interface PelicanEffortStop {
  readonly id: string;
  readonly label: string;
  readonly description?: string | undefined;
  readonly isDefault: boolean;
  readonly index: number;
  readonly percent: number;
  readonly tier: PelicanEffortTier;
  readonly moodLabel: string;
  readonly intensity: number;
}

export interface PelicanEffortSliderModel {
  readonly descriptorId: string;
  readonly descriptorLabel: string;
  readonly stops: readonly PelicanEffortStop[];
  readonly activeIndex: number;
  readonly activeStop: PelicanEffortStop | null;
  readonly activeValue: string | null;
  readonly canSlide: boolean;
  readonly disabled: boolean;
  readonly lockedByPrompt: boolean;
  readonly fallbackLabel: string | null;
}

export interface BuildPelicanEffortSliderInput {
  readonly descriptor: ProviderOptionDescriptor | null | undefined;
  readonly currentValue?: string | null | undefined;
  readonly modelSelection?: ModelSelection | null | undefined;
  readonly reportedModelSelection?: ModelSelection | null | undefined;
  readonly disabled?: boolean | undefined;
  readonly lockedByPrompt?: boolean | undefined;
  readonly lockedFallbackLabel?: string | null | undefined;
  readonly resolve?: MessageResolver | undefined;
}

const KNOWN_TIER_BY_ID: Readonly<Record<string, PelicanEffortTier>> = {
  off: "chill",
  none: "chill",
  minimal: "chill",
  low: "chill",
  fast: "chill",
  default: "chill",
  medium: "focused",
  moderate: "focused",
  balanced: "focused",
  normal: "focused",
  standard: "focused",
  high: "deep",
  thinking: "deep",
  extended: "deep",
  xhigh: "turbo",
  extra_high: "turbo",
  "extra-high": "turbo",
  very_high: "turbo",
  "very-high": "turbo",
  max: "overdrive",
  ultra: "overdrive",
  ultrathink: "overdrive",
  ultracode: "overdrive",
  maximum: "overdrive",
};

const TIER_INTENSITY: Readonly<Record<PelicanEffortTier, number>> = {
  chill: 0.2,
  focused: 0.45,
  deep: 0.7,
  turbo: 0.88,
  overdrive: 1,
};

export function getPelicanEffortMoodLabel(
  tier: PelicanEffortTier,
  resolve: MessageResolver = m,
): string {
  switch (tier) {
    case "chill":
      return resolve(msg("Cruise", { $context: "pelican effort tier: low reasoning" }));
    case "focused":
      return resolve(msg("Focused", { $context: "pelican effort tier: medium reasoning" }));
    case "deep":
      return resolve(msg("Deep Dive", { $context: "pelican effort tier: high reasoning" }));
    case "turbo":
      return resolve(msg("Turbo", { $context: "pelican effort tier: extra high reasoning" }));
    case "overdrive":
      return resolve(msg("Overdrive", { $context: "pelican effort tier: maximum reasoning" }));
  }
}

export function resolvePelicanEffortTier(
  optionId: string,
  index: number,
  total: number,
): PelicanEffortTier {
  const normalized = optionId.trim().toLowerCase();
  const known = KNOWN_TIER_BY_ID[normalized];
  if (known !== undefined) return known;
  if (total <= 1) return "focused";
  const clampedRatio = Math.max(0, Math.min(1, index / (total - 1)));
  const tierIndex = Math.round(clampedRatio * (PELICAN_EFFORT_TIERS.length - 1));
  return PELICAN_EFFORT_TIERS[tierIndex] ?? "focused";
}

export function clampPelicanEffortIndex(index: number, stopCount: number): number {
  if (stopCount <= 0) return -1;
  if (!Number.isFinite(index)) return 0;
  return Math.max(0, Math.min(stopCount - 1, Math.round(index)));
}

export function resolvePelicanEffortIndexFromRatio(ratio: number, stopCount: number): number {
  if (stopCount <= 0) return -1;
  if (stopCount === 1) return 0;
  if (!Number.isFinite(ratio)) return 0;
  const clamped = Math.max(0, Math.min(1, ratio));
  return Math.round(clamped * (stopCount - 1));
}

export function buildPelicanEffortSliderModel(
  input: BuildPelicanEffortSliderInput,
): PelicanEffortSliderModel | null {
  const { descriptor } = input;
  if (!descriptor || !isReasoningSelect(descriptor)) return null;

  const resolve = input.resolve ?? m;
  const choices = selectableProviderOptionChoices(descriptor);
  if (choices.length === 0) return null;

  const stops: PelicanEffortStop[] = choices.map((choice, index) => {
    const tier = resolvePelicanEffortTier(choice.id, index, choices.length);
    const percent = choices.length === 1 ? 0 : Math.round((index / (choices.length - 1)) * 100);
    return {
      id: choice.id,
      label: choice.label,
      ...(choice.description !== undefined ? { description: choice.description } : {}),
      isDefault: choice.isDefault === true,
      index,
      percent,
      tier,
      moodLabel: getPelicanEffortMoodLabel(tier, resolve),
      intensity: TIER_INTENSITY[tier],
    };
  });

  const resolvedValue =
    input.currentValue !== undefined
      ? input.currentValue
      : getDescriptorStringValue(descriptor, input.modelSelection, input.reportedModelSelection);
  const activeIndex =
    resolvedValue !== null ? stops.findIndex((stop) => stop.id === resolvedValue) : -1;
  const activeStop = activeIndex >= 0 ? (stops[activeIndex] ?? null) : null;
  const lockedByPrompt = input.lockedByPrompt === true;
  const disabled = input.disabled === true || lockedByPrompt;

  let fallbackLabel: string | null = null;
  if (lockedByPrompt && input.lockedFallbackLabel) {
    fallbackLabel = input.lockedFallbackLabel;
  } else if (activeStop === null && resolvedValue !== null) {
    fallbackLabel =
      descriptor.options.find((option) => option.id === resolvedValue)?.label ?? resolvedValue;
  }

  return {
    descriptorId: descriptor.id,
    descriptorLabel: descriptor.label,
    stops,
    activeIndex,
    activeStop,
    activeValue: resolvedValue,
    canSlide: !disabled && stops.length >= 2,
    disabled,
    lockedByPrompt,
    fallbackLabel,
  };
}

export function stepPelicanEffortByKey(
  model: PelicanEffortSliderModel,
  key: string,
): PelicanEffortStop | null {
  if (!model.canSlide || model.stops.length < 2) return null;
  const current = model.activeIndex >= 0 ? model.activeIndex : 0;
  let nextIndex: number;
  switch (key) {
    case "ArrowRight":
    case "ArrowUp":
      nextIndex = clampPelicanEffortIndex(current + 1, model.stops.length);
      break;
    case "ArrowLeft":
    case "ArrowDown":
      nextIndex = clampPelicanEffortIndex(current - 1, model.stops.length);
      break;
    case "PageUp":
      nextIndex = clampPelicanEffortIndex(current + 2, model.stops.length);
      break;
    case "PageDown":
      nextIndex = clampPelicanEffortIndex(current - 2, model.stops.length);
      break;
    case "Home":
      nextIndex = 0;
      break;
    case "End":
      nextIndex = model.stops.length - 1;
      break;
    default:
      return null;
  }
  if (nextIndex === model.activeIndex) return null;
  return model.stops[nextIndex] ?? null;
}
