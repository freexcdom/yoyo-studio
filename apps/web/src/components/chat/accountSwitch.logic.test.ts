import {
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ModelSelection,
  type ServerProvider,
  type ServerProviderUsageWindow,
  type UnifiedSettings,
} from "@t3tools/contracts";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";

import {
  assessProviderQuota,
  buildAccountSwitchModelSelection,
  formatAccountSwitchLabel,
  isAccountSwitchCandidateEligible,
  isUsageLimitErrorMessage,
  resolveAccountSwitchRecommendation,
} from "./accountSwitch.logic";

const NOW = Date.parse("2026-11-27T00:00:00.000Z");
const FUTURE_RESET = "2026-11-27T03:00:00.000Z";
const PAST_RESET = "2026-11-26T22:00:00.000Z";
const PROJECT_ID = ProjectId.make("proj-1");

function makeProvider(
  overrides: Omit<Partial<ServerProvider>, "instanceId" | "driver"> & {
    readonly instanceId: string;
    readonly driver: string;
  },
): ServerProvider {
  const { instanceId, driver, ...rest } = overrides;
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-11-27T00:00:00.000Z",
    models: [
      {
        slug: "default-model",
        name: "Default Model",
        isCustom: false,
        isDefault: true,
        capabilities: {},
      },
    ],
    slashCommands: [],
    skills: [],
    ...rest,
  };
}

function makeLimits(windows: ServerProviderUsageWindow[]) {
  return {
    checkedAt: "2026-11-27T00:00:00.000Z",
    windows,
  };
}

function makeSettingsForProviders(
  providers: readonly ServerProvider[],
  extra?: Partial<UnifiedSettings>,
): UnifiedSettings {
  const providerInstances: Record<
    string,
    UnifiedSettings["providerInstances"][ProviderInstanceId]
  > = {
    ...DEFAULT_UNIFIED_SETTINGS.providerInstances,
  };
  for (const provider of providers) {
    providerInstances[provider.instanceId] = {
      driver: provider.driver,
      enabled: provider.enabled,
    };
  }
  return {
    ...DEFAULT_UNIFIED_SETTINGS,
    providerInstances: providerInstances as UnifiedSettings["providerInstances"],
    ...extra,
  };
}

describe("accountSwitch.logic", () => {
  it("formats account labels cleanly for default and custom instances", () => {
    expect(
      formatAccountSwitchLabel(
        makeProvider({ instanceId: "codex", driver: "codex", displayName: "Codex" }),
      ),
    ).toBe("Codex");
    expect(
      formatAccountSwitchLabel(
        makeProvider({ instanceId: "codex-work", driver: "codex", displayName: "Work" }),
      ),
    ).toBe("Codex · Work");
    expect(formatAccountSwitchLabel(makeProvider({ instanceId: "codex-2", driver: "codex" }))).toBe(
      "Codex · codex-2",
    );
  });

  it("matches usage-limit error messages accurately without false positives", () => {
    expect(isUsageLimitErrorMessage("HTTP 429 Too Many Requests")).toBe(true);
    expect(isUsageLimitErrorMessage("RESOURCE_EXHAUSTED: try again later")).toBe(true);
    expect(isUsageLimitErrorMessage("Rate limit exceeded")).toBe(true);
    expect(isUsageLimitErrorMessage("Your quota has been exhausted")).toBe(true);
    expect(
      isUsageLimitErrorMessage("Blocked", "subscription_sharing_usage_limit_exceeded", undefined),
    ).toBe(true);
    expect(isUsageLimitErrorMessage("Something failed", null, "usage_limit")).toBe(true);
    expect(isUsageLimitErrorMessage("当前账号额度已用尽，请稍后重试")).toBe(true);

    expect(isUsageLimitErrorMessage("Connection refused on port 4290")).toBe(false);
    expect(isUsageLimitErrorMessage("Syntax error in file.ts")).toBe(false);
    expect(isUsageLimitErrorMessage(null, null, null)).toBe(false);
  });

  it("evaluates Codex plan windows vs individual credit cap and ignores expired resets", () => {
    const seatBasedCodex = makeProvider({
      instanceId: "codex-seat",
      driver: "codex",
      usageLimits: makeLimits([
        { id: "primary", kind: "session", label: "5h", usedPercent: 20, resetsAt: FUTURE_RESET },
        {
          id: "secondary",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 40,
          resetsAt: FUTURE_RESET,
        },
        {
          id: "individual",
          kind: "other",
          label: "Credits",
          usedPercent: 100,
          resetsAt: FUTURE_RESET,
        },
      ]),
    });
    const seatAssessment = assessProviderQuota(seatBasedCodex, NOW, "gpt-5.4");
    expect(seatAssessment.isExhausted).toBe(false);
    expect(seatAssessment.relevantRemainingPercent).toBe(60);

    const creditOnlyCodex = makeProvider({
      instanceId: "codex-credits",
      driver: "codex",
      usageLimits: makeLimits([
        {
          id: "individual",
          kind: "other",
          label: "Credits",
          usedPercent: 100,
          resetsAt: FUTURE_RESET,
        },
      ]),
    });
    expect(assessProviderQuota(creditOnlyCodex, NOW, "gpt-5.4").isExhausted).toBe(true);

    const expiredResetCodex = makeProvider({
      instanceId: "codex-expired",
      driver: "codex",
      usageLimits: makeLimits([
        { id: "primary", kind: "session", label: "5h", usedPercent: 100, resetsAt: PAST_RESET },
      ]),
    });
    expect(assessProviderQuota(expiredResetCodex, NOW, "gpt-5.4").isExhausted).toBe(false);
    expect(
      assessProviderQuota(expiredResetCodex, NOW, "gpt-5.4").relevantRemainingPercent,
    ).toBeNull();
  });

  it("isolates Antigravity quota pools by model family (gemini / claude / gpt / 3p / argon)", () => {
    const agA = makeProvider({
      instanceId: "ag-a",
      driver: "antigravity",
      displayName: "Main",
      models: [
        {
          slug: "gemini-3.1-pro",
          name: "Gemini 3.1 Pro",
          isCustom: false,
          isDefault: true,
          capabilities: {},
        },
        { slug: "claude-sonnet-4", name: "Claude Sonnet 4", isCustom: false, capabilities: {} },
        { slug: "gpt-5.2", name: "GPT-5.2", isCustom: false, capabilities: {} },
      ],
      usageLimits: makeLimits([
        {
          id: "gemini-5h",
          kind: "session",
          label: "Gemini 5h",
          usedPercent: 100,
          resetsAt: FUTURE_RESET,
        },
        {
          id: "gemini-argon-5h",
          kind: "session",
          label: "Gemini Argon",
          usedPercent: 10,
          resetsAt: FUTURE_RESET,
        },
        {
          id: "claude-5h",
          kind: "session",
          label: "Claude 5h",
          usedPercent: 20,
          resetsAt: FUTURE_RESET,
        },
        { id: "3p-5h", kind: "session", label: "3P 5h", usedPercent: 15, resetsAt: FUTURE_RESET },
      ]),
    });
    const agB = makeProvider({
      instanceId: "ag-b",
      driver: "antigravity",
      displayName: "Backup",
      models: agA.models,
      usageLimits: makeLimits([
        {
          id: "gemini-5h",
          kind: "session",
          label: "Gemini 5h",
          usedPercent: 25,
          resetsAt: FUTURE_RESET,
        },
        {
          id: "claude-5h",
          kind: "session",
          label: "Claude 5h",
          usedPercent: 100,
          resetsAt: FUTURE_RESET,
        },
      ]),
    });

    const agSettings = makeSettingsForProviders([agA, agB]);

    // Gemini is exhausted on ag-a -> recommends ag-b (75% left on Gemini, even though ag-b's Claude is 0%).
    const geminiRec = resolveAccountSwitchRecommendation({
      currentProvider: agA,
      currentSelection: { instanceId: agA.instanceId, model: "ag/gemini-3.1-pro" },
      providers: [agA, agB],
      settings: agSettings,
      projectId: PROJECT_ID,
      now: NOW,
    });
    expect(geminiRec?.isExhausted).toBe(true);
    expect(geminiRec?.target.instanceId).toBe(agB.instanceId);
    expect(geminiRec?.target.remainingPercent).toBe(75);
    expect(geminiRec?.target.sameDriver).toBe(true);

    // Claude on ag-a still has 80% left -> MUST NOT trigger switch even though Gemini is 0%.
    const claudeRec = resolveAccountSwitchRecommendation({
      currentProvider: agA,
      currentSelection: { instanceId: agA.instanceId, model: "claude-sonnet-4" },
      providers: [agA, agB],
      settings: agSettings,
      projectId: PROJECT_ID,
      now: NOW,
    });
    expect(claudeRec).toBeNull();

    // GPT on ag-a matches 3p-5h (85% left), NOT gemini-5h.
    expect(assessProviderQuota(agA, NOW, "gpt-5.2").relevantRemainingPercent).toBe(85);
    expect(assessProviderQuota(agA, NOW, "gpt-5.2").isExhausted).toBe(false);

    // Hub-prefixed ag/gemini-3.1-pro with healthy Gemini (80%) and exhausted Claude (0%) MUST NOT be marked exhausted.
    const agHealthyGemini = makeProvider({
      instanceId: "ag-c",
      driver: "antigravity",
      models: agA.models,
      usageLimits: makeLimits([
        {
          id: "gemini-5h",
          kind: "session",
          label: "Gemini 5h",
          usedPercent: 20,
          resetsAt: FUTURE_RESET,
        },
        {
          id: "claude-5h",
          kind: "session",
          label: "Claude 5h",
          usedPercent: 100,
          resetsAt: FUTURE_RESET,
        },
      ]),
    });
    const hubGeminiAssessment = assessProviderQuota(agHealthyGemini, NOW, "ag/gemini-3.1-pro");
    expect(hubGeminiAssessment.relevantRemainingPercent).toBe(80);
    expect(hubGeminiAssessment.isExhausted).toBe(false);

    // Gemini Argon (90% left) with exhausted Gemini Carbon (0%) MUST NOT be marked exhausted.
    const agArgonHealthy = makeProvider({
      instanceId: "ag-d",
      driver: "antigravity",
      models: [
        {
          slug: "gemini-argon",
          name: "Gemini Argon",
          isCustom: false,
          isDefault: true,
          capabilities: {},
        },
      ],
      usageLimits: makeLimits([
        {
          id: "gemini-argon-5h",
          kind: "session",
          label: "Argon 5h",
          usedPercent: 10,
          resetsAt: FUTURE_RESET,
        },
        {
          id: "gemini-carbon-5h",
          kind: "session",
          label: "Carbon 5h",
          usedPercent: 100,
          resetsAt: FUTURE_RESET,
        },
      ]),
    });
    const argonAssessment = assessProviderQuota(agArgonHealthy, NOW, "gemini-argon");
    expect(argonAssessment.relevantRemainingPercent).toBe(90);
    expect(argonAssessment.isExhausted).toBe(false);
  });

  it("handles Cursor auto/api pools and OpenCode go_ windows accurately", () => {
    const cursor = makeProvider({
      instanceId: "cursor-1",
      driver: "cursor",
      usageLimits: makeLimits([
        {
          id: "autoPercentUsed",
          kind: "monthly",
          label: "Auto",
          usedPercent: 100,
          resetsAt: FUTURE_RESET,
        },
        {
          id: "apiPercentUsed",
          kind: "monthly",
          label: "API",
          usedPercent: 40,
          resetsAt: FUTURE_RESET,
        },
      ]),
    });
    // Auto/Grok can still fall back to API pool (60% left), so not exhausted.
    expect(assessProviderQuota(cursor, NOW, "auto").isExhausted).toBe(false);
    expect(assessProviderQuota(cursor, NOW, "auto").relevantRemainingPercent).toBe(60);
    // Third-party model checks API pool directly.
    expect(assessProviderQuota(cursor, NOW, "claude-opus-4").relevantRemainingPercent).toBe(60);

    const opencode = makeProvider({
      instanceId: "oc-1",
      driver: "opencode",
      usageLimits: makeLimits([
        { id: "go_weekly", kind: "weekly", label: "Go", usedPercent: 100, resetsAt: FUTURE_RESET },
      ]),
    });
    expect(assessProviderQuota(opencode, NOW, "anthropic/claude-sonnet").isExhausted).toBe(false);
    expect(assessProviderQuota(opencode, NOW, "opencode-go/kimi").isExhausted).toBe(true);
  });

  it("filters disabled/uninstalled/unauthenticated/project-disabled/exhausted accounts and ranks strictly", () => {
    const codexModels = [
      { slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, isDefault: true, capabilities: {} },
    ];
    const current = makeProvider({
      instanceId: "codex-main",
      driver: "codex",
      displayName: "Main",
      models: codexModels,
      usageLimits: makeLimits([
        { id: "primary", kind: "session", label: "5h", usedPercent: 96, resetsAt: FUTURE_RESET },
      ]),
    });
    const disabledProj = makeProvider({
      instanceId: "codex-proj-off",
      driver: "codex",
      displayName: "Proj Off",
      models: codexModels,
      usageLimits: makeLimits([
        { id: "primary", kind: "session", label: "5h", usedPercent: 0, resetsAt: FUTURE_RESET },
      ]),
    });
    const unauth = makeProvider({
      instanceId: "codex-unauth",
      driver: "codex",
      auth: { status: "unauthenticated" },
      models: codexModels,
      usageLimits: makeLimits([
        { id: "primary", kind: "session", label: "5h", usedPercent: 0, resetsAt: FUTURE_RESET },
      ]),
    });
    const exhaustedBackup = makeProvider({
      instanceId: "codex-empty",
      driver: "codex",
      models: codexModels,
      usageLimits: makeLimits([
        { id: "primary", kind: "session", label: "5h", usedPercent: 100, resetsAt: FUTURE_RESET },
      ]),
    });
    const unknownQuotaCodex = makeProvider({
      instanceId: "codex-unknown",
      driver: "codex",
      displayName: "No Limits",
      models: codexModels,
    });
    const lowOverallCodex = makeProvider({
      instanceId: "codex-b",
      driver: "codex",
      displayName: "Backup B",
      models: codexModels,
      usageLimits: makeLimits([
        { id: "primary", kind: "session", label: "5h", usedPercent: 30, resetsAt: FUTURE_RESET },
        { id: "secondary", kind: "weekly", label: "7d", usedPercent: 50, resetsAt: FUTURE_RESET },
      ]),
    });
    const highCodex = makeProvider({
      instanceId: "codex-c",
      driver: "codex",
      displayName: "Backup C",
      models: codexModels,
      usageLimits: makeLimits([
        { id: "primary", kind: "session", label: "5h", usedPercent: 20, resetsAt: FUTURE_RESET },
      ]),
    });
    const claudeHigh = makeProvider({
      instanceId: "claude-work",
      driver: "claudeAgent",
      displayName: "Work",
      models: [
        {
          slug: "claude-sonnet-4",
          name: "Claude Sonnet 4",
          isCustom: false,
          isDefault: true,
          capabilities: {},
        },
      ],
      usageLimits: makeLimits([
        { id: "five_hour", kind: "session", label: "5h", usedPercent: 5, resetsAt: FUTURE_RESET },
      ]),
    });

    const allProviders = [
      current,
      disabledProj,
      unauth,
      exhaustedBackup,
      unknownQuotaCodex,
      lowOverallCodex,
      highCodex,
      claudeHigh,
    ];
    const settings = makeSettingsForProviders(allProviders, {
      projectSettingsOverrides: {
        [PROJECT_ID]: {
          providerInstances: {
            [disabledProj.instanceId]: { enabled: false },
          },
        },
      },
    });

    expect(
      isAccountSwitchCandidateEligible(disabledProj, { settings, projectId: PROJECT_ID }),
    ).toBe(false);
    expect(isAccountSwitchCandidateEligible(unauth, { settings, projectId: PROJECT_ID })).toBe(
      false,
    );

    // Same-driver high-quota wins over cross-driver (even though Claude has 95% > 80%) and over unknown-quota Codex.
    const rec = resolveAccountSwitchRecommendation({
      currentProvider: current,
      currentSelection: { instanceId: current.instanceId, model: "gpt-5.4" },
      providers: [
        current,
        disabledProj,
        unauth,
        exhaustedBackup,
        unknownQuotaCodex,
        lowOverallCodex,
        highCodex,
        claudeHigh,
      ],
      settings,
      projectId: PROJECT_ID,
      now: NOW,
    });
    expect(rec?.trigger).toBe("low");
    expect(rec?.isExhausted).toBe(false);
    expect(rec?.currentRemainingPercent).toBe(4);
    expect(rec?.dismissKey).toBe(`codex-main:${FUTURE_RESET}:low`);
    expect(rec?.target.instanceId).toBe(highCodex.instanceId);
    expect(rec?.target.sameDriver).toBe(true);
    expect(rec?.target.remainingPercent).toBe(80);

    // When only unknown-quota same-driver exists alongside cross-driver, same-driver fallback still ranks first.
    const fallbackUnknown = resolveAccountSwitchRecommendation({
      currentProvider: current,
      currentSelection: { instanceId: current.instanceId, model: "gpt-5.4" },
      providers: [current, unknownQuotaCodex, claudeHigh],
      settings,
      projectId: PROJECT_ID,
      now: NOW,
    });
    expect(fallbackUnknown?.target.instanceId).toBe(unknownQuotaCodex.instanceId);
    expect(fallbackUnknown?.target.remainingPercent).toBeNull();
    expect(fallbackUnknown?.target.sameDriver).toBe(true);

    // When all same-driver accounts are exhausted/unavailable, recommends cross-driver with sameDriver: false & modelName.
    const crossDriver = resolveAccountSwitchRecommendation({
      currentProvider: current,
      currentSelection: { instanceId: current.instanceId, model: "gpt-5.4" },
      providers: [current, exhaustedBackup, claudeHigh],
      settings,
      projectId: PROJECT_ID,
      now: NOW,
    });
    expect(crossDriver?.target.instanceId).toBe(claudeHigh.instanceId);
    expect(crossDriver?.target.sameDriver).toBe(false);
    expect(crossDriver?.target.modelName).toBe("Claude Sonnet 4");
    expect(crossDriver?.preservedModel).toBe(false);
  });

  it("triggers on rate-limit failed error even when quota windows look healthy, and respects canSwitchProviderInstance", () => {
    const current = makeProvider({
      instanceId: "claude-a",
      driver: "claudeAgent",
      displayName: "Primary",
      models: [
        {
          slug: "claude-opus-4",
          name: "Claude Opus 4",
          isCustom: false,
          isDefault: true,
          capabilities: {},
        },
      ],
      usageLimits: makeLimits([
        { id: "five_hour", kind: "session", label: "5h", usedPercent: 30, resetsAt: FUTURE_RESET },
      ]),
    });
    const backup = makeProvider({
      instanceId: "claude-b",
      driver: "claudeAgent",
      displayName: "Backup",
      models: current.models,
      usageLimits: makeLimits([
        { id: "five_hour", kind: "session", label: "5h", usedPercent: 10, resetsAt: FUTURE_RESET },
      ]),
    });

    const claudeSettings = makeSettingsForProviders([current, backup]);

    const errRec = resolveAccountSwitchRecommendation({
      currentProvider: current,
      currentSelection: { instanceId: current.instanceId, model: "claude-opus-4" },
      providers: [current, backup],
      settings: claudeSettings,
      projectId: PROJECT_ID,
      now: NOW,
      failedError: { message: "429 Too Many Requests: rate limit exceeded", resetAt: FUTURE_RESET },
    });
    expect(errRec?.trigger).toBe("error");
    expect(errRec?.isExhausted).toBe(true);
    expect(errRec?.target.instanceId).toBe(backup.instanceId);
    expect(errRec?.dismissKey).toBe(`claude-a:${FUTURE_RESET}:exhausted`);

    // Legacy non-handoff started thread cannot switch provider instances.
    const blocked = resolveAccountSwitchRecommendation({
      currentProvider: current,
      currentSelection: { instanceId: current.instanceId, model: "claude-opus-4" },
      providers: [current, backup],
      settings: claudeSettings,
      projectId: PROJECT_ID,
      now: NOW,
      failedError: { message: "429 Too Many Requests" },
      canSwitchProviderInstance: false,
    });
    expect(blocked).toBeNull();
  });

  it("builds safe ModelSelection preserving valid same-driver options and stripping incompatible/cross-driver options", () => {
    const codexTarget = makeProvider({
      instanceId: "codex-b",
      driver: "codex",
      models: [
        {
          slug: "gpt-5.4",
          name: "GPT-5.4",
          isCustom: false,
          isDefault: true,
          capabilities: {
            optionDescriptors: [
              {
                id: "reasoningEffort",
                label: "Reasoning",
                type: "select",
                options: [
                  { id: "medium", label: "Medium", isDefault: true },
                  { id: "high", label: "High" },
                ],
              },
              {
                id: "fastMode",
                label: "Fast",
                type: "boolean",
              },
            ],
          },
        },
      ],
    });
    const claudeTarget = makeProvider({
      instanceId: "claude-b",
      driver: "claudeAgent",
      models: [
        {
          slug: "claude-sonnet-4",
          name: "Claude Sonnet 4",
          isCustom: false,
          isDefault: true,
          capabilities: {
            optionDescriptors: [
              {
                id: "effort",
                label: "Effort",
                type: "select",
                options: [{ id: "high", label: "High" }],
              },
            ],
          },
        },
      ],
    });

    const currentSelection: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex-a"),
      model: "gpt-5.4",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "fastMode", value: true },
        { id: "unknownOpt", value: "foo" },
      ],
    };

    const sameDriverBuilt = buildAccountSwitchModelSelection({
      targetProvider: codexTarget,
      currentSelection,
      currentDriver: ProviderDriverKind.make("codex"),
      settings: DEFAULT_UNIFIED_SETTINGS,
      providers: [codexTarget, claudeTarget],
    });
    expect(sameDriverBuilt).toEqual({
      selection: {
        instanceId: codexTarget.instanceId,
        model: "gpt-5.4",
        options: [
          { id: "reasoningEffort", value: "high" },
          { id: "fastMode", value: true },
        ],
      },
      modelName: "GPT-5.4",
      preservedModel: true,
    });

    // Invalid option value is stripped while valid options stay.
    const badValueBuilt = buildAccountSwitchModelSelection({
      targetProvider: codexTarget,
      currentSelection: {
        ...currentSelection,
        options: [{ id: "reasoningEffort", value: "xhigh-unsupported" }],
      },
      currentDriver: ProviderDriverKind.make("codex"),
      settings: DEFAULT_UNIFIED_SETTINGS,
      providers: [codexTarget],
    });
    expect(badValueBuilt?.selection).toEqual({
      instanceId: codexTarget.instanceId,
      model: "gpt-5.4",
    });

    // Cross-driver strips all driver-specific options and picks target default model.
    const crossDriverBuilt = buildAccountSwitchModelSelection({
      targetProvider: claudeTarget,
      currentSelection,
      currentDriver: ProviderDriverKind.make("codex"),
      settings: DEFAULT_UNIFIED_SETTINGS,
      providers: [codexTarget, claudeTarget],
    });
    expect(crossDriverBuilt).toEqual({
      selection: {
        instanceId: claudeTarget.instanceId,
        model: "claude-sonnet-4",
      },
      modelName: "Claude Sonnet 4",
      preservedModel: false,
    });
  });

  it("does not treat Cursor auto as exhausted on partial window reporting or fractional <100% usage", () => {
    const partialAutoCursor = makeProvider({
      instanceId: "cursor-partial",
      driver: "cursor",
      models: [{ slug: "auto", name: "Auto", isCustom: false, isDefault: true, capabilities: {} }],
      usageLimits: makeLimits([
        {
          id: "autoPercentUsed",
          kind: "monthly",
          label: "Auto",
          usedPercent: 100,
          resetsAt: FUTURE_RESET,
        },
      ]),
    });
    const partialAssessment = assessProviderQuota(partialAutoCursor, NOW, "auto");
    expect(partialAssessment.isExhausted).toBe(false);
    expect(partialAssessment.relevantRemainingPercent).toBeNull();

    const expiredApiCursor = makeProvider({
      instanceId: "cursor-expired-api",
      driver: "cursor",
      models: partialAutoCursor.models,
      usageLimits: makeLimits([
        {
          id: "autoPercentUsed",
          kind: "monthly",
          label: "Auto",
          usedPercent: 100,
          resetsAt: FUTURE_RESET,
        },
        {
          id: "apiPercentUsed",
          kind: "monthly",
          label: "API",
          usedPercent: 100,
          resetsAt: PAST_RESET,
        },
      ]),
    });
    expect(assessProviderQuota(expiredApiCursor, NOW, "auto").isExhausted).toBe(false);

    // 99.6% used rounds remainingPercent to 0 for display, but raw usedPercent < 100 is low, not exhausted.
    const almostEmptyCodex = makeProvider({
      instanceId: "codex-996",
      driver: "codex",
      models: [
        { slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, isDefault: true, capabilities: {} },
      ],
      usageLimits: makeLimits([
        { id: "primary", kind: "session", label: "5h", usedPercent: 99.6, resetsAt: FUTURE_RESET },
      ]),
    });
    const backupCodex = makeProvider({
      instanceId: "codex-backup",
      driver: "codex",
      models: almostEmptyCodex.models,
      usageLimits: makeLimits([
        { id: "primary", kind: "session", label: "5h", usedPercent: 10, resetsAt: FUTURE_RESET },
      ]),
    });
    const almostEmptyAssessment = assessProviderQuota(almostEmptyCodex, NOW, "gpt-5.4");
    expect(almostEmptyAssessment.isExhausted).toBe(false);
    expect(almostEmptyAssessment.relevantRemainingPercent).toBe(0);

    const lowRec = resolveAccountSwitchRecommendation({
      currentProvider: almostEmptyCodex,
      currentSelection: { instanceId: almostEmptyCodex.instanceId, model: "gpt-5.4" },
      providers: [almostEmptyCodex, backupCodex],
      settings: makeSettingsForProviders([almostEmptyCodex, backupCodex]),
      projectId: PROJECT_ID,
      now: NOW,
    });
    expect(lowRec?.isExhausted).toBe(false);
    expect(lowRec?.trigger).toBe("low");

    // Exhausted main can still treat a 99.6% candidate as non-exhausted.
    const exhaustedCodex = makeProvider({
      instanceId: "codex-empty",
      driver: "codex",
      models: almostEmptyCodex.models,
      usageLimits: makeLimits([
        { id: "primary", kind: "session", label: "5h", usedPercent: 100, resetsAt: FUTURE_RESET },
      ]),
    });
    const fallbackToNearEmpty = resolveAccountSwitchRecommendation({
      currentProvider: exhaustedCodex,
      currentSelection: { instanceId: exhaustedCodex.instanceId, model: "gpt-5.4" },
      providers: [exhaustedCodex, almostEmptyCodex],
      settings: makeSettingsForProviders([exhaustedCodex, almostEmptyCodex]),
      projectId: PROJECT_ID,
      now: NOW,
    });
    expect(fallbackToNearEmpty?.target.instanceId).toBe(almostEmptyCodex.instanceId);
  });

  it("scopes failed usage-limit errors to the affected quota pool when switching models on the same account", () => {
    const agMain = makeProvider({
      instanceId: "ag-main",
      driver: "antigravity",
      models: [
        {
          slug: "gemini-3.1-pro",
          name: "Gemini 3.1 Pro",
          isCustom: false,
          isDefault: true,
          capabilities: {},
        },
        { slug: "claude-sonnet-4", name: "Claude Sonnet 4", isCustom: false, capabilities: {} },
        { slug: "claude-opus-4", name: "Claude Opus 4", isCustom: false, capabilities: {} },
      ],
      usageLimits: makeLimits([
        {
          id: "gemini-5h",
          kind: "session",
          label: "Gemini 5h",
          usedPercent: 20,
          resetsAt: FUTURE_RESET,
        },
        {
          id: "claude-5h",
          kind: "session",
          label: "Claude 5h",
          usedPercent: 40,
          resetsAt: FUTURE_RESET,
        },
      ]),
    });
    const agBackup = makeProvider({
      instanceId: "ag-backup",
      driver: "antigravity",
      models: agMain.models,
      usageLimits: makeLimits([
        {
          id: "gemini-5h",
          kind: "session",
          label: "Gemini 5h",
          usedPercent: 10,
          resetsAt: FUTURE_RESET,
        },
        {
          id: "claude-5h",
          kind: "session",
          label: "Claude 5h",
          usedPercent: 10,
          resetsAt: FUTURE_RESET,
        },
      ]),
    });
    const agSettings = makeSettingsForProviders([agMain, agBackup]);

    // Claude rate-limit error must NOT bleed onto Gemini (different Antigravity pool, 80% left).
    const switchedToGemini = resolveAccountSwitchRecommendation({
      currentProvider: agMain,
      currentSelection: { instanceId: agMain.instanceId, model: "gemini-3.1-pro" },
      providers: [agMain, agBackup],
      settings: agSettings,
      projectId: PROJECT_ID,
      now: NOW,
      failedError: {
        message: "HTTP 429 Too Many Requests",
        errorClass: "usage_limit",
        model: "claude-sonnet-4",
      },
    });
    expect(switchedToGemini).toBeNull();

    // Switching to another Claude model shares the failed Claude pool and still recommends backup.
    const switchedToOtherClaude = resolveAccountSwitchRecommendation({
      currentProvider: agMain,
      currentSelection: { instanceId: agMain.instanceId, model: "claude-opus-4" },
      providers: [agMain, agBackup],
      settings: agSettings,
      projectId: PROJECT_ID,
      now: NOW,
      failedError: {
        message: "HTTP 429 Too Many Requests",
        errorClass: "usage_limit",
        model: "claude-sonnet-4",
      },
    });
    expect(switchedToOtherClaude?.trigger).toBe("error");
    expect(switchedToOtherClaude?.target.instanceId).toBe(agBackup.instanceId);

    // Exhausted Claude-only pool with healthy GPT (70% left) and healthy shared 3p pool (95% left)
    // must NOT carry the old Claude failure onto GPT.
    const agSplitThirdParty = makeProvider({
      instanceId: "ag-split-3p",
      driver: "antigravity",
      models: [
        ...agMain.models,
        { slug: "gpt-5.2", name: "GPT-5.2", isCustom: false, capabilities: {} },
      ],
      usageLimits: makeLimits([
        {
          id: "claude-5h",
          kind: "session",
          label: "Claude 5h",
          usedPercent: 100,
          resetsAt: FUTURE_RESET,
        },
        {
          id: "gpt-5h",
          kind: "session",
          label: "GPT 5h",
          usedPercent: 30,
          resetsAt: FUTURE_RESET,
        },
        {
          id: "3p-5h",
          kind: "session",
          label: "3P 5h",
          usedPercent: 5,
          resetsAt: FUTURE_RESET,
        },
      ]),
    });
    const switchedToGptWithHealthySharedPool = resolveAccountSwitchRecommendation({
      currentProvider: agSplitThirdParty,
      currentSelection: { instanceId: agSplitThirdParty.instanceId, model: "gpt-5.2" },
      providers: [agSplitThirdParty, agBackup],
      settings: makeSettingsForProviders([agSplitThirdParty, agBackup]),
      projectId: PROJECT_ID,
      now: NOW,
      failedError: {
        message: "HTTP 429 Too Many Requests",
        errorClass: "usage_limit",
        model: "claude-sonnet-4",
      },
    });
    expect(switchedToGptWithHealthySharedPool).toBeNull();

    // A stale failed usage-limit error whose resetAt has already passed must NOT trigger exhaustion
    // once the account's quota snapshot has recovered.
    const recoveredCodex = makeProvider({
      instanceId: "codex-recovered",
      driver: "codex",
      models: [
        { slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, isDefault: true, capabilities: {} },
      ],
      usageLimits: makeLimits([
        { id: "primary", kind: "session", label: "5h", usedPercent: 10, resetsAt: FUTURE_RESET },
      ]),
    });
    const backupCodex = makeProvider({
      instanceId: "codex-backup-2",
      driver: "codex",
      models: recoveredCodex.models,
      usageLimits: makeLimits([
        { id: "primary", kind: "session", label: "5h", usedPercent: 20, resetsAt: FUTURE_RESET },
      ]),
    });
    const expiredFailureRec = resolveAccountSwitchRecommendation({
      currentProvider: recoveredCodex,
      currentSelection: { instanceId: recoveredCodex.instanceId, model: "gpt-5.4" },
      providers: [recoveredCodex, backupCodex],
      settings: makeSettingsForProviders([recoveredCodex, backupCodex]),
      projectId: PROJECT_ID,
      now: NOW,
      failedError: {
        message: "HTTP 429 Too Many Requests",
        errorClass: "usage_limit",
        resetAt: PAST_RESET,
        model: "gpt-5.4",
      },
    });
    expect(expiredFailureRec).toBeNull();
  });
});
