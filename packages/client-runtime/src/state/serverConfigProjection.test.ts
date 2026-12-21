import {
  DEFAULT_SERVER_SETTINGS,
  ServerSettings,
  type ServerConfig,
  type ServerConfigStreamEvent,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { applyServerConfigProjection, reuseUnchanged } from "./serverConfigProjection.ts";

const encodeSettings = Schema.encodeSync(ServerSettings);
const decodeSettings = Schema.decodeSync(ServerSettings);

describe("reuseUnchanged", () => {
  const provider = (checkedAt: string, skills: ReadonlyArray<string>) => ({
    instanceId: "claude",
    checkedAt,
    models: [{ slug: "opus", name: "Opus" }],
    skills: skills.map((name) => ({ name })),
  });

  it("takes the new value when keys or lengths change", () => {
    const previous = [provider("a", ["x"])];
    const next = reuseUnchanged(previous, [provider("a", ["x", "z"])]);
    expect(next[0]!.skills).toHaveLength(2);
    expect(next[0]!.models).toBe(previous[0]!.models);
    const dropped = reuseUnchanged({ a: 1, b: 2 }, { a: 1 });
    expect(dropped).toEqual({ a: 1 });
  });
});

describe("applyServerConfigProjection settingsUpdated", () => {
  it("keeps unchanged settings sections when one field changes", () => {
    const settings = {
      favorites: [{ provider: "claude", model: "opus" }],
      providerInstances: {
        claude: { driver: "claudeAgent", config: { launchArgs: "" } },
        codex: { driver: "codex" },
      },
    };
    const current = Option.some({
      config: { settings } as unknown as ServerConfig,
      latestEvent: {} as ServerConfigStreamEvent,
      source: "live" as const,
    });
    const next = applyServerConfigProjection(current, {
      type: "settingsUpdated",
      payload: {
        settings: {
          favorites: [{ provider: "claude", model: "opus" }],
          providerInstances: {
            claude: { driver: "claudeAgent", config: { launchArgs: "--verbose" } },
            codex: { driver: "codex" },
          },
        },
      },
    } as unknown as ServerConfigStreamEvent);
    const nextSettings = Option.getOrThrow(next).config.settings as unknown as typeof settings;
    expect(nextSettings.favorites).toBe(settings.favorites);
    expect(nextSettings.providerInstances.codex).toBe(settings.providerInstances.codex);
    expect(nextSettings.providerInstances.claude.config.launchArgs).toBe("--verbose");
  });

  it("keeps the settings object when an update repeats the current settings", () => {
    const wire = encodeSettings(DEFAULT_SERVER_SETTINGS);
    const decode = () => decodeSettings(structuredClone(wire));
    const settings = decode();
    const current = Option.some({
      config: { settings } as unknown as ServerConfig,
      latestEvent: {} as ServerConfigStreamEvent,
      source: "live" as const,
    });
    const next = applyServerConfigProjection(current, {
      type: "settingsUpdated",
      payload: { settings: decode() },
    } as ServerConfigStreamEvent);
    expect(Option.getOrThrow(next).config).toBe(Option.getOrThrow(current).config);
  });

  it("ignores an older settingsUpdated from the same bootId that would regress usageAccessRevocationGeneration, while accepting a new bootId after server restart", () => {
    const deniedSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        antigravity: {
          driver: "antigravity",
          enabled: true,
          usageAccess: "denied",
          config: {},
        },
      },
    };
    const allowedSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        antigravity: {
          driver: "antigravity",
          enabled: true,
          usageAccess: "allowed",
          config: {},
        },
      },
    };
    const current = Option.some({
      config: {
        settings: deniedSettings,
        usageAccessRevocationBootId: "boot-1",
        usageAccessRevocationGeneration: 1,
      } as unknown as ServerConfig,
      latestEvent: {} as ServerConfigStreamEvent,
      source: "live" as const,
    });

    // Older gen=0 from the same bootId must be ignored so the projection never regresses to allowed.
    const afterStale = applyServerConfigProjection(current, {
      version: 1,
      type: "settingsUpdated",
      payload: {
        settings: allowedSettings,
        usageAccessRevocationBootId: "boot-1",
        usageAccessRevocationGeneration: 0,
      },
    } as unknown as ServerConfigStreamEvent);
    const staleConfig = Option.getOrThrow(afterStale).config;
    expect(staleConfig).toBe(Option.getOrThrow(current).config);
    expect(staleConfig.usageAccessRevocationGeneration).toBe(1);
    expect(staleConfig.settings.providerInstances?.["antigravity" as never]?.usageAccess).toBe(
      "denied",
    );

    // A new bootId (server restart) resets the generation namespace and is accepted.
    const afterRestart = applyServerConfigProjection(afterStale, {
      version: 1,
      type: "settingsUpdated",
      payload: {
        settings: allowedSettings,
        usageAccessRevocationBootId: "boot-2",
        usageAccessRevocationGeneration: 0,
      },
    } as unknown as ServerConfigStreamEvent);
    const restartedConfig = Option.getOrThrow(afterRestart).config;
    expect(restartedConfig.usageAccessRevocationBootId).toBe("boot-2");
    expect(restartedConfig.usageAccessRevocationGeneration).toBe(0);
    expect(restartedConfig.settings.providerInstances?.["antigravity" as never]?.usageAccess).toBe(
      "allowed",
    );
  });

  it("ignores older or equal settingsRevision from the same bootId even at the same revocation generation, while applying strictly newer revisions", () => {
    const deniedSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        antigravity: {
          driver: "antigravity",
          enabled: true,
          usageAccess: "denied",
          config: {},
        },
      },
    };
    const allowedSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        antigravity: {
          driver: "antigravity",
          enabled: true,
          usageAccess: "allowed",
          config: {},
        },
      },
    };
    const nextAllowedSettings = {
      ...allowedSettings,
      defaultAutoPull: true,
    };
    const current = Option.some({
      config: {
        settings: allowedSettings,
        usageAccessRevocationBootId: "boot-1",
        usageAccessRevocationGeneration: 1,
        settingsRevision: 2,
      } as unknown as ServerConfig,
      latestEvent: {} as ServerConfigStreamEvent,
      source: "live" as const,
    });

    // Earlier same-generation denied event (rev=1 <= rev=2) must NOT overwrite the newer allowed snapshot.
    const afterEarlierSameGen = applyServerConfigProjection(current, {
      version: 1,
      type: "settingsUpdated",
      payload: {
        settings: deniedSettings,
        usageAccessRevocationBootId: "boot-1",
        usageAccessRevocationGeneration: 1,
        settingsRevision: 1,
      },
    } as unknown as ServerConfigStreamEvent);
    expect(Option.getOrThrow(afterEarlierSameGen).config).toBe(Option.getOrThrow(current).config);
    expect(Option.getOrThrow(afterEarlierSameGen).config.settingsRevision).toBe(2);
    expect(
      Option.getOrThrow(afterEarlierSameGen).config.settings.providerInstances?.[
        "antigravity" as never
      ]?.usageAccess,
    ).toBe("allowed");

    // Duplicate same-revision event (rev=2 <= rev=2) is also ignored.
    const afterEqualRev = applyServerConfigProjection(afterEarlierSameGen, {
      version: 1,
      type: "settingsUpdated",
      payload: {
        settings: deniedSettings,
        usageAccessRevocationBootId: "boot-1",
        usageAccessRevocationGeneration: 1,
        settingsRevision: 2,
      },
    } as unknown as ServerConfigStreamEvent);
    expect(Option.getOrThrow(afterEqualRev).config).toBe(Option.getOrThrow(current).config);

    // Strictly newer revision at the same generation (rev=3 > rev=2) applies cleanly.
    const afterNewerRev = applyServerConfigProjection(afterEqualRev, {
      version: 1,
      type: "settingsUpdated",
      payload: {
        settings: nextAllowedSettings,
        usageAccessRevocationBootId: "boot-1",
        usageAccessRevocationGeneration: 1,
        settingsRevision: 3,
      },
    } as unknown as ServerConfigStreamEvent);
    const updatedConfig = Option.getOrThrow(afterNewerRev).config;
    expect(updatedConfig.settingsRevision).toBe(3);
    expect(updatedConfig.usageAccessRevocationGeneration).toBe(1);
    expect(updatedConfig.settings.defaultAutoPull).toBe(true);
    expect(updatedConfig.settings.providerInstances?.["antigravity" as never]?.usageAccess).toBe(
      "allowed",
    );
  });

  it("preserves newer settings and settingsRevision when a same-bootId snapshot carries older settingsRevision, while adopting discovery fields and accepting new bootId", () => {
    const newerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      defaultAutoPull: true,
      providerInstances: {
        antigravity: {
          driver: "antigravity",
          enabled: true,
          usageAccess: "allowed",
          config: {},
        },
      },
    };
    const olderSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      defaultAutoPull: false,
      providerInstances: {
        antigravity: {
          driver: "antigravity",
          enabled: true,
          usageAccess: "denied",
          config: {},
        },
      },
    };
    const current = Option.some({
      config: {
        availableEditors: [],
        providers: [],
        settings: newerSettings,
        usageAccessRevocationBootId: "boot-1",
        usageAccessRevocationGeneration: 1,
        settingsRevision: 3,
      } as unknown as ServerConfig,
      latestEvent: {} as ServerConfigStreamEvent,
      source: "live" as const,
    });

    // Late discovery snapshot on the same bootId carrying rev=2 must update availableEditors
    // without regressing settings, settingsRevision=3, or usageAccessRevocationGeneration=1.
    const afterLateSnapshot = applyServerConfigProjection(current, {
      version: 1,
      type: "snapshot",
      config: {
        availableEditors: ["vscode"],
        providers: [],
        settings: olderSettings,
        usageAccessRevocationBootId: "boot-1",
        usageAccessRevocationGeneration: 1,
        settingsRevision: 2,
      },
    } as unknown as ServerConfigStreamEvent);
    const mergedConfig = Option.getOrThrow(afterLateSnapshot).config;
    expect(mergedConfig.availableEditors).toEqual(["vscode"]);
    expect(mergedConfig.settings.defaultAutoPull).toBe(true);
    expect(mergedConfig.settings.providerInstances?.["antigravity" as never]?.usageAccess).toBe(
      "allowed",
    );
    expect(mergedConfig.settingsRevision).toBe(3);
    expect(mergedConfig.usageAccessRevocationGeneration).toBe(1);
    expect(mergedConfig.usageAccessRevocationBootId).toBe("boot-1");

    // A snapshot from a new bootId (server restart) resets the revision namespace and is accepted.
    const afterRestartSnapshot = applyServerConfigProjection(afterLateSnapshot, {
      version: 1,
      type: "snapshot",
      config: {
        availableEditors: ["cursor"],
        providers: [],
        settings: olderSettings,
        usageAccessRevocationBootId: "boot-2",
        usageAccessRevocationGeneration: 0,
        settingsRevision: 0,
      },
    } as unknown as ServerConfigStreamEvent);
    const restartedConfig = Option.getOrThrow(afterRestartSnapshot).config;
    expect(restartedConfig.availableEditors).toEqual(["cursor"]);
    expect(restartedConfig.settings.defaultAutoPull).toBe(false);
    expect(restartedConfig.settingsRevision).toBe(0);
    expect(restartedConfig.usageAccessRevocationGeneration).toBe(0);
    expect(restartedConfig.usageAccessRevocationBootId).toBe("boot-2");
  });
});

describe("applyServerConfigProjection provider catalogs", () => {
  const provider = (fields: Record<string, unknown>) =>
    ({
      instanceId: "claude",
      checkedAt: "a",
      models: [],
      ...fields,
    }) as unknown as ServerConfig["providers"][number];
  const projection = (providers: ServerConfig["providers"]) =>
    Option.some({
      config: { providers } as unknown as ServerConfig,
      latestEvent: {} as ServerConfigStreamEvent,
      source: "cache" as const,
    });
  const apply = (current: ReturnType<typeof projection>, event: unknown) =>
    Option.getOrThrow(applyServerConfigProjection(current, event as ServerConfigStreamEvent)).config
      .providers[0]!;

  it("keeps held slash commands and skills when the server sends a digest in their place", () => {
    const slashCommands = [{ name: "compact" }];
    const skills = [{ name: "review", path: "/skills/review", enabled: true }];
    const held = provider({
      slashCommands,
      skills,
      catalogDigest: "d1",
      loadedCatalogDigest: "d1",
    });
    const sent = (fields: Record<string, unknown>) =>
      provider({ slashCommands: [], skills: [], catalogDigest: "d1", ...fields });

    const reconnected = apply(projection([held]), {
      type: "snapshot",
      config: { providers: [sent({ checkedAt: "b" })] },
    });
    expect(reconnected).toMatchObject({ checkedAt: "b", loadedCatalogDigest: "d1" });
    expect(reconnected.slashCommands).toBe(slashCommands);
    expect(reconnected.skills).toBe(skills);

    // A changed catalog keeps the stale lists; the old marker says they need a reload.
    const { slashCommands: _c, skills: _s, ...delta } = sent({ catalogDigest: "d2" });
    const changed = apply(projection([held]), {
      type: "providerStatusDeltas",
      payload: { providers: [delta] },
    });
    expect(changed).toMatchObject({ catalogDigest: "d2", loadedCatalogDigest: "d1" });
    expect(changed.skills).toBe(skills);

    // Lists cached before digests existed carry over without a marker.
    const legacy = apply(projection([provider({ slashCommands, skills })]), {
      type: "providerStatuses",
      payload: { providers: [sent({})] },
    });
    expect(legacy.slashCommands).toBe(slashCommands);
    expect(legacy.loadedCatalogDigest).toBeUndefined();
  });
});
