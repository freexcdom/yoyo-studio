import type { ProviderOptionDescriptor } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildPelicanEffortSliderModel,
  clampPelicanEffortIndex,
  getPelicanEffortMoodLabel,
  PELICAN_EFFORT_IDLE_SLEEP_MS,
  PELICAN_EFFORT_TIERS,
  resolvePelicanEffortIndexFromRatio,
  resolvePelicanEffortTier,
  shouldRunPelicanEffortMotion,
  stepPelicanEffortByKey,
} from "./pelicanEffort";

const CODEX_DESCRIPTOR: ProviderOptionDescriptor = {
  id: "reasoningEffort",
  label: "Reasoning",
  type: "select",
  role: "reasoning",
  currentValue: "high",
  options: [
    { id: "low", label: "Low" },
    { id: "medium", label: "Medium", isDefault: true },
    { id: "high", label: "High" },
    { id: "xhigh", label: "Extra High" },
    { id: "max", label: "Max" },
  ],
};

const ANTIGRAVITY_DESCRIPTOR: ProviderOptionDescriptor = {
  id: "thinking_level",
  label: "Thinking Level",
  type: "select",
  role: "reasoning",
  currentValue: "medium",
  options: [
    { id: "low", label: "Low" },
    { id: "medium", label: "Medium" },
    { id: "high", label: "High" },
    { id: "xhigh", label: "XHigh" },
  ],
};

const CLAUDE_DESCRIPTOR: ProviderOptionDescriptor = {
  id: "effort",
  label: "Effort",
  type: "select",
  role: "reasoning",
  currentValue: "high",
  promptInjectedValues: ["ultrathink"],
  options: [
    { id: "low", label: "Low" },
    { id: "medium", label: "Medium" },
    { id: "high", label: "High" },
    { id: "max", label: "Max" },
    { id: "ultrathink", label: "Ultrathink" },
  ],
};

describe("pelicanEffort", () => {
  it("maps Codex, Antigravity, Claude, and custom provider descriptors strictly to supported options", () => {
    expect(PELICAN_EFFORT_TIERS).toEqual(["chill", "focused", "deep", "turbo", "overdrive"]);
    expect(getPelicanEffortMoodLabel("deep")).toBe("Deep Dive");

    const codex = buildPelicanEffortSliderModel({ descriptor: CODEX_DESCRIPTOR });
    expect(codex).not.toBeNull();
    expect(codex?.stops.map((stop) => [stop.id, stop.tier, stop.percent])).toEqual([
      ["low", "chill", 0],
      ["medium", "focused", 25],
      ["high", "deep", 50],
      ["xhigh", "turbo", 75],
      ["max", "overdrive", 100],
    ]);
    expect(codex?.activeStop?.id).toBe("high");
    expect(codex?.canSlide).toBe(true);

    const ag = buildPelicanEffortSliderModel({ descriptor: ANTIGRAVITY_DESCRIPTOR });
    expect(ag?.stops.map((stop) => stop.id)).toEqual(["low", "medium", "high", "xhigh"]);
    expect(ag?.stops.map((stop) => stop.tier)).toEqual(["chill", "focused", "deep", "turbo"]);
    expect(ag?.activeIndex).toBe(1);

    // Prompt-injected values such as `ultrathink` must NEVER appear as selectable slider stops.
    const claude = buildPelicanEffortSliderModel({
      descriptor: CLAUDE_DESCRIPTOR,
      currentValue: "ultrathink",
      lockedByPrompt: true,
      lockedFallbackLabel: "Ultrathink",
    });
    expect(claude?.stops.map((stop) => stop.id)).toEqual(["low", "medium", "high", "max"]);
    expect(claude?.activeIndex).toBe(-1);
    expect(claude?.canSlide).toBe(false);
    expect(claude?.lockedByPrompt).toBe(true);
    expect(claude?.fallbackLabel).toBe("Ultrathink");

    // Unknown custom level ids interpolate across the 5 semantic pelican tiers cleanly.
    expect(resolvePelicanEffortTier("tier_alpha", 0, 3)).toBe("chill");
    expect(resolvePelicanEffortTier("tier_beta", 1, 3)).toBe("deep");
    expect(resolvePelicanEffortTier("tier_gamma", 2, 3)).toBe("overdrive");
  });

  it("degrades gracefully for non-reasoning, empty, single-option, and disabled descriptors", () => {
    expect(buildPelicanEffortSliderModel({ descriptor: null })).toBeNull();
    expect(
      buildPelicanEffortSliderModel({
        descriptor: {
          id: "serviceTier",
          label: "Speed",
          type: "select",
          currentValue: "default",
          options: [
            { id: "default", label: "Standard" },
            { id: "priority", label: "Fast" },
          ],
        },
      }),
    ).toBeNull();
    expect(
      buildPelicanEffortSliderModel({
        descriptor: {
          id: "reasoningEffort",
          label: "Reasoning",
          type: "select",
          role: "reasoning",
          options: [],
        },
      }),
    ).toBeNull();

    const single = buildPelicanEffortSliderModel({
      descriptor: {
        id: "reasoningEffort",
        label: "Reasoning",
        type: "select",
        role: "reasoning",
        currentValue: "high",
        options: [{ id: "high", label: "High" }],
      },
    });
    expect(single?.stops).toHaveLength(1);
    expect(single?.stops[0]?.percent).toBe(0);
    expect(single?.canSlide).toBe(false);

    const disabled = buildPelicanEffortSliderModel({
      descriptor: CODEX_DESCRIPTOR,
      disabled: true,
    });
    expect(disabled?.canSlide).toBe(false);
    expect(stepPelicanEffortByKey(disabled!, "ArrowRight")).toBeNull();
  });

  it("clamps keyboard stepping and pointer ratios within valid stop boundaries", () => {
    const model = buildPelicanEffortSliderModel({
      descriptor: CODEX_DESCRIPTOR,
      currentValue: "high",
    })!;

    expect(stepPelicanEffortByKey(model, "ArrowRight")?.id).toBe("xhigh");
    expect(stepPelicanEffortByKey(model, "ArrowLeft")?.id).toBe("medium");
    expect(stepPelicanEffortByKey(model, "Home")?.id).toBe("low");
    expect(stepPelicanEffortByKey(model, "End")?.id).toBe("max");
    expect(stepPelicanEffortByKey(model, "PageUp")?.id).toBe("max");
    expect(stepPelicanEffortByKey(model, "PageDown")?.id).toBe("low");
    expect(stepPelicanEffortByKey(model, "Escape")).toBeNull();

    const atMax = buildPelicanEffortSliderModel({
      descriptor: CODEX_DESCRIPTOR,
      currentValue: "max",
    })!;
    expect(stepPelicanEffortByKey(atMax, "ArrowRight")).toBeNull();
    expect(stepPelicanEffortByKey(atMax, "End")).toBeNull();

    expect(clampPelicanEffortIndex(-5, 4)).toBe(0);
    expect(clampPelicanEffortIndex(99, 4)).toBe(3);
    expect(clampPelicanEffortIndex(1, 0)).toBe(-1);

    expect(resolvePelicanEffortIndexFromRatio(-0.4, 5)).toBe(0);
    expect(resolvePelicanEffortIndexFromRatio(0.51, 5)).toBe(2);
    expect(resolvePelicanEffortIndexFromRatio(1.5, 5)).toBe(4);
    expect(resolvePelicanEffortIndexFromRatio(0.7, 1)).toBe(0);
  });

  it("enforces auto-sleep within 2 seconds and respects prefers-reduced-motion", () => {
    expect(PELICAN_EFFORT_IDLE_SLEEP_MS).toBeLessThanOrEqual(2_000);
    expect(
      shouldRunPelicanEffortMotion({
        isInteracting: true,
        elapsedSinceInteractionMs: 0,
        prefersReducedMotion: true,
      }),
    ).toBe(false);
    expect(
      shouldRunPelicanEffortMotion({
        isInteracting: true,
        elapsedSinceInteractionMs: 5_000,
        prefersReducedMotion: false,
      }),
    ).toBe(true);
    expect(
      shouldRunPelicanEffortMotion({
        isInteracting: false,
        elapsedSinceInteractionMs: 500,
        prefersReducedMotion: false,
      }),
    ).toBe(true);
    expect(
      shouldRunPelicanEffortMotion({
        isInteracting: false,
        elapsedSinceInteractionMs: PELICAN_EFFORT_IDLE_SLEEP_MS,
        prefersReducedMotion: false,
      }),
    ).toBe(false);
  });
});
