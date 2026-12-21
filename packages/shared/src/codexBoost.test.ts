import type { ModelCapabilities } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  CODEX_BOOST_FAST_TIER_PRIORITY,
  CODEX_BOOST_TIER_PRIORITY,
  isCodexBoostActive,
  isCodexBoostExpired,
  resolveCodexBoostModeTier,
  resolveCodexBoostTargetTier,
  resolveEarliestCodexResetAt,
} from "./codexBoost.ts";

function makeServiceTierCapabilities(optionIds: ReadonlyArray<string>): ModelCapabilities {
  return {
    optionDescriptors: [
      {
        id: "serviceTier",
        label: "Speed",
        type: "select",
        options: optionIds.map((id) => ({ id, label: id })),
      },
    ],
  };
}

describe("codexBoost", () => {
  const nowMs = Date.parse("2026-12-01T12:00:00.000Z");

  describe("isCodexBoostActive & isCodexBoostExpired", () => {
    it("returns false for null, undefined, and disabled boost", () => {
      expect(isCodexBoostActive(null, nowMs)).toBe(false);
      expect(isCodexBoostActive(undefined, nowMs)).toBe(false);
      expect(isCodexBoostActive({ enabled: false, autoDisableAt: null }, nowMs)).toBe(false);
      expect(
        isCodexBoostActive({ enabled: false, autoDisableAt: "2026-12-01T15:00:00.000Z" }, nowMs),
      ).toBe(false);

      expect(isCodexBoostExpired(null, nowMs)).toBe(false);
      expect(isCodexBoostExpired(undefined, nowMs)).toBe(false);
      expect(isCodexBoostExpired({ enabled: false, autoDisableAt: null }, nowMs)).toBe(false);
      expect(
        isCodexBoostExpired({ enabled: false, autoDisableAt: "2026-12-01T11:00:00.000Z" }, nowMs),
      ).toBe(false);
    });

    it("treats enabled boost with null or omitted autoDisableAt as active and not expired", () => {
      expect(isCodexBoostActive({ enabled: true, autoDisableAt: null }, nowMs)).toBe(true);
      expect(isCodexBoostExpired({ enabled: true, autoDisableAt: null }, nowMs)).toBe(false);
      expect(isCodexBoostActive({ enabled: true }, nowMs)).toBe(true);
      expect(isCodexBoostExpired({ enabled: true }, nowMs)).toBe(false);
    });

    it("fails closed on explicit blank or whitespace autoDisableAt strings", () => {
      for (const blank of ["", "   "]) {
        expect(isCodexBoostActive({ enabled: true, autoDisableAt: blank }, nowMs)).toBe(false);
        expect(isCodexBoostExpired({ enabled: true, autoDisableAt: blank }, nowMs)).toBe(true);
      }
    });

    it("treats future autoDisableAt as active and exact/past timestamps as expired", () => {
      const future = { enabled: true, autoDisableAt: "2026-12-01T12:00:00.001Z" };
      expect(isCodexBoostActive(future, nowMs)).toBe(true);
      expect(isCodexBoostExpired(future, nowMs)).toBe(false);

      const exact = { enabled: true, autoDisableAt: "2026-12-01T12:00:00.000Z" };
      expect(isCodexBoostActive(exact, nowMs)).toBe(false);
      expect(isCodexBoostExpired(exact, nowMs)).toBe(true);

      const past = { enabled: true, autoDisableAt: "2026-12-01T11:59:59.999Z" };
      expect(isCodexBoostActive(past, nowMs)).toBe(false);
      expect(isCodexBoostExpired(past, nowMs)).toBe(true);
    });

    it("fails closed on invalid timestamps", () => {
      const invalid = { enabled: true, autoDisableAt: "not-an-iso-timestamp" };
      expect(isCodexBoostActive(invalid, nowMs)).toBe(false);
      expect(isCodexBoostExpired(invalid, nowMs)).toBe(true);
    });
  });

  describe("resolveCodexBoostModeTier", () => {
    it("defaults omitted or nullish boost mode to ultrafast and preserves explicit tiers", () => {
      expect(resolveCodexBoostModeTier(null)).toBe("ultrafast");
      expect(resolveCodexBoostModeTier(undefined)).toBe("ultrafast");
      expect(resolveCodexBoostModeTier({})).toBe("ultrafast");
      expect(resolveCodexBoostModeTier({ tier: undefined })).toBe("ultrafast");
      expect(resolveCodexBoostModeTier({ tier: "ultrafast" })).toBe("ultrafast");
      expect(resolveCodexBoostModeTier({ tier: "fast" })).toBe("fast");
    });
  });

  describe("resolveCodexBoostTargetTier", () => {
    it("respects priority order ultrafast -> priority -> fast by default and for ultrafast tier", () => {
      expect(CODEX_BOOST_TIER_PRIORITY).toEqual(["ultrafast", "priority", "fast"]);
      expect(
        resolveCodexBoostTargetTier(
          makeServiceTierCapabilities(["default", "fast", "priority", "ultrafast"]),
        ),
      ).toBe("ultrafast");
      expect(
        resolveCodexBoostTargetTier(
          makeServiceTierCapabilities(["default", "priority", "ultrafast"]),
          "ultrafast",
        ),
      ).toBe("ultrafast");
      expect(
        resolveCodexBoostTargetTier(makeServiceTierCapabilities(["default", "fast", "priority"])),
      ).toBe("priority");
      expect(resolveCodexBoostTargetTier(makeServiceTierCapabilities(["default", "fast"]))).toBe(
        "fast",
      );
    });

    it("caps at priority/fast and never selects ultrafast when requestedTier is fast", () => {
      expect(CODEX_BOOST_FAST_TIER_PRIORITY).toEqual(["priority", "fast"]);
      expect(
        resolveCodexBoostTargetTier(
          makeServiceTierCapabilities(["default", "priority", "ultrafast"]),
          "fast",
        ),
      ).toBe("priority");
      expect(
        resolveCodexBoostTargetTier(
          makeServiceTierCapabilities(["default", "fast", "priority", "ultrafast"]),
          "fast",
        ),
      ).toBe("priority");
      expect(
        resolveCodexBoostTargetTier(makeServiceTierCapabilities(["default", "fast"]), "fast"),
      ).toBe("fast");
      expect(
        resolveCodexBoostTargetTier(makeServiceTierCapabilities(["default", "ultrafast"]), "fast"),
      ).toBeNull();
      expect(
        resolveCodexBoostTargetTier(makeServiceTierCapabilities(["default", "flex"]), "fast"),
      ).toBeNull();
    });

    it("returns null when model has no fast/priority/ultrafast serviceTier option", () => {
      expect(resolveCodexBoostTargetTier(null)).toBeNull();
      expect(resolveCodexBoostTargetTier(undefined)).toBeNull();
      expect(resolveCodexBoostTargetTier({})).toBeNull();
      expect(resolveCodexBoostTargetTier(makeServiceTierCapabilities(["default", "flex"]))).toBe(
        null,
      );
    });
  });

  describe("resolveEarliestCodexResetAt", () => {
    it("returns the earliest strictly future reset across enabled codex providers", () => {
      const result = resolveEarliestCodexResetAt(
        [
          {
            driver: "claudeAgent",
            enabled: true,
            usageLimits: {
              windows: [{ resetsAt: "2026-12-01T12:05:00.000Z" }],
            },
          },
          {
            driver: "codex",
            enabled: false,
            usageLimits: {
              windows: [{ resetsAt: "2026-12-01T12:10:00.000Z" }],
            },
          },
          {
            driver: "codex",
            enabled: true,
            usageLimits: {
              windows: [
                { resetsAt: "2026-12-01T11:59:00.000Z" },
                { resetsAt: "2026-12-01T12:00:00.000Z" },
                { resetsAt: "invalid-date" },
                { resetsAt: "2026-12-05T00:00:00.000Z" },
              ],
            },
          },
          {
            driver: "codex",
            enabled: true,
            usageLimits: {
              windows: [{ resetsAt: "2026-12-01T21:30:00+08:00" }],
            },
          },
        ],
        nowMs,
      );
      expect(result).toBe("2026-12-01T13:30:00.000Z");
    });

    it("returns null when no enabled codex provider has a future reset", () => {
      expect(resolveEarliestCodexResetAt([], nowMs)).toBeNull();
      expect(
        resolveEarliestCodexResetAt(
          [
            {
              driver: "codex",
              enabled: true,
              usageLimits: { windows: [{ resetsAt: "2026-12-01T12:00:00.000Z" }] },
            },
            {
              driver: "codex",
              enabled: true,
              usageLimits: null,
            },
          ],
          nowMs,
        ),
      ).toBeNull();
    });
  });
});
