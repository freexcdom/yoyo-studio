import { codexModelFamily } from "@t3tools/shared/model";
import { msg } from "gt-react";
import type { CharacterId } from "~/components/rooms/characterIdentity";
import { m, type MessageResolver } from "~/i18n/messages";
import type { DepartmentColorId, DepartmentIconId } from "~/state/departments/storage";
import type { RoomMemberAccent } from "./types";

export type SquadBudgetTier = "economy" | "balanced" | "flagship";
export type WorkflowEscalationPolicy = "hybrid" | "notify_only" | "auto";
export type SquadBlueprintPresetId = "engineering" | "operations" | "content" | "product";

export interface SquadModelSpec {
  readonly driverKind: "codex" | "antigravity" | "claudeAgent";
  readonly model: string;
  readonly displayName: string;
  readonly effort?: string;
  readonly serviceTier?: string;
}

export interface SquadRoleDraft {
  readonly id: string;
  readonly alias: string;
  readonly title: string;
  readonly charter: string;
  readonly accent: RoomMemberAccent;
  readonly characterId: CharacterId;
  readonly isLeader: boolean;
  readonly model: SquadModelSpec;
}

export type WorkflowNodeKind = "race" | "handoff" | "review" | "human_gate";

export interface SquadWorkflowNodeDraft {
  readonly id: string;
  readonly kind: WorkflowNodeKind;
  readonly label: string;
  readonly roleIds: readonly string[];
  readonly enabled: boolean;
  readonly rejectTargetRoleId?: string;
  readonly maxRejectRounds?: number;
  readonly raceModels?: readonly SquadModelSpec[];
}

export interface SquadBlueprintDraft {
  readonly presetId: SquadBlueprintPresetId;
  readonly departmentName: string;
  readonly icon: DepartmentIconId;
  readonly color: DepartmentColorId;
  readonly budgetTier: SquadBudgetTier;
  readonly escalationPolicy: WorkflowEscalationPolicy;
  readonly roles: readonly SquadRoleDraft[];
  readonly nodes: readonly SquadWorkflowNodeDraft[];
}

export interface AvailableProviderModelEntry {
  readonly providerInstanceId: string;
  readonly driverKind: string;
  readonly enabled: boolean;
  readonly models: readonly { readonly id: string; readonly label: string }[];
}

export interface ResolvedModelAvailability {
  readonly status: "available" | "fallback" | "unavailable";
  readonly matchedInstanceId: string | null;
  readonly matchedModelId: string | null;
  readonly fallbackInstanceId: string | null;
  readonly fallbackModelId: string | null;
  readonly fallbackDisplayName: string | null;
}

export type SquadEffortLevel = "high" | "xhigh" | "max";

const CODEX_ALLOWED_EFFORTS: readonly SquadEffortLevel[] = ["high", "xhigh", "max"];
const ANTIGRAVITY_ALLOWED_EFFORTS: readonly SquadEffortLevel[] = ["high", "xhigh"];

export function getAllowedSquadEfforts(
  driverKind: SquadModelSpec["driverKind"],
): readonly SquadEffortLevel[] {
  return driverKind === "antigravity" ? ANTIGRAVITY_ALLOWED_EFFORTS : CODEX_ALLOWED_EFFORTS;
}

export function normalizeSquadEffort(
  driverKind: SquadModelSpec["driverKind"],
  effort: string | undefined,
): SquadEffortLevel {
  if (driverKind === "antigravity") {
    return effort === "xhigh" || effort === "max" ? "xhigh" : "high";
  }
  if (effort === "xhigh" || effort === "max") {
    return effort;
  }
  return "high";
}

const MODEL_SPECS = {
  codexSolHigh: {
    driverKind: "codex",
    model: "gpt-6.2-sol",
    displayName: "GPT-6.2-Sol (high)",
    effort: "high",
    serviceTier: "default",
  },
  codexSolXHigh: {
    driverKind: "codex",
    model: "gpt-6.2-sol",
    displayName: "GPT-6.2-Sol (xhigh)",
    effort: "xhigh",
    serviceTier: "default",
  },
  codexSolMax: {
    driverKind: "codex",
    model: "gpt-6.2-sol",
    displayName: "GPT-6.2-Sol (max)",
    effort: "max",
    serviceTier: "default",
  },
  codexAstra63XHigh: {
    driverKind: "codex",
    model: "gpt-6.3-astra",
    displayName: "GPT-6.3-Astra (xhigh)",
    effort: "xhigh",
    serviceTier: "default",
  },
  geminiNeonHigh: {
    driverKind: "antigravity",
    model: "gemini-4-neon",
    displayName: "Gemini 4 Neon (high)",
    effort: "high",
  },
  geminiNeonXHigh: {
    driverKind: "antigravity",
    model: "gemini-4-neon",
    displayName: "Gemini 4 Neon (xhigh)",
    effort: "xhigh",
  },
  geminiOrchestratorNeon: {
    driverKind: "antigravity",
    model: "gemini-pro-orchestrator-neon",
    displayName: "Orchestrator (Neon)",
    effort: "high",
  },
  claudeSonnet: {
    driverKind: "antigravity",
    model: "claude-sonnet-5-5",
    displayName: "Claude Sonnet 5.5",
    effort: "high",
  },
  claudeOpusShort: {
    driverKind: "antigravity",
    model: "claude-opus-5-5",
    displayName: "Claude Opus 5.5",
    effort: "high",
  },
} as const satisfies Record<string, SquadModelSpec>;

export const SQUAD_RACE_PRESETS: Readonly<
  Record<
    "standard" | "flagship",
    {
      readonly id: "standard" | "flagship";
      readonly models: readonly SquadModelSpec[];
    }
  >
> = {
  standard: {
    id: "standard",
    models: [MODEL_SPECS.codexSolHigh, MODEL_SPECS.geminiNeonHigh],
  },
  flagship: {
    id: "flagship",
    models: [MODEL_SPECS.codexAstra63XHigh, MODEL_SPECS.geminiNeonXHigh],
  },
};

function raceModelsForTier(tier: SquadBudgetTier): readonly SquadModelSpec[] {
  return tier === "flagship"
    ? SQUAD_RACE_PRESETS.flagship.models
    : SQUAD_RACE_PRESETS.standard.models;
}

export function buildPresetSquadBlueprint(
  presetId: SquadBlueprintPresetId,
  tier: SquadBudgetTier = "economy",
  escalationPolicy: WorkflowEscalationPolicy = "hybrid",
  resolve: MessageResolver = m,
): SquadBlueprintDraft {
  const raceModels = raceModelsForTier(tier);

  if (presetId === "engineering") {
    const pmModel =
      tier === "flagship" ? MODEL_SPECS.geminiOrchestratorNeon : MODEL_SPECS.geminiNeonHigh;
    const uiModel = tier === "flagship" ? MODEL_SPECS.geminiNeonXHigh : MODEL_SPECS.geminiNeonHigh;
    const devModel = tier === "flagship" ? MODEL_SPECS.codexSolXHigh : MODEL_SPECS.codexSolHigh;
    const qaModel =
      tier === "flagship"
        ? MODEL_SPECS.codexSolMax
        : tier === "balanced"
          ? MODEL_SPECS.geminiNeonXHigh
          : MODEL_SPECS.geminiNeonHigh;

    return {
      presetId,
      departmentName: resolve(msg("Engineering")),
      icon: "code",
      color: "blue",
      budgetTier: tier,
      escalationPolicy,
      roles: [
        {
          id: "pm",
          alias: resolve(msg("PM")),
          title: resolve(msg("Engineering Project Manager")),
          charter: resolve(
            msg(
              "Auto-route work by scope: Fast Lane (<=3 files, no DB/auth/security/billing/core/packaging -> targeted verify and ship), Standard Lane (4-10 files, no red lines -> 1 lightweight QA round), Strict Lane (red lines -> full independent QA until Approved). Pause for owner sign-off before releasing or packaging.",
            ),
          ),
          accent: "amber",
          characterId: "boss-pelican",
          isLeader: true,
          model: pmModel,
        },
        {
          id: "ui",
          alias: resolve(msg("UI")),
          title: resolve(msg("UI & Interaction Designer")),
          charter: resolve(
            msg(
              "Own layout hierarchy, component contracts, theme parity, and headless browser UI tests; self-verify and ship Fast Lane UI tweaks cleanly.",
            ),
          ),
          accent: "violet",
          characterId: "design-cat",
          isLeader: false,
          model: uiModel,
        },
        {
          id: "dev",
          alias: resolve(msg("Dev")),
          title: resolve(msg("Fullstack Engineer")),
          charter: resolve(
            msg(
              "Implement core logic, state wiring, and 3 anti-regression fuses: green typecheck, build, and targeted tests on every lane; lock down any repeated bug with a regression test; run full regression checks at milestones or idle windows.",
            ),
          ),
          accent: "blue",
          characterId: "panda-arch",
          isLeader: false,
          model: devModel,
        },
        {
          id: "qa",
          alias: resolve(msg("QA")),
          title: resolve(msg("Independent QA Reviewer")),
          charter: resolve(
            msg(
              "Deliver 1 concise review round on Standard Lane without ping-pong; strictly guard DB, auth/security, billing, core engine, and packaging red lines on Strict Lane until **Approved** or **Not approved**.",
            ),
          ),
          accent: "emerald",
          characterId: "qa-owl",
          isLeader: false,
          model: qaModel,
        },
      ],
      nodes: [
        {
          id: "node-race",
          kind: "race",
          label: resolve(msg("Key architecture dual race")),
          roleIds: ["pm", "dev"],
          enabled: tier !== "economy",
          raceModels,
        },
        {
          id: "node-ui",
          kind: "handoff",
          label: resolve(msg("UI & interaction design")),
          roleIds: ["ui"],
          enabled: true,
        },
        {
          id: "node-dev",
          kind: "handoff",
          label: resolve(msg("Implementation & tests")),
          roleIds: ["dev"],
          enabled: true,
        },
        {
          id: "node-qa",
          kind: "review",
          label: resolve(msg("QA review loop (auto-fix on reject)")),
          roleIds: ["qa"],
          enabled: true,
          rejectTargetRoleId: "dev",
          maxRejectRounds: 3,
        },
        {
          id: "node-gate",
          kind: "human_gate",
          label: resolve(msg("Owner sign-off before release")),
          roleIds: ["pm"],
          enabled: true,
        },
      ],
    };
  }

  if (presetId === "operations") {
    const leadModel =
      tier === "flagship" ? MODEL_SPECS.geminiOrchestratorNeon : MODEL_SPECS.geminiNeonHigh;
    // Keep Opus 5.5 out of permanent long-running copy threads; use Sonnet 5.5 for daily drafts and Opus for short-context race/rescue.
    const copyModel = tier === "economy" ? MODEL_SPECS.geminiNeonHigh : MODEL_SPECS.claudeSonnet;
    const socialModel = MODEL_SPECS.geminiNeonHigh;
    const reviewModel =
      tier === "flagship"
        ? MODEL_SPECS.codexSolMax
        : tier === "balanced"
          ? MODEL_SPECS.codexSolXHigh
          : MODEL_SPECS.codexSolHigh;

    return {
      presetId,
      departmentName: resolve(msg("Operations")),
      icon: "megaphone",
      color: "rose",
      budgetTier: tier,
      escalationPolicy,
      roles: [
        {
          id: "ops-lead",
          alias: resolve(msg("OpsLead")),
          title: resolve(msg("Operations & Growth Lead")),
          charter: resolve(
            msg("Plan campaign cadence, growth targets, and cross-department handoffs."),
          ),
          accent: "orange",
          characterId: "boss-pelican",
          isLeader: true,
          model: leadModel,
        },
        {
          id: "copywriter",
          alias: resolve(msg("Copy")),
          title: resolve(msg("Core Copywriter")),
          charter: resolve(
            msg(
              "Craft flagship launch copy, positioning, and persuasive hooks without generic filler.",
            ),
          ),
          accent: "rose",
          characterId: "biz-fox",
          isLeader: false,
          model: copyModel,
        },
        {
          id: "social",
          alias: resolve(msg("Social")),
          title: resolve(msg("Community & Social Posts")),
          charter: resolve(
            msg(
              "Adapt core messaging into crisp social updates, announcements, and community posts.",
            ),
          ),
          accent: "cyan",
          characterId: "corgi-growth",
          isLeader: false,
          model: socialModel,
        },
        {
          id: "ops-qa",
          alias: resolve(msg("OpsQA")),
          title: resolve(msg("Compliance & Data Reviewer")),
          charter: resolve(
            msg(
              "Verify claims, metrics, and brand consistency; begin verdict with **Approved** or **Not approved**.",
            ),
          ),
          accent: "emerald",
          characterId: "qa-owl",
          isLeader: false,
          model: reviewModel,
        },
      ],
      nodes: [
        {
          id: "node-race",
          kind: "race",
          label: resolve(msg("Campaign angle dual race")),
          roleIds: ["ops-lead", "copywriter"],
          enabled: true,
          raceModels,
        },
        {
          id: "node-copy",
          kind: "handoff",
          label: resolve(msg("Core copy draft")),
          roleIds: ["copywriter"],
          enabled: true,
        },
        {
          id: "node-social",
          kind: "handoff",
          label: resolve(msg("Multi-channel social drafts")),
          roleIds: ["social"],
          enabled: true,
        },
        {
          id: "node-qa",
          kind: "review",
          label: resolve(msg("Operations review loop")),
          roleIds: ["ops-qa"],
          enabled: true,
          rejectTargetRoleId: "copywriter",
          maxRejectRounds: 3,
        },
        {
          id: "node-gate",
          kind: "human_gate",
          label: resolve(msg("Owner sign-off before publish")),
          roleIds: ["ops-lead"],
          enabled: true,
        },
      ],
    };
  }

  if (presetId === "content") {
    const editorModel =
      tier === "flagship" ? MODEL_SPECS.geminiOrchestratorNeon : MODEL_SPECS.geminiNeonHigh;
    const researchModel =
      tier === "flagship" ? MODEL_SPECS.geminiNeonXHigh : MODEL_SPECS.geminiNeonHigh;
    const writerModel = tier === "economy" ? MODEL_SPECS.geminiNeonHigh : MODEL_SPECS.claudeSonnet;
    const factModel =
      tier === "flagship"
        ? MODEL_SPECS.codexSolMax
        : tier === "balanced"
          ? MODEL_SPECS.codexSolXHigh
          : MODEL_SPECS.codexSolHigh;

    return {
      presetId,
      departmentName: resolve(msg("Content")),
      icon: "pen",
      color: "violet",
      budgetTier: tier,
      escalationPolicy,
      roles: [
        {
          id: "chief-editor",
          alias: resolve(msg("Editor")),
          title: resolve(msg("Chief Editor")),
          charter: resolve(
            msg("Guide angle selection, narrative pacing, and final editorial bar."),
          ),
          accent: "violet",
          characterId: "boss-pelican",
          isLeader: true,
          model: editorModel,
        },
        {
          id: "researcher",
          alias: resolve(msg("Research")),
          title: resolve(msg("Research & Sources")),
          charter: resolve(
            msg("Gather primary sources, benchmarks, and structured reference notes."),
          ),
          accent: "cyan",
          characterId: "intel-collie",
          isLeader: false,
          model: researchModel,
        },
        {
          id: "writer",
          alias: resolve(msg("Writer")),
          title: resolve(msg("Lead Writer")),
          charter: resolve(
            msg("Write clear, authentic long-form articles grounded in the research brief."),
          ),
          accent: "rose",
          characterId: "koala-docs",
          isLeader: false,
          model: writerModel,
        },
        {
          id: "fact-checker",
          alias: resolve(msg("FactCheck")),
          title: resolve(msg("Fact-Checker & Polish")),
          charter: resolve(
            msg(
              "Check data accuracy, citations, and logic; begin verdict with **Approved** or **Not approved**.",
            ),
          ),
          accent: "emerald",
          characterId: "qa-owl",
          isLeader: false,
          model: factModel,
        },
      ],
      nodes: [
        {
          id: "node-research",
          kind: "handoff",
          label: resolve(msg("Research & source pack")),
          roleIds: ["researcher"],
          enabled: true,
        },
        {
          id: "node-race",
          kind: "race",
          label: resolve(msg("Headline & outline dual race")),
          roleIds: ["chief-editor", "writer"],
          enabled: true,
          raceModels,
        },
        {
          id: "node-write",
          kind: "handoff",
          label: resolve(msg("Long-form draft")),
          roleIds: ["writer"],
          enabled: true,
        },
        {
          id: "node-check",
          kind: "review",
          label: resolve(msg("Fact-check loop")),
          roleIds: ["fact-checker"],
          enabled: true,
          rejectTargetRoleId: "writer",
          maxRejectRounds: 3,
        },
        {
          id: "node-gate",
          kind: "human_gate",
          label: resolve(msg("Owner sign-off before publish")),
          roleIds: ["chief-editor"],
          enabled: true,
        },
      ],
    };
  }

  const prodLeadModel =
    tier === "flagship" ? MODEL_SPECS.geminiOrchestratorNeon : MODEL_SPECS.geminiNeonHigh;
  const analystModel =
    tier === "economy"
      ? MODEL_SPECS.codexSolHigh
      : tier === "flagship"
        ? MODEL_SPECS.geminiNeonXHigh
        : MODEL_SPECS.geminiNeonHigh;
  const uxModel = tier === "flagship" ? MODEL_SPECS.geminiNeonXHigh : MODEL_SPECS.geminiNeonHigh;
  const reviewModel =
    tier === "flagship"
      ? MODEL_SPECS.codexSolMax
      : tier === "balanced"
        ? MODEL_SPECS.codexSolXHigh
        : MODEL_SPECS.codexSolHigh;

  return {
    presetId: "product",
    departmentName: resolve(msg("Product")),
    icon: "compass",
    color: "emerald",
    budgetTier: tier,
    escalationPolicy,
    roles: [
      {
        id: "prod-lead",
        alias: resolve(msg("ProductLead")),
        title: resolve(msg("Product Director")),
        charter: resolve(msg("Define user value, priorities, and acceptance criteria.")),
        accent: "emerald",
        characterId: "boss-pelican",
        isLeader: true,
        model: prodLeadModel,
      },
      {
        id: "analyst",
        alias: resolve(msg("Analyst")),
        title: resolve(msg("Market & Competitor Analyst")),
        charter: resolve(msg("Analyze competitors, pricing models, and user pain points.")),
        accent: "indigo",
        characterId: "alpaca-data",
        isLeader: false,
        model: analystModel,
      },
      {
        id: "ux",
        alias: resolve(msg("UX")),
        title: resolve(msg("Interaction & Prototype")),
        charter: resolve(msg("Design information architecture, flows, and clean edge states.")),
        accent: "violet",
        characterId: "redpanda-art",
        isLeader: false,
        model: uxModel,
      },
      {
        id: "prod-qa",
        alias: resolve(msg("UXReview")),
        title: resolve(msg("Experience Reviewer")),
        charter: resolve(
          msg(
            "Catch UX dead-ends and missing states; begin verdict with **Approved** or **Not approved**.",
          ),
        ),
        accent: "amber",
        characterId: "qa-owl",
        isLeader: false,
        model: reviewModel,
      },
    ],
    nodes: [
      {
        id: "node-race",
        kind: "race",
        label: resolve(msg("Product direction dual race")),
        roleIds: ["prod-lead", "ux"],
        enabled: true,
        raceModels,
      },
      {
        id: "node-analyst",
        kind: "handoff",
        label: resolve(msg("Competitor & requirement breakdown")),
        roleIds: ["analyst"],
        enabled: true,
      },
      {
        id: "node-ux",
        kind: "handoff",
        label: resolve(msg("Interaction flow & criteria")),
        roleIds: ["ux"],
        enabled: true,
      },
      {
        id: "node-review",
        kind: "review",
        label: resolve(msg("Experience review loop")),
        roleIds: ["prod-qa"],
        enabled: true,
        rejectTargetRoleId: "ux",
        maxRejectRounds: 3,
      },
      {
        id: "node-gate",
        kind: "human_gate",
        label: resolve(msg("Owner approval to kick off")),
        roleIds: ["prod-lead"],
        enabled: true,
      },
    ],
  };
}

export function suggestSquadBlueprintFromPrompt(
  prompt: string,
  tier: SquadBudgetTier = "economy",
  escalationPolicy: WorkflowEscalationPolicy = "hybrid",
  resolve: MessageResolver = m,
): SquadBlueprintDraft {
  const lower = prompt.trim().toLowerCase();
  if (/(运营|增长|投放|社群|活动|推广|获客|带货|电商|marketing|growth|ops)/i.test(lower)) {
    return buildPresetSquadBlueprint("operations", tier, escalationPolicy, resolve);
  }
  if (
    /(公众号|文案|文章|视频|脚本|内容|小红书|自媒体|调研|研报|content|article|blog)/i.test(lower)
  ) {
    return buildPresetSquadBlueprint("content", tier, escalationPolicy, resolve);
  }
  if (/(产品|需求|prd|竞品|原型|规划|roadmap|product)/i.test(lower)) {
    return buildPresetSquadBlueprint("product", tier, escalationPolicy, resolve);
  }
  return buildPresetSquadBlueprint("engineering", tier, escalationPolicy, resolve);
}

function normalizeSquadModelCostSlug(modelId: string): string {
  const trimmed = modelId.trim().toLowerCase();
  const slashIndex = trimmed.lastIndexOf("/");
  const base = slashIndex >= 0 ? trimmed.slice(slashIndex + 1) : trimmed;
  return codexModelFamily(base);
}

function isCodexBareOpenAiEquivalent(candidateId: string, requestedId: string): boolean {
  const candidate = candidateId.trim();
  const requested = requestedId.trim();
  if (candidate.includes("/") || requested.includes("/")) {
    return false;
  }
  const candidateFamily = codexModelFamily(candidate);
  const requestedFamily = codexModelFamily(requested);
  return (
    (candidateFamily !== candidate) !== (requestedFamily !== requested) &&
    candidateFamily === requestedFamily
  );
}

export function isScarceSquadModel(modelId: string): boolean {
  return /(?:^|[-_/.])opus(?:[-_.\d]|$)/i.test(modelId.trim());
}

export function isHighCostSquadModel(modelId: string): boolean {
  return /^gpt-6\.3-astra(?:[-_.]|$)/.test(normalizeSquadModelCostSlug(modelId));
}

export function pickPreferredAbundantModel<
  T extends { readonly id: string; readonly driverKind?: string },
>(
  models: readonly T[],
  options?: { readonly driverKind?: string; readonly allowHighCost?: boolean },
): T | undefined {
  const economical = models.filter(
    (model) => !isScarceSquadModel(model.id) && !isHighCostSquadModel(model.id),
  );
  if (economical.length > 0) {
    const preferredSol = economical.find(
      (model) =>
        normalizeSquadModelCostSlug(model.id) === "gpt-6.2-sol" &&
        (model.driverKind ?? options?.driverKind ?? "codex") === "codex",
    );
    return preferredSol ?? economical[0];
  }
  if (options?.allowHighCost === true) {
    return models.find((model) => !isScarceSquadModel(model.id));
  }
  return undefined;
}

export interface ResolveRoleModelOptions {
  readonly allowScarceFallback?: boolean;
}

export function resolveRoleModelAvailability(
  spec: SquadModelSpec,
  providers: readonly AvailableProviderModelEntry[],
  options?: ResolveRoleModelOptions,
): ResolvedModelAvailability {
  const enabledProviders = providers.filter((provider) => provider.enabled);
  const sameDriverProviders = enabledProviders.filter(
    (provider) => provider.driverKind === spec.driverKind,
  );
  const otherDriverProviders = enabledProviders.filter(
    (provider) => provider.driverKind !== spec.driverKind,
  );

  // Same-driver identity match: exact raw slug first, then Codex bare <-> openai.<slug>
  // equivalence only (never stripping arbitrary route namespaces such as `team-a/`).
  for (const provider of sameDriverProviders) {
    const exact = provider.models.find((model) => model.id === spec.model);
    if (exact) {
      return {
        status: "available",
        matchedInstanceId: provider.providerInstanceId,
        matchedModelId: exact.id,
        fallbackInstanceId: null,
        fallbackModelId: null,
        fallbackDisplayName: null,
      };
    }
  }
  if (spec.driverKind === "codex" && !spec.model.includes("/")) {
    for (const provider of sameDriverProviders) {
      const codexAlias = provider.models.find((model) =>
        isCodexBareOpenAiEquivalent(model.id, spec.model),
      );
      if (codexAlias) {
        return {
          status: "available",
          matchedInstanceId: provider.providerInstanceId,
          matchedModelId: codexAlias.id,
          fallbackInstanceId: null,
          fallbackModelId: null,
          fallbackDisplayName: null,
        };
      }
    }
  }

  // Cross-driver identity match: exact raw slug only (e.g. claude-opus-5-5 hosted on Antigravity).
  for (const provider of otherDriverProviders) {
    const exact = provider.models.find((model) => model.id === spec.model);
    if (exact) {
      return {
        status: "available",
        matchedInstanceId: provider.providerInstanceId,
        matchedModelId: exact.id,
        fallbackInstanceId: null,
        fallbackModelId: null,
        fallbackDisplayName: null,
      };
    }
  }

  // Prefer economical abundant models (Codex prefers gpt-6.2-sol) across same-driver then
  // cross-driver providers; fall back to high-cost non-scarce models only when no economical
  // model exists anywhere, and never silently substitute scarce Opus unless explicitly allowed.
  const orderedProviders = [...sameDriverProviders, ...otherDriverProviders];
  for (const provider of orderedProviders) {
    const economical = pickPreferredAbundantModel(provider.models, {
      driverKind: provider.driverKind,
      allowHighCost: false,
    });
    if (economical) {
      return {
        status: "fallback",
        matchedInstanceId: null,
        matchedModelId: null,
        fallbackInstanceId: provider.providerInstanceId,
        fallbackModelId: economical.id,
        fallbackDisplayName: economical.label,
      };
    }
  }

  for (const provider of orderedProviders) {
    const nonScarce = pickPreferredAbundantModel(provider.models, {
      driverKind: provider.driverKind,
      allowHighCost: true,
    });
    if (nonScarce) {
      return {
        status: "fallback",
        matchedInstanceId: null,
        matchedModelId: null,
        fallbackInstanceId: provider.providerInstanceId,
        fallbackModelId: nonScarce.id,
        fallbackDisplayName: nonScarce.label,
      };
    }
  }

  if (options?.allowScarceFallback === true) {
    for (const provider of orderedProviders) {
      const first = provider.models[0];
      if (first) {
        return {
          status: "fallback",
          matchedInstanceId: null,
          matchedModelId: null,
          fallbackInstanceId: provider.providerInstanceId,
          fallbackModelId: first.id,
          fallbackDisplayName: first.label,
        };
      }
    }
  }

  return {
    status: "unavailable",
    matchedInstanceId: null,
    matchedModelId: null,
    fallbackInstanceId: null,
    fallbackModelId: null,
    fallbackDisplayName: null,
  };
}
