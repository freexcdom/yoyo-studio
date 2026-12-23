import { describe, expect, it, vi } from "vite-plus/test";

import {
  confirmSystemDefaultAppLaunch,
  displayFileNameForPath,
  requiresSystemDefaultAppConfirmation,
  resolveSystemDefaultAppPolicy,
} from "./systemDefaultApp";

describe("systemDefaultApp", () => {
  it("classifies PDF, macro-free Office documents, and standard archives for direct external open", () => {
    expect(resolveSystemDefaultAppPolicy("D:/docs/report.pdf")).toBe("direct");
    expect(resolveSystemDefaultAppPolicy("D:\\work\\Budget 2026.XLSX")).toBe("direct");
    expect(resolveSystemDefaultAppPolicy("docs/plan.docx")).toBe("direct");
    expect(resolveSystemDefaultAppPolicy("slides/deck.pptx")).toBe("direct");
    expect(resolveSystemDefaultAppPolicy("release/bundle.zip")).toBe("direct");
    expect(resolveSystemDefaultAppPolicy("release/archive.7z")).toBe("direct");
  });

  it("classifies executables, installers, disk images, and macro-capable Office files as confirm-before-launch", () => {
    expect(resolveSystemDefaultAppPolicy("D:/workspace/release/Yoyo-Studio-0.1.11-x64.exe")).toBe(
      "confirm",
    );
    expect(resolveSystemDefaultAppPolicy("installers/setup.MSI")).toBe("confirm");
    expect(resolveSystemDefaultAppPolicy("C:\\Users\\demo\\Desktop\\app.lnk")).toBe("confirm");
    expect(resolveSystemDefaultAppPolicy("docs/macros.xlsb")).toBe("confirm");
    expect(resolveSystemDefaultAppPolicy("docs/macros.xlsm")).toBe("confirm");
    expect(resolveSystemDefaultAppPolicy("docs/legacy.xls")).toBe("confirm");
    expect(resolveSystemDefaultAppPolicy("docs/macros.docm")).toBe("confirm");
    expect(resolveSystemDefaultAppPolicy("docs/legacy.doc")).toBe("confirm");
    expect(resolveSystemDefaultAppPolicy("docs/macros.pptm")).toBe("confirm");
    expect(resolveSystemDefaultAppPolicy("docs/legacy.ppt")).toBe("confirm");
    expect(resolveSystemDefaultAppPolicy("dist/installer.iso")).toBe("confirm");
    expect(resolveSystemDefaultAppPolicy("dist/installer.dmg")).toBe("confirm");
    expect(resolveSystemDefaultAppPolicy("dist/app.pkg")).toBe("confirm");
    expect(resolveSystemDefaultAppPolicy("dist/app.AppImage")).toBe("confirm");
  });

  it("keeps source code, markdown, CSV, images, scripts, folders, dotfiles, and ADS paths out of direct-open", () => {
    expect(resolveSystemDefaultAppPolicy("src/index.ts")).toBeNull();
    expect(resolveSystemDefaultAppPolicy("README.md")).toBeNull();
    expect(resolveSystemDefaultAppPolicy("data/export.csv")).toBeNull();
    expect(resolveSystemDefaultAppPolicy("assets/hero.png")).toBeNull();
    expect(resolveSystemDefaultAppPolicy("scripts/deploy.sh")).toBeNull();
    expect(resolveSystemDefaultAppPolicy("scripts/build.ps1")).toBeNull();
    expect(resolveSystemDefaultAppPolicy("scripts/run.bat")).toBeNull();
    expect(resolveSystemDefaultAppPolicy("exports.pdf/")).toBeNull();
    expect(resolveSystemDefaultAppPolicy("exports.exe\\")).toBeNull();
    expect(resolveSystemDefaultAppPolicy(".exe")).toBeNull();
    expect(resolveSystemDefaultAppPolicy("C:\\work\\doc.pdf:evil.exe")).toBeNull();
    expect(resolveSystemDefaultAppPolicy("C:\\work\\report.pdf:1")).toBeNull();
    expect(resolveSystemDefaultAppPolicy("C:\\work\\report.pdf:1:2")).toBeNull();
    expect(resolveSystemDefaultAppPolicy("")).toBeNull();
  });

  it("fails closed on requiresSystemDefaultAppConfirmation including Windows normalization and numeric ADS vectors", () => {
    // Allowlisted safe non-executable docs skip confirmation.
    expect(requiresSystemDefaultAppConfirmation("docs/report.pdf")).toBe(false);
    expect(requiresSystemDefaultAppConfirmation("data/sheet.xlsx")).toBe(false);
    expect(requiresSystemDefaultAppConfirmation("docs/plan.docx")).toBe(false);

    // Executables, scripts, macro/legacy Office, disk images, Windows handlers, and unknown binaries all require confirmation.
    expect(requiresSystemDefaultAppConfirmation("release/setup.exe")).toBe(true);
    expect(requiresSystemDefaultAppConfirmation("scripts/build.ps1")).toBe(true);
    expect(requiresSystemDefaultAppConfirmation("scripts/run.bat")).toBe(true);
    expect(requiresSystemDefaultAppConfirmation("scripts/deploy.sh")).toBe(true);
    expect(requiresSystemDefaultAppConfirmation("C:\\work\\export.reg")).toBe(true);
    expect(requiresSystemDefaultAppConfirmation("C:\\work\\shortcut.url")).toBe(true);
    expect(requiresSystemDefaultAppConfirmation("C:\\work\\tool.pif")).toBe(true);
    expect(requiresSystemDefaultAppConfirmation("C:\\work\\panel.cpl")).toBe(true);
    expect(requiresSystemDefaultAppConfirmation("C:\\work\\help.chm")).toBe(true);
    expect(requiresSystemDefaultAppConfirmation("C:\\work\\admin.msc")).toBe(true);
    expect(requiresSystemDefaultAppConfirmation("C:\\work\\addin.xll")).toBe(true);
    expect(requiresSystemDefaultAppConfirmation("docs/macros.xlsb")).toBe(true);
    expect(requiresSystemDefaultAppConfirmation("docs/macros.xlsm")).toBe(true);
    expect(requiresSystemDefaultAppConfirmation("docs/legacy.xls")).toBe(true);
    expect(requiresSystemDefaultAppConfirmation("docs/legacy.doc")).toBe(true);
    expect(requiresSystemDefaultAppConfirmation("docs/legacy.ppt")).toBe(true);
    expect(requiresSystemDefaultAppConfirmation("dist/image.iso")).toBe(true);
    expect(requiresSystemDefaultAppConfirmation("dist/image.dmg")).toBe(true);
    expect(requiresSystemDefaultAppConfirmation("docs/app.desktop")).toBe(true);
    expect(requiresSystemDefaultAppConfirmation("bin/unknown.bin")).toBe(true);
    expect(requiresSystemDefaultAppConfirmation("bin/extensionless")).toBe(true);

    // Windows trailing dots/spaces and both named & numeric NTFS Alternate Data Streams fail closed.
    expect(requiresSystemDefaultAppConfirmation("C:\\work\\setup.exe.")).toBe(true);
    expect(requiresSystemDefaultAppConfirmation("C:\\work\\setup.exe . ")).toBe(true);
    expect(requiresSystemDefaultAppConfirmation("C:\\work\\setup.exe::$DATA")).toBe(true);
    expect(requiresSystemDefaultAppConfirmation("C:\\work\\doc.pdf:evil.exe")).toBe(true);
    expect(requiresSystemDefaultAppConfirmation("C:\\work\\report.pdf:1")).toBe(true);
    expect(requiresSystemDefaultAppConfirmation("C:\\work\\report.pdf:1:2")).toBe(true);
    expect(requiresSystemDefaultAppConfirmation("C:\\work\\report.pdf:1-2")).toBe(true);
    expect(resolveSystemDefaultAppPolicy("C:\\work\\setup.exe.")).toBe("confirm");
    expect(resolveSystemDefaultAppPolicy("C:\\work\\setup.exe :1")).toBeNull();
  });

  it("extracts display filenames across Windows and POSIX paths", () => {
    expect(displayFileNameForPath("D:\\release\\Yoyo-Studio-0.1.11-x64.exe")).toBe(
      "Yoyo-Studio-0.1.11-x64.exe",
    );
    expect(displayFileNameForPath("/tmp/docs/report.pdf")).toBe("report.pdf");
  });

  it("prompts with filename, full path, and destructive confirm variant; fails closed without confirm API", async () => {
    expect(
      await confirmSystemDefaultAppLaunch({
        absolutePath: "D:\\release\\setup.exe",
        confirm: undefined,
      }),
    ).toBe(false);

    const confirm = vi.fn().mockResolvedValue(true);
    const approved = await confirmSystemDefaultAppLaunch({
      absolutePath: "D:\\release\\setup.exe",
      confirm,
    });
    expect(approved).toBe(true);
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining("setup.exe"), {
      variant: "destructive",
    });
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining("D:\\release\\setup.exe"), {
      variant: "destructive",
    });
  });
});
