import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderOptionDescriptor,
  type ProviderOptionSelection,
  type ServerProviderModel,
} from "@t3tools/contracts";
import { createModelCapabilities } from "@t3tools/shared/model";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { buildPelicanEffortSliderModel, PELICAN_EFFORT_IDLE_SLEEP_MS } from "~/lib/pelicanEffort";
import { render } from "../../../test/render";
import { ComposerEffortColumn } from "./ComposerModelEffort";
import { PelicanEffortSlider } from "./PelicanEffortSlider";
import type { TraitsSelectionInput } from "./TraitsPicker";

const FOUR_LEVEL_DESCRIPTOR: ProviderOptionDescriptor = {
  id: "reasoning_effort",
  label: "Thinking",
  type: "select",
  role: "reasoning",
  currentValue: "medium",
  promptInjectedValues: ["ultrathink"],
  options: [
    { id: "low", label: "Low" },
    { id: "medium", label: "Medium", isDefault: true },
    { id: "high", label: "High" },
    { id: "max", label: "Max" },
    { id: "ultrathink", label: "Ultrathink" },
  ],
};

function makeSliderHarness(initialValue = "medium") {
  function Harness() {
    const [value, setValue] = useState(initialValue);
    const model = buildPelicanEffortSliderModel({
      descriptor: FOUR_LEVEL_DESCRIPTOR,
      currentValue: value,
    });
    if (!model) return null;
    return <PelicanEffortSlider model={model} onSelectStop={setValue} />;
  }
  return Harness;
}

describe("PelicanEffortSlider", () => {
  it("renders only supported stops, excludes prompt-injected levels, and steps via keyboard", async () => {
    const Harness = makeSliderHarness("medium");
    await using screen = await render(<Harness />, { router: false });

    const root = screen.container.querySelector<HTMLElement>("[data-pelican-effort-slider]");
    expect(root).not.toBeNull();
    expect(root?.dataset.pelicanTier).toBe("focused");
    expect(root?.dataset.pelicanMotionActive).toBe("false");

    const stops = Array.from(
      screen.container.querySelectorAll<HTMLElement>("[data-pelican-stop]"),
      (el) => el.dataset.pelicanStop,
    );
    expect(stops).toEqual(["low", "medium", "high", "max"]);

    const slider = screen.getByRole("slider", { name: "Thinking slider" });
    await expect.element(slider).toHaveAttribute("aria-valuemin", "0");
    await expect.element(slider).toHaveAttribute("aria-valuemax", "3");
    await expect.element(slider).toHaveAttribute("aria-valuenow", "1");

    slider.element().focus();
    await userEvent.keyboard("{ArrowRight}");
    await expect.element(slider).toHaveAttribute("aria-valuenow", "2");
    expect(root?.dataset.pelicanTier).toBe("deep");

    await userEvent.keyboard("{End}");
    await expect.element(slider).toHaveAttribute("aria-valuenow", "3");
    expect(root?.dataset.pelicanTier).toBe("overdrive");

    await userEvent.keyboard("{Home}");
    await expect.element(slider).toHaveAttribute("aria-valuenow", "0");
    expect(root?.dataset.pelicanTier).toBe("chill");
  });

  it("supports pointer selection along the track and syncs with ComposerEffortColumn radios", async () => {
    const models: ReadonlyArray<ServerProviderModel> = [
      {
        slug: "codex-pro",
        name: "Codex Pro",
        isCustom: false,
        capabilities: createModelCapabilities({
          optionDescriptors: [FOUR_LEVEL_DESCRIPTOR],
        }),
      },
    ];

    function EffortColumnHarness() {
      const [options, setOptions] = useState<ReadonlyArray<ProviderOptionSelection>>([]);
      const traits: TraitsSelectionInput = {
        provider: ProviderDriverKind.make("codex"),
        instanceId: ProviderInstanceId.make("codex"),
        models,
        model: "codex-pro",
        modelOptions: options,
        onModelOptionsChange: (next) => setOptions(next ?? []),
      };
      return <ComposerEffortColumn traits={traits} />;
    }

    await using screen = await render(<EffortColumnHarness />, { router: false });
    const track = screen.container.querySelector<HTMLElement>("[data-pelican-slider-track]");
    expect(track).not.toBeNull();
    const rect = track!.getBoundingClientRect();

    track!.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        button: 0,
        pointerId: 1,
        clientX: rect.left + rect.width * 0.98,
        clientY: rect.top + rect.height / 2,
      }),
    );
    track!.dispatchEvent(
      new PointerEvent("pointerup", {
        bubbles: true,
        button: 0,
        pointerId: 1,
        clientX: rect.left + rect.width * 0.98,
        clientY: rect.top + rect.height / 2,
      }),
    );

    await expect
      .element(screen.getByRole("radio", { name: "Max" }))
      .toHaveAttribute("aria-checked", "true");
    await expect
      .element(screen.getByRole("slider", { name: "Thinking slider" }))
      .toHaveAttribute("aria-valuenow", "3");
  });

  it("handles lockedByPrompt and single-stop degradation cleanly", async () => {
    const lockedModel = buildPelicanEffortSliderModel({
      descriptor: FOUR_LEVEL_DESCRIPTOR,
      currentValue: "ultrathink",
      lockedByPrompt: true,
      lockedFallbackLabel: "Ultrathink",
    });
    expect(lockedModel).not.toBeNull();
    const onSelect = vi.fn();

    await using lockedScreen = await render(
      <PelicanEffortSlider model={lockedModel!} onSelectStop={onSelect} />,
      { router: false },
    );
    const lockedSlider = lockedScreen.getByRole("slider", { name: "Thinking slider" });
    await expect.element(lockedSlider).toHaveAttribute("aria-disabled", "true");
    expect(lockedScreen.container.textContent).toContain("Ultrathink");
    expect(lockedScreen.container.textContent).toContain("Prompt locked");

    const singleDescriptor: ProviderOptionDescriptor = {
      id: "effort",
      label: "Effort",
      type: "select",
      role: "reasoning",
      currentValue: "standard",
      options: [{ id: "standard", label: "Standard" }],
    };
    const singleModel = buildPelicanEffortSliderModel({
      descriptor: singleDescriptor,
      currentValue: "standard",
    });
    expect(singleModel).not.toBeNull();

    await using singleScreen = await render(
      <PelicanEffortSlider model={singleModel!} onSelectStop={onSelect} />,
      { router: false },
    );
    await expect
      .element(singleScreen.getByRole("slider", { name: "Effort slider" }))
      .toHaveAttribute("aria-disabled", "true");
    expect(singleScreen.container.textContent).toContain("Single level supported");
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("respects prefers-reduced-motion and auto-sleeps rAF within idle threshold", async () => {
    const originalMatchMedia = window.matchMedia.bind(window);
    using _reducedMotion = vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
      ...originalMatchMedia(query),
      matches: query.includes("prefers-reduced-motion"),
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }));

    const ReducedHarness = makeSliderHarness("low");
    await using reducedScreen = await render(<ReducedHarness />, { router: false });
    const reducedRoot = reducedScreen.container.querySelector<HTMLElement>(
      "[data-pelican-effort-slider]",
    );
    const reducedSlider = reducedScreen.getByRole("slider", { name: "Thinking slider" });
    reducedSlider.element().focus();
    await userEvent.keyboard("{ArrowRight}");
    expect(reducedRoot?.dataset.pelicanMotionActive).toBe("false");
    _reducedMotion.mockRestore();

    // Normal motion survives controlled stop changes and sleeps cleanly after PELICAN_EFFORT_IDLE_SLEEP_MS.
    let nowMs = 10_000;
    let nextFrameId = 1;
    const pendingFrames = new Map<number, FrameRequestCallback>();
    const flushLiveFrames = (timestamp: number) => {
      const batch = [...pendingFrames.entries()];
      pendingFrames.clear();
      for (const [, cb] of batch) {
        cb(timestamp);
      }
    };
    using _nowSpy = vi.spyOn(performance, "now").mockImplementation(() => nowMs);
    using _rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      const id = nextFrameId;
      nextFrameId += 1;
      pendingFrames.set(id, cb);
      return id;
    });
    using _cafSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      pendingFrames.delete(id);
    });

    const MotionHarness = makeSliderHarness("low");
    await using motionScreen = await render(<MotionHarness />, { router: false });
    const motionRoot = motionScreen.container.querySelector<HTMLElement>(
      "[data-pelican-effort-slider]",
    );
    expect(motionRoot?.dataset.pelicanMotionActive).toBe("false");
    expect(pendingFrames.size).toBe(0);

    const motionSlider = motionScreen.getByRole("slider", { name: "Thinking slider" });
    motionSlider.element().focus();
    await userEvent.keyboard("{ArrowRight}");
    await expect.element(motionSlider).toHaveAttribute("aria-valuenow", "1");
    expect(motionRoot?.dataset.pelicanTier).toBe("focused");
    expect(motionRoot?.dataset.pelicanMotionActive).toBe("true");
    // Controlled re-render into a new stop (with a new restTransform) must NOT cancel the live rAF.
    expect(pendingFrames.size).toBe(1);

    // Mid-window frame keeps running and queues the next frame.
    nowMs += 500;
    flushLiveFrames(nowMs);
    expect(motionRoot?.dataset.pelicanMotionActive).toBe("true");
    expect(pendingFrames.size).toBe(1);

    // Advancing past PELICAN_EFFORT_IDLE_SLEEP_MS settles the mascot and leaves zero queued frames.
    nowMs += PELICAN_EFFORT_IDLE_SLEEP_MS;
    flushLiveFrames(nowMs);

    await vi.waitFor(() => {
      expect(motionRoot?.dataset.pelicanMotionActive).toBe("false");
    });
    expect(pendingFrames.size).toBe(0);
  });
});
