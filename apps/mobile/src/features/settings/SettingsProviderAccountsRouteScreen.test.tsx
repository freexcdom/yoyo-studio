import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerConfig,
  type ServerProvider,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { Children, mocks } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => children,
  mocks: {
    targets: [] as Array<{
      readonly environmentId: EnvironmentId;
      readonly label: string;
      readonly serverConfig: ServerConfig;
    }>,
    readOnly: new Set<string>(),
    canMutate: true,
    providersByEnvironment: new Map<string, ReadonlyArray<ServerProvider>>(),
    configByEnvironment: new Map<string, ServerConfig>(),
    mutateProviderInstance: vi.fn(),
  },
}));

vi.mock("react-native", () => ({
  View: Children,
  ScrollView: Children,
  TextInput: () => null,
  Pressable: ({ children }: { children?: ReactNode }) => children,
  useWindowDimensions: () => ({ width: 390, height: 844, scale: 3, fontScale: 1 }),
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: unknown) => {
    if (atom === "providersByEnvironment") return mocks.providersByEnvironment;
    if (typeof atom === "object" && atom !== null && "kind" in atom) {
      const tagged = atom as { readonly kind: string; readonly environmentId: string };
      if (tagged.kind === "mutatePermission") return mocks.canMutate;
      if (tagged.kind === "configValue") {
        return mocks.configByEnvironment.get(tagged.environmentId) ?? null;
      }
    }
    return false;
  },
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("../../state/atom-registry", () => ({
  appAtomRegistry: {
    get: (atom: unknown) => {
      if (typeof atom === "object" && atom !== null && "kind" in atom) {
        const tagged = atom as { readonly kind: string; readonly environmentId: string };
        if (tagged.kind === "configValue") {
          return mocks.configByEnvironment.get(tagged.environmentId) ?? null;
        }
      }
      return null;
    },
  },
}));
vi.mock("../../state/presentation", () => ({
  environmentPresentations: {
    providersByEnvironmentAtom: "providersByEnvironment",
  },
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({ data: null, error: null }),
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    configValueAtom: (environmentId: EnvironmentId) => ({ kind: "configValue", environmentId }),
    mutateProviderInstance: {
      label: "mutateProviderInstance",
      permissionAtom: (environmentId: EnvironmentId) => ({
        kind: "mutatePermission",
        environmentId,
      }),
    },
    providerAuthState: () => ({}),
    startProviderAuth: {},
    respondProviderAuth: {},
    completeProviderAuth: {},
    cancelProviderAuth: {},
    logoutProviderAuth: {},
    removeProviderAuthMethod: { permissionAtom: () => ({ kind: "removePermission" }) },
  },
}));
vi.mock("../../state/session", () => ({
  useEnvironmentsWithScope: () =>
    new Set(
      mocks.targets
        .map((target) => target.environmentId)
        .filter((environmentId) => !mocks.readOnly.has(environmentId)),
    ),
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: { readonly label?: string }) =>
    command?.label === "mutateProviderInstance"
      ? mocks.mutateProviderInstance
      : vi.fn(async () => AsyncResult.success(undefined)),
}));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../../components/ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/ui/ControlPill", () => ({ ControlPill: () => null }));
vi.mock("../../components/ui/ErrorBanner", () => ({
  ErrorBanner: ({ message }: { readonly message: string }) => <div role="alert">{message}</div>,
}));
vi.mock("../../components/ui/ListActionRow", () => ({ ListActionRow: () => null }));
vi.mock("../../components/ui/ListRowLayout", () => ({
  ListRowLayout: ({
    label,
    description,
    accessory,
  }: {
    readonly label: string;
    readonly description?: string;
    readonly accessory?: ReactNode;
  }) => (
    <div>
      <span>{label}</span>
      {description ? <span>{description}</span> : null}
      {accessory}
    </div>
  ),
}));
vi.mock("../../components/ui/Menu", () => ({ Menu: Children }));
vi.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: Children }));
vi.mock("../../components/ui/ThemedSwitch", () => ({
  ThemedSwitch: ({
    accessibilityLabel,
    disabled,
    value,
    onValueChange,
  }: {
    readonly accessibilityLabel?: string;
    readonly disabled?: boolean;
    readonly value: boolean;
    readonly onValueChange: (value: boolean) => void;
  }) => (
    <input
      type="checkbox"
      role="switch"
      aria-label={accessibilityLabel}
      disabled={disabled}
      checked={value}
      onChange={(event) => onValueChange(event.currentTarget.checked)}
    />
  ),
}));
vi.mock("../../components/ProviderIcon", () => ({ ProviderIcon: () => null }));
vi.mock("../../lib/openExternalUrl", () => ({ tryOpenExternalUrl: vi.fn() }));
vi.mock("./appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeAppearance: "dark" }),
}));
vi.mock("./components/SettingsScreen", () => ({ SettingsScreen: Children }));
vi.mock("./components/SettingsEnvironmentFilterHeader", () => ({
  useSettingsEnvironmentMenu: () => undefined,
}));
vi.mock("./components/SettingsSection", () => ({
  SettingsSection: ({
    title,
    children,
  }: {
    readonly title?: string;
    readonly children?: ReactNode;
  }) => (
    <section>
      {title ? <h2>{title}</h2> : null}
      {children}
    </section>
  ),
}));
vi.mock("./ClaudeAccounts", () => ({
  AddClaudeAccount: () => null,
  ClaudeAccount: () => null,
}));
vi.mock("./settings-environment-filter", () => ({
  useSettingsEnvironmentFilter: () => ({ selectedTargets: mocks.targets }),
}));

import { SettingsProviderAccountsRouteScreen } from "./SettingsProviderAccountsRouteScreen";

const ENV_ID = EnvironmentId.make("env-mobile");
const ANTIGRAVITY_ID = ProviderInstanceId.make("antigravity");
const CODEX_ID = ProviderInstanceId.make("codex");
const ACP_ID = ProviderInstanceId.make("custom-acp");

function makeProvider(
  instanceId: ProviderInstanceId,
  driver: string,
  displayName: string,
): ServerProvider {
  return {
    instanceId,
    driver: ProviderDriverKind.make(driver),
    displayName,
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-07T10:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
  };
}

function makeConfig(
  providerInstances: ServerConfig["settings"]["providerInstances"],
): ServerConfig {
  return {
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances,
    },
    providers: [],
  } as unknown as ServerConfig;
}

describe("SettingsProviderAccountsRouteScreen usage access", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    mocks.targets = [];
    mocks.readOnly.clear();
    mocks.canMutate = true;
    mocks.providersByEnvironment.clear();
    mocks.configByEnvironment.clear();
    mocks.mutateProviderInstance.mockReset();
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it("hides usage access controls when AuthProvidersManageScope is not granted", () => {
    const config = makeConfig({
      [ANTIGRAVITY_ID]: {
        driver: ProviderDriverKind.make("antigravity"),
        enabled: true,
        usageAccess: "allowed",
      },
    });
    mocks.targets = [{ environmentId: ENV_ID, label: "Mac Studio", serverConfig: config }];
    mocks.readOnly.add(ENV_ID);
    mocks.configByEnvironment.set(ENV_ID, config);
    mocks.providersByEnvironment.set(ENV_ID, [
      makeProvider(ANTIGRAVITY_ID, "antigravity", "Antigravity"),
    ]);

    act(() => {
      root.render(<SettingsProviderAccountsRouteScreen />);
    });

    expect(container.textContent).toContain("Limited permissions");
    expect(container.querySelector('[role="switch"]')).toBeNull();
    expect(mocks.mutateProviderInstance).not.toHaveBeenCalled();
  });

  it("supports revoking and re-allowing usage access for usage-capable providers while preserving existing instance fields", async () => {
    let currentConfig = makeConfig({
      [ANTIGRAVITY_ID]: {
        driver: ProviderDriverKind.make("antigravity"),
        enabled: true,
        usageAccess: "allowed",
        config: { binaryPath: "/opt/agy" },
      },
      [CODEX_ID]: {
        driver: ProviderDriverKind.make("codex"),
        enabled: true,
        usageAccess: "denied",
      },
    });
    mocks.targets = [{ environmentId: ENV_ID, label: "Mac Studio", serverConfig: currentConfig }];
    mocks.configByEnvironment.set(ENV_ID, currentConfig);
    mocks.providersByEnvironment.set(ENV_ID, [
      makeProvider(ANTIGRAVITY_ID, "antigravity", "Antigravity"),
      makeProvider(CODEX_ID, "codex", "Codex"),
      makeProvider(ACP_ID, "acpRegistry", "Custom ACP"),
    ]);
    mocks.mutateProviderInstance.mockImplementation(
      async ({
        input,
      }: {
        readonly input: {
          readonly providerInstanceMutation: {
            readonly instanceId: ProviderInstanceId;
            readonly instance: ServerConfig["settings"]["providerInstances"][ProviderInstanceId];
          };
        };
      }) => {
        currentConfig = makeConfig({
          ...currentConfig.settings.providerInstances,
          [input.providerInstanceMutation.instanceId]: input.providerInstanceMutation.instance,
        });
        mocks.configByEnvironment.set(ENV_ID, currentConfig);
        return AsyncResult.success(undefined);
      },
    );

    act(() => {
      root.render(<SettingsProviderAccountsRouteScreen />);
    });

    const switches = [...container.querySelectorAll<HTMLInputElement>('[role="switch"]')];
    expect(switches.map((el) => el.getAttribute("aria-label"))).toEqual([
      "Usage access for Antigravity",
      "Usage access for Codex",
    ]);
    expect(container.textContent).toContain("Session history and sign-in");
    expect(container.textContent).toContain("Session history");
    expect(switches[0]!.checked).toBe(true);
    expect(switches[1]!.checked).toBe(false);

    // 1. Revoke Antigravity (allowed -> denied)
    await act(async () => {
      switches[0]!.click();
    });
    expect(mocks.mutateProviderInstance).toHaveBeenNthCalledWith(1, {
      environmentId: ENV_ID,
      input: {
        patch: {},
        providerInstanceMutation: {
          operation: "upsert",
          instanceId: ANTIGRAVITY_ID,
          instance: {
            driver: ProviderDriverKind.make("antigravity"),
            enabled: true,
            usageAccess: "denied",
            config: { binaryPath: "/opt/agy" },
          },
        },
      },
    });

    // 2. Re-allow Codex (denied -> allowed)
    await act(async () => {
      switches[1]!.click();
    });
    expect(mocks.mutateProviderInstance).toHaveBeenNthCalledWith(2, {
      environmentId: ENV_ID,
      input: {
        patch: {},
        providerInstanceMutation: {
          operation: "upsert",
          instanceId: CODEX_ID,
          instance: {
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
            usageAccess: "allowed",
          },
        },
      },
    });

    // Re-render reflects the updated bidirectional state.
    act(() => {
      root.render(<SettingsProviderAccountsRouteScreen />);
    });
    const updatedSwitches = [...container.querySelectorAll<HTMLInputElement>('[role="switch"]')];
    expect(updatedSwitches[0]!.checked).toBe(false);
    expect(updatedSwitches[1]!.checked).toBe(true);
  });
});
