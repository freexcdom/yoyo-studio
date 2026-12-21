import type { Element, Nodes, Root } from "hast";
import type { ComputeMode } from "@t3tools/contracts";

import { markdownTree } from "~/markdown/wordsHast";

export const COMPUTE_MODE_ORDER: readonly ComputeMode[] = ["mixed", "google_only", "codex_only"];

export function isComputeMode(value: unknown): value is ComputeMode {
  return value === "mixed" || value === "google_only" || value === "codex_only";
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
