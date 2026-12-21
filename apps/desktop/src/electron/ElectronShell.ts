import { MAC_PERMISSION_SETTINGS_URLS } from "../permissions/MacPermission.ts";
import {
  isLocalEditorFileUrl,
  REMOTE_CAPABLE_EDITOR_IDS,
  remoteSchemeForEditor,
  type DesktopOpenInFileManagerInput,
  type DesktopOpenInFileManagerResult,
  type SystemSettingsPane,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as Electron from "electron";

// Remote editor deep links and local editor file links must reach the OS handler.
const SAFE_WEB_PROTOCOLS = new Set(["http:", "https:"]);
const REMOTE_EDITOR_PROTOCOLS = new Set(
  REMOTE_CAPABLE_EDITOR_IDS.flatMap((id) => {
    const scheme = remoteSchemeForEditor(id);
    return scheme === undefined ? [] : [`${scheme}:`];
  }),
);

// "Use T3 Code in another app" opens these apps (apps/web/src/components/mcp/mcpApps.ts). Match
// each exact link shape the wizard sends, never a whole scheme.
const isAppLaunchUrl = (url: URL) =>
  url.protocol === "grokbot:" &&
  url.host === "app" &&
  url.pathname === "/v1/prompt" &&
  url.username.length === 0 &&
  url.password.length === 0 &&
  url.hash.length === 0 &&
  [...url.searchParams.keys()].join() === "text";

// Zed embeds [user@]host in the path; reject passwords and ports there.
const ZED_SSH_PATHNAME = /^\/(?:[^/@:]+@)?[^/@:]+\/.*$/;

const isRemoteEditorUrl = (url: URL) =>
  REMOTE_EDITOR_PROTOCOLS.has(url.protocol) &&
  url.username.length === 0 &&
  url.password.length === 0 &&
  (url.protocol === "zed:"
    ? url.host === "ssh" && ZED_SSH_PATHNAME.test(url.pathname)
    : url.protocol === "jetbrains:"
      ? url.host === "gateway" &&
        url.pathname === "/ssh/environment" &&
        (url.searchParams.get("h") ?? "").length > 0
      : url.host === "vscode-remote" &&
        url.pathname.startsWith("/ssh-remote+") &&
        url.pathname.length > "/ssh-remote+".length);

export function parseSafeExternalUrl(rawUrl: unknown): Option.Option<string> {
  if (typeof rawUrl !== "string") {
    return Option.none();
  }

  try {
    const url = new URL(rawUrl);
    return SAFE_WEB_PROTOCOLS.has(url.protocol) ||
      isAppLaunchUrl(url) ||
      isRemoteEditorUrl(url) ||
      isLocalEditorFileUrl(url)
      ? Option.some(url.href)
      : Option.none();
  } catch {
    return Option.none();
  }
}

// Allow only Windows drive-letter paths (C:\...) or standard UNC shares (\\server\share...),
// explicitly rejecting DOS device / Win32 object namespaces (\\.\..., \\?\...) before any fs I/O.
const WINDOWS_DRIVE_ABSOLUTE_PATH = /^[A-Za-z]:\\/u;
const WINDOWS_UNC_SHARE_PATH =
  /^\\\\(?![.?]+(?:\\|$))[^\\/?*"<>|\s]+\\(?![.?]+(?:\\|$))[^\\/?*"<>|]+/u;

function normalizeLocalFileManagerPath(
  rawPath: string,
  homeDirectory: string,
  platform: NodeJS.Platform,
): string | null {
  if (rawPath.trim().length === 0 || rawPath.includes("\0")) {
    return null;
  }
  const expanded =
    rawPath === "~"
      ? homeDirectory
      : rawPath.startsWith("~/") || rawPath.startsWith("~\\")
        ? `${homeDirectory.replace(/[\\/]+$/u, "")}${rawPath.slice(1)}`
        : rawPath;
  if (platform === "win32") {
    const normalized = expanded.replaceAll("/", "\\");
    if (
      normalized === "\\\\." ||
      normalized === "\\\\?" ||
      normalized.startsWith("\\\\.\\") ||
      normalized.startsWith("\\\\?\\")
    ) {
      return null;
    }
    if (!WINDOWS_DRIVE_ABSOLUTE_PATH.test(normalized) && !WINDOWS_UNC_SHARE_PATH.test(normalized)) {
      return null;
    }
    return normalized;
  }
  if (!expanded.startsWith("/")) {
    return null;
  }
  return expanded.replace(/\/+/gu, "/");
}

function showItemInFileManager(
  resolvedPath: string,
): Effect.Effect<DesktopOpenInFileManagerResult> {
  return Effect.sync((): DesktopOpenInFileManagerResult => {
    try {
      Electron.shell.showItemInFolder(resolvedPath);
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        code: "open-failed",
        message: error instanceof Error ? error.message : String(error),
      };
    }
  });
}

export class ElectronShell extends Context.Service<
  ElectronShell,
  {
    readonly openExternal: (rawUrl: unknown) => Effect.Effect<boolean>;
    readonly openInFileManager: (
      input: DesktopOpenInFileManagerInput,
    ) => Effect.Effect<DesktopOpenInFileManagerResult, never, FileSystem.FileSystem>;
    readonly openSystemSettings: (pane: SystemSettingsPane) => Effect.Effect<boolean>;
    readonly copyText: (text: string) => Effect.Effect<void>;
  }
>()("@t3tools/desktop/electron/ElectronShell") {}

/** @public */
export const make = ElectronShell.of({
  openExternal: Effect.fn("ElectronShell.openExternal")(function (rawUrl) {
    return Option.match(parseSafeExternalUrl(rawUrl), {
      onNone: () => Effect.succeed(false),
      onSome: (externalUrl) =>
        Effect.promise(() =>
          Electron.shell.openExternal(externalUrl).then(
            () => true,
            () => false,
          ),
        ),
    });
  }),
  openInFileManager: Effect.fn("ElectronShell.openInFileManager")(function* (input) {
    const fileSystem = yield* FileSystem.FileSystem;
    const platform = yield* HostProcess.Platform;
    const homeDirectory = yield* HostProcess.HomeDirectory;

    const resolvedPath = normalizeLocalFileManagerPath(input.path, homeDirectory, platform);
    if (resolvedPath === null) {
      return {
        ok: false,
        code: "invalid-path",
        message: "Path must be an absolute local path.",
      } as const;
    }

    const statResult = yield* fileSystem.stat(resolvedPath).pipe(Effect.result);
    if (statResult._tag === "Failure") {
      if (statResult.failure.reason._tag === "NotFound") {
        return {
          ok: false,
          code: "not-found",
          message: `No file or folder exists at ${resolvedPath}`,
        } as const;
      }
      return {
        ok: false,
        code: "open-failed",
        message: statResult.failure.message,
      } as const;
    }

    // Never call shell.openPath on a non-directory file: on Windows that executes .exe/.bat/.cmd/.ps1.
    if (input.reveal === true || statResult.success.type !== "Directory") {
      return yield* showItemInFileManager(resolvedPath);
    }

    return yield* Effect.promise(async (): Promise<DesktopOpenInFileManagerResult> => {
      try {
        const errorMessage = await Electron.shell.openPath(resolvedPath);
        if (errorMessage.trim().length > 0) {
          return {
            ok: false,
            code: "open-failed",
            message: errorMessage,
          };
        }
        return { ok: true };
      } catch (error) {
        return {
          ok: false,
          code: "open-failed",
          message: error instanceof Error ? error.message : String(error),
        };
      }
    });
  }),
  openSystemSettings: Effect.fn("ElectronShell.openSystemSettings")(function (pane) {
    return Effect.promise(() =>
      Electron.shell.openExternal(MAC_PERMISSION_SETTINGS_URLS[pane]).then(
        () => true,
        () => false,
      ),
    );
  }),
  copyText: Effect.fn("ElectronShell.copyText")(function (text) {
    return Effect.promise(() => Electron.clipboard.writeText(text).catch(() => undefined));
  }),
});

export const layer = Layer.succeed(ElectronShell, make);
