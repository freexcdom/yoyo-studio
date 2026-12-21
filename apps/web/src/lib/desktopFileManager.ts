import { connectionRoutes, type ConnectionTarget } from "@t3tools/client-runtime/connection";
import {
  AuthOrchestrationOperateScope,
  type DesktopOpenInFileManagerInput,
  type DesktopOpenInFileManagerResult,
  type EnvironmentId,
} from "@t3tools/contracts";

import { desktopLocalBackendId } from "~/connection/desktopLocal";
import { isMacPlatform, isWindowsPlatform } from "~/lib/utils";
import { resolveRemoteOpenState, type RemoteOpenResolution } from "~/remoteOpen";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentPresentations } from "~/state/presentation";
import { hostEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { readEnvironmentScope } from "~/state/session";

export function isMatchingDesktopOs(
  serverOs: string | null | undefined,
  navigatorPlatform: string,
): boolean {
  if (!serverOs) return false;
  if (isWindowsPlatform(navigatorPlatform)) return serverOs === "win32";
  if (isMacPlatform(navigatorPlatform)) return serverOs === "darwin";
  return serverOs === "linux";
}

export function canUseDesktopNativeFileManager(input: {
  readonly hasDesktopBridgeMethod: boolean;
  readonly remoteResolution: RemoteOpenResolution;
  readonly target: ConnectionTarget | null;
  readonly serverOs: string | null | undefined;
  readonly navigatorPlatform: string;
}): boolean {
  if (!input.hasDesktopBridgeMethod) return false;
  if (!input.remoteResolution.isResolved || input.remoteResolution.state.mode !== "local-exec") {
    return false;
  }
  if (input.target === null) return false;
  const localBackendId = desktopLocalBackendId(input.target);
  if (localBackendId !== null && localBackendId.startsWith("wsl:")) {
    return false;
  }
  return isMatchingDesktopOs(input.serverOs, input.navigatorPlatform);
}

/**
 * Opens a path directly through Electron's main process when targeting the desktop app's own
 * local OS environment. Returns `null` when the target is remote, WSL, unresolved, or web-only
 * so callers fall back to the server RPC.
 */
export async function tryOpenInLocalDesktopFileManager(input: {
  readonly environmentId: EnvironmentId;
  readonly path: string;
  readonly reveal?: boolean;
}): Promise<DesktopOpenInFileManagerResult | null> {
  if (typeof window === "undefined") return null;
  const openInFileManager = window.desktopBridge?.openInFileManager;
  if (openInFileManager === undefined) return null;
  if (!readEnvironmentScope(input.environmentId, AuthOrchestrationOperateScope)) return null;

  const presentation = appAtomRegistry.get(
    environmentPresentations.presentationAtom(input.environmentId),
  );
  const entry = presentation?.entry ?? null;
  const remoteResolution: RemoteOpenResolution =
    entry === null
      ? { state: { mode: "local-exec" }, isResolved: false }
      : {
          state: resolveRemoteOpenState({
            target: entry.target,
            routes: connectionRoutes(entry),
            remoteOpenTargets: presentation?.serverConfig?.remoteOpenTargets,
            isDesktopRenderer: true,
            hostEnvironmentId: appAtomRegistry.get(hostEnvironmentIdAtom),
          }),
          isResolved: true,
        };

  if (
    !canUseDesktopNativeFileManager({
      hasDesktopBridgeMethod: true,
      remoteResolution,
      target: entry?.target ?? null,
      serverOs: presentation?.serverConfig?.environment.platform.os,
      navigatorPlatform: navigator.platform,
    })
  ) {
    return null;
  }

  const payload: DesktopOpenInFileManagerInput = {
    path: input.path,
    ...(input.reveal === true ? { reveal: true } : {}),
  };
  try {
    return await openInFileManager(payload);
  } catch (error) {
    return {
      ok: false,
      code: "open-failed",
      message: error instanceof Error ? error.message : String(error),
    };
  }
}
