import { describe, expect, it } from "vite-plus/test";

import {
  COMPUTE_MODE_ORDER,
  isComputeMode,
  parseProjectAgentsSummary,
  parseProjectStatusSummary,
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
});
