import type { ConfirmDialogOptions } from "@t3tools/contracts";
import { msg } from "gt-react";

import { m, type MessageResolver } from "~/i18n/messages";

export type SystemDefaultAppOpenPolicy = "direct" | "confirm" | null;

// Safe, macro-free documents, spreadsheets, presentations, and standard archives
// that open directly in their OS default app when clicked locally. Macro-capable
// Office formats (.xlsb/.xlsm/.xls/.docm/.doc/.pptm/.ppt) and disk images (.iso/.dmg)
// stay in the confirm bucket below.
const DIRECT_SYSTEM_DEFAULT_APP_EXTENSIONS = new Set([
  ".pdf",
  ".xlsx",
  ".ods",
  ".numbers",
  ".docx",
  ".odt",
  ".rtf",
  ".pages",
  ".epub",
  ".pptx",
  ".odp",
  ".key",
  ".zip",
  ".7z",
  ".rar",
]);

// Binary installers, OS executables, disk images, and macro-capable Office documents:
// clicking them opens a confirmation prompt showing the exact path before launching.
const CONFIRM_SYSTEM_DEFAULT_APP_EXTENSIONS = new Set([
  ".exe",
  ".msi",
  ".msix",
  ".msixbundle",
  ".appx",
  ".appxbundle",
  ".msp",
  ".com",
  ".scr",
  ".lnk",
  ".pif",
  ".cpl",
  ".msc",
  ".chm",
  ".reg",
  ".url",
  ".xll",
  ".xlsb",
  ".xlsm",
  ".xls",
  ".docm",
  ".doc",
  ".pptm",
  ".ppt",
  ".iso",
  ".dmg",
  ".pkg",
  ".appimage",
  ".deb",
  ".rpm",
  ".apk",
]);

function extractRawFileBasename(rawPath: string): string {
  // Never strip `:N` suffixes here: callers pass filesystem paths (not `:line` refs),
  // so any colon inside the basename could be an NTFS Alternate Data Stream.
  const trimmed = rawPath.trim();
  if (trimmed.length === 0 || /[\\/]$/u.test(trimmed)) return "";
  const lastSlash = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return lastSlash >= 0 ? trimmed.slice(lastSlash + 1) : trimmed;
}

function extractLowercaseExtension(rawPath: string): string | null {
  const rawBasename = extractRawFileBasename(rawPath);
  if (rawBasename.length === 0) return null;
  // NTFS Alternate Data Streams (e.g. `setup.exe::$DATA`, `report.pdf:1`, `doc.pdf:evil.exe`)
  // must never match a benign extension.
  if (rawBasename.includes(":")) return null;
  // Windows strips trailing dots and spaces when resolving file handlers (`setup.exe.` -> `.exe`).
  const normalizedBasename = rawBasename.replace(/[. ]+$/u, "");
  const dotIndex = normalizedBasename.lastIndexOf(".");
  // Dotfiles without a stem (e.g. `.exe`) are not treated as having an extension.
  if (dotIndex <= 0 || dotIndex === normalizedBasename.length - 1) return null;
  return normalizedBasename.slice(dotIndex).toLowerCase();
}

export function resolveSystemDefaultAppPolicy(filePath: string): SystemDefaultAppOpenPolicy {
  const rawBasename = extractRawFileBasename(filePath);
  if (rawBasename.length === 0 || rawBasename.includes(":")) return null;
  const ext = extractLowercaseExtension(filePath);
  if (ext === null) return null;
  if (CONFIRM_SYSTEM_DEFAULT_APP_EXTENSIONS.has(ext)) return "confirm";
  if (DIRECT_SYSTEM_DEFAULT_APP_EXTENSIONS.has(ext)) return "direct";
  return null;
}

/**
 * Fail-closed gate for explicit "Open with default app" actions: every file requires
 * confirmation unless its normalized extension is on the safe non-executable allowlist
 * and has no NTFS Alternate Data Stream qualifier.
 */
export function requiresSystemDefaultAppConfirmation(filePath: string): boolean {
  const rawBasename = extractRawFileBasename(filePath);
  if (rawBasename.length === 0 || rawBasename.includes(":")) return true;
  const ext = extractLowercaseExtension(filePath);
  if (ext === null) return true;
  return !DIRECT_SYSTEM_DEFAULT_APP_EXTENSIONS.has(ext);
}

export function displayFileNameForPath(filePath: string): string {
  return extractRawFileBasename(filePath) || filePath;
}

export async function confirmSystemDefaultAppLaunch(input: {
  readonly absolutePath: string;
  readonly confirm:
    | ((message: string, options?: ConfirmDialogOptions) => Promise<boolean>)
    | undefined;
  readonly resolve?: MessageResolver;
}): Promise<boolean> {
  if (!input.confirm) return false;
  const resolve = input.resolve ?? m;
  const fileName = displayFileNameForPath(input.absolutePath);
  const message = [
    resolve(msg('Open "{fileName}" with the system default app?', { fileName })),
    resolve(
      msg("This file is an executable or installer and will run on your computer:\n{path}", {
        path: input.absolutePath,
      }),
    ),
  ].join("\n\n");
  return input.confirm(message, { variant: "destructive" });
}
