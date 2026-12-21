import { describe, expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../test/render";
import { UPSTREAM_PRIVACY_POLICY_URL } from "../legalLinks";
import { resolveBootErrorChannel, showBootError } from "../lib/bootError";
import { AboutSettingsPanel } from "./settings/SettingsPanels";
import { SidebarChromeHeader } from "./sidebar/SidebarChrome";
import { SidebarProvider } from "./ui/sidebar";
import { StandalonePage, StandalonePageHeader } from "./ui/standalone-page";
import { TooltipProvider } from "./ui/tooltip";
import { YoyoStudioLogo } from "./YoyoStudioLogo";

describe("Yoyo Studio brand surfaces", () => {
  it("renders YoyoStudioLogo with unique per-instance SVG gradient IDs", async () => {
    await using screen = await render(
      <div className="flex items-center gap-4 p-4">
        <YoyoStudioLogo data-testid="logo-a" className="size-8" />
        <YoyoStudioLogo data-testid="logo-b" className="size-8" />
      </div>,
      { router: false },
    );

    const logoA = screen.getByTestId("logo-a").element();
    const logoB = screen.getByTestId("logo-b").element();
    const gradientsA = Array.from(logoA.querySelectorAll("linearGradient"), (el) => el.id);
    const gradientsB = Array.from(logoB.querySelectorAll("linearGradient"), (el) => el.id);
    expect(gradientsA).toHaveLength(2);
    expect(gradientsB).toHaveLength(2);
    expect(new Set([...gradientsA, ...gradientsB]).size).toBe(4);
    expect(logoA.getBoundingClientRect().width).toBeGreaterThan(0);
    expect(logoB.getBoundingClientRect().width).toBeGreaterThan(0);
  });

  it("renders Yoyo Studio brand mark and home link in the sidebar header", async () => {
    const originalViewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1280, 800);
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(originalViewport.width, originalViewport.height),
    };

    await using screen = await render(
      <TooltipProvider delay={0}>
        <SidebarProvider>
          <SidebarChromeHeader isElectron={false} />
        </SidebarProvider>
      </TooltipProvider>,
    );

    const homeLink = screen.getByRole("link", { name: "Yoyo Studio home" });
    await expect.element(homeLink).toBeVisible();
    const brandMark = screen.getByTestId("sidebar-brand-mark");
    await expect.element(brandMark).toBeVisible();
    expect(brandMark.element().textContent).toContain("Yoyo Studio");
    expect(brandMark.element().textContent).not.toContain("YoYo Pro");
    expect(brandMark.element().querySelector("svg")).not.toBeNull();
  });

  it("renders Yoyo Studio header on standalone pages", async () => {
    await using screen = await render(
      <StandalonePage>
        <StandalonePageHeader title="Connect" description="Pair this browser." />
      </StandalonePage>,
      { router: false },
    );

    const brand = screen.getByRole("img", { name: "Yoyo Studio" });
    await expect.element(brand).toBeVisible();
    expect(brand.element().textContent).toContain("Yoyo Studio");
    expect(brand.element().querySelector("svg")).not.toBeNull();
  });

  it("renders Yoyo Studio brand banner and explicit MIT upstream attribution in Settings > About", async () => {
    await using screen = await render(
      <TooltipProvider delay={0}>
        <AboutSettingsPanel />
      </TooltipProvider>,
    );

    const banner = screen.getByTestId("about-brand-banner");
    await expect.element(banner).toBeVisible();
    expect(banner.element().textContent).toContain("Yoyo Studio");
    expect(banner.element().querySelector("svg")).not.toBeNull();

    await expect
      .element(screen.getByText("Based on T3 Code (MIT License) by T3 Tools Inc."))
      .toBeVisible();
    await expect
      .element(
        screen.getByText(
          "How Yoyo Studio handles usage data. Anonymous usage telemetry is off by default unless you opt in.",
        ),
      )
      .toBeVisible();
    const telemetryButton = screen.getByRole("button", { name: "Telemetry guide" });
    await expect.element(telemetryButton).toBeVisible();
    await telemetryButton.click();
    await expect
      .element(screen.getByRole("heading", { name: "Yoyo Studio telemetry guide" }))
      .toBeVisible();
    await expect.element(screen.getByText("T3CODE_TELEMETRY_ENABLED=true")).toBeVisible();
    await expect
      .element(screen.getByText(/The only exception is optional agent feedback/))
      .toBeVisible();
    await screen.getByRole("button", { name: "Close" }).first().click();

    await expect
      .element(
        screen.getByText(
          "Applies only if you opt into optional upstream T3 Tools hosted relay or mobile services.",
        ),
      )
      .toBeVisible();
    const upstreamPrivacyLink = screen.getByRole("link", { name: "Upstream policy" });
    await expect.element(upstreamPrivacyLink).toBeVisible();
    expect(upstreamPrivacyLink.element().getAttribute("href")).toBe(UPSTREAM_PRIVACY_POLICY_URL);

    const upstreamLink = screen.getByRole("link", { name: "Upstream project" });
    await expect.element(upstreamLink).toBeVisible();
    expect(upstreamLink.element().getAttribute("href")).toBe("https://github.com/pingdotgg/t3code");
  });

  it("points boot error manual reinstall links to channel-specific fork releases", async () => {
    const bootShell = document.createElement("div");
    bootShell.id = "boot-shell";
    document.body.append(bootShell);
    const originalBridge = window.desktopBridge;
    Object.defineProperty(window, "desktopBridge", {
      configurable: true,
      writable: true,
      value: {
        cliCommand: {
          getState: async () => ({
            supported: false,
            installedPath: null,
            onPath: false,
            launcherPath: null,
          }),
        },
        getUpdateState: async () => ({ status: "idle" }),
        onUpdateState: () => () => {},
      },
    });
    try {
      showBootError(new Error("boom"), {
        environment: {
          version: "0.1.12",
          channel: resolveBootErrorChannel("0.1.12", ""),
          surface: "desktop",
          platform: "Win32",
          userAgent: "Test",
          time: "2026-11-29T00:00:00.000Z",
        },
      });
      const stableLinks = Array.from(bootShell.querySelectorAll("a"));
      const stableDownloadLink = stableLinks.find((a) =>
        a.textContent?.includes("Download and reinstall Yoyo Studio"),
      );
      expect(stableDownloadLink).toBeDefined();
      expect(stableDownloadLink?.getAttribute("href")).toBe(
        "https://github.com/freexcdom/yoyo-t3-mod/releases/latest",
      );
      const issueLink = stableLinks.find((a) =>
        a.textContent?.includes("File a bug report on GitHub"),
      );
      expect(issueLink).toBeDefined();
      expect(issueLink?.getAttribute("href")).toContain(
        "https://github.com/freexcdom/yoyo-t3-mod/issues/new",
      );

      showBootError(new Error("nightly boom"), {
        environment: {
          version: "0.1.12-nightly.20261129.1",
          channel: resolveBootErrorChannel("0.1.12-nightly.20261129.1", ""),
          surface: "desktop",
          platform: "Win32",
          userAgent: "Test",
          time: "2026-11-29T00:00:00.000Z",
        },
      });
      const nightlyLinks = Array.from(bootShell.querySelectorAll("a"));
      const nightlyDownloadLink = nightlyLinks.find((a) =>
        a.textContent?.includes("Browse nightly builds to reinstall Yoyo Studio"),
      );
      expect(nightlyDownloadLink).toBeDefined();
      expect(nightlyDownloadLink?.getAttribute("href")).toBe(
        "https://github.com/freexcdom/yoyo-t3-mod/releases?q=nightly",
      );
      expect(nightlyDownloadLink?.getAttribute("href")).not.toBe(
        stableDownloadLink?.getAttribute("href"),
      );
    } finally {
      Object.defineProperty(window, "desktopBridge", {
        configurable: true,
        writable: true,
        value: originalBridge,
      });
      bootShell.remove();
    }
  });
});
