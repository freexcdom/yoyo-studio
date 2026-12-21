import { describe, expect, it } from "vite-plus/test";

import {
  formatAppDisplayName,
  resolveServerBackedAppDisplayName,
  resolveWebAppStageLabel,
  resolveWindowTitle,
} from "./branding.logic";

describe("branding.logic", () => {
  it("formats Yoyo Studio display names consistently with desktop branding", () => {
    expect(formatAppDisplayName({ baseName: "Yoyo Studio", stageLabel: "Beta" })).toBe(
      "Yoyo Studio",
    );
    expect(formatAppDisplayName({ baseName: "Yoyo Studio", stageLabel: "Latest" })).toBe(
      "Yoyo Studio",
    );
    expect(formatAppDisplayName({ baseName: "Yoyo Studio", stageLabel: "Dev" })).toBe(
      "Yoyo Studio (Dev)",
    );
    expect(formatAppDisplayName({ baseName: "Yoyo Studio", stageLabel: "Nightly" })).toBe(
      "Yoyo Studio (Nightly)",
    );
  });

  it("resolves web stage labels and server-backed nightly overrides", () => {
    expect(resolveWebAppStageLabel({ hostedAppChannel: null, development: false })).toBe("Beta");
    expect(resolveWebAppStageLabel({ hostedAppChannel: null, development: true })).toBe("Dev");
    expect(resolveWebAppStageLabel({ hostedAppChannel: "nightly", development: false })).toBe(
      "Nightly",
    );
    expect(
      resolveServerBackedAppDisplayName({
        baseName: "Yoyo Studio",
        fallbackDisplayName: "Yoyo Studio",
        fallbackStageLabel: "Beta",
        primaryServerVersion: "0.2.0-nightly.20261129.1",
      }),
    ).toBe("Yoyo Studio (Nightly)");
    expect(
      resolveServerBackedAppDisplayName({
        baseName: "Yoyo Studio",
        fallbackDisplayName: "Yoyo Studio",
        fallbackStageLabel: "Beta",
        primaryServerVersion: "0.2.0",
      }),
    ).toBe("Yoyo Studio");
  });

  it("formats browser and desktop window titles with Yoyo Studio", () => {
    expect(
      resolveWindowTitle({
        appDisplayName: "Yoyo Studio",
        projectTitle: "demo",
        threadTitle: "Ship logo",
        desktop: false,
      }),
    ).toBe("demo / Ship logo - Yoyo Studio");
    expect(
      resolveWindowTitle({
        appDisplayName: "Yoyo Studio",
        projectTitle: null,
        threadTitle: null,
        desktop: true,
      }),
    ).toBe("Yoyo Studio");
  });
});
