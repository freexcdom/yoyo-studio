import { createMemoryHistory } from "@tanstack/react-router";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import appCss from "~/index.css?inline";
import { planPinnedReorder } from "@t3tools/client-runtime/state/thread-sort";

import { AppRoot } from "~/AppRoot";
// The thread route loads ChatView lazily; its first transform would eat the test's timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  dispatchedCommands,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { act, render } from "../../test/render";
import { useUiStateStore } from "../uiStateStore";

// The socket is the only fake layer; see test/appScenarios.renders.tsx.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

it.each([
  ["reorder", "thread.active.reorder"],
  ["pin", "thread.pin"],
  ["settle", "thread.settle"],
] as const)("can %s a dragged row in a virtualized 330-thread list", async (drop, commandType) => {
  await page.viewport(1400, 900);
  using cleanup = new DisposableStack();
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  cleanup.defer(() => style.remove());
  const scope = useUiStateStore.getState();
  cleanup.defer(() => scope.setSidebarProjectScopeKeys(scope.sidebarProjectScopeKeys));
  scope.setSidebarProjectScopeKeys([]);
  const threads = Array.from({ length: 330 }, (_, i) =>
    threadWithHistory(`window-${drop}-${i}`, 0),
  );
  const keys = new Map(
    planPinnedReorder({
      orderedIds: threads.map(({ id }) => id),
      keysById: new Map(),
      movedId: threads[0]!.id,
    }).map(({ id, orderKey }) => [id, orderKey]),
  );
  const fixtures = threads.map((thread) => ({ ...thread, activeOrderKey: keys.get(thread.id)! }));
  using _environment = installFakeEnvironment(fixtures, { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    sidebarWorkingShelfEnabled: false,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${fixtures[0]!.id}`] }),
  );
  await router.load();
  // The shift guard captures row moves during mount. Keep rendering and scroll frames real.
  using guardClock = vi.spyOn(performance, "now").mockReturnValue(0);
  await using app = await render(<AppRoot router={router} />, {
    // AppRoot owns its router in the real sidebar drag path.
    router: false,
  });
  await expect.element(page.getByTestId("sidebar-row-card").first()).toBeVisible();
  const list = await vi.waitFor(() => {
    const node = app.container.querySelector<HTMLElement>("[data-sidebar-windowed]");
    expect(node).not.toBeNull();
    expect(node?.querySelectorAll("[data-sidebar-virtual-row]").length).toBeGreaterThan(270);
    return node!;
  });
  const viewport = list.closest<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
  const visibleRows = () =>
    [...list.querySelectorAll<HTMLElement>("[data-thread-item]")].filter((row) => {
      const outer = viewport.getBoundingClientRect();
      const inner = row.getBoundingClientRect();
      return inner.top >= outer.top && inner.bottom <= outer.bottom;
    });
  let lastSource: HTMLElement | undefined;
  let lastPosition: { top: number; left: number; height: number } | undefined;
  const source = await vi.waitFor(() => {
    const rows = visibleRows();
    expect(rows.length).toBeGreaterThan(3);
    const row = rows[2]!;
    const { top, left, height } = row.getBoundingClientRect();
    const previous = lastSource;
    const previousPosition = lastPosition;
    lastSource = row;
    lastPosition = { top, left, height };
    // The virtualizer can replace a provisional row during its first layout pass.
    expect(row).toBe(previous);
    expect(lastPosition).toEqual(previousPosition);
    expect(
      row
        .getAnimations()
        .every((animation) => !animation.pending && animation.playState !== "running"),
    ).toBe(true);
    return row;
  });
  const sourceId = source.dataset.threadItem!.split(":").at(-1);
  const bounds = source.getBoundingClientRect();
  const x = bounds.left + 24;
  const y = bounds.top + bounds.height / 2;
  const pointer = (type: string, point: number) =>
    new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      pointerId: 1,
      isPrimary: true,
      button: 0,
      buttons: type === "pointerup" ? 0 : 1,
      clientX: x,
      clientY: point,
    });
  cleanup.defer(() => document.dispatchEvent(pointer("pointerup", y)));
  await act(() => {
    // A just-moved row blocks presses for 500 ms even when its animation is over.
    guardClock.mockReturnValue(500);
    const press = pointer("pointerdown", y);
    source.querySelector("[data-sidebar-row]")!.dispatchEvent(press);
    expect(press.defaultPrevented, "the settled row accepted the drag press").toBe(false);
  });
  await act(() => document.dispatchEvent(pointer("pointermove", y + 16)));
  await vi.waitFor(() => {
    expect(list).toHaveAttribute("data-sidebar-window-dragging");
    expect(source).toHaveClass("z-20");
  });
  if (drop !== "pin") {
    const priorRows = new Set(visibleRows());
    await act(() => {
      viewport.scrollTop = drop === "settle" ? viewport.scrollHeight : viewport.clientHeight * 3;
    });
    await vi.waitFor(() =>
      expect(visibleRows().some((row) => row !== source && !priorRows.has(row))).toBe(true),
    );
    expect(list.contains(source)).toBe(true);
    expect(list.querySelectorAll("[data-sidebar-row]").length).toBeLessThanOrEqual(60);
  }
  const target =
    drop === "pin"
      ? list.querySelector<HTMLElement>(
          '[data-testid="sidebar-pinned-header"] .sidebar-drag-boundary-label',
        )!
      : drop === "settle"
        ? list.querySelector<HTMLElement>('[data-testid="sidebar-settled-header"]')!
        : visibleRows().filter((row) => row !== source)[2]!;
  const destination =
    target.getBoundingClientRect().top +
    (drop === "pin" ? 2 : target.getBoundingClientRect().height / 2);
  await act(() => document.dispatchEvent(pointer("pointermove", destination)));
  await act(() => document.dispatchEvent(pointer("pointerup", destination)));
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: commandType,
        threadId: sourceId,
      }),
    ),
  );
});
