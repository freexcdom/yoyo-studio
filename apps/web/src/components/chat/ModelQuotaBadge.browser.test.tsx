import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import {
  resolveModelQuotaBadge,
  resolveProviderQuotaSummary,
  type ModelQuotaBadge,
} from "~/lib/modelQuotaBadge";
import { deriveProviderInstanceEntries } from "~/providerInstances";
import { render } from "../../../test/render";
import { Combobox } from "../ui/combobox";
import { TooltipProvider } from "../ui/tooltip";
import { ModelListRow } from "./ModelListRow";
import { ModelPickerSidebar } from "./ModelPickerSidebar";

const ENV_ID = EnvironmentId.make("env-quota-test");
const NOW_MS = Date.parse("2026-11-28T12:00:00.000Z");

function makeProvider(overrides: Partial<ServerProvider> = {}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    displayName: "Codex",
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-11-28T11:55:00.000Z",
    models: [{ slug: "gpt-6.2-sol", name: "GPT-6.2 Sol", isCustom: false, capabilities: {} }],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt: "2026-11-28T11:55:00.000Z",
      windows: [
        {
          id: "primary",
          kind: "session",
          label: "5h session",
          usedPercent: 72,
          resetsAt: "2026-11-28T15:00:00.000Z",
          windowDurationMins: 300,
        },
        {
          id: "secondary",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 35,
          resetsAt: "2026-12-03T12:00:00.000Z",
          windowDurationMins: 10080,
        },
      ],
    },
    ...overrides,
  };
}

describe("ModelQuotaBadge", () => {
  it("renders inline remaining percent badge with tone and multi-window hover tooltip", async () => {
    const provider = makeProvider();
    const badge = resolveModelQuotaBadge({
      environmentId: ENV_ID,
      instanceId: provider.instanceId,
      modelSlug: "gpt-6.2-sol",
      providers: [provider],
      now: NOW_MS,
    });
    expect(badge).not.toBeNull();
    expect(badge?.remainingPercent).toBe(28);
    expect(badge?.tone).toBe("warning");

    await using screen = await render(
      <TooltipProvider delay={0}>
        <Combobox items={["codex::gpt-6.2-sol"]} open inline>
          <ModelListRow
            index={0}
            slug="gpt-6.2-sol"
            name="GPT-6.2 Sol"
            instanceId={provider.instanceId}
            driverKind={provider.driver}
            providerDisplayName="Codex"
            isFavorite={false}
            isSelected={false}
            showInstanceBadge={false}
            quotaBadge={badge}
            quotaNow={NOW_MS}
            onToggleFavorite={vi.fn()}
          />
        </Combobox>
      </TooltipProvider>,
      { router: false },
    );

    const pill = screen.container.querySelector<HTMLElement>("[data-model-quota-badge]");
    expect(pill).not.toBeNull();
    expect(pill?.dataset.quotaTone).toBe("warning");
    expect(pill?.textContent).toContain("28%");

    await userEvent.hover(pill!);
    await vi.waitFor(() => {
      const tooltip = document.querySelector("[data-model-quota-tooltip]");
      expect(tooltip).not.toBeNull();
      expect(tooltip?.textContent).toContain("5h session");
      expect(tooltip?.textContent).toContain("28% left");
      expect(tooltip?.textContent).toContain("Weekly");
      expect(tooltip?.textContent).toContain("65% left");
      expect(tooltip?.textContent).toContain("Resets");
    });
  });

  it("renders nothing when quotaBadge is null", async () => {
    await using screen = await render(
      <TooltipProvider delay={0}>
        <Combobox items={["codex::gpt-6.2-sol"]} open inline>
          <ModelListRow
            index={0}
            slug="gpt-6.2-sol"
            name="GPT-6.2 Sol"
            instanceId={ProviderInstanceId.make("codex")}
            driverKind={ProviderDriverKind.make("codex")}
            providerDisplayName="Codex"
            isFavorite={false}
            isSelected={false}
            showInstanceBadge={false}
            quotaBadge={null}
            onToggleFavorite={vi.fn()}
          />
        </Combobox>
      </TooltipProvider>,
      { router: false },
    );

    expect(screen.container.querySelector("[data-model-quota-badge]")).toBeNull();
  });

  it("shows provider quota status dot and tooltip in ModelPickerSidebar while keeping aria-label", async () => {
    const codex = makeProvider();
    const claude = makeProvider({
      instanceId: ProviderInstanceId.make("claude"),
      driver: ProviderDriverKind.make("claudeAgent"),
      displayName: "Claude",
      usageLimits: undefined,
    });
    const entries = deriveProviderInstanceEntries([codex, claude]);
    const summaryMap = new Map<ProviderInstanceId, ModelQuotaBadge>();
    const codexSummary = resolveProviderQuotaSummary({
      environmentId: ENV_ID,
      instanceId: codex.instanceId,
      providers: [codex, claude],
      now: NOW_MS,
    });
    if (codexSummary) summaryMap.set(codex.instanceId, codexSummary);

    await using _screen = await render(
      <TooltipProvider delay={0}>
        <ModelPickerSidebar
          selectedInstanceId={codex.instanceId}
          onSelectInstance={vi.fn()}
          onFocusSearch={vi.fn()}
          instanceEntries={entries}
          quotaSummaryByInstanceId={summaryMap}
          quotaNow={NOW_MS}
        />
      </TooltipProvider>,
      { router: false },
    );

    const codexBtn = page.getByRole("button", { name: "Codex", exact: true });
    await expect.element(codexBtn).toBeVisible();
    const dot = codexBtn.element().querySelector<HTMLElement>("[data-provider-quota-dot]");
    expect(dot).not.toBeNull();
    expect(dot?.dataset.quotaTone).toBe("warning");

    const claudeBtn = page.getByRole("button", { name: "Claude", exact: true });
    expect(claudeBtn.element().querySelector("[data-provider-quota-dot]")).toBeNull();

    await userEvent.hover(codexBtn);
    await vi.waitFor(() => {
      const tooltip = document.querySelector("[data-model-quota-tooltip]");
      expect(tooltip).not.toBeNull();
      expect(tooltip?.textContent).toContain("Codex");
      expect(tooltip?.textContent).toContain("28% left");
    });
  });
});
