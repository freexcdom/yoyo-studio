import {
  ANTIGRAVITY_DEFAULT_MODEL,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { createModelCapabilities } from "@t3tools/shared/model";
import { describe, expect, it } from "vite-plus/test";

import {
  buildPresetSquadBlueprint,
  getAllowedSquadEfforts,
  isHighCostSquadModel,
  isScarceSquadModel,
  normalizeSquadEffort,
  pickPreferredAbundantModel,
  resolveRoleModelAvailability,
  SQUAD_RACE_PRESETS,
  suggestSquadBlueprintFromPrompt,
  type AvailableProviderModelEntry,
} from "./squadBlueprints";
import {
  inferSquadModelSpecFromSelection,
  isWorkflowModelBelowHighFloor,
  resolveSquadModelSelection,
  resolveWorkflowTurnModelOverride,
} from "./squadModelSelection";
import { computeTier1Escalation } from "./workflowEngine";

describe("squadBlueprints", () => {
  it("never binds scarce Claude Opus 5.5 to permanent roles in economy or balanced tiers", () => {
    for (const preset of ["engineering", "operations", "content", "product"] as const) {
      for (const tier of ["economy", "balanced"] as const) {
        const draft = buildPresetSquadBlueprint(preset, tier);
        expect(draft.roles.some((role) => role.model.model === "claude-opus-5-5")).toBe(false);
      }
    }
  });

  it("enables flagship GPT-6.3-Astra xhigh vs Gemini Neon xhigh race only in flagship tier while keeping regular roles economical", () => {
    expect(SQUAD_RACE_PRESETS.standard.models).toMatchObject([
      {
        driverKind: "codex",
        model: "gpt-6.2-sol",
        effort: "high",
        serviceTier: "default",
      },
      {
        driverKind: "antigravity",
        model: "gemini-4-neon",
        effort: "high",
      },
    ]);
    expect(SQUAD_RACE_PRESETS.flagship.models).toMatchObject([
      {
        driverKind: "codex",
        model: "gpt-6.3-astra",
        displayName: "GPT-6.3-Astra (xhigh)",
        effort: "xhigh",
        serviceTier: "default",
      },
      {
        driverKind: "antigravity",
        model: "gemini-4-neon",
        displayName: "Gemini 4 Neon (xhigh)",
        effort: "xhigh",
      },
    ]);

    const engEconomy = buildPresetSquadBlueprint("engineering", "economy");
    const engFlagship = buildPresetSquadBlueprint("engineering", "flagship");
    const ecoRace = engEconomy.nodes.find((node) => node.kind === "race");
    const flagRace = engFlagship.nodes.find((node) => node.kind === "race");

    expect(ecoRace?.enabled).toBe(false);
    expect(flagRace?.enabled).toBe(true);
    expect(flagRace?.raceModels?.map((m) => m.model)).toEqual(["gpt-6.3-astra", "gemini-4-neon"]);
    expect(flagRace?.raceModels?.[0]).toMatchObject({
      driverKind: "codex",
      model: "gpt-6.3-astra",
      effort: "xhigh",
      serviceTier: "default",
    });

    // All 4 department presets keep 4 regular roles and never bind 4x gpt-6.3-astra or Opus to permanent roles.
    for (const preset of ["engineering", "operations", "content", "product"] as const) {
      for (const tier of ["economy", "balanced", "flagship"] as const) {
        const draft = buildPresetSquadBlueprint(preset, tier);
        expect(draft.roles).toHaveLength(4);
        for (const role of draft.roles) {
          expect(role.model.model).not.toBe("gpt-6.3-astra");
          expect(role.model.model).not.toBe("claude-opus-5-5");
          if (role.model.driverKind === "codex") {
            expect(role.model.model).toBe("gpt-6.2-sol");
            expect(role.model.serviceTier).toBe("default");
          }
        }
      }
    }
  });

  it("infers department preset from natural-language prompt", () => {
    expect(suggestSquadBlueprintFromPrompt("帮键盘侠建一个增长运营和社群活动部门").presetId).toBe(
      "operations",
    );
    expect(suggestSquadBlueprintFromPrompt("写公众号爆款长文和行业研报").presetId).toBe("content");
    expect(suggestSquadBlueprintFromPrompt("梳理产品 PRD 和竞品分析").presetId).toBe("product");
    expect(suggestSquadBlueprintFromPrompt("开发一个桌面端工具").presetId).toBe("engineering");
  });

  it("detects exact, cross-provider, fallback, and unavailable model availability", () => {
    const providers: AvailableProviderModelEntry[] = [
      {
        providerInstanceId: "codex",
        driverKind: "codex",
        enabled: true,
        models: [{ id: "gpt-6.2-sol", label: "GPT-6.2-Sol" }],
      },
      {
        providerInstanceId: "antigravity",
        driverKind: "antigravity",
        enabled: true,
        models: [
          { id: "gemini-4-neon", label: "Gemini 4 Neon" },
          { id: "claude-opus-5-5", label: "Claude Opus 5.5" },
        ],
      },
      {
        providerInstanceId: "claudeAgent",
        driverKind: "claudeAgent",
        enabled: false,
        models: [{ id: "claude-opus-5-5", label: "Claude Opus 5.5" }],
      },
    ];

    // Exact match
    expect(
      resolveRoleModelAvailability(
        { driverKind: "codex", model: "gpt-6.2-sol", displayName: "GPT-6.2-Sol" },
        providers,
      ),
    ).toMatchObject({ status: "available", matchedInstanceId: "codex" });

    // Cross-provider match: claudeAgent is disabled, but Antigravity hosts claude-opus-5-5
    expect(
      resolveRoleModelAvailability(
        { driverKind: "claudeAgent", model: "claude-opus-5-5", displayName: "Claude Opus 5.5" },
        providers,
      ),
    ).toMatchObject({ status: "available", matchedInstanceId: "antigravity" });

    // Missing model falls back to same-driver abundant model first
    expect(
      resolveRoleModelAvailability(
        { driverKind: "antigravity", model: "gemini-4-hydrogen", displayName: "Gemini 4 Hydrogen" },
        providers,
      ),
    ).toMatchObject({
      status: "fallback",
      fallbackInstanceId: "antigravity",
      fallbackModelId: "gemini-4-neon",
    });

    // No enabled providers -> unavailable
    expect(
      resolveRoleModelAvailability(
        { driverKind: "codex", model: "gpt-6.2-sol", displayName: "GPT-6.2-Sol" },
        providers.map((p) => ({ ...p, enabled: false })),
      ).status,
    ).toBe("unavailable");
  });

  it("never falls back to scarce Opus 5.5 when an economy or Tier-1 target model is missing", () => {
    expect(isScarceSquadModel("claude-opus-5-5")).toBe(true);
    expect(isScarceSquadModel("gemini-4-neon")).toBe(false);

    const opusFirstProviders: AvailableProviderModelEntry[] = [
      {
        providerInstanceId: "ag-main",
        driverKind: "antigravity",
        enabled: true,
        models: [
          { id: "claude-opus-5-5", label: "Claude Opus 5.5" },
          { id: "gemini-4-carbon", label: "Gemini 4 Carbon" },
        ],
      },
    ];
    const missingNeon = resolveRoleModelAvailability(
      { driverKind: "antigravity", model: "gemini-4-neon", displayName: "Gemini 4 Neon" },
      opusFirstProviders,
    );
    expect(missingNeon).toMatchObject({
      status: "fallback",
      fallbackModelId: "gemini-4-carbon",
    });

    // Exact-only Tier-1 resolution returns null instead of falling back when Neon is absent.
    expect(
      resolveSquadModelSelection(
        { driverKind: "antigravity", model: "gemini-4-neon", displayName: "Gemini 4 Neon" },
        opusFirstProviders,
        undefined,
        { allowFallback: false },
      ),
    ).toBeNull();

    // When ONLY Opus 5.5 exists, economy fallback refuses to silently select Opus.
    const opusOnlyProviders: AvailableProviderModelEntry[] = [
      {
        providerInstanceId: "ag-main",
        driverKind: "antigravity",
        enabled: true,
        models: [{ id: "claude-opus-5-5", label: "Claude Opus 5.5" }],
      },
    ];
    expect(
      resolveRoleModelAvailability(
        { driverKind: "codex", model: "gpt-6.2-sol", displayName: "GPT-6.2-Sol" },
        opusOnlyProviders,
      ).status,
    ).toBe("unavailable");
    expect(
      resolveSquadModelSelection(
        { driverKind: "codex", model: "gpt-6.2-sol", displayName: "GPT-6.2-Sol" },
        opusOnlyProviders,
      ),
    ).toBeNull();
  });

  it("avoids 4x-cost gpt-6.3-astra at Codex models[0] during fallback while resolving explicit Flagship Race cleanly", () => {
    expect(isHighCostSquadModel("gpt-6.3-astra")).toBe(true);
    expect(isHighCostSquadModel("openai/gpt-6.3-astra")).toBe(true);
    expect(isHighCostSquadModel("gpt-6.2-sol")).toBe(false);
    expect(isHighCostSquadModel("gpt-6.2-astra")).toBe(false);
    expect(
      pickPreferredAbundantModel(
        [
          { id: "gpt-6.3-astra", driverKind: "codex" },
          { id: "gpt-6.2-astra", driverKind: "codex" },
          { id: "gpt-6.2-sol", driverKind: "codex" },
        ],
        { allowHighCost: true },
      )?.id,
    ).toBe("gpt-6.2-sol");

    const codex01773Providers: AvailableProviderModelEntry[] = [
      {
        providerInstanceId: "codex-main",
        driverKind: "codex",
        enabled: true,
        models: [
          { id: "gpt-6.3-astra", label: "GPT-6.3-Astra" },
          { id: "gpt-6.2-sol", label: "GPT-6.2-Sol" },
        ],
      },
      {
        providerInstanceId: "ag-main",
        driverKind: "antigravity",
        enabled: true,
        models: [
          { id: "claude-opus-5-5", label: "Claude Opus 5.5" },
          { id: "gemini-4-neon", label: "Gemini 4 Neon" },
        ],
      },
    ];

    const codex01773ServerProviders: ServerProvider[] = [
      {
        instanceId: ProviderInstanceId.make("codex-main"),
        driver: ProviderDriverKind.make("codex"),
        enabled: true,
        installed: true,
        status: "ready",
        version: "0.177.3",
        auth: { status: "authenticated" },
        checkedAt: "2026-12-12T00:00:00.000Z",
        slashCommands: [],
        skills: [],
        models: [
          {
            slug: "gpt-6.3-astra",
            name: "GPT-6.3-Astra",
            isCustom: false,
            capabilities: createModelCapabilities({
              optionDescriptors: [
                {
                  id: "reasoningEffort",
                  label: "Reasoning",
                  type: "select",
                  role: "reasoning",
                  currentValue: "medium",
                  options: [
                    { id: "medium", label: "Medium" },
                    { id: "high", label: "High" },
                    { id: "xhigh", label: "XHigh" },
                    { id: "max", label: "Max" },
                  ],
                },
                {
                  id: "serviceTier",
                  label: "Service Tier",
                  type: "select",
                  currentValue: "priority",
                  options: [
                    { id: "default", label: "Default" },
                    { id: "priority", label: "Priority" },
                  ],
                },
              ],
            }),
          },
          {
            slug: "gpt-6.2-sol",
            name: "GPT-6.2-Sol",
            isCustom: false,
            capabilities: createModelCapabilities({
              optionDescriptors: [
                {
                  id: "reasoningEffort",
                  label: "Reasoning",
                  type: "select",
                  role: "reasoning",
                  currentValue: "medium",
                  options: [
                    { id: "medium", label: "Medium" },
                    { id: "high", label: "High" },
                    { id: "xhigh", label: "XHigh" },
                    { id: "max", label: "Max" },
                  ],
                },
                {
                  id: "serviceTier",
                  label: "Service Tier",
                  type: "select",
                  currentValue: "priority",
                  options: [
                    { id: "default", label: "Default" },
                    { id: "priority", label: "Priority" },
                  ],
                },
              ],
            }),
          },
        ],
      },
    ];

    // 1. Same-driver fallback prefers economical gpt-6.2-sol over models[0] gpt-6.3-astra.
    expect(
      resolveRoleModelAvailability(
        { driverKind: "codex", model: "gpt-6.2-missing", displayName: "Missing Codex" },
        codex01773Providers,
      ),
    ).toMatchObject({
      status: "fallback",
      fallbackInstanceId: "codex-main",
      fallbackModelId: "gpt-6.2-sol",
    });

    const fallbackSelection = resolveSquadModelSelection(
      {
        driverKind: "codex",
        model: "gpt-6.2-missing",
        displayName: "Missing Codex",
        effort: "high",
        serviceTier: "default",
      },
      codex01773Providers,
      codex01773ServerProviders,
    );
    expect(fallbackSelection).toEqual({
      instanceId: ProviderInstanceId.make("codex-main"),
      model: "gpt-6.2-sol",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "serviceTier", value: "default" },
      ],
    });

    // 2. Cross-driver fallback when Codex only has gpt-6.3-astra prefers economical Antigravity model first.
    const crossDriverProviders: AvailableProviderModelEntry[] = [
      {
        providerInstanceId: "codex-main",
        driverKind: "codex",
        enabled: true,
        models: [{ id: "gpt-6.3-astra", label: "GPT-6.3-Astra" }],
      },
      {
        providerInstanceId: "ag-main",
        driverKind: "antigravity",
        enabled: true,
        models: [{ id: "gemini-4-neon", label: "Gemini 4 Neon" }],
      },
    ];
    expect(
      resolveRoleModelAvailability(
        { driverKind: "codex", model: "gpt-6.2-sol", displayName: "GPT-6.2-Sol" },
        crossDriverProviders,
      ),
    ).toMatchObject({
      status: "fallback",
      fallbackInstanceId: "ag-main",
      fallbackModelId: "gemini-4-neon",
    });

    // 3. When ONLY gpt-6.3-astra (or gpt-6.3-astra + scarce opus) is available, fallback can use
    // non-scarce gpt-6.3-astra as last resort, while Opus-only still refuses silently.
    const astraAndOpusOnlyProviders: AvailableProviderModelEntry[] = [
      {
        providerInstanceId: "ag-main",
        driverKind: "antigravity",
        enabled: true,
        models: [{ id: "claude-opus-5-5", label: "Claude Opus 5.5" }],
      },
      {
        providerInstanceId: "codex-main",
        driverKind: "codex",
        enabled: true,
        models: [{ id: "gpt-6.3-astra", label: "GPT-6.3-Astra" }],
      },
    ];
    expect(
      resolveRoleModelAvailability(
        { driverKind: "codex", model: "gpt-6.2-sol", displayName: "GPT-6.2-Sol" },
        astraAndOpusOnlyProviders,
      ),
    ).toMatchObject({
      status: "fallback",
      fallbackInstanceId: "codex-main",
      fallbackModelId: "gpt-6.3-astra",
    });

    // 4. Explicit gpt-6.3-astra Flagship Race spec resolves exact available + xhigh + serviceTier=default.
    const flagshipAstraSpec = SQUAD_RACE_PRESETS.flagship.models[0]!;
    expect(resolveRoleModelAvailability(flagshipAstraSpec, codex01773Providers)).toMatchObject({
      status: "available",
      matchedInstanceId: "codex-main",
      matchedModelId: "gpt-6.3-astra",
    });
    expect(
      resolveSquadModelSelection(flagshipAstraSpec, codex01773Providers, codex01773ServerProviders),
    ).toEqual({
      instanceId: ProviderInstanceId.make("codex-main"),
      model: "gpt-6.3-astra",
      options: [
        { id: "reasoningEffort", value: "xhigh" },
        { id: "serviceTier", value: "default" },
      ],
    });

    // 5. On legacy Codex (no gpt-6.3-astra), explicit gpt-6.3-astra smoothly falls back to gpt-6.2-sol when allowed,
    // and returns null when allowFallback is false.
    const legacyCodexProviders: AvailableProviderModelEntry[] = [
      {
        providerInstanceId: "codex-main",
        driverKind: "codex",
        enabled: true,
        models: [{ id: "gpt-6.2-sol", label: "GPT-6.2-Sol" }],
      },
    ];
    expect(
      resolveSquadModelSelection(
        flagshipAstraSpec,
        legacyCodexProviders,
        codex01773ServerProviders,
      ),
    ).toEqual({
      instanceId: ProviderInstanceId.make("codex-main"),
      model: "gpt-6.2-sol",
      options: [
        { id: "reasoningEffort", value: "xhigh" },
        { id: "serviceTier", value: "default" },
      ],
    });
    expect(
      resolveSquadModelSelection(
        flagshipAstraSpec,
        legacyCodexProviders,
        codex01773ServerProviders,
        { allowFallback: false },
      ),
    ).toBeNull();
  });

  it("normalizes openai.-prefixed Codex slugs for cost guards and exact Flagship matching while preserving raw wire slugs", () => {
    expect(isHighCostSquadModel("openai.gpt-6.3-astra")).toBe(true);
    expect(isHighCostSquadModel("openai.gpt-6.2-sol")).toBe(false);
    expect(isHighCostSquadModel("openai.gpt-6.2-astra")).toBe(false);

    const prefixedCodexProviders: AvailableProviderModelEntry[] = [
      {
        providerInstanceId: "codex-main",
        driverKind: "codex",
        enabled: true,
        models: [
          { id: "openai.gpt-6.3-astra", label: "GPT-6.3-Astra" },
          { id: "openai.gpt-6.2-sol", label: "GPT-6.2-Sol" },
        ],
      },
      {
        providerInstanceId: "ag-main",
        driverKind: "antigravity",
        enabled: true,
        models: [{ id: "gemini-4-neon", label: "Gemini 4 Neon" }],
      },
    ];

    const prefixedServerProviders: ServerProvider[] = [
      {
        instanceId: ProviderInstanceId.make("codex-main"),
        driver: ProviderDriverKind.make("codex"),
        enabled: true,
        installed: true,
        status: "ready",
        version: "0.177.3",
        auth: { status: "authenticated" },
        checkedAt: "2026-12-12T00:00:00.000Z",
        slashCommands: [],
        skills: [],
        models: [
          {
            slug: "openai.gpt-6.3-astra",
            name: "GPT-6.3-Astra",
            isCustom: false,
            capabilities: createModelCapabilities({
              optionDescriptors: [
                {
                  id: "reasoningEffort",
                  label: "Reasoning",
                  type: "select",
                  role: "reasoning",
                  currentValue: "medium",
                  options: [
                    { id: "medium", label: "Medium" },
                    { id: "high", label: "High" },
                    { id: "xhigh", label: "XHigh" },
                    { id: "max", label: "Max" },
                  ],
                },
                {
                  id: "serviceTier",
                  label: "Service Tier",
                  type: "select",
                  currentValue: "priority",
                  options: [
                    { id: "default", label: "Default" },
                    { id: "priority", label: "Priority" },
                  ],
                },
              ],
            }),
          },
          {
            slug: "openai.gpt-6.2-sol",
            name: "GPT-6.2-Sol",
            isCustom: false,
            capabilities: createModelCapabilities({
              optionDescriptors: [
                {
                  id: "reasoningEffort",
                  label: "Reasoning",
                  type: "select",
                  role: "reasoning",
                  currentValue: "medium",
                  options: [
                    { id: "medium", label: "Medium" },
                    { id: "high", label: "High" },
                    { id: "xhigh", label: "XHigh" },
                    { id: "max", label: "Max" },
                  ],
                },
                {
                  id: "serviceTier",
                  label: "Service Tier",
                  type: "select",
                  currentValue: "priority",
                  options: [
                    { id: "default", label: "Default" },
                    { id: "priority", label: "Priority" },
                  ],
                },
              ],
            }),
          },
        ],
      },
    ];

    // 1. Auto-fallback skips openai.gpt-6.3-astra and selects openai.gpt-6.2-sol preserving the raw slug.
    expect(
      resolveRoleModelAvailability(
        { driverKind: "codex", model: "gpt-6.2-missing", displayName: "Missing Codex" },
        prefixedCodexProviders,
      ),
    ).toMatchObject({
      status: "fallback",
      fallbackInstanceId: "codex-main",
      fallbackModelId: "openai.gpt-6.2-sol",
    });
    expect(
      resolveSquadModelSelection(
        {
          driverKind: "codex",
          model: "gpt-6.2-missing",
          displayName: "Missing Codex",
          effort: "high",
          serviceTier: "default",
        },
        prefixedCodexProviders,
        prefixedServerProviders,
      ),
    ).toEqual({
      instanceId: ProviderInstanceId.make("codex-main"),
      model: "openai.gpt-6.2-sol",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "serviceTier", value: "default" },
      ],
    });

    // 2. When Codex only exposes openai.gpt-6.3-astra and Antigravity has gemini-4-neon,
    // cross-driver economical fallback picks gemini-4-neon over 4x openai.gpt-6.3-astra.
    expect(
      resolveRoleModelAvailability(
        { driverKind: "codex", model: "gpt-6.2-sol", displayName: "GPT-6.2-Sol" },
        [
          {
            providerInstanceId: "codex-main",
            driverKind: "codex",
            enabled: true,
            models: [{ id: "openai.gpt-6.3-astra", label: "GPT-6.3-Astra" }],
          },
          {
            providerInstanceId: "ag-main",
            driverKind: "antigravity",
            enabled: true,
            models: [{ id: "gemini-4-neon", label: "Gemini 4 Neon" }],
          },
        ],
      ),
    ).toMatchObject({
      status: "fallback",
      fallbackInstanceId: "ag-main",
      fallbackModelId: "gemini-4-neon",
    });

    // 3. Explicit Flagship spec matches openai.gpt-6.3-astra as available (even with allowFallback: false)
    // and preserves raw catalog slug + xhigh + serviceTier="default".
    const flagshipAstraSpec = SQUAD_RACE_PRESETS.flagship.models[0]!;
    expect(resolveRoleModelAvailability(flagshipAstraSpec, prefixedCodexProviders)).toMatchObject({
      status: "available",
      matchedInstanceId: "codex-main",
      matchedModelId: "openai.gpt-6.3-astra",
    });
    expect(
      resolveSquadModelSelection(
        flagshipAstraSpec,
        prefixedCodexProviders,
        prefixedServerProviders,
        { allowFallback: false, allowScarceFallback: false },
      ),
    ).toEqual({
      instanceId: ProviderInstanceId.make("codex-main"),
      model: "openai.gpt-6.3-astra",
      options: [
        { id: "reasoningEffort", value: "xhigh" },
        { id: "serviceTier", value: "default" },
      ],
    });

    // 4. Route-namespaced slugs (e.g. team-a/ vs team-b/, or cross-driver openrouter/openai/)
    // are NEVER treated as identical model identities, while openrouter/openai/gpt-6.3-astra
    // remains classified as high-cost for economical fallback protection.
    expect(isHighCostSquadModel("openrouter/openai/gpt-6.3-astra")).toBe(true);

    const routedProviders: AvailableProviderModelEntry[] = [
      {
        providerInstanceId: "codex-main",
        driverKind: "codex",
        enabled: true,
        models: [{ id: "team-b/gpt-6.2-sol", label: "Team B Sol" }],
      },
    ];
    expect(
      resolveRoleModelAvailability(
        { driverKind: "codex", model: "team-a/gpt-6.2-sol", displayName: "Team A Sol" },
        routedProviders,
      ),
    ).toMatchObject({
      status: "fallback",
      fallbackInstanceId: "codex-main",
      fallbackModelId: "team-b/gpt-6.2-sol",
    });
    expect(
      resolveSquadModelSelection(
        { driverKind: "codex", model: "team-a/gpt-6.2-sol", displayName: "Team A Sol" },
        routedProviders,
        undefined,
        { allowFallback: false },
      ),
    ).toBeNull();

    const piCrossDriverProviders: AvailableProviderModelEntry[] = [
      {
        providerInstanceId: "codex-main",
        driverKind: "codex",
        enabled: true,
        models: [{ id: "openai.gpt-6.2-sol", label: "GPT-6.2-Sol" }],
      },
      {
        providerInstanceId: "pi-personal",
        driverKind: "pi",
        enabled: true,
        models: [{ id: "openrouter/openai/gpt-6.3-astra", label: "OpenRouter Astra" }],
      },
      {
        providerInstanceId: "ag-main",
        driverKind: "antigravity",
        enabled: true,
        models: [{ id: "gemini-4-neon", label: "Gemini 4 Neon" }],
      },
    ];
    expect(resolveRoleModelAvailability(flagshipAstraSpec, piCrossDriverProviders)).toMatchObject({
      status: "fallback",
      fallbackInstanceId: "codex-main",
      fallbackModelId: "openai.gpt-6.2-sol",
    });
    expect(
      resolveSquadModelSelection(flagshipAstraSpec, piCrossDriverProviders, undefined, {
        allowFallback: false,
        allowScarceFallback: false,
      }),
    ).toBeNull();

    // 5. Case-sensitive custom Codex IDs (e.g. ReviewXL vs reviewxl) and non-canonical
    // casing (OpenAI.gpt-6.3-astra) are never treated as identical available models.
    const caseSensitiveCodexProviders: AvailableProviderModelEntry[] = [
      {
        providerInstanceId: "codex-main",
        driverKind: "codex",
        enabled: true,
        models: [
          { id: "reviewxl", label: "Review XL (lower)" },
          { id: "gpt-6.2-sol", label: "GPT-6.2-Sol" },
          { id: "OpenAI.gpt-6.3-astra", label: "Non-canonical Astra" },
        ],
      },
    ];
    expect(
      resolveRoleModelAvailability(
        { driverKind: "codex", model: "ReviewXL", displayName: "Review XL" },
        caseSensitiveCodexProviders,
      ),
    ).toMatchObject({
      status: "fallback",
      fallbackInstanceId: "codex-main",
      fallbackModelId: "gpt-6.2-sol",
    });
    expect(
      resolveSquadModelSelection(
        { driverKind: "codex", model: "ReviewXL", displayName: "Review XL" },
        caseSensitiveCodexProviders,
        undefined,
        { allowFallback: false },
      ),
    ).toBeNull();
    expect(
      resolveRoleModelAvailability(flagshipAstraSpec, caseSensitiveCodexProviders),
    ).toMatchObject({
      status: "fallback",
      fallbackInstanceId: "codex-main",
      fallbackModelId: "gpt-6.2-sol",
    });
    expect(
      resolveSquadModelSelection(flagshipAstraSpec, caseSensitiveCodexProviders, undefined, {
        allowFallback: false,
        allowScarceFallback: false,
      }),
    ).toBeNull();
  });

  it("defaults Codex squad roles to serviceTier=default wire-safely and matches Antigravity thought_level without serviceTier", () => {
    // 1. All presets x tiers enforce >= high effort (no medium/low, no astra/hydrogen),
    // set serviceTier="default" on Codex roles, and never set serviceTier or max on Antigravity roles.
    for (const preset of ["engineering", "operations", "content", "product"] as const) {
      for (const tier of ["economy", "balanced", "flagship"] as const) {
        const draft = buildPresetSquadBlueprint(preset, tier);
        for (const role of draft.roles) {
          expect(role.model.model).not.toBe("gpt-6.2-astra");
          expect(role.model.model).not.toBe("gemini-4-hydrogen");
          if (role.model.driverKind === "codex") {
            expect(role.model.serviceTier).toBe("default");
            expect(["high", "xhigh", "max"]).toContain(role.model.effort);
          } else {
            expect(role.model.serviceTier).toBeUndefined();
            expect(["high", "xhigh"]).toContain(role.model.effort);
          }
        }
      }
    }
    expect(getAllowedSquadEfforts("codex")).toEqual(["high", "xhigh", "max"]);
    expect(getAllowedSquadEfforts("antigravity")).toEqual(["high", "xhigh"]);
    expect(normalizeSquadEffort("codex", "medium")).toBe("high");
    expect(normalizeSquadEffort("codex", "max")).toBe("max");
    expect(normalizeSquadEffort("antigravity", "max")).toBe("xhigh");
    expect(normalizeSquadEffort("antigravity", "low")).toBe("high");

    const availableProviders: AvailableProviderModelEntry[] = [
      {
        providerInstanceId: "codex-main",
        driverKind: "codex",
        enabled: true,
        models: [
          { id: "gpt-6.2-sol", label: "GPT-6.2-Sol" },
          { id: "gpt-6.2-priority-only", label: "GPT-6.2 Priority Only" },
          { id: "gpt-6.2-no-tier", label: "GPT-6.2 No Tier" },
        ],
      },
      {
        providerInstanceId: "ag-main",
        driverKind: "antigravity",
        enabled: true,
        models: [{ id: "gemini-4-neon", label: "Gemini 4 Neon" }],
      },
    ];

    const serverProviders: ServerProvider[] = [
      {
        instanceId: ProviderInstanceId.make("codex-main"),
        driver: ProviderDriverKind.make("codex"),
        enabled: true,
        installed: true,
        status: "ready",
        version: null,
        auth: { status: "authenticated" },
        checkedAt: "2026-11-27T00:00:00.000Z",
        slashCommands: [],
        skills: [],
        models: [
          {
            slug: "gpt-6.2-sol",
            name: "GPT-6.2-Sol",
            isCustom: false,
            capabilities: createModelCapabilities({
              optionDescriptors: [
                {
                  id: "reasoningEffort",
                  label: "Reasoning",
                  type: "select",
                  role: "reasoning",
                  currentValue: "medium",
                  options: [
                    { id: "medium", label: "Medium" },
                    { id: "high", label: "High" },
                    { id: "max", label: "Max" },
                  ],
                },
                {
                  id: "serviceTier",
                  label: "Service Tier",
                  type: "select",
                  currentValue: "priority",
                  options: [
                    { id: "default", label: "Default" },
                    { id: "priority", label: "Priority" },
                  ],
                },
              ],
            }),
          },
          {
            slug: "gpt-6.2-priority-only",
            name: "GPT-6.2 Priority Only",
            isCustom: false,
            capabilities: createModelCapabilities({
              optionDescriptors: [
                {
                  id: "serviceTier",
                  label: "Service Tier",
                  type: "select",
                  currentValue: "priority",
                  options: [{ id: "priority", label: "Priority" }],
                },
              ],
            }),
          },
          {
            slug: "gpt-6.2-no-tier",
            name: "GPT-6.2 No Tier",
            isCustom: false,
            capabilities: createModelCapabilities({
              optionDescriptors: [
                {
                  id: "reasoningEffort",
                  label: "Reasoning",
                  type: "select",
                  role: "reasoning",
                  currentValue: "low",
                  options: [
                    { id: "low", label: "Low" },
                    { id: "high", label: "High" },
                  ],
                },
              ],
            }),
          },
          {
            slug: "gpt-6.2-low-only",
            name: "GPT-6.2 Low Only",
            isCustom: false,
            capabilities: createModelCapabilities({
              optionDescriptors: [
                {
                  id: "reasoningEffort",
                  label: "Reasoning",
                  type: "select",
                  role: "reasoning",
                  currentValue: "low",
                  options: [{ id: "low", label: "Low" }],
                },
                {
                  id: "serviceTier",
                  label: "Service Tier",
                  type: "select",
                  currentValue: "priority",
                  options: [
                    { id: "default", label: "Default" },
                    { id: "priority", label: "Priority" },
                  ],
                },
              ],
            }),
          },
          {
            slug: "gpt-6.2-no-descriptors",
            name: "GPT-6.2 No Descriptors",
            isCustom: false,
            capabilities: null,
          },
        ],
      },
      {
        instanceId: ProviderInstanceId.make("ag-main"),
        driver: ProviderDriverKind.make("antigravity"),
        enabled: true,
        installed: true,
        status: "ready",
        version: null,
        auth: { status: "authenticated" },
        checkedAt: "2026-11-27T00:00:00.000Z",
        slashCommands: [],
        skills: [],
        models: [
          {
            slug: "gemini-4-neon",
            name: "Gemini 4 Neon",
            isCustom: false,
            capabilities: createModelCapabilities({
              optionDescriptors: [
                // Deliberately omit `role: "reasoning"` to ensure `id === "thought_level"` still matches.
                {
                  id: "thought_level",
                  label: "Thought Level",
                  type: "select",
                  currentValue: "medium",
                  options: [
                    { id: "low", label: "Low" },
                    { id: "medium", label: "Medium" },
                    { id: "high", label: "High" },
                  ],
                },
                // Even if an unexpected `serviceTier` descriptor appeared on Antigravity, never emit it.
                {
                  id: "serviceTier",
                  label: "Service Tier",
                  type: "select",
                  currentValue: "default",
                  options: [{ id: "default", label: "Default" }],
                },
              ],
            }),
          },
        ],
      },
    ];

    // 2. Codex model enforces minimum high effort (clamping medium -> high and stepping xhigh -> high when xhigh is absent) + serviceTier="default".
    const codexSelection = resolveSquadModelSelection(
      {
        driverKind: "codex",
        model: "gpt-6.2-sol",
        displayName: "GPT-6.2-Sol (high)",
        effort: "medium",
        serviceTier: "default",
      },
      availableProviders,
      serverProviders,
    );
    expect(codexSelection?.options).toEqual([
      { id: "reasoningEffort", value: "high" },
      { id: "serviceTier", value: "default" },
    ]);

    const codexXHighStepDown = resolveSquadModelSelection(
      {
        driverKind: "codex",
        model: "gpt-6.2-sol",
        displayName: "GPT-6.2-Sol (xhigh)",
        effort: "xhigh",
        serviceTier: "default",
      },
      availableProviders,
      serverProviders,
    );
    expect(codexXHighStepDown?.options).toEqual([
      { id: "reasoningEffort", value: "high" },
      { id: "serviceTier", value: "default" },
    ]);

    // 3. Fallback onto a Codex model emits at least high effort + serviceTier="default" so it never falls into Codex's low default.
    const codexFallback = resolveSquadModelSelection(
      {
        driverKind: "codex",
        model: "gpt-6.2-missing",
        displayName: "Missing Codex",
        effort: "medium",
      },
      availableProviders,
      serverProviders,
    );
    expect(codexFallback?.model).toBe("gpt-6.2-sol");
    expect(codexFallback?.options).toEqual([
      { id: "reasoningEffort", value: "high" },
      { id: "serviceTier", value: "default" },
    ]);

    // 3a. Models whose live reasoning selector only supports sub-high (e.g. low-only) are rejected for both exact match and fallback.
    const lowOnlyProviders: AvailableProviderModelEntry[] = [
      {
        providerInstanceId: "codex-main",
        driverKind: "codex",
        enabled: true,
        models: [{ id: "gpt-6.2-low-only", label: "GPT-6.2 Low Only" }],
      },
    ];
    expect(
      resolveSquadModelSelection(
        {
          driverKind: "codex",
          model: "gpt-6.2-low-only",
          displayName: "GPT-6.2 Low Only",
          effort: "high",
          serviceTier: "default",
        },
        lowOnlyProviders,
        serverProviders,
      ),
    ).toBeNull();
    expect(
      resolveSquadModelSelection(
        {
          driverKind: "codex",
          model: "gpt-6.2-missing",
          displayName: "Missing Codex",
          effort: "high",
          serviceTier: "default",
        },
        lowOnlyProviders,
        serverProviders,
      ),
    ).toBeNull();

    // Workflow guard & turn override also block sub-high-only models (never emit medium+default).
    const lowOnlyCodexSelection = {
      instanceId: ProviderInstanceId.make("codex-main"),
      model: "gpt-6.2-low-only",
      options: [{ id: "reasoningEffort", value: "low" }],
    };
    expect(isWorkflowModelBelowHighFloor(lowOnlyCodexSelection, serverProviders)).toBe(true);
    expect(resolveWorkflowTurnModelOverride(lowOnlyCodexSelection, serverProviders)).toBeNull();
    expect(isWorkflowModelBelowHighFloor(codexSelection, serverProviders)).toBe(false);

    // 3b. requireRequestedEffort rejects specs when live descriptors omit the effort OR when live descriptors are absent (Tier-1 fail-closed guard).
    expect(
      resolveSquadModelSelection(
        {
          driverKind: "codex",
          model: "gpt-6.2-sol",
          displayName: "GPT-6.2-Sol (xhigh)",
          effort: "xhigh",
          serviceTier: "default",
        },
        availableProviders,
        serverProviders,
        { allowFallback: false, requireRequestedEffort: true },
      ),
    ).toBeNull();

    const noDescProviders: AvailableProviderModelEntry[] = [
      {
        providerInstanceId: "codex-main",
        driverKind: "codex",
        enabled: true,
        models: [{ id: "gpt-6.2-no-descriptors", label: "GPT-6.2 No Descriptors" }],
      },
    ];
    expect(
      resolveSquadModelSelection(
        {
          driverKind: "codex",
          model: "gpt-6.2-no-descriptors",
          displayName: "GPT-6.2 No Descriptors (xhigh)",
          effort: "xhigh",
          serviceTier: "default",
        },
        noDescProviders,
        serverProviders,
        { allowFallback: false, requireRequestedEffort: true },
      ),
    ).toBeNull();

    // 4. Wire-safe: omit serviceTier when descriptor lacks "default" or lacks serviceTier entirely.
    const priorityOnlySelection = resolveSquadModelSelection(
      {
        driverKind: "codex",
        model: "gpt-6.2-priority-only",
        displayName: "GPT-6.2 Priority Only",
        serviceTier: "default",
      },
      availableProviders,
      serverProviders,
    );
    expect(priorityOnlySelection?.options).toBeUndefined();

    const noTierSelection = resolveSquadModelSelection(
      {
        driverKind: "codex",
        model: "gpt-6.2-no-tier",
        displayName: "GPT-6.2 No Tier",
        effort: "high",
        serviceTier: "default",
      },
      availableProviders,
      serverProviders,
    );
    expect(noTierSelection?.options).toEqual([{ id: "reasoningEffort", value: "high" }]);

    // 5. Antigravity matches `thought_level` without `role: "reasoning"`, never emits `serviceTier`,
    // and steps unsupported `xhigh` down to `high` instead of dropping to server default.
    const agSupported = resolveSquadModelSelection(
      {
        driverKind: "antigravity",
        model: "gemini-4-neon",
        displayName: "Gemini 4 Neon (high)",
        effort: "high",
        serviceTier: "default",
      },
      availableProviders,
      serverProviders,
    );
    expect(agSupported?.options).toEqual([{ id: "thought_level", value: "high" }]);

    const agXHighStepDown = resolveSquadModelSelection(
      {
        driverKind: "antigravity",
        model: "gemini-4-neon",
        displayName: "Gemini 4 Neon (xhigh)",
        effort: "xhigh",
      },
      availableProviders,
      serverProviders,
    );
    expect(agXHighStepDown?.options).toEqual([{ id: "thought_level", value: "high" }]);

    // 6. Inference round-trips Antigravity `thought_level` and Codex `serviceTier`.
    expect(inferSquadModelSpecFromSelection(agSupported)).toMatchObject({
      driverKind: "antigravity",
      model: "gemini-4-neon",
      effort: "high",
    });
    expect(inferSquadModelSpecFromSelection(agSupported)?.serviceTier).toBeUndefined();
    expect(inferSquadModelSpecFromSelection(codexSelection)).toMatchObject({
      driverKind: "codex",
      model: "gpt-6.2-sol",
      effort: "high",
      serviceTier: "default",
    });
  });

  it("round-trips Antigravity thinking_level into Tier-1 escalation and enforces Codex standard serviceTier for workflow turns", () => {
    const availableProviders: AvailableProviderModelEntry[] = [
      {
        providerInstanceId: "ag-main",
        driverKind: "antigravity",
        enabled: true,
        models: [
          { id: "gemini-4-neon", label: "Gemini 4 Neon" },
          { id: "gemini-plain", label: "Gemini Plain" },
        ],
      },
      {
        providerInstanceId: "codex-main",
        driverKind: "codex",
        enabled: true,
        models: [
          { id: "gpt-6.2-sol", label: "GPT-6.2-Sol" },
          { id: "gpt-6.2-priority-only", label: "GPT-6.2 Priority Only" },
        ],
      },
    ];

    const serverProviders: ServerProvider[] = [
      {
        instanceId: ProviderInstanceId.make("ag-main"),
        driver: ProviderDriverKind.make("antigravity"),
        enabled: true,
        installed: true,
        status: "ready",
        version: null,
        auth: { status: "authenticated" },
        checkedAt: "2026-11-27T00:00:00.000Z",
        slashCommands: [],
        skills: [],
        models: [
          {
            slug: "gemini-4-neon",
            name: "Gemini 4 Neon",
            isCustom: false,
            capabilities: createModelCapabilities({
              // Matches AntigravityProvider.test.ts: id "thinking_level" with role "reasoning".
              optionDescriptors: [
                {
                  id: "thinking_level",
                  label: "Thinking Level",
                  type: "select",
                  role: "reasoning",
                  currentValue: "medium",
                  options: [
                    { id: "low", label: "Low" },
                    { id: "medium", label: "Medium" },
                    { id: "high", label: "High" },
                  ],
                },
              ],
            }),
          },
          {
            slug: "gemini-plain",
            name: "Gemini Plain",
            isCustom: false,
            capabilities: createModelCapabilities({ optionDescriptors: [] }),
          },
        ],
      },
      {
        instanceId: ProviderInstanceId.make("codex-main"),
        driver: ProviderDriverKind.make("codex"),
        enabled: true,
        installed: true,
        status: "ready",
        version: null,
        auth: { status: "authenticated" },
        checkedAt: "2026-11-27T00:00:00.000Z",
        slashCommands: [],
        skills: [],
        models: [
          {
            slug: "gpt-6.2-sol",
            name: "GPT-6.2-Sol",
            isCustom: false,
            capabilities: createModelCapabilities({
              optionDescriptors: [
                {
                  id: "reasoningEffort",
                  label: "Reasoning",
                  type: "select",
                  role: "reasoning",
                  currentValue: "medium",
                  options: [
                    { id: "medium", label: "Medium" },
                    { id: "high", label: "High" },
                  ],
                },
                {
                  id: "serviceTier",
                  label: "Service Tier",
                  type: "select",
                  currentValue: "priority",
                  options: [
                    { id: "default", label: "Default" },
                    { id: "priority", label: "Priority" },
                  ],
                },
              ],
            }),
          },
          {
            slug: "gpt-6.2-priority-only",
            name: "GPT-6.2 Priority Only",
            isCustom: false,
            capabilities: createModelCapabilities({
              optionDescriptors: [
                {
                  id: "serviceTier",
                  label: "Service Tier",
                  type: "select",
                  currentValue: "priority",
                  options: [{ id: "priority", label: "Priority" }],
                },
              ],
            }),
          },
        ],
      },
    ];

    // 1. Antigravity `thinking_level` emits at least high, round-trips (with or without serverProviders), and escalates high -> xhigh.
    const neonHigh = resolveSquadModelSelection(
      {
        driverKind: "antigravity",
        model: "gemini-4-neon",
        displayName: "Gemini 4 Neon (high)",
        effort: "high",
      },
      availableProviders,
      serverProviders,
    );
    expect(neonHigh?.options).toEqual([{ id: "thinking_level", value: "high" }]);

    const legacyNeonMedium = {
      instanceId: ProviderInstanceId.make("ag-main"),
      model: "gemini-4-neon",
      options: [{ id: "thinking_level", value: "medium" }],
    };
    const inferredWithoutProviders = inferSquadModelSpecFromSelection(legacyNeonMedium);
    expect(inferredWithoutProviders).toMatchObject({
      driverKind: "antigravity",
      model: "gemini-4-neon",
      effort: "medium",
    });
    const inferredWithProviders = inferSquadModelSpecFromSelection(
      legacyNeonMedium,
      serverProviders,
    );
    expect(inferredWithProviders).toMatchObject({
      driverKind: "antigravity",
      model: "gemini-4-neon",
      effort: "medium",
    });

    const tier1 = computeTier1Escalation(inferredWithoutProviders!);
    expect(tier1.upgraded).toBe(true);
    expect(tier1.nextModel).toMatchObject({
      driverKind: "antigravity",
      model: "gemini-4-neon",
      effort: "high",
    });
    expect(tier1.nextModel.serviceTier).toBeUndefined();

    const neonEscalated = resolveSquadModelSelection(
      tier1.nextModel,
      availableProviders,
      serverProviders,
    );
    expect(neonEscalated?.options).toEqual([{ id: "thinking_level", value: "high" }]);

    // Wire-safe: explicit empty optionDescriptors on a live Antigravity model never emits fallback effort.
    const plainSelection = resolveSquadModelSelection(
      {
        driverKind: "antigravity",
        model: "gemini-plain",
        displayName: "Gemini Plain",
        effort: "high",
      },
      availableProviders,
      serverProviders,
    );
    expect(plainSelection?.options).toBeUndefined();

    // 2. Workflow turn override enforces minimum high effort + Codex serviceTier="default"
    // on legacy medium/omitted/priority/cached-default threads, while staying wire-safe.
    const priorityMediumCodex = {
      instanceId: ProviderInstanceId.make("codex-main"),
      model: "gpt-6.2-sol",
      options: [
        { id: "reasoningEffort", value: "medium" },
        { id: "serviceTier", value: "priority" },
      ],
    };
    expect(resolveWorkflowTurnModelOverride(priorityMediumCodex, serverProviders)).toEqual({
      instanceId: ProviderInstanceId.make("codex-main"),
      model: "gpt-6.2-sol",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "serviceTier", value: "default" },
      ],
    });

    const omittedTierAndEffortCodex = {
      instanceId: ProviderInstanceId.make("codex-main"),
      model: "gpt-6.2-sol",
    };
    expect(resolveWorkflowTurnModelOverride(omittedTierAndEffortCodex, serverProviders)).toEqual({
      instanceId: ProviderInstanceId.make("codex-main"),
      model: "gpt-6.2-sol",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "serviceTier", value: "default" },
      ],
    });

    const alreadyHighDefaultCodex = {
      instanceId: ProviderInstanceId.make("codex-main"),
      model: "gpt-6.2-sol",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "serviceTier", value: "default" },
      ],
    };
    expect(resolveWorkflowTurnModelOverride(alreadyHighDefaultCodex, serverProviders)).toEqual(
      alreadyHighDefaultCodex,
    );

    const priorityOnlyCodex = {
      instanceId: ProviderInstanceId.make("codex-main"),
      model: "gpt-6.2-priority-only",
      options: [{ id: "serviceTier", value: "priority" }],
    };
    expect(resolveWorkflowTurnModelOverride(priorityOnlyCodex, serverProviders)).toBeNull();

    expect(resolveWorkflowTurnModelOverride(legacyNeonMedium, serverProviders)).toEqual({
      instanceId: ProviderInstanceId.make("ag-main"),
      model: "gemini-4-neon",
      options: [{ id: "thinking_level", value: "high" }],
    });
    expect(resolveWorkflowTurnModelOverride(plainSelection, serverProviders)).toBeNull();

    // 3. Built-in model aliases (e.g. `antigravity-default`) resolve against live model aliases
    // for both high-floor gating (blocking low-only default) and high-floor effort lifting.
    const aliasHighProviders: ServerProvider[] = [
      {
        ...serverProviders[0]!,
        models: [
          {
            ...serverProviders[0]!.models[0]!,
            isDefault: true,
            aliases: [ANTIGRAVITY_DEFAULT_MODEL],
          },
        ],
      },
    ];
    const defaultAliasSelection = {
      instanceId: ProviderInstanceId.make("ag-main"),
      model: ANTIGRAVITY_DEFAULT_MODEL,
      options: [{ id: "thinking_level", value: "medium" }],
    };
    expect(isWorkflowModelBelowHighFloor(defaultAliasSelection, aliasHighProviders)).toBe(false);
    expect(resolveWorkflowTurnModelOverride(defaultAliasSelection, aliasHighProviders)).toEqual({
      instanceId: ProviderInstanceId.make("ag-main"),
      model: "gemini-4-neon",
      options: [{ id: "thinking_level", value: "high" }],
    });
    expect(
      inferSquadModelSpecFromSelection(
        { ...defaultAliasSelection, options: [{ id: "thinking_level", value: "high" }] },
        aliasHighProviders,
      ),
    ).toMatchObject({
      driverKind: "antigravity",
      model: "gemini-4-neon",
      effort: "high",
    });

    const aliasLowOnlyProviders: ServerProvider[] = [
      {
        ...serverProviders[0]!,
        models: [
          {
            slug: "gemini-low-only",
            name: "Gemini Low Only",
            isCustom: false,
            isDefault: true,
            aliases: [ANTIGRAVITY_DEFAULT_MODEL],
            capabilities: createModelCapabilities({
              optionDescriptors: [
                {
                  id: "thinking_level",
                  label: "Thinking Level",
                  type: "select",
                  role: "reasoning",
                  currentValue: "medium",
                  options: [
                    { id: "low", label: "Low" },
                    { id: "medium", label: "Medium" },
                  ],
                },
              ],
            }),
          },
        ],
      },
    ];
    expect(isWorkflowModelBelowHighFloor(defaultAliasSelection, aliasLowOnlyProviders)).toBe(true);
    expect(
      resolveWorkflowTurnModelOverride(defaultAliasSelection, aliasLowOnlyProviders),
    ).toBeNull();
  });

  it("embeds 3-lane routing and 3 anti-regression fuses in engineering squad role charters", () => {
    const draft = buildPresetSquadBlueprint("engineering", "balanced");
    const byId = new Map(draft.roles.map((role) => [role.id, role]));

    expect(byId.get("pm")?.charter).toContain("Fast Lane");
    expect(byId.get("pm")?.charter).toContain("Standard Lane");
    expect(byId.get("pm")?.charter).toContain("Strict Lane");
    expect(byId.get("pm")?.charter).toContain("owner sign-off");

    expect(byId.get("ui")?.charter).toContain("headless browser UI tests");
    expect(byId.get("ui")?.charter).toContain("Fast Lane");

    expect(byId.get("dev")?.charter).toContain("3 anti-regression fuses");
    expect(byId.get("dev")?.charter).toContain("regression test");
    expect(byId.get("dev")?.charter).toContain("full regression checks");

    expect(byId.get("qa")?.charter).toContain("Standard Lane");
    expect(byId.get("qa")?.charter).toContain("Strict Lane");
    expect(byId.get("qa")?.charter).toContain("**Approved**");
    expect(byId.get("qa")?.charter).toContain("**Not approved**");
  });

  it("uses cross-model Gemini 4 Neon initial review for engineering economy/balanced tiers while keeping flagship high-spec", () => {
    const economy = buildPresetSquadBlueprint("engineering", "economy");
    const balanced = buildPresetSquadBlueprint("engineering", "balanced");
    const flagship = buildPresetSquadBlueprint("engineering", "flagship");

    expect(economy.roles.find((role) => role.id === "dev")?.model).toMatchObject({
      driverKind: "codex",
      model: "gpt-6.2-sol",
    });
    expect(economy.roles.find((role) => role.id === "qa")?.model).toMatchObject({
      driverKind: "antigravity",
      model: "gemini-4-neon",
      effort: "high",
    });

    expect(balanced.roles.find((role) => role.id === "qa")?.model).toMatchObject({
      driverKind: "antigravity",
      model: "gemini-4-neon",
      effort: "xhigh",
    });

    expect(flagship.roles.find((role) => role.id === "qa")?.model).toMatchObject({
      driverKind: "codex",
      model: "gpt-6.2-sol",
      effort: "max",
      serviceTier: "default",
    });
  });
});
