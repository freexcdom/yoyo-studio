import { ROLE_PROFILE_INJECT_MAX_CHARS, ROLE_PROFILE_MAX_BYTES } from "@t3tools/contracts";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  BUILT_IN_SPECIALIST_TEMPLATE_IDS,
  SPECIALIST_CUSTOM_TEMPLATES_STORAGE_KEY,
  deleteCustomSpecialistTemplate,
  filterSpecialistTemplates,
  formatSuggestedScheduleLabel,
  getBuiltInSpecialistTemplates,
  listSpecialistTemplates,
  readCustomSpecialistTemplates,
  resetCustomSpecialistTemplatesForTests,
  saveCustomSpecialistTemplate,
} from "./specialistTemplates";

function makeMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
  };
}

describe("specialistTemplates", () => {
  afterEach(() => {
    resetCustomSpecialistTemplatesForTests();
  });

  it("provides all 7 built-in specialist templates with valid routing, SOUL.md protocol, and schedules", () => {
    const templates = getBuiltInSpecialistTemplates();
    expect(templates.map((item) => item.id)).toEqual([
      "bug-triage",
      "pr-reviewer",
      "daily-intel",
      "docs-sync",
      "ci-fixer",
      "ops-inspector",
      "ui-polisher",
    ]);

    const byId = new Map(templates.map((item) => [item.id, item]));
    expect(byId.get("bug-triage")?.model).toMatchObject({
      driverKind: "codex",
      model: "gpt-6.2-sol",
      effort: "high",
      serviceTier: "default",
    });
    expect(byId.get("bug-triage")?.suggestedSchedule?.schedule).toEqual({
      type: "fixed_time",
      timeOfDay: "09:30",
      weekdays: [1, 2, 3, 4, 5],
    });

    expect(byId.get("pr-reviewer")?.model).toMatchObject({
      driverKind: "codex",
      model: "gpt-6.2-sol",
      effort: "xhigh",
      serviceTier: "default",
    });
    expect(byId.get("pr-reviewer")?.suggestedSchedule?.schedule).toEqual({
      type: "interval",
      everyMs: 4 * 60 * 60 * 1000,
    });

    expect(byId.get("daily-intel")?.model).toMatchObject({
      driverKind: "antigravity",
      model: "gemini-4-neon",
      effort: "high",
    });
    expect(byId.get("daily-intel")?.suggestedSchedule?.schedule).toEqual({
      type: "fixed_time",
      timeOfDay: "08:30",
    });

    expect(byId.get("docs-sync")?.suggestedSchedule?.schedule).toEqual({
      type: "fixed_time",
      timeOfDay: "10:00",
      weekdays: [1],
    });
    expect(byId.get("ci-fixer")?.suggestedSchedule?.schedule).toEqual({
      type: "interval",
      everyMs: 2 * 60 * 60 * 1000,
    });
    expect(byId.get("ops-inspector")?.suggestedSchedule?.schedule).toEqual({
      type: "fixed_time",
      timeOfDay: "22:00",
    });
    expect(byId.get("ui-polisher")?.suggestedSchedule).toBeNull();

    const encoder = new TextEncoder();
    for (const template of templates) {
      expect(template.source).toBe("built-in");
      expect(template.soulTemplate).toContain("worktree");
      expect(template.soulTemplate).toContain("主线程");
      expect(template.soulTemplate).toContain("## 工作协议");
      expect(template.soulTemplate.length).toBeLessThanOrEqual(ROLE_PROFILE_INJECT_MAX_CHARS);
      expect(encoder.encode(template.soulTemplate).byteLength).toBeLessThanOrEqual(
        ROLE_PROFILE_MAX_BYTES,
      );
    }
  });

  it("formats suggested schedule labels accurately", () => {
    const byId = new Map(getBuiltInSpecialistTemplates().map((item) => [item.id, item]));
    expect(formatSuggestedScheduleLabel(byId.get("bug-triage")!.suggestedSchedule)).toBe(
      "Weekdays at 09:30",
    );
    expect(formatSuggestedScheduleLabel(byId.get("pr-reviewer")!.suggestedSchedule)).toBe(
      "Every 4 hours",
    );
    expect(formatSuggestedScheduleLabel(byId.get("daily-intel")!.suggestedSchedule)).toBe(
      "Daily at 08:30",
    );
    expect(formatSuggestedScheduleLabel(byId.get("docs-sync")!.suggestedSchedule)).toBe(
      "Mondays at 10:00",
    );
    expect(formatSuggestedScheduleLabel(byId.get("ci-fixer")!.suggestedSchedule)).toBe(
      "Every 2 hours",
    );
    expect(formatSuggestedScheduleLabel(byId.get("ops-inspector")!.suggestedSchedule)).toBe(
      "Daily at 22:00",
    );
    expect(formatSuggestedScheduleLabel(byId.get("ui-polisher")!.suggestedSchedule)).toBe(
      "On demand (no default schedule)",
    );
  });

  it("filters built-in and custom templates by category and query", () => {
    const storage = makeMemoryStorage();
    const saved = saveCustomSpecialistTemplate(
      {
        name: "Release Captain",
        summary: "Coordinates release notes and smoke tests.",
        category: "engineering",
        characterId: "penguin-sec",
        accent: "cyan",
        model: {
          driverKind: "codex",
          model: "gpt-6.2-sol",
          displayName: "GPT-6.2-Sol (high)",
          effort: "high",
          serviceTier: "default",
        },
        soulTemplate: "# SOUL: Release Captain\n",
      },
      storage,
    );
    expect(saved.ok).toBe(true);
    const all = listSpecialistTemplates(readCustomSpecialistTemplates(storage));

    expect(filterSpecialistTemplates(all, { category: "all" })).toHaveLength(8);
    expect(filterSpecialistTemplates(all, { category: "custom" }).map((item) => item.name)).toEqual(
      ["Release Captain"],
    );
    expect(
      filterSpecialistTemplates(all, { category: "design-docs" }).map((item) => item.id),
    ).toEqual(["docs-sync", "ui-polisher"]);
    expect(
      filterSpecialistTemplates(all, { category: "all", query: "回归" }).map((item) => item.id),
    ).toEqual(["pr-reviewer"]);
  });

  it("persists, updates, and deletes custom templates while keeping built-ins read-only", () => {
    const storage = makeMemoryStorage();

    // Reject modifying or deleting a built-in template id
    const rejectBuiltInSave = saveCustomSpecialistTemplate(
      {
        id: "bug-triage",
        name: "Hacked Triage",
        model: {
          driverKind: "codex",
          model: "gpt-6.2-sol",
          displayName: "GPT-6.2-Sol (high)",
          effort: "high",
          serviceTier: "default",
        },
        soulTemplate: "# SOUL",
      },
      storage,
    );
    expect(rejectBuiltInSave.ok).toBe(false);
    expect(deleteCustomSpecialistTemplate("bug-triage", storage).ok).toBe(false);

    // Save custom template
    const created = saveCustomSpecialistTemplate(
      {
        name: "Security Auditor",
        summary: "Checks auth boundaries.",
        category: "engineering",
        characterId: "penguin-sec",
        accent: "cyan",
        model: {
          driverKind: "codex",
          model: "gpt-6.2-sol",
          displayName: "GPT-6.2-Sol (xhigh)",
          effort: "xhigh",
          serviceTier: "default",
        },
        soulTemplate: "# SOUL: Security Auditor\n",
        suggestedSchedule: {
          schedule: { type: "fixed_time", timeOfDay: "21:00" },
          prompt: "Audit auth diffs.",
        },
      },
      storage,
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(BUILT_IN_SPECIALIST_TEMPLATE_IDS.has(created.value.id)).toBe(false);
    expect(readCustomSpecialistTemplates(storage)).toHaveLength(1);

    // Update existing custom template
    const updated = saveCustomSpecialistTemplate(
      {
        id: created.value.id,
        name: "Security Auditor v2",
        model: created.value.model,
        soulTemplate: "# SOUL: Security Auditor v2\n",
      },
      storage,
    );
    expect(updated.ok).toBe(true);
    expect(readCustomSpecialistTemplates(storage)[0]?.name).toBe("Security Auditor v2");

    // Delete custom template
    expect(deleteCustomSpecialistTemplate(created.value.id, storage)).toEqual({ ok: true });
    expect(readCustomSpecialistTemplates(storage)).toHaveLength(0);
  });

  it("falls back safely when localStorage contains corrupted JSON or invalid template records", () => {
    const storage = makeMemoryStorage();
    storage.setItem(SPECIALIST_CUSTOM_TEMPLATES_STORAGE_KEY, "{not valid json");
    expect(readCustomSpecialistTemplates(storage)).toEqual([]);

    storage.setItem(
      SPECIALIST_CUSTOM_TEMPLATES_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        templates: [
          // Built-in collision should be dropped
          {
            id: "bug-triage",
            name: "Collision",
            model: { driverKind: "codex", model: "gpt-6.2-sol", displayName: "Sol" },
            soulTemplate: "# SOUL",
          },
          // Invalid schedule & invalid driver should be dropped
          {
            id: "custom-bad-driver",
            name: "Bad Driver",
            model: { driverKind: "unknown", model: "x", displayName: "x" },
            soulTemplate: "# SOUL",
          },
          // Valid template with invalid characterId + invalid sub-minute schedule should sanitize cleanly
          {
            id: "custom-valid",
            name: "Valid Specialist",
            summary: "Works cleanly",
            category: "ops-intel",
            characterId: "not-a-real-character",
            accent: "amber",
            model: { driverKind: "codex", model: "gpt-6.2-sol", displayName: "Sol", effort: "low" },
            soulTemplate: "# SOUL: Valid",
            suggestedSchedule: {
              schedule: { type: "interval", everyMs: 500 },
              prompt: "Too fast",
            },
          },
        ],
      }),
    );

    const parsed = readCustomSpecialistTemplates(storage);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({
      id: "custom-valid",
      source: "custom",
      name: "Valid Specialist",
      category: "ops-intel",
      characterId: "guru-capybara",
      accent: "amber",
      model: {
        driverKind: "codex",
        model: "gpt-6.2-sol",
        effort: "high",
        serviceTier: "default",
      },
      suggestedSchedule: null,
    });
  });

  it("merges against latest storage instead of clobbering templates saved in another tab", () => {
    const storage = makeMemoryStorage();
    // Simulate another tab writing directly to storage while this tab had an older/empty cache.
    storage.setItem(
      SPECIALIST_CUSTOM_TEMPLATES_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        templates: [
          {
            id: "custom-other-tab",
            name: "Saved in other tab",
            summary: "Created elsewhere",
            category: "engineering",
            characterId: "guru-capybara",
            accent: "blue",
            model: { driverKind: "codex", model: "gpt-6.2-sol", displayName: "Sol" },
            soulTemplate: "# Other tab",
          },
        ],
      }),
    );

    const saved = saveCustomSpecialistTemplate(
      {
        name: "Saved here",
        model: { driverKind: "codex", model: "gpt-6.2-sol", displayName: "Sol" },
        soulTemplate: "# Saved here",
      },
      storage,
    );
    expect(saved.ok).toBe(true);
    expect(readCustomSpecialistTemplates(storage).map((entry) => entry.name)).toEqual([
      "Saved here",
      "Saved in other tab",
    ]);
  });
});
