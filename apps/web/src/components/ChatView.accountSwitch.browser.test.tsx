import { createMemoryHistory } from "@tanstack/react-router";
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import {
  getActiveThreadAccountContextSnapshot,
  requestActiveThreadAccountSwitch,
  setActiveThreadAccountContext,
} from "~/components/island/agentIslandLogic";
import { useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  installFakeEnvironment,
  runningRun,
  threadWithHistory,
  userItem,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { act, render } from "../../test/render";

vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

const FUTURE_RESET = "2099-01-01T00:00:00.000Z";
const CHECKED_AT = "2026-11-27T00:00:00.000Z";

const CODEX_MAIN = ProviderInstanceId.make("codex");
const CODEX_BACKUP = ProviderInstanceId.make("codex-backup");
const AG_MAIN = ProviderInstanceId.make("antigravity");
const AG_BACKUP = ProviderInstanceId.make("antigravity-backup");

const MULTI_ACCOUNT_PROVIDERS = [
  {
    instanceId: CODEX_MAIN,
    driver: "codex",
    displayName: "Codex",
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: CHECKED_AT,
    models: [
      { slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, isDefault: true, capabilities: null },
    ],
    usageLimits: {
      checkedAt: CHECKED_AT,
      windows: [
        { id: "primary", kind: "session", label: "5h", usedPercent: 100, resetsAt: FUTURE_RESET },
      ],
    },
  },
  {
    instanceId: CODEX_BACKUP,
    driver: "codex",
    displayName: "Backup",
    accentColor: "#10b981",
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: CHECKED_AT,
    models: [
      { slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, isDefault: true, capabilities: null },
    ],
    usageLimits: {
      checkedAt: CHECKED_AT,
      windows: [
        { id: "primary", kind: "session", label: "5h", usedPercent: 15, resetsAt: FUTURE_RESET },
      ],
    },
  },
  {
    instanceId: AG_MAIN,
    driver: "antigravity",
    displayName: "Antigravity",
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: CHECKED_AT,
    models: [
      {
        slug: "gemini-3.1-pro",
        name: "Gemini 3.1 Pro",
        isCustom: false,
        isDefault: true,
        capabilities: null,
      },
      { slug: "claude-sonnet-4", name: "Claude Sonnet 4", isCustom: false, capabilities: null },
    ],
    usageLimits: {
      checkedAt: CHECKED_AT,
      windows: [
        {
          id: "gemini-5h",
          kind: "session",
          label: "Gemini 5h",
          usedPercent: 100,
          resetsAt: FUTURE_RESET,
        },
        {
          id: "claude-5h",
          kind: "session",
          label: "Claude 5h",
          usedPercent: 20,
          resetsAt: FUTURE_RESET,
        },
      ],
    },
  },
  {
    instanceId: AG_BACKUP,
    driver: "antigravity",
    displayName: "AG Backup",
    accentColor: "#38bdf8",
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: CHECKED_AT,
    models: [
      {
        slug: "gemini-3.1-pro",
        name: "Gemini 3.1 Pro",
        isCustom: false,
        isDefault: true,
        capabilities: null,
      },
      { slug: "claude-sonnet-4", name: "Claude Sonnet 4", isCustom: false, capabilities: null },
    ],
    usageLimits: {
      checkedAt: CHECKED_AT,
      windows: [
        {
          id: "gemini-5h",
          kind: "session",
          label: "Gemini 5h",
          usedPercent: 30,
          resetsAt: FUTURE_RESET,
        },
        {
          id: "claude-5h",
          kind: "session",
          label: "Claude 5h",
          usedPercent: 25,
          resetsAt: FUTURE_RESET,
        },
      ],
    },
  },
];

const MULTI_ACCOUNT_SETTINGS = {
  providerInstances: {
    [CODEX_MAIN]: { driver: "codex", enabled: true },
    [CODEX_BACKUP]: { driver: "codex", enabled: true },
    [AG_MAIN]: { driver: "antigravity", enabled: true },
    [AG_BACKUP]: { driver: "antigravity", enabled: true },
  },
};

function makeHandoffThread(
  id: string,
  driver: string,
  instanceId: ProviderInstanceId,
  model: string,
) {
  const thread = threadWithHistory(id, 1, { instanceId, model });
  const at = DateTime.makeUnsafe("2026-03-17T19:12:28.000Z");
  const driverKind = ProviderDriverKind.make(driver);
  const providerThread: OrchestrationV2ProviderThread = {
    id: ProviderThreadId.make(`provider-thread-${id}`),
    driver: driverKind,
    providerInstanceId: instanceId,
    providerSessionId: null,
    appThreadId: thread.id,
    ownerNodeId: null,
    nativeThreadRef: { driver: driverKind, nativeId: `native-${id}`, strength: "strong" },
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: 1,
    lastRunOrdinal: 1,
    handoffIds: [],
    forkedFrom: null,
    pendingBackgroundTasks: [],
    contextUsage: null,
    nativeMetadata: null,
    goal: null,
    createdAt: at,
    updatedAt: at,
  };
  return { ...thread, providerThreads: [providerThread] };
}

function resetTestState() {
  window.localStorage.removeItem(`t3code:account-switch-notice-dismissed:${ENVIRONMENT_ID}`);
  setActiveThreadAccountContext(null);
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
    stickyOptionsByModelByProvider: {},
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
}

describe("ChatView account switching end-to-end", () => {
  // AppRoot keeps a single shell subscription across the file, so list all scenario threads together.
  it("covers banner switch, Antigravity family isolation, AgentIsland & /usage-limits switching, running disable, banner dismiss, and unmount cleanup", async () => {
    resetTestState();
    const codexThread = makeHandoffThread("thread-codex-exhausted", "codex", CODEX_MAIN, "gpt-5.4");
    const agClaudeThread = makeHandoffThread(
      "thread-ag-claude",
      "antigravity",
      AG_MAIN,
      "claude-sonnet-4",
    );
    const runningThreadBase = makeHandoffThread(
      "thread-running-switch",
      "codex",
      CODEX_MAIN,
      "gpt-5.4",
    );
    const activeRun = runningRun(runningThreadBase.id, "run-live", 2, "u-live");
    const runningThread = {
      ...runningThreadBase,
      runs: [...runningThreadBase.runs, activeRun],
      items: [
        ...runningThreadBase.items,
        userItem(runningThreadBase.id, activeRun.id, "u-live", 10, "Running turn"),
      ],
    };
    const usagePanelThread = makeHandoffThread(
      "thread-codex-usage-panel",
      "codex",
      CODEX_MAIN,
      "gpt-5.4",
    );

    using _environment = installFakeEnvironment(
      [codexThread, agClaudeThread, runningThread, usagePanelThread],
      {
        acceptCommands: true,
        providers: MULTI_ACCOUNT_PROVIDERS,
        settings: MULTI_ACCOUNT_SETTINGS,
      },
    );

    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${codexThread.id}`] }),
    );
    await router.load();
    {
      await using _app = await render(<AppRoot router={router} />, { router: false });

      // 1. Exhausted Codex thread displays proactive switch banner and publishes active context.
      await expect.element(page.getByText("Answer 0 for thread-codex-exhausted.")).toBeVisible();
      await expect.element(page.getByText("Codex is out of usage")).toBeVisible();
      await vi.waitFor(() =>
        expect(getActiveThreadAccountContextSnapshot()).toEqual({
          environmentId: ENVIRONMENT_ID,
          instanceId: CODEX_MAIN,
          switchDisabled: false,
        }),
      );

      // Click the banner switch button -> switches cleanly to Backup & hides exhausted banner.
      await page.getByRole("button", { name: "Switch to Codex · Backup (85% left)" }).click();
      await vi.waitFor(() =>
        expect(getActiveThreadAccountContextSnapshot()).toEqual({
          environmentId: ENVIRONMENT_ID,
          instanceId: CODEX_BACKUP,
          switchDisabled: false,
        }),
      );
      await expect.element(page.getByText("Codex is out of usage")).not.toBeInTheDocument();

      // Direct switch to an exhausted account MUST be rejected without changing active account.
      act(() => {
        requestActiveThreadAccountSwitch({
          environmentId: ENVIRONMENT_ID,
          instanceId: CODEX_MAIN,
          driver: ProviderDriverKind.make("codex"),
          accountLabel: "Codex",
        });
      });
      expect(getActiveThreadAccountContextSnapshot()?.instanceId).toBe(CODEX_BACKUP);

      // 2. Antigravity Claude thread: Gemini is 100% used, Claude is 20% used -> NO banner!
      await router.navigate({ href: `/${ENVIRONMENT_ID}/${agClaudeThread.id}` });
      await expect.element(page.getByText("Answer 0 for thread-ag-claude.")).toBeVisible();
      await vi.waitFor(() =>
        expect(getActiveThreadAccountContextSnapshot()).toEqual({
          environmentId: ENVIRONMENT_ID,
          instanceId: AG_MAIN,
          switchDisabled: false,
        }),
      );
      await expect.element(page.getByText("Antigravity is out of usage")).not.toBeInTheDocument();

      // Cross-environment AgentIsland request MUST be ignored.
      act(() => {
        requestActiveThreadAccountSwitch({
          environmentId: EnvironmentId.make("other-env"),
          instanceId: AG_BACKUP,
          driver: ProviderDriverKind.make("antigravity"),
          accountLabel: "Antigravity · AG Backup",
        });
      });
      expect(getActiveThreadAccountContextSnapshot()?.instanceId).toBe(AG_MAIN);

      // Same-environment AgentIsland request switches cleanly to AG Backup.
      act(() => {
        requestActiveThreadAccountSwitch({
          environmentId: ENVIRONMENT_ID,
          instanceId: AG_BACKUP,
          driver: ProviderDriverKind.make("antigravity"),
          accountLabel: "Antigravity · AG Backup",
        });
      });
      await vi.waitFor(() =>
        expect(getActiveThreadAccountContextSnapshot()).toEqual({
          environmentId: ENVIRONMENT_ID,
          instanceId: AG_BACKUP,
          switchDisabled: false,
        }),
      );

      // 3. Running thread: switchDisabled === true, banner button disabled, island switch ignored.
      await router.navigate({ href: `/${ENVIRONMENT_ID}/${runningThread.id}` });
      await expect.element(page.getByText("Running turn")).toBeVisible();
      await vi.waitFor(() =>
        expect(getActiveThreadAccountContextSnapshot()).toEqual({
          environmentId: ENVIRONMENT_ID,
          instanceId: CODEX_MAIN,
          switchDisabled: true,
        }),
      );
      await expect
        .element(page.getByRole("button", { name: "Switch to Codex · Backup (85% left)" }))
        .toBeDisabled();

      act(() => {
        requestActiveThreadAccountSwitch({
          environmentId: ENVIRONMENT_ID,
          instanceId: CODEX_BACKUP,
          driver: ProviderDriverKind.make("codex"),
          accountLabel: "Codex · Backup",
        });
      });
      expect(getActiveThreadAccountContextSnapshot()?.instanceId).toBe(CODEX_MAIN);

      // 4. Dismiss banner and switch accounts via /usage-limits panel.
      await router.navigate({ href: `/${ENVIRONMENT_ID}/${usagePanelThread.id}` });
      await expect.element(page.getByText("Answer 0 for thread-codex-usage-panel.")).toBeVisible();
      await expect.element(page.getByText("Codex is out of usage")).toBeVisible();
      await page.getByRole("button", { name: "Dismiss account switch suggestion" }).click();
      await expect.element(page.getByText("Codex is out of usage")).not.toBeInTheDocument();

      const composer = page.getByRole("textbox");
      await composer.click();
      await userEvent.type(composer, "/usage-limits{Enter}");

      await expect.element(page.getByText("Usage limits")).toBeVisible();
      const switchBtn = document.querySelector<HTMLButtonElement>(
        `[data-usage-account-switch="${CODEX_BACKUP}"]`,
      );
      expect(switchBtn).not.toBeNull();
      await userEvent.click(switchBtn!);

      await vi.waitFor(() =>
        expect(getActiveThreadAccountContextSnapshot()).toEqual({
          environmentId: ENVIRONMENT_ID,
          instanceId: CODEX_BACKUP,
          switchDisabled: false,
        }),
      );
    }

    // 5. Unmounting ChatView clears the active account context cleanly.
    await vi.waitFor(() => expect(getActiveThreadAccountContextSnapshot()).toBeNull());
  });
});
