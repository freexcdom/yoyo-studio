import {
  BearerConnectionTarget,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { canUseDesktopNativeFileManager, isMatchingDesktopOs } from "./desktopFileManager";

const localPrimary = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("env-local"),
  label: "Local Windows",
  httpBaseUrl: "http://127.0.0.1:3773",
  wsBaseUrl: "ws://127.0.0.1:3773",
});

const wslLocal = new BearerConnectionTarget({
  connectionId: "local:wsl:Ubuntu",
  environmentId: EnvironmentId.make("env-wsl"),
  label: "WSL (Ubuntu)",
});

const remoteRelay = new RelayConnectionTarget({
  environmentId: EnvironmentId.make("env-remote"),
  label: "Remote Server",
});

describe("desktopFileManager eligibility", () => {
  it("matches desktop OS against server OS", () => {
    expect(isMatchingDesktopOs("win32", "Win32")).toBe(true);
    expect(isMatchingDesktopOs("linux", "Win32")).toBe(false);
    expect(isMatchingDesktopOs("darwin", "MacIntel")).toBe(true);
    expect(isMatchingDesktopOs("linux", "Linux x86_64")).toBe(true);
    expect(isMatchingDesktopOs(undefined, "Win32")).toBe(false);
  });

  it("enables native desktop file manager only for resolved local host environments", () => {
    expect(
      canUseDesktopNativeFileManager({
        hasDesktopBridgeMethod: true,
        remoteResolution: { isResolved: true, state: { mode: "local-exec" } },
        target: localPrimary,
        serverOs: "win32",
        navigatorPlatform: "Win32",
      }),
    ).toBe(true);
  });

  it("blocks native desktop file manager for remote, WSL, wslOnly, unresolved, or web contexts", () => {
    expect(
      canUseDesktopNativeFileManager({
        hasDesktopBridgeMethod: true,
        remoteResolution: {
          isResolved: true,
          state: { mode: "remote-links", host: { kind: "ssh-alias", host: "devbox" } },
        },
        target: remoteRelay,
        serverOs: "win32",
        navigatorPlatform: "Win32",
      }),
    ).toBe(false);

    expect(
      canUseDesktopNativeFileManager({
        hasDesktopBridgeMethod: true,
        remoteResolution: { isResolved: true, state: { mode: "remote-unavailable" } },
        target: remoteRelay,
        serverOs: "win32",
        navigatorPlatform: "Win32",
      }),
    ).toBe(false);

    expect(
      canUseDesktopNativeFileManager({
        hasDesktopBridgeMethod: true,
        remoteResolution: { isResolved: true, state: { mode: "local-exec" } },
        target: wslLocal,
        serverOs: "linux",
        navigatorPlatform: "Win32",
      }),
    ).toBe(false);

    // Windows desktop running wslOnly primary backend has serverOs === "linux".
    expect(
      canUseDesktopNativeFileManager({
        hasDesktopBridgeMethod: true,
        remoteResolution: { isResolved: true, state: { mode: "local-exec" } },
        target: localPrimary,
        serverOs: "linux",
        navigatorPlatform: "Win32",
      }),
    ).toBe(false);

    expect(
      canUseDesktopNativeFileManager({
        hasDesktopBridgeMethod: true,
        remoteResolution: { isResolved: false, state: { mode: "local-exec" } },
        target: localPrimary,
        serverOs: "win32",
        navigatorPlatform: "Win32",
      }),
    ).toBe(false);

    expect(
      canUseDesktopNativeFileManager({
        hasDesktopBridgeMethod: false,
        remoteResolution: { isResolved: true, state: { mode: "local-exec" } },
        target: localPrimary,
        serverOs: "win32",
        navigatorPlatform: "Win32",
      }),
    ).toBe(false);
  });
});
