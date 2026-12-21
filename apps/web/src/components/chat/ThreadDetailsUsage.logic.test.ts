import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageLimits,
  type UsageLimitSourceSnapshot,
  UsageLimitSourceId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  poolSources,
  resolveThreadDetailsCredits,
  resolveThreadDetailsLimits,
} from "./ThreadDetailsUsage.logic";

const now = Date.parse("2026-10-30T12:00:00.000Z");
const checkedAt = "2026-10-30T11:59:00.000Z";
const claude = ProviderDriverKind.make("claudeAgent");
const codex = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("claudeAgent");

describe("thread details credit rows", () => {
  it("uses the newest readable Codex balance per login and workspace", () => {
    const google = {
      ...claudeInstance(limitsAt(73)),
      driver: ProviderDriverKind.make("antigravity"),
    };
    const primary = {
      ...claudeInstance(limitsAt(100)),
      instanceId: ProviderInstanceId.make("codex"),
      driver: codex,
      auth: { status: "authenticated", email: "SAME@example.com", workspaceId: "personal" },
      usageLimits: {
        ...limitsAt(100),
        credits: { hasCredits: true, unlimited: false, balance: "44281" },
      },
    } satisfies ServerProvider;
    const latest = {
      ...primary,
      instanceId: ProviderInstanceId.make("codex-latest"),
      auth: { ...primary.auth, email: "same@example.com" },
      usageLimits: {
        ...primary.usageLimits,
        checkedAt: "2026-10-30T12:00:00.000Z",
        credits: { ...primary.usageLimits.credits, balance: "44280" },
      },
    };
    const work = {
      ...latest,
      instanceId: ProviderInstanceId.make("codex-work"),
      auth: { ...latest.auth, workspaceId: "work" },
    };
    const signedOut = {
      ...latest,
      instanceId: ProviderInstanceId.make("codex-signed-out"),
      auth: { ...latest.auth, status: "unauthenticated" as const },
    };
    const unavailable = {
      ...latest,
      instanceId: ProviderInstanceId.make("codex-unavailable"),
      usageLimits: {
        ...latest.usageLimits,
        checkedAt,
        unavailable: { reason: "probeFailed" as const },
      },
    };
    const providers = [google, primary, work, signedOut, unavailable, latest];
    expect(resolveThreadDetailsCredits(primary.instanceId, providers)).toEqual([
      { instanceId: latest.instanceId, credits: latest.usageLimits.credits, own: true },
    ]);
    expect(resolveThreadDetailsCredits(google.instanceId, providers)).toEqual([
      { instanceId: latest.instanceId, credits: latest.usageLimits.credits, own: false },
      { instanceId: work.instanceId, credits: work.usageLimits.credits, own: false },
    ]);
    expect(
      resolveThreadDetailsCredits(google.instanceId, [google, unavailable, signedOut]),
    ).toEqual([]);
  });

  it.each([
    { credits: { hasCredits: true, unlimited: false, balance: "123" }, expected: ["123"] },
    { credits: { hasCredits: false, unlimited: false, balance: "0" }, expected: [] },
    { credits: { hasCredits: false, unlimited: false, balance: null }, expected: [] },
    { needsUsageAccess: true as const, expected: [] },
    { unavailable: { reason: "probeFailed" as const }, expected: [] },
    {
      windows: limitsAt(99).windows,
      creditsUnavailableAt: "2026-10-30T10:02:00.000Z",
      expected: [],
    },
  ])("does not backfill an older alias balance %j", ({ expected, ...reading }) => {
    const primary = {
      ...claudeInstance(limitsAt(100)),
      driver: codex,
      instanceId: ProviderInstanceId.make("codex"),
      auth: { status: "authenticated", email: "same@example.com", workspaceId: "personal" },
      usageLimits: {
        ...limitsAt(99),
        checkedAt: "2026-10-30T10:03:00.000Z",
        credits: {
          checkedAt: "2026-10-30T10:00:00.000Z",
          hasCredits: true,
          unlimited: false,
          balance: "44281",
        },
      },
    } satisfies ServerProvider;
    const alias = {
      ...primary,
      instanceId: ProviderInstanceId.make("codex-alias"),
      usageLimits: { checkedAt: "2026-10-30T10:02:00.000Z", windows: [], ...reading },
    };
    const gemini = {
      ...claudeInstance(limitsAt(73)),
      driver: ProviderDriverKind.make("antigravity"),
    };
    const providers = [gemini, alias, primary];
    for (const selected of [primary, gemini]) {
      expect(
        resolveThreadDetailsCredits(selected.instanceId, providers).map(
          ({ credits }) => credits?.balance,
        ),
      ).toEqual(expected);
    }
  });
});

function limitsAt(usedPercent: number): ServerProviderUsageLimits {
  return {
    checkedAt,
    windows: [
      {
        id: "five_hour",
        kind: "session",
        label: "Session",
        usedPercent,
        windowDurationMins: 300,
        resetsAt: "2026-10-30T13:17:00.000Z",
      },
    ],
  };
}

const unsupported: ServerProviderUsageLimits = {
  checkedAt,
  windows: [],
  unavailable: { reason: "unsupported" },
};

function claudeInstance(usageLimits: ServerProviderUsageLimits): ServerProvider {
  return {
    instanceId,
    driver: claude,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: {
      status: "authenticated",
      type: "customEndpoint",
      label: "Custom API endpoint",
      endpoint: "http://127.0.0.1:8317",
    },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits,
  };
}

interface HubAccountInput {
  readonly id: string;
  readonly driver?: ProviderDriverKind;
  readonly models?: readonly string[];
  readonly limits: ServerProviderUsageLimits;
}

function hub(
  label: string,
  accounts: readonly HubAccountInput[],
  origin = "http://127.0.0.1:8317",
): UsageLimitSourceSnapshot {
  return {
    id: UsageLimitSourceId.make(label),
    kind: "cliproxy",
    label,
    origin,
    checkedAt,
    accounts: accounts.map((account) => ({
      id: account.id,
      driver: account.driver ?? claude,
      ...(account.models ? { models: account.models } : {}),
      usageLimits: account.limits,
    })),
  };
}

function shown(
  own: ServerProviderUsageLimits,
  sources: readonly UsageLimitSourceSnapshot[],
  model: string | null,
) {
  const resolved = resolveThreadDetailsLimits(
    instanceId,
    model,
    [claudeInstance(own)],
    sources,
    now,
  );
  if (resolved?.kind !== "pool") return resolved;
  return {
    kind: resolved.kind,
    rows: resolved.windows.map((window) => ({
      label: window.label,
      left: window.remainingPercent,
      accounts: window.members.length,
      from: poolSources(window),
    })),
  };
}

describe("resolveThreadDetailsLimits", () => {
  it("keeps an instance's failed reading instead of a hub it is not sent to", () => {
    const failed: ServerProviderUsageLimits = {
      checkedAt,
      windows: [],
      unavailable: { reason: "probeFailed" },
    };
    const direct = { ...claudeInstance(failed), auth: { status: "authenticated" as const } };
    const elsewhere = claudeInstance(unsupported);
    const readableHub = hub("Hub", [{ id: "a.json", limits: limitsAt(20) }]);
    const otherHub = hub("Other", [{ id: "a.json", limits: limitsAt(20) }], "http://hub");
    expect(resolveThreadDetailsLimits(instanceId, null, [direct], [readableHub], now)).toEqual({
      kind: "instance",
      limits: failed,
    });
    expect(resolveThreadDetailsLimits(instanceId, null, [elsewhere], [otherHub], now)).toEqual({
      kind: "instance",
      limits: unsupported,
    });
  });

  it("pools only the accounts the hub routes the model to, even of another driver", () => {
    const sources = [
      hub("Hub", [
        { id: "a.json", models: ["claude-opus-5-5"], limits: limitsAt(10) },
        { id: "c.json", driver: codex, models: ["gpt-5.6-sol"], limits: limitsAt(30) },
      ]),
    ];
    expect(shown(unsupported, sources, "gpt-5.6-sol[1m]")).toEqual({
      kind: "pool",
      rows: [{ label: "Session", left: 70, accounts: 1, from: { hubs: ["Hub"], signedIn: false } }],
    });
  });

  it("groups Antigravity windows by model family including on the duplicate-login fallbackOwn branch", () => {
    const antigravity = ProviderDriverKind.make("antigravity");
    const primaryId = ProviderInstanceId.make("antigravity-primary");
    const duplicateId = ProviderInstanceId.make("antigravity-duplicate");
    const interleaved: ServerProviderUsageLimits = {
      checkedAt,
      windows: [
        {
          id: "gemini-weekly",
          kind: "weekly",
          label: "Gemini Models · Weekly",
          usedPercent: 40,
          windowDurationMins: 10_080,
        },
        {
          id: "3p-5h",
          kind: "session",
          label: "Claude and GPT models · 5-hour",
          usedPercent: 20,
          windowDurationMins: 300,
        },
        {
          id: "gemini-5h",
          kind: "session",
          label: "Gemini Models · 5-hour",
          usedPercent: 10,
          windowDurationMins: 300,
        },
        {
          id: "3p-weekly",
          kind: "weekly",
          label: "Claude and GPT models · Weekly",
          usedPercent: 60,
          windowDurationMins: 10_080,
        },
      ],
    };
    const makeAgy = (id: ProviderInstanceId): ServerProvider => ({
      instanceId: id,
      driver: antigravity,
      enabled: true,
      installed: true,
      version: "1.5.22",
      status: "ready",
      auth: { status: "authenticated", email: "shared@example.com" },
      checkedAt,
      models: [],
      slashCommands: [],
      skills: [],
      usageLimits: interleaved,
    });
    const providers = [makeAgy(primaryId), makeAgy(duplicateId)];

    const primaryResult = resolveThreadDetailsLimits(primaryId, null, providers, [], now);
    expect(primaryResult?.kind).toBe("instance");
    if (primaryResult?.kind === "instance") {
      expect(primaryResult.limits.windows.map((window) => window.id)).toEqual([
        "gemini-5h",
        "gemini-weekly",
        "3p-5h",
        "3p-weekly",
      ]);
    }

    // Both instances share the same login email, so collectProviderUsageLimits keeps only primaryId
    // and duplicateId exercises the fallbackOwn sorting branch.
    const duplicateResult = resolveThreadDetailsLimits(duplicateId, null, providers, [], now);
    expect(duplicateResult?.kind).toBe("instance");
    if (duplicateResult?.kind === "instance") {
      expect(duplicateResult.limits.windows.map((window) => window.id)).toEqual([
        "gemini-5h",
        "gemini-weekly",
        "3p-5h",
        "3p-weekly",
      ]);
    }
  });
});
