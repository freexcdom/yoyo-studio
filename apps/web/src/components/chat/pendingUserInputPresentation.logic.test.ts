import { describe, expect, it } from "vite-plus/test";

import {
  findRecommendedOptionValue,
  hasAnyRecommendedOption,
  parsePendingUserInputOptionLabel,
} from "./pendingUserInputPresentation.logic";

describe("pendingUserInputPresentation.logic", () => {
  it.each([
    {
      input: "(Recommended) Incremental rollout",
      displayLabel: "Incremental rollout",
      recommended: true,
    },
    {
      input: "[recommended] Incremental rollout",
      displayLabel: "Incremental rollout",
      recommended: true,
    },
    {
      input: "Incremental rollout (Recommended)",
      displayLabel: "Incremental rollout",
      recommended: true,
    },
    {
      input: "Incremental rollout [RECOMMENDED]",
      displayLabel: "Incremental rollout",
      recommended: true,
    },
    {
      input: "（推荐）增量发布",
      displayLabel: "增量发布",
      recommended: true,
    },
    {
      input: "【推荐】 增量发布",
      displayLabel: "增量发布",
      recommended: true,
    },
    {
      input: "增量发布（推荐）",
      displayLabel: "增量发布",
      recommended: true,
    },
    {
      input: "增量发布【推荐】",
      displayLabel: "增量发布",
      recommended: true,
    },
    {
      input: "(Recommended) - Use SQLite WAL",
      displayLabel: "Use SQLite WAL",
      recommended: true,
    },
    {
      input: "(Recommended)",
      displayLabel: "(Recommended)",
      recommended: true,
    },
    {
      input: "Use recommended defaults",
      displayLabel: "Use recommended defaults",
      recommended: false,
    },
    {
      input: "Keep existing behavior",
      displayLabel: "Keep existing behavior",
      recommended: false,
    },
  ])(
    "parses '$input' -> '$displayLabel' (recommended=$recommended)",
    ({ input, displayLabel, recommended }) => {
      expect(parsePendingUserInputOptionLabel(input)).toEqual({
        displayLabel,
        recommended,
      });
    },
  );

  it("finds the first recommended option value and falls back to label when value is omitted", () => {
    expect(
      findRecommendedOptionValue({
        options: [
          { label: "Fast path" },
          { label: "Safe migration (Recommended)", value: "safe-migration" },
          { label: "【推荐】备选方案", value: "fallback" },
        ],
      }),
    ).toBe("safe-migration");

    expect(
      findRecommendedOptionValue({
        options: [{ label: "增量发布（推荐）" }],
      }),
    ).toBe("增量发布（推荐）");

    expect(
      findRecommendedOptionValue({
        options: [{ label: "Option A" }, { label: "Option B" }],
      }),
    ).toBeNull();
  });

  it("detects whether any question in a prompt has a recommended option", () => {
    expect(
      hasAnyRecommendedOption([
        { options: [{ label: "Alpha" }] },
        { options: [{ label: "Beta (Recommended)" }] },
      ]),
    ).toBe(true);

    expect(
      hasAnyRecommendedOption([
        { options: [{ label: "Alpha" }] },
        { options: [{ label: "Beta" }] },
      ]),
    ).toBe(false);
  });
});
