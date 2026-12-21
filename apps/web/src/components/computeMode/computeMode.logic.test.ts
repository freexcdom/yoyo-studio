import {
  ProviderDriverKind,
  ProviderInstanceId,
  resolveComputeModeProfile,
  type ServerProvider,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  areResolvedComputeModeProfilesEqual,
  COMPUTE_MODE_ORDER,
  decodeComputeModeModelValue,
  encodeComputeModeModelValue,
  ensureEffortChoicesForSlot,
  ensureModelChoicesForSlot,
  findComputeModeModelOption,
  isComputeMode,
  listSelectableComputeModeModels,
  listSharedSelectableComputeModeModels,
  mergePendingComputeModeProfile,
  parseProjectAgentsSummary,
  parseProjectStatusSummary,
  resolveEffortForModelChange,
} from "./computeMode.logic";

describe("computeMode.logic", () => {
  it("validates the three supported global compute modes in order", () => {
    expect(COMPUTE_MODE_ORDER).toEqual(["mixed", "google_only", "codex_only"]);
    expect(isComputeMode("mixed")).toBe(true);
    expect(isComputeMode("google_only")).toBe(true);
    expect(isComputeMode("codex_only")).toBe(true);
    expect(isComputeMode("claude_only")).toBe(false);
    expect(isComputeMode(null)).toBe(false);
    expect(isComputeMode(undefined)).toBe(false);
  });

  it("parses AGENTS.md three-lane, single-driver, and compute-mode markers", () => {
    expect(parseProjectAgentsSummary(undefined, false)).toEqual({
      exists: false,
      hasThreeLaneRules: false,
      forbidsSameModelSubcontracting: false,
      hasComputeModeRule: false,
      summaryLine: null,
    });

    expect(parseProjectAgentsSummary("   \n", true)).toEqual({
      exists: true,
      hasThreeLaneRules: false,
      forbidsSameModelSubcontracting: false,
      hasComputeModeRule: false,
      summaryLine: null,
    });

    const configured = parseProjectAgentsSummary(
      `# Yoyo Studio
<!-- YOYO_THREE_LANE_START -->
## 🚦 全局算力总开关与三车道分流
- 单主控直接做完，禁止同模型瞎转包。
- 读取 当前算力模式.md。
<!-- YOYO_THREE_LANE_END -->`,
      true,
    );
    expect(configured).toEqual({
      exists: true,
      hasThreeLaneRules: true,
      forbidsSameModelSubcontracting: true,
      hasComputeModeRule: true,
      summaryLine: "🚦 全局算力总开关与三车道分流",
    });

    const plain = parseProjectAgentsSummary(
      "# Custom Repo\n\nFollow standard coding style.\n",
      true,
    );
    expect(plain).toEqual({
      exists: true,
      hasThreeLaneRules: false,
      forbidsSameModelSubcontracting: false,
      hasComputeModeRule: false,
      summaryLine: "Custom Repo",
    });

    const commentedOut = parseProjectAgentsSummary(
      "# Custom Repo\n<!-- YOYO_THREE_LANE; currently disabled -->\n",
      true,
    );
    expect(commentedOut).toEqual({
      exists: true,
      hasThreeLaneRules: false,
      forbidsSameModelSubcontracting: false,
      hasComputeModeRule: false,
      summaryLine: "Custom Repo",
    });

    const unclosedComment = parseProjectAgentsSummary(
      "# Custom Repo\n<!--\nFast Lane / Standard Lane / Strict Review Lane\n单主控\n",
      true,
    );
    expect(unclosedComment).toEqual({
      exists: true,
      hasThreeLaneRules: false,
      forbidsSameModelSubcontracting: false,
      hasComputeModeRule: false,
      summaryLine: "Custom Repo",
    });

    const inlineCodeLiteralComment = parseProjectAgentsSummary(
      `# Custom Repo
Use \`<!--\` as a literal marker and \`\` \`<!--\` \`\` in docs, or \\<!-- escaped.

\`\`\`html
<!-- unclosed inside fenced code block
\`\`\`

    <!-- unclosed inside indented code block

## 🚦 全局算力总开关与三车道分流
- 单主控直接做完，禁止同模型瞎转包。
- 读取 当前算力模式.md。
`,
      true,
    );
    expect(inlineCodeLiteralComment).toEqual({
      exists: true,
      hasThreeLaneRules: true,
      forbidsSameModelSubcontracting: true,
      hasComputeModeRule: true,
      summaryLine: "🚦 全局算力总开关与三车道分流",
    });
  });

  it("parses PROJECT_STATUS.md timestamp, branch, HEAD, and latest highlight", () => {
    expect(parseProjectStatusSummary(undefined, false)).toEqual({
      exists: false,
      updatedAt: null,
      head: null,
      branch: null,
      latestHighlight: null,
    });

    expect(parseProjectStatusSummary("", true)).toEqual({
      exists: true,
      updatedAt: null,
      head: null,
      branch: null,
      latestHighlight: null,
    });

    const zhStatus = parseProjectStatusSummary(
      `# 项目状态（Yoyo Studio）

更新时间：2026-12-21 01:30 ｜ 维护：项目经理

- **主开发分支**：\`feat/group-chat\`
- **当前 HEAD**：\`70ea896c0d\`

## 近期核心功能完成
- **独立群聊软件模式**（\`c6f27f800c\`）：[详情](https://example.com) 支持置顶与双窗同步。
- **双语 README**（\`70ea896c0d\`）：完成开源前体检。
`,
      true,
    );
    expect(zhStatus).toEqual({
      exists: true,
      updatedAt: "2026-12-21 01:30",
      head: "70ea896c0d",
      branch: "feat/group-chat",
      latestHighlight: "独立群聊软件模式（c6f27f800c）：详情 支持置顶与双窗同步。",
    });

    const enStatus = parseProjectStatusSummary(
      `# Status
Last Updated: 2026-12-21
Branch: main
HEAD: abcdef1234

## Recent Highlights
- Shipped global compute mode switcher.
`,
      true,
    );
    expect(enStatus).toEqual({
      exists: true,
      updatedAt: "2026-12-21",
      head: "abcdef1234",
      branch: "main",
      latestHighlight: "Shipped global compute mode switcher.",
    });

    const starBulletStatus = parseProjectStatusSummary(
      `# Status
Updated: 2026-12-21

## Recent changes
* Supports asterisk list bullets cleanly.
`,
      true,
    );
    expect(starBulletStatus.latestHighlight).toBe("Supports asterisk list bullets cleanly.");

    const commentedBulletStatus = parseProjectStatusSummary(
      `# Status
Updated: 2026-12-21

## Recent changes
<!--
- Draft only
-->
1. Published update
`,
      true,
    );
    expect(commentedBulletStatus.latestHighlight).toBe("Published update");

    const inlineCodeMarkerStatus = parseProjectStatusSummary(
      `# Status
Use \`<!--\` as a literal marker when editing docs.
Updated: 2026-12-21
HEAD: \`deadbee\`

\`\`\`html
<!-- inside fence
\`\`\`

## Recent Highlights
- Visible highlight after inline code marker.
`,
      true,
    );
    expect(inlineCodeMarkerStatus).toEqual({
      exists: true,
      updatedAt: "2026-12-21",
      head: "deadbee",
      branch: null,
      latestHighlight: "Visible highlight after inline code marker.",
    });

    const listNestedFenceStatus = parseProjectStatusSummary(
      `# Status
- ~~~html
  <!-- example
  ~~~

Updated: 2026-12-21
Branch: feat/group-chat
HEAD: 70ea896c0d

## Recent Highlights
- Real update after list-nested fence.
`,
      true,
    );
    expect(listNestedFenceStatus).toEqual({
      exists: true,
      updatedAt: "2026-12-21",
      head: "70ea896c0d",
      branch: "feat/group-chat",
      latestHighlight: "Real update after list-nested fence.",
    });

    const listNestedFenceNoHeading = parseProjectStatusSummary(
      `- ~~~html
  <!-- example
  ~~~
- First prose bullet after code-only list item.
`,
      true,
    );
    expect(listNestedFenceNoHeading.latestHighlight).toBe(
      "First prose bullet after code-only list item.",
    );
  });

  it("discovers selectable provider models with real reasoning descriptors, preserves offline slugs, and adapts effort on model switches", () => {
    const providers = [
      {
        instanceId: ProviderInstanceId.make("antigravity"),
        driver: ProviderDriverKind.make("antigravity"),
        displayName: "Antigravity",
        enabled: true,
        availability: "ready",
        models: [
          {
            slug: "gemini-4-neon",
            name: "Gemini 4 Neon",
            capabilities: {
              optionDescriptors: [
                {
                  id: "thought_level",
                  label: "Thought level",
                  type: "select",
                  role: "reasoning",
                  options: [
                    { id: "low", label: "Low" },
                    { id: "medium", label: "Medium" },
                    { id: "high", label: "High", isDefault: true },
                    { id: "xhigh", label: "Extra High" },
                  ],
                },
              ],
            },
          },
        ],
      },
      {
        instanceId: ProviderInstanceId.make("codex"),
        driver: ProviderDriverKind.make("codex"),
        displayName: "Codex",
        enabled: true,
        availability: "ready",
        models: [
          {
            slug: "gpt-6.2-sol",
            name: "GPT-6.2-Sol",
            capabilities: {
              optionDescriptors: [
                {
                  id: "reasoningEffort",
                  label: "Reasoning",
                  type: "select",
                  role: "reasoning",
                  options: [
                    { id: "low", label: "Low" },
                    { id: "medium", label: "Medium" },
                    { id: "high", label: "High", isDefault: true },
                    { id: "max", label: "Max" },
                  ],
                },
              ],
            },
          },
        ],
      },
      {
        instanceId: ProviderInstanceId.make("disabled-provider"),
        driver: ProviderDriverKind.make("codex"),
        displayName: "Disabled",
        enabled: false,
        availability: "ready",
        models: [{ slug: "hidden-model", name: "Hidden" }],
      },
      {
        instanceId: "p".repeat(161) as ProviderInstanceId,
        driver: ProviderDriverKind.make("codex"),
        displayName: "Oversized Provider",
        enabled: true,
        availability: "ready",
        models: [{ slug: "valid-model", name: "Valid" }],
      },
      {
        instanceId: ProviderInstanceId.make("edge-provider"),
        driver: ProviderDriverKind.make("codex"),
        displayName: "Edge Provider",
        enabled: true,
        availability: "ready",
        models: [
          { slug: "m".repeat(161), name: "Too Long Model" },
          { slug: "bad\nmodel", name: "Newline Model" },
          {
            slug: "m".repeat(160),
            name: "Max Length Model",
            capabilities: {
              optionDescriptors: [
                {
                  id: "reasoningEffort",
                  label: "Reasoning",
                  type: "select",
                  role: "reasoning",
                  options: [
                    { id: "e".repeat(161), label: "Too Long Effort" },
                    { id: "bad\u2028effort", label: "Line Sep Effort" },
                    { id: "high", label: "High", isDefault: true },
                  ],
                },
              ],
            },
          },
        ],
      },
    ] as unknown as readonly ServerProvider[];

    // Duplicate provider entries deduplicate cleanly; catalog filters out >160-char IDs rejected by schema.
    const selectable = listSelectableComputeModeModels([...providers, providers[0]!]);
    expect(selectable.map((item) => item.value)).toEqual([
      "antigravity::gemini-4-neon",
      "codex::gpt-6.2-sol",
      `edge-provider::${"m".repeat(160)}`,
    ]);
    expect(selectable[2]?.effortOptions.map((o) => o.id)).toEqual(["high"]);
    expect(decodeComputeModeModelValue("antigravity::gemini-4-neon")).toEqual({
      providerInstanceId: "antigravity",
      model: "gemini-4-neon",
    });
    expect(encodeComputeModeModelValue({ providerInstanceId: "codex", model: "gpt-6.2-sol" })).toBe(
      "codex::gpt-6.2-sol",
    );

    // Switching from Gemini xhigh to Codex (no xhigh, has high/max) lands safely on high.
    const codexOption = selectable[1]!;
    expect(resolveEffortForModelChange(codexOption, "xhigh")).toBe("high");
    // Switching from Codex max to Gemini (no max, has xhigh) lands on xhigh.
    const geminiOption = selectable[0]!;
    expect(resolveEffortForModelChange(geminiOption, "max")).toBe("xhigh");
    // Preserves matching effort directly.
    expect(resolveEffortForModelChange(codexOption, "low")).toBe("low");

    // Offline / saved custom slugs stay selectable instead of disappearing, even when an online
    // provider shares the exact same model slug under a different instanceId.
    const withOffline = ensureModelChoicesForSlot(selectable, {
      providerInstanceId: "claudeAgent",
      model: "claude-opus-5-5",
      effort: "ultra",
    });
    expect(withOffline.map((item) => item.model)).toContain("claude-opus-5-5");

    const offlineSameSlug = {
      providerInstanceId: "offline-codex",
      model: "gpt-6.2-sol",
      effort: "high",
    };
    expect(findComputeModeModelOption(selectable, offlineSameSlug)).toBeUndefined();
    const choicesWithOfflineSameSlug = ensureModelChoicesForSlot(selectable, offlineSameSlug);
    expect(choicesWithOfflineSameSlug.map((item) => item.value)).toEqual([
      "antigravity::gemini-4-neon",
      "codex::gpt-6.2-sol",
      `edge-provider::${"m".repeat(160)}`,
      "offline-codex::gpt-6.2-sol",
    ]);
    expect(findComputeModeModelOption(choicesWithOfflineSameSlug, offlineSameSlug)?.value).toBe(
      "offline-codex::gpt-6.2-sol",
    );
    expect(ensureEffortChoicesForSlot(geminiOption, "custom-level").map((c) => c.id)).toContain(
      "custom-level",
    );

    // Pending profile merges & resolved equality comparisons handle trimming/reset cleanly,
    // and strip any engineering override on single-vendor modes.
    const customProfile = {
      primary: { providerInstanceId: "antigravity", model: "gemini-4-neon", effort: "high" },
      review: { providerInstanceId: "codex", model: "gpt-6.2-sol", effort: "max" },
    };
    const merged = mergePendingComputeModeProfile(
      {},
      {
        mode: "google_only",
        profile: {
          ...customProfile,
          engineering: { providerInstanceId: "codex", model: "gpt-6.2-sol", effort: "high" },
        },
      },
    );
    expect(merged.google_only).toEqual(customProfile);
    expect(mergePendingComputeModeProfile(merged, { mode: "google_only", profile: null })).toEqual(
      {},
    );
    expect(
      areResolvedComputeModeProfilesEqual(
        resolveComputeModeProfile("google_only", {
          google_only: {
            primary: {
              providerInstanceId: " antigravity ",
              model: " gemini-4-neon ",
              effort: " high ",
            },
            review: { providerInstanceId: "codex", model: "gpt-6.2-sol", effort: "max" },
          },
        }),
        resolveComputeModeProfile("google_only", { google_only: customProfile }),
      ),
    ).toBe(true);
    // Multi-environment global scope intersects both (providerInstanceId, model) and effort options.
    const remoteProviders = [
      {
        instanceId: ProviderInstanceId.make("codex"),
        driver: ProviderDriverKind.make("codex"),
        displayName: "Codex",
        enabled: true,
        availability: "ready",
        models: [
          {
            slug: "gpt-6.2-sol",
            name: "GPT-6.2-Sol",
            capabilities: {
              optionDescriptors: [
                {
                  id: "reasoningEffort",
                  label: "Reasoning",
                  type: "select",
                  role: "reasoning",
                  options: [
                    { id: "high", label: "High", isDefault: true },
                    { id: "max", label: "Max" },
                  ],
                },
              ],
            },
          },
        ],
      },
    ] as unknown as readonly ServerProvider[];
    const sharedAcrossEnvs = listSharedSelectableComputeModeModels([providers, remoteProviders]);
    expect(sharedAcrossEnvs.map((item) => item.value)).toEqual(["codex::gpt-6.2-sol"]);
    expect(sharedAcrossEnvs[0]?.effortOptions.map((o) => o.id)).toEqual(["high", "max"]);
    expect(listSharedSelectableComputeModeModels([providers]).map((item) => item.value)).toEqual(
      selectable.map((item) => item.value),
    );

    // When a peer environment leaves optionDescriptors empty, global scope must NOT synthesize
    // fallback efforts into the intersection; switching to that model saves omitted (default) effort.
    const remoteWithoutDescriptors = [
      {
        instanceId: ProviderInstanceId.make("codex"),
        driver: ProviderDriverKind.make("codex"),
        displayName: "Codex",
        enabled: true,
        availability: "ready",
        models: [
          {
            slug: "gpt-6.2-sol",
            name: "GPT-6.2-Sol",
            capabilities: { optionDescriptors: [] },
          },
        ],
      },
    ] as unknown as readonly ServerProvider[];
    const sharedWithoutDeclaredEffort = listSharedSelectableComputeModeModels([
      providers,
      remoteWithoutDescriptors,
    ]);
    expect(sharedWithoutDeclaredEffort.map((item) => item.value)).toEqual(["codex::gpt-6.2-sol"]);
    expect(sharedWithoutDeclaredEffort[0]?.effortOptions).toEqual([]);
    expect(sharedWithoutDeclaredEffort[0]?.hasDeclaredEffortOptions).toBe(false);
    expect(sharedWithoutDeclaredEffort[0]?.defaultEffort).toBeUndefined();
    expect(resolveEffortForModelChange(sharedWithoutDeclaredEffort[0], "low")).toBeUndefined();
  });
});
