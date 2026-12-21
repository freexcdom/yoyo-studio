import { EnvironmentId, ServerConfig } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "../../index.css";
import { render } from "../../../test/render";
import { RelayForceHttp2Row } from "./ConnectionsSettings";

const decodeServerConfig = Schema.decodeUnknownSync(ServerConfig);

function makeDecodedServerConfig(options: {
  readonly relayForceHttp2Setting?: boolean;
  readonly relayForceHttp2?: boolean;
}) {
  return decodeServerConfig({
    environment: {
      environmentId: EnvironmentId.make("env-1"),
      label: "Local",
      platform: { os: "windows", arch: "x64" },
      serverVersion: "0.0.46",
      capabilities: {
        repositoryIdentity: true,
        ...(options.relayForceHttp2Setting ? { relayForceHttp2Setting: true } : {}),
      },
    },
    auth: {
      policy: "loopback-browser",
      bootstrapMethods: [],
      sessionMethods: [],
      sessionCookieName: "test",
    },
    cwd: "/test",
    keybindingsConfigPath: "/test/keybindings.json",
    keybindings: [],
    issues: [],
    providers: [],
    availableEditors: [],
    observability: {
      logsDirectoryPath: "/test/logs",
      localTracingEnabled: false,
      otlpTracesEnabled: false,
      otlpMetricsEnabled: false,
    },
    settings:
      options.relayForceHttp2 === undefined ? {} : { relayForceHttp2: options.relayForceHttp2 },
  });
}

describe("RelayForceHttp2Row", () => {
  it("hides for older servers lacking relayForceHttp2Setting even though ServerConfig defaults relayForceHttp2 to false", async () => {
    const legacyConfig = makeDecodedServerConfig({});
    expect(legacyConfig.settings.relayForceHttp2).toBe(false);
    expect(legacyConfig.environment.capabilities.relayForceHttp2Setting).toBeUndefined();

    const onUpdateSettings = vi.fn<(patch: { readonly relayForceHttp2: boolean }) => void>();
    await using screen = await render(
      <RelayForceHttp2Row
        canReadRelay
        canManageRelay
        canWriteAccess
        serverConfig={legacyConfig}
        onUpdateSettings={onUpdateSettings}
      />,
      { router: false },
    );

    const toggle = page.getByRole("switch", { name: "Relay stable mode (Force HTTP/2)" });
    await expect.element(toggle).not.toBeInTheDocument();

    // Also hidden when serverConfig has not loaded yet.
    await screen.rerender(
      <RelayForceHttp2Row
        canReadRelay
        canManageRelay
        canWriteAccess
        serverConfig={null}
        onUpdateSettings={onUpdateSettings}
      />,
    );
    await expect.element(toggle).not.toBeInTheDocument();
  });

  it("renders when relayForceHttp2Setting capability is present, reflects state, disables without access:write, and dispatches updates", async () => {
    const onUpdateSettings = vi.fn<(patch: { readonly relayForceHttp2: boolean }) => void>();

    await using screen = await render(
      <RelayForceHttp2Row
        canReadRelay
        canManageRelay={false}
        canWriteAccess
        serverConfig={makeDecodedServerConfig({
          relayForceHttp2Setting: true,
          relayForceHttp2: false,
        })}
        onUpdateSettings={onUpdateSettings}
      />,
      { router: false },
    );

    const toggle = page.getByRole("switch", { name: "Relay stable mode (Force HTTP/2)" });
    await expect.element(toggle).toBeVisible();
    await expect.element(toggle).toBeEnabled();
    await expect.element(toggle).toHaveAttribute("aria-checked", "false");

    await userEvent.click(toggle);
    expect(onUpdateSettings).toHaveBeenCalledWith({ relayForceHttp2: true });

    await screen.rerender(
      <RelayForceHttp2Row
        canReadRelay
        canManageRelay={false}
        canWriteAccess
        serverConfig={makeDecodedServerConfig({
          relayForceHttp2Setting: true,
          relayForceHttp2: true,
        })}
        onUpdateSettings={onUpdateSettings}
      />,
    );
    await expect.element(toggle).toHaveAttribute("aria-checked", "true");

    await userEvent.click(toggle);
    expect(onUpdateSettings).toHaveBeenCalledWith({ relayForceHttp2: false });

    // Without access:write permission, the switch stays visible (read-only) and disabled.
    onUpdateSettings.mockClear();
    await screen.rerender(
      <RelayForceHttp2Row
        canReadRelay
        canManageRelay={false}
        canWriteAccess={false}
        serverConfig={makeDecodedServerConfig({
          relayForceHttp2Setting: true,
          relayForceHttp2: true,
        })}
        onUpdateSettings={onUpdateSettings}
      />,
    );
    await expect.element(toggle).toBeDisabled();

    // Hidden when relay is neither readable nor manageable.
    await screen.rerender(
      <RelayForceHttp2Row
        canReadRelay={false}
        canManageRelay={false}
        canWriteAccess
        serverConfig={makeDecodedServerConfig({
          relayForceHttp2Setting: true,
          relayForceHttp2: false,
        })}
        onUpdateSettings={onUpdateSettings}
      />,
    );
    await expect.element(toggle).not.toBeInTheDocument();
  });
});
