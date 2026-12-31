import { describe, expect, it } from "vite-plus/test";

import {
  ON_DEMAND_SKILL_MAX_COUNT,
  ON_DEMAND_SKILL_MAX_TOTAL_BYTES,
  escapeOnDemandSkillXml,
  extractInvokedSkillTokens,
  formatOnDemandStandbySkillsContext,
} from "./standbySkillPrompt.ts";

describe("standbySkillPrompt", () => {
  it("extracts $skill tokens across English and CJK punctuation while ignoring code blocks and currency", () => {
    const prompt = [
      "请用 $human-writing，帮我改这段话。",
      "成本大概 $100 或 $2.5k，不要把 `$ignored-inline` 当成技能。",
      "```bash",
      "echo $ignored_fence",
      "```",
      "最后顺手跑一下 $video-shotcraft 和 $human-writing（重复应去重）。",
    ].join("\n");

    expect(extractInvokedSkillTokens(prompt)).toEqual(["human-writing", "video-shotcraft"]);
  });

  it("ignores markdown links and bare currency symbols", () => {
    expect(extractInvokedSkillTokens("See [$not-a-skill](https://example.com) and $50")).toEqual(
      [],
    );
  });

  it("escapes closing XML tags to prevent envelope breakout", () => {
    const escaped = escapeOnDemandSkillXml("Hello </on_demand_skill> and <on_demand_skills>");
    expect(escaped).not.toContain("</on_demand_skill>");
    expect(escaped).not.toContain("<on_demand_skills>");
    expect(escaped).toContain("&lt;/on_demand_skill>");
  });

  it("caps invoked standby skills strictly at 64 KiB UTF-8 and at most 5 skills", () => {
    const encoder = new TextEncoder();
    const many = Array.from({ length: ON_DEMAND_SKILL_MAX_COUNT + 3 }, (_, idx) => ({
      name: `skill-${idx}`,
      slug: `skill-${idx}`,
      displayPath: `~/.codex/skills/skill-${idx}/SKILL.md`,
      content: `# Skill ${idx}\n` + "a".repeat(20_000),
    }));
    const formatted = formatOnDemandStandbySkillsContext(many);
    expect(formatted).toContain('slug="skill-0"');
    expect(formatted).not.toContain(`slug="skill-${ON_DEMAND_SKILL_MAX_COUNT}"`);
    expect(encoder.encode(formatted).byteLength).toBeLessThanOrEqual(
      ON_DEMAND_SKILL_MAX_TOTAL_BYTES,
    );

    const huge = [
      {
        name: "huge-skill",
        slug: "huge-skill",
        displayPath: "~/.codex/skills/huge-skill/SKILL.md",
        content: "a".repeat(ON_DEMAND_SKILL_MAX_TOTAL_BYTES + 10_000),
      },
    ];
    const hugeFormatted = formatOnDemandStandbySkillsContext(huge);
    expect(encoder.encode(hugeFormatted).byteLength).toBeLessThanOrEqual(
      ON_DEMAND_SKILL_MAX_TOTAL_BYTES,
    );
    expect(hugeFormatted).toContain("[Truncated to fit turn budget");
  });
});
