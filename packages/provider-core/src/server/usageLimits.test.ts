import { describe, expect, it } from "vite-plus/test";
import { it as effectIt } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import { applyUsageLimitsUpdate, resolveUsageLimitsAfterProbe } from "./usageLimits.ts";

const checkedAt = "2026-09-03T12:00:00.000Z";
const session = {
  id: "five_hour",
  kind: "session",
  label: "Session",
  usedPercent: 40,
  windowDurationMins: 300,
  resetsAt: "2026-09-03T14:00:00.000Z",
} as const;
const weekly = {
  id: "seven_day",
  kind: "weekly",
  label: "Weekly",
  usedPercent: 20,
  windowDurationMins: 10_080,
} as const;
const published = { checkedAt, windows: [session, weekly] };
const credits = { hasCredits: true, unlimited: false, balance: "44281" };

describe("applyUsageLimitsUpdate", () => {
  it("returns the published object itself when no window moved", () => {
    const next = applyUsageLimitsUpdate({
      previous: published,
      checkedAt: "2026-09-03T12:00:05.000Z",
      update: {
        windows: [
          { ...weekly },
          { id: "five_hour", kind: "session", label: "Session", usedPercent: 40 },
        ],
      },
    });
    expect(next).toBe(published);
    const scoped = { checkedAt, windows: [{ ...weekly, modelIds: ["opencode/a"] }] };
    const providerScoped = { checkedAt, windows: [{ ...weekly, providerIds: ["opencode"] }] };
    expect(
      applyUsageLimitsUpdate({
        previous: providerScoped,
        checkedAt,
        update: { windows: [{ ...weekly, providerIds: ["console-custom"] }] },
      })?.windows[0]?.providerIds,
    ).toEqual(["console-custom"]);
    expect(
      applyUsageLimitsUpdate({
        previous: scoped,
        checkedAt,
        update: { windows: [{ ...weekly, modelIds: ["opencode/a"] }] },
      }),
    ).toBe(scoped);
    expect(
      applyUsageLimitsUpdate({
        previous: scoped,
        checkedAt,
        update: { windows: [{ ...weekly, modelIds: ["opencode/b"] }] },
      })?.windows[0]?.modelIds,
    ).toEqual(["opencode/b"]);
  });

  it("upserts by id and keeps the reset a percent-only update omits", () => {
    const next = applyUsageLimitsUpdate({
      previous: published,
      checkedAt: "2026-09-03T12:00:05.000Z",
      update: {
        windows: [{ id: "five_hour", kind: "session", label: "Session", usedPercent: 55 }],
      },
    });
    expect(next).not.toBe(published);
    expect(next).toEqual({
      checkedAt: "2026-09-03T12:00:05.000Z",
      windows: [{ ...session, usedPercent: 55 }, weekly],
    });
  });

  it("leaves an unsupported account and an empty update alone", () => {
    const unsupported = { checkedAt, windows: [], unavailable: { reason: "unsupported" as const } };
    expect(
      applyUsageLimitsUpdate({ previous: unsupported, checkedAt, update: { windows: [session] } }),
    ).toBe(unsupported);
    expect(
      applyUsageLimitsUpdate({ previous: published, checkedAt, update: { windows: [] } }),
    ).toBe(published);
  });

  it("marks a first sparse update as unavailable", () => {
    expect(
      applyUsageLimitsUpdate({ previous: undefined, checkedAt, update: { windows: [weekly] } }),
    ).toEqual({ checkedAt, windows: [weekly], unavailable: { reason: "probeFailed" } });
  });

  it("preserves reset credits and a $0 cap when a streamed window update changes usage", () => {
    const resetCredits = { availableCount: 2, nextExpiresAt: "2026-10-01T00:00:00.000Z" };
    const observed = { ...credits, checkedAt: "2026-09-03T10:00:00.000Z" };
    const next = applyUsageLimitsUpdate({
      previous: {
        ...published,
        checkedAt: observed.checkedAt,
        resetCredits,
        credits: observed,
        zeroSpendCap: true,
      },
      checkedAt: "2026-09-03T10:03:00.000Z",
      update: { windows: [{ ...session, usedPercent: 55 }] },
    });

    expect(next).toEqual({
      checkedAt: "2026-09-03T10:03:00.000Z",
      windows: [{ ...session, usedPercent: 55 }, weekly],
      resetCredits,
      credits: observed,
      zeroSpendCap: true,
    });
    expect(next?.credits).toBe(observed);
  });

  it("publishes timed balance observations and removes an explicitly cleared balance", () => {
    const existing = {
      ...published,
      credentialFingerprint: "account",
      resetCredits: { availableCount: 1 },
    };
    const previous = { ...existing, credits };
    const updatedAt = "2026-09-03T12:00:05.000Z";
    const fresh = { ...credits, balance: "44280" };
    expect(
      applyUsageLimitsUpdate({
        previous,
        checkedAt,
        update: { windows: [], credits: { ...credits } },
      }),
    ).toBe(previous);
    expect(
      applyUsageLimitsUpdate({
        previous,
        checkedAt: updatedAt,
        update: { windows: [], credits: fresh },
      }),
    ).toEqual({
      ...previous,
      checkedAt: updatedAt,
      credits: { ...fresh, checkedAt: updatedAt },
    });
    expect(
      applyUsageLimitsUpdate({ previous, checkedAt, update: { windows: [], credits: null } }),
    ).toBe(previous);
    for (const balance of ["44281", "0", null]) {
      expect(
        applyUsageLimitsUpdate({
          previous,
          checkedAt: updatedAt,
          update: { windows: [], credits: { hasCredits: false, unlimited: false, balance } },
        })?.credits,
      ).toEqual({ hasCredits: false, unlimited: false, checkedAt: updatedAt });
    }
    expect(
      applyUsageLimitsUpdate({
        previous,
        checkedAt: updatedAt,
        update: { windows: [], credits: { hasCredits: true, unlimited: false, balance: null } },
      }),
    ).toBe(previous);
    expect(
      applyUsageLimitsUpdate({
        previous,
        checkedAt: updatedAt,
        update: { windows: [], credits: { hasCredits: true, unlimited: true } },
      })?.credits,
    ).toEqual({ ...credits, unlimited: true, checkedAt: updatedAt });
  });

  effectIt.effect("keeps a newer clear when an older report finishes its auth read later", () =>
    Effect.gen(function* () {
      const state = yield* Ref.make({ ...published, credits } as ReturnType<
        typeof applyUsageLimitsUpdate
      >);
      const readingAuth = yield* Deferred.make<void>();
      const resumeAuthRead = yield* Deferred.make<void>();
      const olderAt = "2026-09-03T14:00:20.000Z";
      const clearedAt = "2026-09-03T14:00:30.000Z";
      const clear = { hasCredits: false, unlimited: false };
      yield* TestClock.setTime(Date.parse(olderAt));
      const older = yield* Effect.gen(function* () {
        const checkedAt = DateTime.formatIso(yield* DateTime.now);
        yield* Deferred.succeed(readingAuth, undefined);
        yield* Deferred.await(resumeAuthRead);
        yield* Ref.update(state, (previous) =>
          applyUsageLimitsUpdate({
            previous,
            checkedAt,
            update: { windows: [], credits: { ...credits, balance: "44279" } },
          }),
        );
      }).pipe(Effect.forkScoped);
      yield* Deferred.await(readingAuth);
      yield* TestClock.setTime(Date.parse(clearedAt));
      const checkedAt = DateTime.formatIso(yield* DateTime.now);
      yield* Ref.update(state, (previous) =>
        applyUsageLimitsUpdate({
          previous,
          checkedAt,
          update: { windows: [], credits: clear },
        }),
      );
      const cleared = yield* Ref.get(state);
      yield* Deferred.succeed(resumeAuthRead, undefined);
      yield* Fiber.join(older);
      expect(yield* Ref.get(state)).toBe(cleared);
      expect(cleared?.checkedAt).toBe(clearedAt);
      expect(cleared?.credits).toEqual({ ...clear, checkedAt: clearedAt });

      expect(
        applyUsageLimitsUpdate({
          previous: cleared,
          checkedAt: "2026-09-03T14:01:00.000Z",
          update: { windows: [], credits: { ...credits, checkedAt: clearedAt } },
        }),
      ).toBe(cleared);
      expect(
        applyUsageLimitsUpdate({
          previous: { ...published, credits: { ...credits, checkedAt: clearedAt } },
          checkedAt,
          update: { windows: [], credits: clear },
        })?.credits,
      ).toEqual({ ...clear, checkedAt: clearedAt });
    }),
  );

  it.each([
    { unavailable: { reason: "unsupported" as const } },
    { unavailable: { reason: "probeFailed" as const } },
    { needsUsageAccess: true as const },
  ])("strips balance data from inaccessible snapshots %j", (restricted) => {
    expect(
      applyUsageLimitsUpdate({
        previous: { ...published, ...restricted, credits },
        checkedAt,
        update: { windows: [weekly], credits },
      }),
    ).toEqual({ ...published, ...restricted });
  });
});

describe("resolveUsageLimitsAfterProbe", () => {
  it("uses read order for windows while taking metadata from the successful probe", () => {
    const live = {
      checkedAt: "2026-09-03T12:00:05.000Z",
      windows: [
        { ...session, usedPercent: 95 },
        { ...weekly, usedPercent: 70 },
      ],
      resetCredits: { availableCount: 2 },
      credits: { ...credits, balance: "44280" },
      externalUsage: { label: "Old dashboard", url: "https://example.com/old" },
    };
    const probed = {
      ...published,
      windows: [{ ...session, usedPercent: 0 }],
      resetCredits: { availableCount: 1 },
      credits,
      externalUsage: { label: "Usage dashboard", url: "https://example.com/usage" },
    };

    expect(resolveUsageLimitsAfterProbe({ published: live, probed })).toEqual({
      ...probed,
      checkedAt: live.checkedAt,
      windows: live.windows,
      credits: { ...live.credits, checkedAt: live.checkedAt },
    });

    const sameTime = { ...probed, checkedAt: live.checkedAt };
    const newer = { ...probed, checkedAt: "2026-09-03T12:00:06.000Z" };
    expect(resolveUsageLimitsAfterProbe({ published: live, probed: sameTime })).toEqual({
      ...sameTime,
      credits: { ...credits, checkedAt: sameTime.checkedAt },
    });
    expect(resolveUsageLimitsAfterProbe({ published: live, probed: newer })).toEqual({
      ...newer,
      credits: { ...credits, checkedAt: newer.checkedAt },
    });
    const windowOnly = { ...live, credits: { ...live.credits, checkedAt: published.checkedAt } };
    const freshBalance = { ...probed, checkedAt: "2026-09-03T12:00:02.000Z" };
    expect(resolveUsageLimitsAfterProbe({ published: windowOnly, probed: freshBalance })).toEqual({
      ...freshBalance,
      checkedAt: live.checkedAt,
      windows: live.windows,
      credits: { ...credits, checkedAt: freshBalance.checkedAt },
    });
  });

  it("keeps the last good windows through a failed probe but not an unsupported or needsUsageAccess one", () => {
    const failed = { checkedAt, windows: [], unavailable: { reason: "probeFailed" as const } };
    const unsupported = { checkedAt, windows: [], unavailable: { reason: "unsupported" as const } };
    const needsAccess = { checkedAt, windows: [], needsUsageAccess: true as const };
    const invalidated = { ...published, creditsUnavailableAt: failed.checkedAt };
    expect(resolveUsageLimitsAfterProbe({ published, probed: failed })).toEqual(invalidated);
    expect(
      resolveUsageLimitsAfterProbe({ published: { ...published, credits }, probed: failed }),
    ).toEqual(invalidated);
    const windowsOnly = { ...published, checkedAt: "2026-09-03T12:00:01.000Z" };
    expect(resolveUsageLimitsAfterProbe({ published: invalidated, probed: windowsOnly })).toEqual({
      ...windowsOnly,
      creditsUnavailableAt: failed.checkedAt,
    });
    expect(
      resolveUsageLimitsAfterProbe({ published: invalidated, probed: { ...windowsOnly, credits } }),
    ).toEqual({
      ...windowsOnly,
      credits: { ...credits, checkedAt: windowsOnly.checkedAt },
    });
    expect(
      resolveUsageLimitsAfterProbe({ published, probed: { ...unsupported, credits } }),
    ).toEqual(unsupported);
    expect(
      resolveUsageLimitsAfterProbe({ published, probed: { ...needsAccess, credits } }),
    ).toEqual(needsAccess);
    expect(resolveUsageLimitsAfterProbe({ published, probed: unsupported })).toBe(unsupported);
    expect(resolveUsageLimitsAfterProbe({ published: undefined, probed: failed })).toBe(failed);
    expect(resolveUsageLimitsAfterProbe({ published: needsAccess, probed: failed })).toBe(failed);
  });
});
