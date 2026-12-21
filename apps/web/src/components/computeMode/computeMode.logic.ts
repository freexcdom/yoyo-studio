import type { Element, Nodes, Root } from "hast";
import {
  COMPUTE_MODE_TOKEN_MAX_LENGTH,
  type ComputeMode,
  type ComputeModeModelSlot,
  type ComputeModeProfile,
  type ComputeModeProfiles,
  type ResolvedComputeModeProfile,
  type ServerProvider,
  type ServerProviderModel,
} from "@t3tools/contracts";

import { markdownTree } from "~/markdown/wordsHast";

export const COMPUTE_MODE_ORDER: readonly ComputeMode[] = ["mixed", "google_only", "codex_only"];

export const COMPUTE_MODE_FOLLOW_PRIMARY_VALUE = "__follow_primary__";
export const COMPUTE_MODE_DEFAULT_EFFORT_VALUE = "__default_effort__";

const COMPUTE_MODE_DISALLOWED_TOKEN_CHARS = /[\p{Cc}\p{Zl}\p{Zp}]/u;

const REASONING_OPTION_IDS = new Set([
  "reasoningEffort",
  "effort",
  "thought_level",
  "thinking_level",
]);

export interface ComputeModeEffortChoice {
  readonly id: string;
  readonly label?: string | undefined;
}

export interface SelectableComputeModeModel {
  readonly value: string;
  readonly providerInstanceId: string;
  readonly providerLabel: string;
  readonly driverKind: string;
  readonly model: string;
  readonly modelLabel: string;
  readonly effortOptions: readonly ComputeModeEffortChoice[];
  readonly hasDeclaredEffortOptions: boolean;
  readonly defaultEffort: string | undefined;
}

const FALLBACK_EFFORT_CHOICES: readonly ComputeModeEffortChoice[] = [
  { id: "low" },
  { id: "medium" },
  { id: "high" },
  { id: "xhigh" },
  { id: "max" },
];

export function isComputeMode(value: unknown): value is ComputeMode {
  return value === "mixed" || value === "google_only" || value === "codex_only";
}

function findReasoningDescriptor(model: ServerProviderModel) {
  const descriptors = model.capabilities?.optionDescriptors;
  if (!descriptors || descriptors.length === 0) return undefined;
  const descriptor = descriptors.find(
    (entry) =>
      entry.type === "select" && (entry.role === "reasoning" || REASONING_OPTION_IDS.has(entry.id)),
  );
  return descriptor?.type === "select" ? descriptor : undefined;
}

export function encodeComputeModeModelValue(
  slot: Pick<ComputeModeModelSlot, "providerInstanceId" | "model">,
): string {
  return `${slot.providerInstanceId ?? ""}::${slot.model}`;
}

export function decodeComputeModeModelValue(
  value: string,
): { readonly providerInstanceId?: string; readonly model: string } | null {
  const separator = value.indexOf("::");
  if (separator === -1) return null;
  const rawProvider = value.slice(0, separator).trim();
  const model = value.slice(separator + 2).trim();
  if (model.length === 0) return null;
  return {
    ...(rawProvider.length > 0 ? { providerInstanceId: rawProvider } : {}),
    model,
  };
}

function isValidComputeModeToken(value: string | undefined): value is string {
  if (value === undefined) return false;
  const trimmed = value.trim();
  return (
    trimmed.length > 0 &&
    trimmed.length <= COMPUTE_MODE_TOKEN_MAX_LENGTH &&
    !COMPUTE_MODE_DISALLOWED_TOKEN_CHARS.test(trimmed)
  );
}

export function listSelectableComputeModeModels(
  providers: readonly ServerProvider[],
): readonly SelectableComputeModeModel[] {
  const out: SelectableComputeModeModel[] = [];
  const seenValues = new Set<string>();
  for (const provider of providers) {
    if (!provider.enabled || provider.availability === "unavailable") continue;
    if (!isValidComputeModeToken(provider.instanceId)) continue;
    const providerInstanceId = provider.instanceId.trim();
    const providerLabel = provider.displayName?.trim() || provider.driver;
    for (const model of provider.models ?? []) {
      if (!isValidComputeModeToken(model.slug)) continue;
      const modelSlug = model.slug.trim();
      const value = encodeComputeModeModelValue({
        providerInstanceId,
        model: modelSlug,
      });
      if (seenValues.has(value)) continue;
      seenValues.add(value);
      const descriptor = findReasoningDescriptor(model);
      const validDescriptorOptions = (descriptor?.options ?? [])
        .filter((option) => isValidComputeModeToken(option.id))
        .map((option) => ({ id: option.id.trim(), label: option.label }));
      const hasDeclaredEffortOptions = validDescriptorOptions.length > 0;
      const effortOptions: readonly ComputeModeEffortChoice[] = hasDeclaredEffortOptions
        ? validDescriptorOptions
        : FALLBACK_EFFORT_CHOICES;
      const descriptorDefaultId = descriptor?.options.find((option) => option.isDefault)?.id;
      const validDefaultId = isValidComputeModeToken(descriptorDefaultId)
        ? descriptorDefaultId.trim()
        : undefined;
      const validCurrentId = isValidComputeModeToken(descriptor?.currentValue)
        ? descriptor.currentValue.trim()
        : undefined;
      const defaultEffort =
        validDefaultId ??
        validCurrentId ??
        (effortOptions.some((option) => option.id === "high") ? "high" : effortOptions[0]?.id);
      out.push({
        value,
        providerInstanceId,
        providerLabel,
        driverKind: provider.driver,
        model: modelSlug,
        modelLabel: model.name?.trim() || modelSlug,
        effortOptions,
        hasDeclaredEffortOptions,
        defaultEffort,
      });
    }
  }
  return out;
}

/**
 * Intersects selectable models and reasoning effort options across all target environments so
 * multi-environment global settings only offer `(providerInstanceId, model)` pairs and effort
 * levels supported by every connected environment.
 */
export function listSharedSelectableComputeModeModels(
  providerLists: readonly (readonly ServerProvider[])[],
): readonly SelectableComputeModeModel[] {
  if (providerLists.length === 0) return [];
  const catalogs = providerLists.map((providers) => listSelectableComputeModeModels(providers));
  const [first, ...rest] = catalogs;
  if (!first) return [];
  if (rest.length === 0) return first;
  const restMaps = rest.map(
    (catalog) => new Map(catalog.map((option) => [option.value, option] as const)),
  );
  const shared: SelectableComputeModeModel[] = [];
  for (const option of first) {
    const peerOptions: SelectableComputeModeModel[] = [];
    let allHaveModel = true;
    for (const peerMap of restMaps) {
      const peer = peerMap.get(option.value);
      if (!peer) {
        allHaveModel = false;
        break;
      }
      peerOptions.push(peer);
    }
    if (!allHaveModel) continue;
    // Only intersect effort levels explicitly declared by every target environment; an environment
    // with no reasoning descriptor must not synthesize fallback levels and receive an explicit effort.
    const allDeclareEffort =
      option.hasDeclaredEffortOptions && peerOptions.every((peer) => peer.hasDeclaredEffortOptions);
    const sharedEffortOptions = allDeclareEffort
      ? option.effortOptions.filter((choice) =>
          peerOptions.every((peer) =>
            peer.effortOptions.some((peerChoice) => peerChoice.id === choice.id),
          ),
        )
      : [];
    const defaultEffort =
      sharedEffortOptions.length === 0
        ? undefined
        : option.defaultEffort !== undefined &&
            sharedEffortOptions.some((choice) => choice.id === option.defaultEffort)
          ? option.defaultEffort
          : sharedEffortOptions.some((choice) => choice.id === "high")
            ? "high"
            : sharedEffortOptions[0]?.id;
    shared.push({
      ...option,
      effortOptions: sharedEffortOptions,
      hasDeclaredEffortOptions: sharedEffortOptions.length > 0,
      defaultEffort,
    });
  }
  return shared;
}

export function findComputeModeModelOption(
  options: readonly SelectableComputeModeModel[],
  slot: ComputeModeModelSlot,
): SelectableComputeModeModel | undefined {
  const providerInstanceId = slot.providerInstanceId?.trim();
  if (providerInstanceId) {
    return options.find(
      (option) => option.providerInstanceId === providerInstanceId && option.model === slot.model,
    );
  }
  return options.find((option) => option.model === slot.model);
}

export function ensureModelChoicesForSlot(
  options: readonly SelectableComputeModeModel[],
  slot: ComputeModeModelSlot,
): readonly SelectableComputeModeModel[] {
  if (findComputeModeModelOption(options, slot) !== undefined) {
    return options;
  }
  const providerInstanceId = slot.providerInstanceId ?? "";
  return [
    ...options,
    {
      value: encodeComputeModeModelValue(slot),
      providerInstanceId,
      providerLabel: providerInstanceId,
      driverKind: providerInstanceId,
      model: slot.model,
      modelLabel: slot.model,
      effortOptions: FALLBACK_EFFORT_CHOICES,
      hasDeclaredEffortOptions: false,
      defaultEffort: slot.effort ?? "high",
    },
  ];
}

export function ensureEffortChoicesForSlot(
  option: SelectableComputeModeModel | undefined,
  currentEffort: string | undefined,
): readonly ComputeModeEffortChoice[] {
  const base = option?.effortOptions ?? FALLBACK_EFFORT_CHOICES;
  if (!currentEffort || base.some((choice) => choice.id === currentEffort)) {
    return base;
  }
  return [...base, { id: currentEffort, label: currentEffort }];
}

export function resolveEffortForModelChange(
  option: SelectableComputeModeModel | undefined,
  previousEffort: string | undefined,
): string | undefined {
  const choices = option?.effortOptions ?? FALLBACK_EFFORT_CHOICES;
  if (choices.length === 0) return undefined;
  if (previousEffort && choices.some((choice) => choice.id === previousEffort)) {
    return previousEffort;
  }
  const fallbackLadder: readonly string[] =
    previousEffort === "ultra"
      ? ["max", "xhigh", "high", "medium", "low"]
      : previousEffort === "max"
        ? ["xhigh", "high", "medium", "low"]
        : previousEffort === "xhigh"
          ? ["high", "max", "medium", "low"]
          : previousEffort === "low"
            ? ["low", "medium", "high"]
            : ["high", "xhigh", "medium", "max", "low"];
  for (const candidate of fallbackLadder) {
    if (choices.some((choice) => choice.id === candidate)) {
      return candidate;
    }
  }
  return option?.defaultEffort ?? choices[0]?.id;
}

export function areSameComputeModeTarget(
  left: ComputeModeModelSlot,
  right: ComputeModeModelSlot,
): boolean {
  return (
    left.model === right.model &&
    (left.providerInstanceId ?? "") === (right.providerInstanceId ?? "")
  );
}

function normalizeSlotForCompare(slot: ComputeModeModelSlot | null | undefined) {
  if (!slot) return null;
  const providerInstanceId = slot.providerInstanceId?.trim() || undefined;
  const model = slot.model.trim();
  const effort = slot.effort?.trim() || undefined;
  return { providerInstanceId, model, effort };
}

export function areComputeModeSlotsEqual(
  left: ComputeModeModelSlot | null | undefined,
  right: ComputeModeModelSlot | null | undefined,
): boolean {
  const na = normalizeSlotForCompare(left);
  const nb = normalizeSlotForCompare(right);
  if (na === null && nb === null) return true;
  if (na === null || nb === null) return false;
  return (
    na.providerInstanceId === nb.providerInstanceId &&
    na.model === nb.model &&
    na.effort === nb.effort
  );
}

export function areResolvedComputeModeProfilesEqual(
  left: ResolvedComputeModeProfile,
  right: ResolvedComputeModeProfile,
): boolean {
  return (
    areComputeModeSlotsEqual(left.primary, right.primary) &&
    areComputeModeSlotsEqual(left.engineering, right.engineering) &&
    areComputeModeSlotsEqual(left.review, right.review)
  );
}

export function mergePendingComputeModeProfile(
  persisted: ComputeModeProfiles | undefined,
  pending: { readonly mode: ComputeMode; readonly profile: ComputeModeProfile | null } | null,
): ComputeModeProfiles {
  if (!pending) return persisted ?? {};
  const next: {
    mixed?: NonNullable<ComputeModeProfiles["mixed"]>;
    google_only?: NonNullable<ComputeModeProfiles["google_only"]>;
    codex_only?: NonNullable<ComputeModeProfiles["codex_only"]>;
  } = { ...persisted };
  if (pending.profile === null) {
    delete next[pending.mode];
  } else if (pending.mode === "mixed") {
    next.mixed = {
      ...persisted?.mixed,
      ...pending.profile,
    };
  } else {
    const existing = persisted?.[pending.mode];
    const primary = "primary" in pending.profile ? pending.profile.primary : existing?.primary;
    const review = "review" in pending.profile ? pending.profile.review : existing?.review;
    next[pending.mode] = {
      ...(primary !== undefined ? { primary } : {}),
      ...(review !== undefined ? { review } : {}),
    };
  }
  return next;
}

export interface ProjectAgentsSummary {
  readonly exists: boolean;
  readonly hasThreeLaneRules: boolean;
  readonly forbidsSameModelSubcontracting: boolean;
  readonly hasComputeModeRule: boolean;
  readonly summaryLine: string | null;
}

export interface ProjectStatusSummary {
  readonly exists: boolean;
  readonly updatedAt: string | null;
  readonly head: string | null;
  readonly branch: string | null;
  readonly latestHighlight: string | null;
}

const BLOCK_TAGS = new Set([
  "blockquote",
  "div",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "li",
  "ol",
  "p",
  "section",
  "table",
  "tbody",
  "td",
  "th",
  "thead",
  "tr",
  "ul",
]);

function truncateSnippet(raw: string, maxChars = 96): string {
  const cleaned = raw.replaceAll(/\s+/g, " ").trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, maxChars - 1)}…`;
}

function collectText(
  node: Nodes,
  options: { readonly skipPre?: boolean; readonly skipNestedLists?: boolean },
): string {
  if (node.type === "text") {
    return node.value;
  }
  if (node.type !== "element" && node.type !== "root") {
    return "";
  }
  if (node.type === "element") {
    if (options.skipPre && node.tagName === "pre") return "";
    if (options.skipNestedLists && (node.tagName === "ul" || node.tagName === "ol")) return "";
    if (node.tagName === "br") return "\n";
  }
  let out = "";
  for (const child of node.children) {
    const piece = collectText(child, options);
    if (piece.length === 0) continue;
    if (
      child.type === "element" &&
      BLOCK_TAGS.has(child.tagName) &&
      out.length > 0 &&
      !out.endsWith("\n")
    ) {
      out += "\n";
    }
    out += piece;
    if (child.type === "element" && BLOCK_TAGS.has(child.tagName) && !out.endsWith("\n")) {
      out += "\n";
    }
  }
  return out;
}

function extractListItemSnippet(li: Element): string {
  const raw = collectText(li, { skipPre: true, skipNestedLists: true });
  return raw.replaceAll(/\s+/g, " ").trim();
}

function walkElements(node: Root | Element, visit: (element: Element) => void): void {
  for (const child of node.children) {
    if (child.type !== "element") continue;
    visit(child);
    walkElements(child, visit);
  }
}

export function parseProjectAgentsSummary(
  contents: string | null | undefined,
  exists: boolean,
): ProjectAgentsSummary {
  if (!exists) {
    return {
      exists: false,
      hasThreeLaneRules: false,
      forbidsSameModelSubcontracting: false,
      hasComputeModeRule: false,
      summaryLine: null,
    };
  }
  if (typeof contents !== "string" || contents.trim().length === 0) {
    return {
      exists: true,
      hasThreeLaneRules: false,
      forbidsSameModelSubcontracting: false,
      hasComputeModeRule: false,
      summaryLine: null,
    };
  }

  const tree = markdownTree(contents, { skipHtml: true });
  const proseText = collectText(tree, { skipPre: true });
  const hasThreeLaneRules =
    /快慢三车道|三车道分流|Fast Lane[\s\S]*Standard Lane[\s\S]*Strict Review Lane/i.test(proseText);
  const forbidsSameModelSubcontracting = /禁止同模型瞎?转包|单主控|严禁开同模型子代理/i.test(
    proseText,
  );
  const hasComputeModeRule = /全局算力总开关|当前算力模式|computeMode/i.test(proseText);

  let matchingH2: string | null = null;
  let firstH1: string | null = null;
  walkElements(tree, (element) => {
    if (element.tagName === "h2" && matchingH2 === null) {
      const text = collectText(element, { skipPre: true }).replaceAll(/\s+/g, " ").trim();
      if (/三车道|算力|Workflow|Routing/i.test(text)) {
        matchingH2 = text;
      }
    } else if (element.tagName === "h1" && firstH1 === null) {
      const text = collectText(element, { skipPre: true }).replaceAll(/\s+/g, " ").trim();
      if (text.length > 0) {
        firstH1 = text;
      }
    }
  });
  const rawSummary = matchingH2 ?? firstH1;

  return {
    exists: true,
    hasThreeLaneRules,
    forbidsSameModelSubcontracting,
    hasComputeModeRule,
    summaryLine: rawSummary ? truncateSnippet(rawSummary, 72) : null,
  };
}

function firstHighlightInList(list: Element): string | null {
  for (const child of list.children) {
    if (child.type !== "element" || child.tagName !== "li") continue;
    const snippet = extractListItemSnippet(child);
    if (snippet.length > 0) {
      return snippet;
    }
  }
  return null;
}

export function parseProjectStatusSummary(
  contents: string | null | undefined,
  exists: boolean,
): ProjectStatusSummary {
  if (!exists) {
    return {
      exists: false,
      updatedAt: null,
      head: null,
      branch: null,
      latestHighlight: null,
    };
  }
  if (typeof contents !== "string" || contents.trim().length === 0) {
    return {
      exists: true,
      updatedAt: null,
      head: null,
      branch: null,
      latestHighlight: null,
    };
  }

  const tree = markdownTree(contents, { skipHtml: true });
  const proseText = collectText(tree, { skipPre: true });
  const updatedMatch =
    proseText.match(/更新时间[：:]\s*([^\r\n｜|]+)/i) ??
    proseText.match(/(?:Last\s+)?Updated[：:]\s*([^\r\n｜|]+)/i);
  const headMatch =
    proseText.match(/当前\s*HEAD[：:]\s*([0-9a-f]{7,40})\b/i) ??
    proseText.match(/\bHEAD[：:]\s*([0-9a-f]{7,40})\b/i);
  const branchMatch =
    proseText.match(/主开发分支[：:]\s*([^\s（()）]+)/i) ??
    proseText.match(/\bBranch[：:]\s*([^\s（()）]+)/i);

  let inRecentSection = false;
  let sectionHighlight: string | null = null;
  let fallbackHighlight: string | null = null;
  for (const child of tree.children) {
    if (child.type !== "element") continue;
    if (child.tagName === "h2") {
      const headingText = collectText(child, { skipPre: true }).replaceAll(/\s+/g, " ").trim();
      inRecentSection = /近期|核心功能|Recent|Completed|Highlights/i.test(headingText);
      continue;
    }
    if (child.tagName === "h1") {
      inRecentSection = false;
      continue;
    }
    if (child.tagName === "ul" || child.tagName === "ol") {
      const candidate = firstHighlightInList(child);
      if (candidate !== null) {
        if (inRecentSection && sectionHighlight === null) {
          sectionHighlight = candidate;
        }
        if (fallbackHighlight === null) {
          fallbackHighlight = candidate;
        }
      }
    }
  }

  const rawHighlight = sectionHighlight ?? fallbackHighlight;
  return {
    exists: true,
    updatedAt: updatedMatch?.[1] ? truncateSnippet(updatedMatch[1], 40) : null,
    head: headMatch?.[1] ?? null,
    branch: branchMatch?.[1] ?? null,
    latestHighlight: rawHighlight ? truncateSnippet(rawHighlight, 92) : null,
  };
}
