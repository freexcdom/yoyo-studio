import { EnvironmentId, type ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { useRef, useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { useComposerDraftStore } from "~/composerDraftStore";
import { computePreviewPinCropRect } from "~/lib/previewPinCapture";
import { dispatchPreviewPinsToComposer } from "~/lib/previewPinDispatch";
import {
  countPreviewPins,
  filterPreviewPins,
  type PreviewPinCrop,
  type PreviewPinFilter,
} from "~/lib/previewPins";
import {
  previewPinsStore,
  usePreviewPinMode,
  usePreviewPinsStore,
  useSelectedPreviewPinId,
  useThreadPreviewPins,
} from "~/previewPinsStore";
import { render } from "../../../test/render";
import { TooltipProvider } from "../ui/tooltip";
import { PreviewChromeRow } from "./PreviewChromeRow";
import { PreviewPinDrawer } from "./PreviewPinDrawer";
import {
  computeLetterboxedContentRect,
  resolveDesktopSurfaceContentRect,
  resolvePinRatioFromContentRect,
} from "./previewPinGeometry";
import { PreviewPinOverlay } from "./PreviewPinOverlay";

const THREAD_REF: ScopedThreadRef = {
  environmentId: EnvironmentId.make("env-pin-browser-test"),
  threadId: ThreadId.make("thread-pin-browser-test"),
};
const PAGE_URL = "http://localhost:5173/dashboard";

function makeTinyCropFile(name: string): File {
  const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);
  return new File([bytes], name, { type: "image/png" });
}

function PreviewPinsHarness(props: {
  readonly onFocusComposer?: () => void;
  readonly onPickElementCalled?: () => void;
}) {
  const urlInputRef = useRef<HTMLInputElement | null>(null);
  const [pickActive, setPickActive] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [filter, setFilter] = useState<PreviewPinFilter>("all");
  const pins = useThreadPreviewPins(THREAD_REF);
  const cropsByPinId = usePreviewPinsStore((state) => state.cropsByPinId);
  const pinMode = usePreviewPinMode(THREAD_REF);
  const selectedPinId = useSelectedPreviewPinId(THREAD_REF);
  const pagePins = filterPreviewPins(pins, { pageUrl: PAGE_URL });
  const counts = countPreviewPins(pins, PAGE_URL);

  const handleTogglePinMode = () => {
    const next = !pinMode;
    if (next) setPickActive(false);
    previewPinsStore.getState().setPinMode(THREAD_REF, next);
  };

  const handlePickElement = () => {
    previewPinsStore.getState().setPinMode(THREAD_REF, false);
    previewPinsStore.getState().selectPin(THREAD_REF, null);
    setPickActive((current) => !current);
    props.onPickElementCalled?.();
  };

  const handleDispatch = (pinsToSend: typeof pagePins) => {
    void dispatchPreviewPinsToComposer({
      threadRef: THREAD_REF,
      pins: pinsToSend,
      cropsByPinId: previewPinsStore.getState().cropsByPinId,
      focusComposer: props.onFocusComposer,
    }).then(() => {
      previewPinsStore.getState().setPinMode(THREAD_REF, false);
      previewPinsStore.getState().selectPin(THREAD_REF, null);
    });
  };

  return (
    <TooltipProvider delay={0}>
      <div className="flex h-96 w-full flex-col">
        <PreviewChromeRow
          url={PAGE_URL}
          loading={false}
          canGoBack={false}
          canGoForward={false}
          refreshDisabled={false}
          urlInputRef={urlInputRef}
          onBack={vi.fn()}
          onForward={vi.fn()}
          onRefresh={vi.fn()}
          onStopLoading={vi.fn()}
          onSubmit={vi.fn()}
          onTogglePinMode={handleTogglePinMode}
          pinModeActive={pinMode}
          openPinCount={counts.open}
          totalPinCount={counts.total}
          pinDrawerOpen={drawerOpen}
          onTogglePinDrawer={() => setDrawerOpen((current) => !current)}
          onPickElement={handlePickElement}
          pickActive={pickActive}
        />
        <div className="relative flex-1 bg-muted/20" data-test-viewport="true">
          <PreviewPinOverlay
            pins={pagePins}
            cropsByPinId={cropsByPinId}
            pinMode={pinMode}
            selectedPinId={selectedPinId}
            canDispatchToComposer
            onDropPin={(input) => {
              const file = makeTinyCropFile("pin-crop.png");
              previewPinsStore.getState().addPin(
                THREAD_REF,
                {
                  xRatio: input.xRatio,
                  yRatio: input.yRatio,
                  pageUrl: PAGE_URL,
                  viewport: input.viewport,
                },
                {
                  file,
                  previewUrl: "data:image/png;base64,iVBORw0KGgo=",
                  width: 320,
                  height: 240,
                  capturedAt: "2026-11-28T12:00:00.000Z",
                },
              );
            }}
            onSelectPin={(pinId) => previewPinsStore.getState().selectPin(THREAD_REF, pinId)}
            onExitPinMode={() => previewPinsStore.getState().setPinMode(THREAD_REF, false)}
            onUpdateComment={(pinId, comment) =>
              previewPinsStore.getState().updatePinComment(THREAD_REF, pinId, comment)
            }
            onToggleStatus={(pinId) =>
              previewPinsStore.getState().togglePinStatus(THREAD_REF, pinId)
            }
            onRemovePin={(pinId) => previewPinsStore.getState().removePin(THREAD_REF, pinId)}
            onDispatchPin={(pin) => handleDispatch([pin])}
          />
          <PreviewPinDrawer
            open={drawerOpen}
            pageUrl={PAGE_URL}
            pins={pins}
            counts={counts}
            cropsByPinId={cropsByPinId}
            filter={filter}
            selectedPinId={selectedPinId}
            pinMode={pinMode}
            canDispatchToComposer
            onFilterChange={setFilter}
            onSelectPin={(pinId) => previewPinsStore.getState().selectPin(THREAD_REF, pinId)}
            onToggleStatus={(pinId) =>
              previewPinsStore.getState().togglePinStatus(THREAD_REF, pinId)
            }
            onRemovePin={(pinId) => previewPinsStore.getState().removePin(THREAD_REF, pinId)}
            onDispatchPin={(pin) => handleDispatch([pin])}
            onDispatchOpenPins={() =>
              handleDispatch(filterPreviewPins(pins, { pageUrl: PAGE_URL, filter: "open" }))
            }
            onClearResolved={() =>
              previewPinsStore.getState().clearResolvedPins(THREAD_REF, PAGE_URL)
            }
            onTogglePinMode={handleTogglePinMode}
            onClose={() => setDrawerOpen(false)}
          />
        </div>
      </div>
    </TooltipProvider>
  );
}

function acquirePinTestCleanup() {
  return {
    [Symbol.dispose]() {
      previewPinsStore.getState().clearAllPins(THREAD_REF);
      previewPinsStore.getState().setPinMode(THREAD_REF, false);
      previewPinsStore.getState().selectPin(THREAD_REF, null);
      useComposerDraftStore.getState().clearDraftThread(THREAD_REF);
    },
  };
}

describe("Preview pins UI", () => {
  it("drops a pin, edits comment, toggles status, filters drawer, and dispatches while preserving existing draft", async () => {
    using _cleanup = acquirePinTestCleanup();
    const onFocusComposer = vi.fn();
    useComposerDraftStore.getState().setPrompt(THREAD_REF, "Existing user draft.");

    await using screen = await render(<PreviewPinsHarness onFocusComposer={onFocusComposer} />, {
      router: false,
    });

    const pinToggle = screen.container.querySelector<HTMLButtonElement>(
      "[data-preview-pin-toggle]",
    );
    expect(pinToggle).not.toBeNull();
    await userEvent.click(pinToggle!);

    const overlay = screen.container.querySelector<HTMLElement>("[data-preview-pin-overlay]");
    const stage = screen.container.querySelector<HTMLElement>("[data-preview-pin-stage]");
    expect(overlay?.dataset.previewPinMode).toBe("active");
    expect(stage?.className).toContain("pointer-events-auto");

    const rect = stage!.getBoundingClientRect();
    stage!.dispatchEvent(
      new MouseEvent("click", {
        bubbles: true,
        button: 0,
        clientX: rect.left + rect.width * 0.25,
        clientY: rect.top + rect.height * 0.3,
      }),
    );

    const textarea = await vi.waitFor(() => {
      const el = screen.container.querySelector<HTMLTextAreaElement>("[data-preview-pin-textarea]");
      expect(el).not.toBeNull();
      return el!;
    });

    await userEvent.type(textarea, "Tighten header padding");
    expect(screen.container.querySelector("[data-preview-pin-open-badge]")?.textContent).toBe("1");

    // Open pin drawer and verify filter switching + status toggle.
    const drawerToggle = screen.container.querySelector<HTMLButtonElement>(
      "[data-preview-pin-drawer-toggle]",
    );
    await userEvent.click(drawerToggle!);

    const drawer = screen.container.querySelector<HTMLElement>("[data-preview-pin-drawer]");
    expect(drawer).not.toBeNull();
    expect(drawer?.textContent).toContain("Tighten header padding");

    await userEvent.click(page.getByRole("button", { name: "Mark pin #1 resolved" }).first());
    await userEvent.click(
      drawer!.querySelector<HTMLButtonElement>('[data-preview-pin-filter="open"]')!,
    );
    expect(drawer?.textContent).toContain("No open pins on this page.");

    await userEvent.click(
      drawer!.querySelector<HTMLButtonElement>('[data-preview-pin-filter="resolved"]')!,
    );
    expect(drawer?.textContent).toContain("Tighten header padding");

    // Reopen pin #1 and dispatch to composer.
    await userEvent.click(page.getByRole("button", { name: "Reopen pin #1" }).first());
    await userEvent.click(
      drawer!.querySelector<HTMLButtonElement>("[data-preview-pin-send-all-open]")!,
    );

    await vi.waitFor(() => {
      const draft = useComposerDraftStore.getState().getComposerDraft(THREAD_REF);
      expect(draft?.prompt).toContain("Existing user draft.");
      expect(draft?.prompt).toContain("[Preview Pin #1]");
      expect(draft?.prompt).toContain("Tighten header padding");
      expect(draft?.images.length).toBe(1);
    });
    expect(onFocusComposer).toHaveBeenCalledTimes(1);

    // Exiting pin mode keeps background click-through (`pointer-events-none`) while markers remain visible.
    const idleOverlay = screen.container.querySelector<HTMLElement>("[data-preview-pin-overlay]");
    const idleStage = screen.container.querySelector<HTMLElement>("[data-preview-pin-stage]");
    expect(idleOverlay?.dataset.previewPinMode).toBe("idle");
    expect(idleStage?.className).toContain("pointer-events-none");
  });

  it("supports Escape to close bubble and clears resolved pins without deleting open pins", async () => {
    using _cleanup = acquirePinTestCleanup();
    const pin1 = previewPinsStore.getState().addPin(THREAD_REF, {
      xRatio: 0.2,
      yRatio: 0.2,
      pageUrl: PAGE_URL,
      viewport: { width: 800, height: 600 },
      comment: "Resolved issue",
    });
    previewPinsStore.getState().setPinStatus(THREAD_REF, pin1.id, "resolved");
    const pin2 = previewPinsStore.getState().addPin(THREAD_REF, {
      xRatio: 0.7,
      yRatio: 0.75,
      pageUrl: PAGE_URL,
      viewport: { width: 800, height: 600 },
      comment: "Open issue",
    });

    await using screen = await render(<PreviewPinsHarness />, { router: false });
    expect(screen.container.querySelector(`[data-preview-pin-bubble="${pin2.id}"]`)).not.toBeNull();

    // Pressing Escape inside the comment textarea closes the bubble cleanly.
    await userEvent.keyboard("{Escape}");
    expect(screen.container.querySelector(`[data-preview-pin-bubble="${pin2.id}"]`)).toBeNull();

    // Open drawer and clear resolved pins; open pin #2 stays intact.
    await userEvent.click(
      screen.container.querySelector<HTMLButtonElement>("[data-preview-pin-drawer-toggle]")!,
    );
    await userEvent.click(
      screen.container.querySelector<HTMLButtonElement>("[data-preview-pin-clear-resolved]")!,
    );

    const remaining =
      previewPinsStore.getState().byThreadKey[`${THREAD_REF.environmentId}:${THREAD_REF.threadId}`]
        ?.pins ?? [];
    expect(remaining.map((pin) => pin.number)).toEqual([2]);
  });

  it("enforces mutual exclusion between pin mode and element pick annotation mode", async () => {
    using _cleanup = acquirePinTestCleanup();
    const onPickElementCalled = vi.fn();
    await using screen = await render(
      <PreviewPinsHarness onPickElementCalled={onPickElementCalled} />,
      { router: false },
    );

    const pinToggle = screen.container.querySelector<HTMLButtonElement>(
      "[data-preview-pin-toggle]",
    );
    const pickButton = page.getByRole("button", { name: "Annotate preview" });

    await userEvent.click(pinToggle!);
    await expect.element(pinToggle!).toHaveAttribute("aria-pressed", "true");

    await userEvent.click(pickButton);
    expect(onPickElementCalled).toHaveBeenCalledTimes(1);
    await expect.element(pinToggle!).toHaveAttribute("aria-pressed", "false");
    await expect
      .element(page.getByRole("button", { name: "Cancel annotation" }))
      .toHaveAttribute("aria-pressed", "true");

    await userEvent.click(pinToggle!);
    await expect.element(pinToggle!).toHaveAttribute("aria-pressed", "true");
    await expect
      .element(page.getByRole("button", { name: "Annotate preview" }))
      .toHaveAttribute("aria-pressed", "false");
  });

  it("maps letterboxed server frames and desktop device viewports 1:1 and rejects margin clicks", async () => {
    using _cleanup = acquirePinTestCleanup();

    // 1. ServerBrowser: 400x800 frame fitted into 1000x600 container => rendered 300x600 at left=350.
    const letterboxedRect = computeLetterboxedContentRect({
      containerWidth: 1000,
      containerHeight: 600,
      frameWidth: 400,
      frameHeight: 800,
    });
    expect(letterboxedRect).toEqual({ left: 350, top: 0, width: 300, height: 600 });

    // Click inside black letterbox margin (x=100) must be ignored.
    expect(
      resolvePinRatioFromContentRect({
        localX: 100,
        localY: 300,
        contentRect: letterboxedRect!,
      }),
    ).toBeNull();

    // Click real page x=100 (25% of 400px width => localX = 350 + 75 = 425).
    const onDrop = vi.fn();
    await using screen = await render(
      <TooltipProvider delay={0}>
        <div className="relative" style={{ width: 1000, height: 600 }}>
          <PreviewPinOverlay
            pins={[]}
            cropsByPinId={{}}
            pinMode
            selectedPinId={null}
            contentRect={letterboxedRect}
            canDispatchToComposer
            onDropPin={onDrop}
            onSelectPin={vi.fn()}
            onExitPinMode={vi.fn()}
            onUpdateComment={vi.fn()}
            onToggleStatus={vi.fn()}
            onRemovePin={vi.fn()}
            onDispatchPin={vi.fn()}
          />
        </div>
      </TooltipProvider>,
      { router: false },
    );

    const overlay = screen.container.querySelector<HTMLElement>("[data-preview-pin-overlay]")!;
    const stage = screen.container.querySelector<HTMLElement>("[data-preview-pin-stage]")!;
    const overlayBounds = overlay.getBoundingClientRect();

    // Clicking the outer overlay in the black letterbox area must not drop a pin.
    overlay.dispatchEvent(
      new MouseEvent("click", {
        bubbles: true,
        button: 0,
        clientX: overlayBounds.left + 100,
        clientY: overlayBounds.top + 300,
      }),
    );
    expect(onDrop).not.toHaveBeenCalled();

    // Clicking real page x=100 (localX = 425) maps to xRatio = 0.25 => crop markerX lands at frame x=100.
    stage.dispatchEvent(
      new MouseEvent("click", {
        bubbles: true,
        button: 0,
        clientX: overlayBounds.left + 425,
        clientY: overlayBounds.top + 150,
      }),
    );
    expect(onDrop).toHaveBeenCalledTimes(1);
    const dropped = onDrop.mock.calls[0]![0];
    expect(dropped.xRatio).toBe(0.25);
    expect(dropped.yRatio).toBe(0.25);
    const cropRect = computePreviewPinCropRect({
      sourceWidth: 400,
      sourceHeight: 800,
      xRatio: dropped.xRatio,
      yRatio: dropped.yRatio,
    });
    expect(cropRect).not.toBeNull();
    expect(cropRect!.sx + (cropRect!.markerX / cropRect!.outputWidth) * cropRect!.sw).toBeCloseTo(
      100,
      1,
    );

    // 2. Desktop device preset layout with toolbar + centering + scroll offset.
    const desktopRect = resolveDesktopSurfaceContentRect(
      { x: 300, y: 68, width: 390, height: 640, scrollLeft: 0, scrollTop: 20 },
      { width: 1000, height: 760 },
    );
    expect(desktopRect).toEqual({ left: 300, top: 48, width: 390, height: 640 });
    // Click on desktop device toolbar (localY = 20) is rejected.
    expect(
      resolvePinRatioFromContentRect({
        localX: 400,
        localY: 20,
        contentRect: desktopRect!,
      }),
    ).toBeNull();
    // Click at 25% / 25% of the desktop viewport maps cleanly to 0.25 / 0.25.
    const desktopMapped = resolvePinRatioFromContentRect({
      localX: 300 + 390 * 0.25,
      localY: 48 + 640 * 0.25,
      contentRect: desktopRect!,
    });
    expect(desktopMapped?.xRatio).toBe(0.25);
    expect(desktopMapped?.yRatio).toBe(0.25);
  });

  it("ignores stale earlier screenshot captures when a newer recapture finishes first", () => {
    using _cleanup = acquirePinTestCleanup();
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    using _restoreRevoke = { [Symbol.dispose]: () => revokeSpy.mockRestore() };

    const pin = previewPinsStore.getState().addPin(THREAD_REF, {
      xRatio: 0.4,
      yRatio: 0.4,
      pageUrl: PAGE_URL,
      viewport: { width: 800, height: 600 },
    });
    const gen1 = previewPinsStore.getState().beginPinCropCapture(pin.id);
    const gen2 = previewPinsStore.getState().beginPinCropCapture(pin.id);

    const crop1: PreviewPinCrop = {
      file: makeTinyCropFile("old.png"),
      previewUrl: "blob:preview-pin-old",
      width: 320,
      height: 240,
      capturedAt: "2026-11-28T12:00:01.000Z",
    };
    const crop2: PreviewPinCrop = {
      file: makeTinyCropFile("new.png"),
      previewUrl: "blob:preview-pin-new",
      width: 320,
      height: 240,
      capturedAt: "2026-11-28T12:00:02.000Z",
    };

    // Newer recapture finishes first and is accepted.
    expect(previewPinsStore.getState().setPinCrop(pin.id, crop2, gen2)).toBe(true);
    expect(previewPinsStore.getState().cropsByPinId[pin.id]).toBe(crop2);

    // Earlier capture finishes later: rejected and its stale blob URL revoked without touching crop2.
    expect(previewPinsStore.getState().setPinCrop(pin.id, crop1, gen1)).toBe(false);
    expect(previewPinsStore.getState().cropsByPinId[pin.id]).toBe(crop2);
    expect(revokeSpy).toHaveBeenCalledWith("blob:preview-pin-old");
    expect(revokeSpy).not.toHaveBeenCalledWith("blob:preview-pin-new");
  });

  it("re-aligns pin stage and hit testing when a streamed frame changes aspect ratio (400x800 -> 800x400)", async () => {
    using _cleanup = acquirePinTestCleanup();
    const existingPin = previewPinsStore.getState().addPin(THREAD_REF, {
      xRatio: 0.5,
      yRatio: 0.5,
      pageUrl: PAGE_URL,
      viewport: { width: 300, height: 600 },
      comment: "Center marker",
    });
    const onDrop = vi.fn();

    function AspectChangeHarness() {
      const [frameSize, setFrameSize] = useState({ width: 400, height: 800 });
      const contentRect = computeLetterboxedContentRect({
        containerWidth: 1000,
        containerHeight: 638,
        topOffsetPx: 38,
        frameWidth: frameSize.width,
        frameHeight: frameSize.height,
      });
      return (
        <TooltipProvider delay={0}>
          <button
            type="button"
            data-switch-aspect="true"
            onClick={() => setFrameSize({ width: 800, height: 400 })}
          >
            Rotate
          </button>
          <div className="relative" style={{ width: 1000, height: 638 }}>
            <PreviewPinOverlay
              pins={[existingPin]}
              cropsByPinId={{}}
              pinMode
              selectedPinId={null}
              topOffsetPx={38}
              contentRect={contentRect}
              getLiveContentRect={() => contentRect}
              canDispatchToComposer
              onDropPin={onDrop}
              onSelectPin={vi.fn()}
              onExitPinMode={vi.fn()}
              onUpdateComment={vi.fn()}
              onToggleStatus={vi.fn()}
              onRemovePin={vi.fn()}
              onDispatchPin={vi.fn()}
            />
          </div>
        </TooltipProvider>
      );
    }

    await using screen = await render(<AspectChangeHarness />, { router: false });
    const overlay = screen.container.querySelector<HTMLElement>("[data-preview-pin-overlay]")!;
    const stage = screen.container.querySelector<HTMLElement>("[data-preview-pin-stage]")!;
    expect(stage.style.left).toBe("350px");
    expect(stage.style.top).toBe("38px");
    expect(stage.style.width).toBe("300px");
    expect(stage.style.height).toBe("600px");

    // Switch frame aspect ratio from 400x800 to 800x400 inside 1000x638 (38px toolbar).
    await userEvent.click(
      screen.container.querySelector<HTMLButtonElement>("[data-switch-aspect]")!,
    );
    expect(stage.style.left).toBe("0px");
    expect(stage.style.top).toBe("88px");
    expect(stage.style.width).toBe("1000px");
    expect(stage.style.height).toBe("500px");

    // Clicking (100, 338) inside the updated 800x400 stage now succeeds and maps to (0.1, 0.5).
    const overlayBounds = overlay.getBoundingClientRect();
    stage.dispatchEvent(
      new MouseEvent("click", {
        bubbles: true,
        button: 0,
        clientX: overlayBounds.left + 100,
        clientY: overlayBounds.top + 338,
      }),
    );
    expect(onDrop).toHaveBeenCalledTimes(1);
    expect(onDrop.mock.calls[0]![0]).toMatchObject({
      xRatio: 0.1,
      yRatio: 0.5,
      viewport: { width: 1000, height: 500 },
    });
  });
});
