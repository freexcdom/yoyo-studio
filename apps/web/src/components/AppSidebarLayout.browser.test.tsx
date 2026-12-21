import {
  Outlet,
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../test/render";

vi.mock(import("../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "mod+b", command: "sidebar.toggle", when: "!terminalFocus" },
  ]);
  return { ...actual, primaryServerKeybindingsAtom: Atom.make(keybindings) };
});
// The thread list needs live environments; the shortcut lives in the shell around it.
vi.mock(import("./Sidebar"), () => ({ default: (() => null) as never }));
vi.mock(import("./recentThreads/RecentThreadSwitcher"), () => ({
  RecentThreadSwitcher: () => <div data-testid="mock-recent-thread-switcher" />,
}));

import { AppSidebarLayout } from "./AppSidebarLayout";
import {
  resetRoomsEntranceForTests,
  setStandaloneRoomsWindowForTests,
} from "./rooms/roomsEntrance";

describe("sidebar toggle shortcut", () => {
  it("leaves the key to a focused terminal when its rule excludes terminalFocus", async () => {
    await page.viewport(1280, 800);
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    await using screen = await render(
      <AppSidebarLayout>
        <div data-terminal-owner="drawer">
          <textarea aria-label="Terminal input" />
        </div>
        <button type="button">Outside</button>
      </AppSidebarLayout>,
    );
    const wrapper = screen.container.querySelector('[data-slot="sidebar-wrapper"]')!;

    await userEvent.click(screen.getByRole("textbox", { name: "Terminal input" }));
    await userEvent.keyboard("{Control>}b{/Control}");
    expect(wrapper.getAttribute("data-sidebar-state")).toBe("expanded");

    await userEvent.click(screen.getByRole("button", { name: "Outside" }));
    await userEvent.keyboard("{Control>}b{/Control}");
    await vi.waitFor(() => expect(wrapper.getAttribute("data-sidebar-state")).toBe("collapsed"));
  });

  it("hides the Studio sidebar and floating SidebarControl on /rooms routes for immersive full-screen group chat", async () => {
    await page.viewport(1280, 800);
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");

    const rootRoute = createRootRoute({
      component: () => (
        <AppSidebarLayout>
          <Outlet />
        </AppSidebarLayout>
      ),
    });
    const homeRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/",
      component: () => <div data-testid="home-view">Home</div>,
    });
    const roomsRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/rooms",
      component: () => <div data-testid="rooms-view">Rooms</div>,
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([homeRoute, roomsRoute]),
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });

    await using screen = await render(<RouterProvider router={router} />, { router: false });

    const wrapper = screen.container.querySelector('[data-slot="sidebar-wrapper"]')!;
    expect(screen.container.querySelector("[data-app-sidebar]")).not.toBeNull();
    expect(screen.container.querySelector("[data-sidebar-control]")).not.toBeNull();
    expect(wrapper.getAttribute("data-sidebar-hidden")).toBeNull();

    await router.navigate({ to: "/rooms" });
    await vi.waitFor(() => {
      expect(screen.container.querySelector('[data-testid="rooms-view"]')).not.toBeNull();
      expect(screen.container.querySelector("[data-app-sidebar]")).toBeNull();
      expect(screen.container.querySelector("[data-sidebar-control]")).toBeNull();
      expect(wrapper.getAttribute("data-sidebar-hidden")).toBe("true");
    });

    await router.navigate({ to: "/" });
    await vi.waitFor(() => {
      expect(screen.container.querySelector('[data-testid="home-view"]')).not.toBeNull();
      expect(screen.container.querySelector("[data-app-sidebar]")).not.toBeNull();
      expect(screen.container.querySelector("[data-sidebar-control]")).not.toBeNull();
      expect(wrapper.getAttribute("data-sidebar-hidden")).toBeNull();
    });
  });

  it("suppresses RecentThreadSwitcher and sidebar chrome in standalone rooms window", async () => {
    using stack = new DisposableStack();
    resetRoomsEntranceForTests();
    setStandaloneRoomsWindowForTests(true);
    stack.defer(() => resetRoomsEntranceForTests());

    await page.viewport(1280, 800);
    const rootRoute = createRootRoute({
      component: () => (
        <AppSidebarLayout>
          <Outlet />
        </AppSidebarLayout>
      ),
    });
    const roomsRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/rooms",
      component: () => <div data-testid="standalone-rooms-view">Standalone Rooms</div>,
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([roomsRoute]),
      history: createMemoryHistory({ initialEntries: ["/rooms?standalone=1"] }),
    });

    await using screen = await render(<RouterProvider router={router} />, { router: false });

    await vi.waitFor(() => {
      expect(
        screen.container.querySelector('[data-testid="standalone-rooms-view"]'),
      ).not.toBeNull();
      expect(
        screen.container.querySelector('[data-testid="mock-recent-thread-switcher"]'),
      ).toBeNull();
      expect(screen.container.querySelector("[data-app-sidebar]")).toBeNull();
      expect(screen.container.querySelector("[data-sidebar-control]")).toBeNull();
    });
  });
});
