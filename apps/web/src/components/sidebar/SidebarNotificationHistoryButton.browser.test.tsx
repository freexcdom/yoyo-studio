import "~/index.css";

import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { page } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

const navigateMock = vi.fn();

vi.mock("@tanstack/react-router", async (original) => {
  const actual = await original<typeof import("@tanstack/react-router")>();
  return {
    ...actual,
    useNavigate: () => navigateMock,
  };
});

import { I18nProvider } from "../../i18n/I18nProvider";
import {
  clearNotificationHistory,
  getNotificationHistorySnapshot,
  recordNotificationHistory,
  setNotificationHistoryOpen,
} from "../../state/notificationHistoryStore";
import { render } from "../../../test/render";
import { toastManager } from "../ui/toast";
import {
  SidebarFooter,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
} from "../ui/sidebar";
import { TooltipProvider } from "../ui/tooltip";
import { SidebarNotificationHistoryButton } from "./SidebarNotificationHistoryButton";

function resetHistoryScope(): Disposable {
  navigateMock.mockReset();
  setNotificationHistoryOpen(false);
  clearNotificationHistory();
  return {
    [Symbol.dispose]() {
      navigateMock.mockReset();
      setNotificationHistoryOpen(false);
      clearNotificationHistory();
    },
  };
}

describe("SidebarNotificationHistoryButton", () => {
  it("shows unseen dot, renders navigable and static rows, navigates on click, and hands focus on clear", async () => {
    const initialViewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1024, 768);
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(initialViewport.width, initialViewport.height),
    };
    using _scope = resetHistoryScope();
    recordNotificationHistory({
      source: "toast",
      tone: "warning",
      title: "Some requests are slow",
      description: "1 request waiting longer than 5s.",
      createdAtMs: Date.parse("2026-12-26T03:11:00.000Z"),
    });
    recordNotificationHistory({
      source: "thread",
      tone: "success",
      title: "Thread completed",
      description: "Build Windows installer",
      projectName: "Yoyo Studio",
      threadRef: {
        environmentId: EnvironmentId.make("env-1"),
        threadId: ThreadId.make("thread-1"),
      },
      createdAtMs: Date.parse("2026-12-26T03:12:00.000Z"),
    });
    recordNotificationHistory({
      source: "provider-update",
      tone: "success",
      title: "Codex updated: v1.2.3",
      description: "New sessions will use the updated provider.",
      routeTo: "/settings/providers",
      dedupeKey: "provider-update:codex-1.2.3",
      createdAtMs: Date.parse("2026-12-26T03:13:00.000Z"),
    });

    await using screen = await render(
      <I18nProvider>
        <TooltipProvider>
          <SidebarProvider>
            <div style={{ paddingTop: 360, paddingLeft: 16, width: 120 }}>
              <SidebarMenu>
                <SidebarNotificationHistoryButton />
              </SidebarMenu>
            </div>
          </SidebarProvider>
        </TooltipProvider>
      </I18nProvider>,
    );

    await expect.element(screen.getByTestId("sidebar-notification-history-trigger")).toBeVisible();
    await expect
      .element(screen.getByTestId("sidebar-notification-history-dot"))
      .toBeInTheDocument();

    await screen.getByTestId("sidebar-notification-history-trigger").click();

    await expect.element(page.getByTestId("sidebar-notification-history-popover")).toBeVisible();
    await expect
      .element(screen.getByTestId("sidebar-notification-history-dot"))
      .not.toBeInTheDocument();

    const items = page.getByTestId("sidebar-notification-history-item");
    await expect.element(items.nth(0)).toBeVisible();
    expect(items.nth(0).element().tagName).toBe("BUTTON");
    expect(items.nth(0).element().textContent).toContain("Codex updated: v1.2.3");
    expect(items.nth(0).element().textContent).toContain("Provider update");
    expect(items.nth(1).element().tagName).toBe("BUTTON");
    expect(items.nth(1).element().textContent).toContain("Thread completed");
    expect(items.nth(1).element().textContent).toContain("Yoyo Studio");
    expect(items.nth(2).element().tagName).toBe("DIV");
    expect(items.nth(2).element().textContent).toContain("Some requests are slow");

    // Clicking a thread entry navigates to the thread and closes the popover.
    await items.nth(1).click();
    expect(navigateMock).toHaveBeenCalledWith({
      to: "/$environmentId/$threadId",
      params: { environmentId: "env-1", threadId: "thread-1" },
    });

    // Reopen and click the provider update entry -> navigates to /settings/providers.
    await screen.getByTestId("sidebar-notification-history-trigger").click();
    await page.getByTestId("sidebar-notification-history-item").nth(0).click();
    expect(navigateMock).toHaveBeenLastCalledWith({ to: "/settings/providers" });

    // Reopen and clear all entries -> shows empty state and hands focus cleanly off the unmounted button.
    await screen.getByTestId("sidebar-notification-history-trigger").click();
    await page.getByTestId("sidebar-notification-history-clear").click();
    const emptyState = page.getByTestId("sidebar-notification-history-empty");
    await expect.element(emptyState).toBeVisible();
    await expect.element(emptyState).toHaveFocus();
  });

  it("fits footer controls without horizontal overflow at 208px and 256px sidebar widths", async () => {
    using _scope = resetHistoryScope();
    for (const width of [208, 256]) {
      await using screen = await render(
        <I18nProvider>
          <TooltipProvider>
            <SidebarProvider>
              <div style={{ width, boxSizing: "border-box" }}>
                <SidebarFooter data-testid={`footer-${width}`}>
                  <SidebarMenu
                    data-testid={`menu-${width}`}
                    className="flex-row flex-wrap items-center"
                  >
                    <div className="flex items-center">
                      {["Settings", "PRs", "Issues", "Usage", "Rooms"].map((label) => (
                        <SidebarMenuItem key={label} className="shrink-0">
                          <SidebarMenuButton size="icon" aria-label={label}>
                            <span>•</span>
                          </SidebarMenuButton>
                        </SidebarMenuItem>
                      ))}
                    </div>
                    <SidebarNotificationHistoryButton />
                    <SidebarMenuItem className="shrink-0">
                      <button type="button" aria-label="Update" className="inline-flex size-8">
                        ↻
                      </button>
                    </SidebarMenuItem>
                  </SidebarMenu>
                </SidebarFooter>
              </div>
            </SidebarProvider>
          </TooltipProvider>
        </I18nProvider>,
      );

      const menuEl = screen.getByTestId(`menu-${width}`).element();
      expect(menuEl.scrollWidth).toBeLessThanOrEqual(menuEl.clientWidth + 1);
    }

    // Active update capsule (min-w-22 flex-1) wraps onto its own full-width row at 256px instead of squeezing to 40px.
    await using capsuleScreen = await render(
      <I18nProvider>
        <TooltipProvider>
          <SidebarProvider>
            <div style={{ width: 256, boxSizing: "border-box" }}>
              <SidebarFooter>
                <SidebarMenu
                  data-testid="menu-capsule-256"
                  className="flex-row flex-wrap items-center"
                >
                  <div className="flex items-center">
                    {["Settings", "PRs", "Issues", "Usage", "Rooms"].map((label) => (
                      <SidebarMenuItem key={label} className="shrink-0">
                        <SidebarMenuButton size="icon" aria-label={label}>
                          <span>•</span>
                        </SidebarMenuButton>
                      </SidebarMenuItem>
                    ))}
                  </div>
                  <SidebarNotificationHistoryButton />
                  <SidebarMenuItem
                    data-testid="capsule-slot-256"
                    className="ml-auto flex min-w-22 flex-1 justify-end"
                  >
                    <div className="h-8 w-full rounded-full" />
                  </SidebarMenuItem>
                </SidebarMenu>
              </SidebarFooter>
            </div>
          </SidebarProvider>
        </TooltipProvider>
      </I18nProvider>,
    );
    const capsuleMenu = capsuleScreen.getByTestId("menu-capsule-256").element();
    const capsuleSlot = capsuleScreen.getByTestId("capsule-slot-256").element();
    expect(capsuleMenu.scrollWidth).toBeLessThanOrEqual(capsuleMenu.clientWidth + 1);
    expect(capsuleSlot.getBoundingClientRect().width).toBeGreaterThanOrEqual(200);
  });

  it("records terminal outcomes when a loading toast updates to success or error and ignores post-close updates", () => {
    using _scope = resetHistoryScope();
    const id = toastManager.add({
      type: "loading",
      title: "Cloning repository...",
    });
    expect(getNotificationHistorySnapshot().entries).toHaveLength(0);

    toastManager.update(id, {
      type: "success",
      title: "Repository cloned",
      description: "Ready to open",
    });
    expect(getNotificationHistorySnapshot().entries).toHaveLength(1);
    expect(getNotificationHistorySnapshot().entries[0]).toMatchObject({
      source: "toast",
      tone: "success",
      title: "Repository cloned",
      description: "Ready to open",
    });
    toastManager.close(id);

    // Updating a closed toast id must not record a phantom entry.
    toastManager.update(id, {
      type: "error",
      title: "Stale update",
    });
    expect(getNotificationHistorySnapshot().entries).toHaveLength(1);
  });
});
