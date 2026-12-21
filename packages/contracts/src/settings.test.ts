import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { DEFAULT_READ_ALOUD_SETTINGS } from "./readAloud.ts";
import { type CommandId, ProjectId } from "./baseSchemas.ts";
import {
  ProviderDriverKind,
  ProviderInstanceEnvironment,
  ProviderInstanceId,
} from "./providerInstance.ts";
import {
  AUTO_LIGHTEN_ITEM_THRESHOLD_OPTIONS,
  ClientSettingsSchema,
  ClientSettingsPatch,
  ClientServerSettingsPatch,
  ClaudeSettings,
  CodexBoostModeSettings,
  CodexBoostTier,
  DEFAULT_AUTO_LIGHTEN_ITEM_THRESHOLD,
  DEFAULT_CODEX_BOOST_TIER,
  DEFAULT_SERVER_SETTINGS,
  globalIdleCompaction,
  idleCompactionPatch,
  isCustomComputeModeProfile,
  PROJECT_SCOPED_SERVER_SETTING_KEYS,
  requiredScopesForProjectMutation,
  requiredScopesForServerSettingsPatch,
  resolveComputeModeProfile,
  resolveIdleCompaction,
  resolveProjectProviderInstanceEnabled,
  resolveProviderInstanceEnabled,
  ServerSettings,
  ServerSettingsPatch,
  withIdleCompaction,
} from "./settings.ts";

const decodeClientSettings = Schema.decodeUnknownSync(ClientSettingsSchema);
const decodeClientSettingsPatch = Schema.decodeUnknownSync(ClientSettingsPatch);
const encodeClientSettings = Schema.encodeSync(ClientSettingsSchema);
const decodeServerSettings = Schema.decodeUnknownSync(ServerSettings);
const decodeCodexBoostTier = Schema.decodeUnknownSync(CodexBoostTier);
const decodeCodexBoostModeSettings = Schema.decodeUnknownSync(CodexBoostModeSettings);
const encodeProviderInstanceEnvironment = Schema.encodeSync(ProviderInstanceEnvironment);
const decodeProviderInstanceEnvironment = Schema.decodeSync(ProviderInstanceEnvironment);
// The environment variable shape builds released before secret references decode.
const decodeStringOnlyEnvironment = Schema.decodeUnknownSync(
  Schema.Array(
    Schema.Struct({ name: Schema.String, value: Schema.String, sensitive: Schema.Boolean }),
  ),
);
const decodeServerSettingsPatch = Schema.decodeUnknownSync(ServerSettingsPatch);
const decodeClientServerSettingsPatch = Schema.decodeUnknownSync(ClientServerSettingsPatch);
const encodeServerSettings = Schema.encodeSync(ServerSettings);
const encodeServerSettingsPatch = Schema.encodeSync(ServerSettingsPatch);
const decodeClaudeSettings = Schema.decodeUnknownSync(ClaudeSettings);

it("drops theme defaults from a client's settings patch", () => {
  expect(
    decodeClientServerSettingsPatch({
      newWorktreesStartFromOrigin: false,
      defaultTheme: "grove",
      defaultThemeSetAt: "2026-11-13T00:00:00.000Z",
      defaultAppearance: "dark",
      defaultAppearanceSetAt: "2026-11-13T00:00:00.000Z",
    }),
  ).toEqual({ newWorktreesStartFromOrigin: false });
});

describe("storage cleanup settings", () => {
  it("keeps cleanup disabled for existing installations", () => {
    expect(decodeServerSettings({}).worktreeCleanup).toBeNull();
    expect(decodeServerSettings({}).storageCleanup).toEqual({
      worktreeAfterDays: null,
      worktreeSettledAfterDays: null,
      worktreeOnMerge: false,
      worktreeOnDelete: false,
      worktreeUnchanged: false,
      worktreeKeepWhen: "uncommitted-changes",
      browserArtifactsAfterDays: null,
      logsAfterDays: null,
    });
  });

  it("accepts partial custom patches but requires complete stored project rules", () => {
    expect(
      decodeServerSettingsPatch({
        worktreeCleanup: { mode: "custom", rules: { worktreeAfterDays: 8 } },
      }),
    ).toEqual({ worktreeCleanup: { mode: "custom", rules: { worktreeAfterDays: 8 } } });
    expect(() =>
      decodeServerSettings({
        projectSettingsOverrides: {
          project: { worktreeCleanup: { mode: "custom", rules: { worktreeAfterDays: 8 } } },
        },
      }),
    ).toThrow();
    expect(
      decodeServerSettings({
        projectSettingsOverrides: {
          project: {
            worktreeCleanup: {
              mode: "custom",
              rules: {
                worktreeAfterDays: null,
                worktreeOnMerge: false,
                worktreeOnDelete: false,
                worktreeUnchanged: false,
              },
            },
          },
        },
      }).projectSettingsOverrides[ProjectId.make("project")]?.worktreeCleanup,
    ).toMatchObject({
      mode: "custom",
      rules: { worktreeSettledAfterDays: null, worktreeKeepWhen: "uncommitted-changes" },
    });
  });

  it("decodes older custom rules with the default local-file policy", () => {
    const settings = decodeServerSettings({
      worktreeCleanup: {
        mode: "custom",
        rules: {
          worktreeAfterDays: 8,
          worktreeOnMerge: false,
          worktreeOnDelete: false,
          worktreeUnchanged: false,
        },
      },
    });
    expect(settings.worktreeCleanup).toMatchObject({
      rules: { worktreeKeepWhen: "uncommitted-changes" },
    });
    expect(
      decodeServerSettingsPatch({ storageCleanup: { worktreeKeepWhen: "tracked-changes" } }),
    ).toEqual({ storageCleanup: { worktreeKeepWhen: "tracked-changes" } });
    expect(() =>
      decodeServerSettingsPatch({ storageCleanup: { worktreeKeepWhen: "unknown" } }),
    ).toThrow();
  });
});

describe("ClientSettings terminal close confirmation", () => {
  it("keeps confirmation enabled for settings without a saved preference", () => {
    expect(decodeClientSettings({}).confirmTerminalClose).toBe(true);
  });
});

describe("ServerSettings usage price overrides", () => {
  const prices = { inputCostPerMillionTokens: 2, outputCostPerMillionTokens: 8 };

  it("rejects empty model IDs and incomplete input/output pricing", () => {
    for (const usagePriceOverrides of [
      { " ": prices },
      { "example-model": { inputCostPerMillionTokens: 2 } },
      { "example-model": { outputCostPerMillionTokens: 8 } },
    ]) {
      expect(() => decodeServerSettingsPatch({ usagePriceOverrides })).toThrow();
    }
  });

  it("ignores an invalid model filter without dropping the other settings", () => {
    const valid = { include: [{ provider: "newer-provider", model: "orbit-1" }] };
    expect(decodeServerSettings({ usageModelFilter: valid }).usageModelFilter).toEqual(valid);
    const settings = decodeServerSettings({
      usageModelFilter: { exclude: [{ model: "" }] },
      usageModelAliases: { "drift-9": "orbit-1" },
    });
    expect(settings.usageModelFilter).toBeUndefined();
    expect(settings.usageModelAliases).toEqual({ "drift-9": "orbit-1" });
  });
});

it("drops a hand-edited non-string hidden tag and keeps the rest of the settings", () => {
  const settings = decodeServerSettings({
    hiddenThreadTags: ["private", 123],
    hideTaggedThreads: true,
  });
  expect(settings.hiddenThreadTags).toEqual(["private"]);
  expect(settings.hideTaggedThreads).toBe(true);
});

describe("ServerSettings secret providers", () => {
  const onePassword = (account: string) => ({
    kind: "one_password",
    label: "Personal",
    config: { account },
  });

  it("keeps an unknown kind or a longer label from invalidating the rest of the settings", () => {
    const openbao = { kind: "openbao", label: "V".repeat(65), config: { address: "https://x" } };
    const decoded = decodeServerSettings({
      worktreesDirectory: "/work",
      secretProviders: { vault: openbao, personal: onePassword("my.1password.com") },
    });
    expect(decoded.worktreesDirectory).toBe("/work");
    expect(encodeServerSettings(decoded).secretProviders).toEqual({
      vault: openbao,
      personal: onePassword("my.1password.com"),
    });
  });

  it("accepts slug ids and null removals but no id that is not a slug", () => {
    expect(
      decodeServerSettingsPatch({
        secretProviders: { "1password": onePassword("my.1password.com"), work: null },
      }).secretProviders,
    ).toEqual({ "1password": onePassword("my.1password.com"), work: null });
    for (const id of ["", "My Vault", "a/b", "-vault"]) {
      expect(() =>
        decodeServerSettingsPatch({ secretProviders: { [id]: onePassword("my.1password.com") } }),
      ).toThrow();
    }
    expect(() =>
      decodeServerSettingsPatch({
        secretProviders: { work: { ...onePassword("my.1password.com"), label: "V".repeat(65) } },
      }),
    ).toThrow();
  });

  it("stores a provider environment secret reference in a layout older builds still decode", () => {
    const providerInstances = (secret: unknown) => ({
      codex: {
        driver: "codex",
        environment: [
          { name: "OPENAI_API_KEY", sensitive: true, value: "", secret },
          { name: "BASE_URL", value: "https://example.test" },
        ],
      },
    });
    const secret = { provider: "personal", reference: "op://Private/OpenAI/credential" };
    const environment = decodeServerSettings({ providerInstances: providerInstances(secret) })
      .providerInstances[ProviderInstanceId.make("codex")]?.environment;
    expect(environment).toEqual([
      { name: "OPENAI_API_KEY", value: secret, sensitive: true },
      { name: "BASE_URL", value: "https://example.test", sensitive: false },
    ]);

    const encoded = encodeProviderInstanceEnvironment(environment ?? []);
    expect(encoded).toEqual([
      { name: "OPENAI_API_KEY", value: "", sensitive: true, secret },
      { name: "BASE_URL", value: "https://example.test", sensitive: false },
    ]);
    expect(decodeProviderInstanceEnvironment(encoded)).toEqual(environment);
    expect(decodeStringOnlyEnvironment(encoded)).toEqual([
      { name: "OPENAI_API_KEY", value: "", sensitive: true },
      { name: "BASE_URL", value: "https://example.test", sensitive: false },
    ]);

    for (const invalid of [
      { provider: "My Vault", reference: "op://a/b/c" },
      { provider: "personal", reference: " " },
      { provider: "personal", reference: "op://Private/OpenAI\n/credential" },
      { provider: "personal", reference: "x".repeat(1025) },
    ]) {
      expect(() =>
        decodeServerSettings({ providerInstances: providerInstances(invalid) }),
      ).toThrow();
    }
  });
});

describe("custom model settings", () => {
  const capabilities = {
    optionDescriptors: [
      {
        id: "effort",
        label: "Reasoning",
        type: "select",
        options: [{ id: "high", label: "High", isDefault: true }],
      },
    ],
  };

  it("accepts legacy bare slugs alongside full entries", () => {
    const decoded = decodeClaudeSettings({
      customModels: ["bare-slug", { slug: "named", name: "Named", capabilities }],
    });
    expect(decoded.customModels).toEqual([
      "bare-slug",
      { slug: "named", name: "Named", capabilities },
    ]);
  });
});

describe("resolveIdleCompaction", () => {
  it("lets a Claude instance override the global default", () => {
    const settings = decodeServerSettings({
      idleCompaction: "off",
      providerInstances: {
        claude_work: { driver: "claudeAgent", config: { idleCompaction: "onReturn" } },
        claude_personal: { driver: "claudeAgent" },
      },
    });
    expect(resolveIdleCompaction(settings, ProviderInstanceId.make("claude_work"))).toBe(
      "onReturn",
    );
    expect(resolveIdleCompaction(settings, ProviderInstanceId.make("claude_personal"))).toBe("off");
    expect(resolveIdleCompaction(settings, ProviderInstanceId.make("claudeAgent"))).toBe("off");
  });

  it("reads the mode from the legacy switch, in either form servers saved it", () => {
    expect(globalIdleCompaction(decodeServerSettings({ compactIdleThreads: true }))).toBe(
      "beforeCacheExpires",
    );
    expect(globalIdleCompaction(decodeServerSettings({ compactIdleThreads: "off" }))).toBe("off");
    expect(globalIdleCompaction(decodeServerSettings({}))).toBe("onReturn");
  });

  it("keeps the legacy switch a boolean, as shipped clients decode it", () => {
    const encode = Schema.encodeSync(Schema.toCodecJson(ServerSettings));
    for (const mode of ["onReturn", "beforeCacheExpires", "off"] as const) {
      const encoded = encode(withIdleCompaction(DEFAULT_SERVER_SETTINGS, mode)) as {
        readonly compactIdleThreads: unknown;
        readonly idleCompaction: unknown;
      };
      expect(encoded.compactIdleThreads).toBe(mode === "beforeCacheExpires");
      expect(encoded.idleCompaction).toBe(mode);
    }
  });

  it("patches the field the server reads", () => {
    expect(
      idleCompactionPatch({ compactIdleThreads: false, idleCompaction: "onReturn" }, "off"),
    ).toEqual({
      idleCompaction: "off",
    });
    expect(idleCompactionPatch({ compactIdleThreads: "onReturn" }, "off")).toEqual({
      compactIdleThreads: "off",
    });
    expect(idleCompactionPatch({ compactIdleThreads: false }, "beforeCacheExpires")).toEqual({
      compactIdleThreads: true,
    });
  });
});

describe("ClientSettings notifications", () => {
  it("requires opt-in when existing settings omit notification preferences", () => {
    expect(decodeClientSettings({}).notificationMode).toBe("sound");
    expect(decodeClientSettings({}).inAppNotificationsEnabled).toBe(false);
    expect(decodeClientSettingsPatch({})).not.toHaveProperty("inAppNotificationsEnabled");
    expect(decodeClientSettingsPatch({})).not.toHaveProperty("notificationMode");
  });
});

describe("ClientSettings quit confirmation", () => {
  it.each([
    [true, "hold"],
    [false, "direct"],
  ] as const)("migrates the legacy %s value to %s", (legacyValue, mode) => {
    const settings = decodeClientSettings({ confirmQuit: legacyValue });

    expect(settings.confirmQuit).toBe(mode);
    expect(encodeClientSettings(settings).confirmQuit).toBe(mode);
  });
});

describe("provider enabled defaults", () => {
  it("resolves instance enabled state with explicit false winning", () => {
    const grok = ProviderDriverKind.make("grok");
    const codex = ProviderDriverKind.make("codex");
    expect(resolveProviderInstanceEnabled({ driver: grok, config: {} })).toBe(false);
    expect(resolveProviderInstanceEnabled({ driver: codex, config: {} })).toBe(true);
    expect(
      resolveProviderInstanceEnabled({ driver: ProviderDriverKind.make("ollama"), config: {} }),
    ).toBe(true);
    expect(resolveProviderInstanceEnabled({ driver: grok, enabled: true, config: {} })).toBe(true);
    expect(resolveProviderInstanceEnabled({ driver: codex, enabled: false, config: {} })).toBe(
      false,
    );
    expect(resolveProviderInstanceEnabled({ driver: grok, config: { enabled: true } })).toBe(true);
    expect(
      resolveProviderInstanceEnabled({ driver: grok, enabled: true, config: { enabled: false } }),
    ).toBe(false);
    expect(
      resolveProviderInstanceEnabled({ driver: codex, enabled: false, config: { enabled: true } }),
    ).toBe(false);
  });
});

describe("ServerSettings worktree defaults", () => {
  it("defaults the thread env mode to inherit and keeps stored values", () => {
    expect(decodeServerSettings({}).defaultThreadEnvMode).toBeNull();
    expect(decodeServerSettings({ defaultThreadEnvMode: "worktree" }).defaultThreadEnvMode).toBe(
      "worktree",
    );
    expect(
      decodeServerSettings({ defaultThreadEnvMode: "remote" }).defaultThreadEnvMode,
    ).toBeNull();
    expect(
      decodeServerSettingsPatch({ defaultThreadEnvMode: null }).defaultThreadEnvMode,
    ).toBeNull();
  });

  it("keeps an inherited thread env mode off the wire for older clients", () => {
    const encode = Schema.encodeSync(ServerSettings);
    expect("defaultThreadEnvMode" in encode(decodeServerSettings({}))).toBe(false);
    expect(
      encode(decodeServerSettings({ defaultThreadEnvMode: "worktree" })).defaultThreadEnvMode,
    ).toBe("worktree");
  });
});

describe("ServerSettings.sourceControlWritingStyle", () => {
  it.each([
    { legacy: "", mode: "repo_conventions", customInstructions: "" },
    { legacy: " \t\n ", mode: "repo_conventions", customInstructions: "" },
    {
      legacy: "  Prefer concise wording.\nKeep issue references.  ",
      mode: "custom",
      customInstructions: "Prefer concise wording.\nKeep issue references.",
    },
  ])("normalizes legacy writing style $legacy in snapshots only", ({ legacy, ...expected }) => {
    const style = { ...expected, followChangeRequestTemplates: true };
    for (const [input, normalized] of [
      [{ sourceControlWritingStyle: legacy }, { sourceControlWritingStyle: style }],
      [
        { projectSettingsOverrides: { project: { sourceControlWritingStyle: legacy } } },
        { projectSettingsOverrides: { project: { sourceControlWritingStyle: style } } },
      ],
    ] as const) {
      const settings = decodeServerSettings(input);
      expect(settings).toMatchObject(normalized);
      expect(encodeServerSettings(settings)).toMatchObject(normalized);
      expect(() => decodeServerSettingsPatch(input)).toThrow();
    }
  });
});

describe("ServerSettings environment icon", () => {
  it("decodes a kind from a newer server as null instead of failing the snapshot", () => {
    expect(decodeServerSettings({ environmentIcon: "toaster" }).environmentIcon).toBeNull();
  });
});

const decodeDeviceHostSettings = Schema.decodeSync(ServerSettings);

// `deviceHosts` as it was decoded before Expo hosts existed: an SSH host needs a target.
const decodeOlderDeviceHostSettings = Schema.decodeUnknownSync(
  Schema.Struct({
    deviceHosts: Schema.Array(Schema.Struct({ id: Schema.String, target: Schema.String })),
  }),
);

it("keeps Expo hosts out of the SSH host list servers and clients before Expo hosts decode", () => {
  const settings = decodeDeviceHostSettings({
    deviceHosts: [{ id: "mini", label: "Mac mini", target: "user@mini" }],
    easDeviceHosts: [{ kind: "eas", id: "eas", label: "Expo Simulators" }],
  });
  const wire = encodeServerSettings(settings);
  expect(decodeOlderDeviceHostSettings(wire).deviceHosts).toEqual([
    { id: "mini", target: "user@mini" },
  ]);
  expect(settings.easDeviceHosts.map((host) => host.id)).toEqual(["eas"]);
});

it("validates remote device hosts and rejects ambiguous host ids", () => {
  const host = { id: "mini", label: "Mac mini", target: "user@mini", port: 2222 };
  // Hosts saved before Expo hosts existed have no `kind`; they are SSH hosts.
  expect(decodeDeviceHostSettings({ deviceHosts: [host] }).deviceHosts).toEqual([
    { kind: "ssh", ...host },
  ]);
  expect(() => decodeDeviceHostSettings({ deviceHosts: [host, host] })).toThrow();
  expect(() => decodeDeviceHostSettings({ deviceHosts: [{ ...host, id: "local" }] })).toThrow();
  expect(() =>
    decodeDeviceHostSettings({ deviceHosts: [{ ...host, target: "-oProxyCommand=bad" }] }),
  ).toThrow();
  expect(() => decodeDeviceHostSettings({ deviceHosts: [{ ...host, port: 0 }] })).toThrow();
});

describe("ServerSettings project overrides across versions", () => {
  it("sends back an override key from a newer server when an older client edits the entry", () => {
    const projectId = ProjectId.make("project-a");
    // As an older client reads a newer server's settings, with one key it does not know.
    const entry = decodeServerSettings({
      projectSettingsOverrides: {
        [projectId]: { defaultAutoPull: true, addedByNewerServer: { mode: "kept" } },
      },
    }).projectSettingsOverrides[projectId];

    const sent = encodeServerSettingsPatch({
      projectSettingsOverrides: { [projectId]: { ...entry, defaultAutoPull: false } },
    });

    expect(decodeServerSettingsPatch(sent).projectSettingsOverrides?.[projectId]).toEqual({
      defaultAutoPull: false,
      addedByNewerServer: { mode: "kept" },
    });
  });
});

describe("resolveProjectProviderInstanceEnabled", () => {
  const projectId = "project-a" as ProjectId;
  const instanceId = ProviderInstanceId.make("codex_work");

  it("lets a project disable an instance the machine enabled", () => {
    const settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [instanceId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
      },
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
      },
    };
    expect(resolveProjectProviderInstanceEnabled(settings, projectId, instanceId)).toBe(false);
  });
});

describe("requiredScopesForProjectMutation", () => {
  it("adds the settings scope only when a mutation carries scripts", () => {
    const projectId = "project-1" as ProjectId;
    const commandId = "command-1" as CommandId;
    expect(
      requiredScopesForProjectMutation({ type: "project.update", commandId, projectId }),
    ).toEqual(["orchestration:operate"]);
    expect(
      requiredScopesForProjectMutation({
        type: "project.update",
        commandId,
        projectId,
        scripts: [],
      }),
    ).toEqual(["orchestration:operate", "settings:write"]);
  });
});

describe("voice settings", () => {
  it("does not import voice consent from ordinary device preferences", () => {
    const imported = {
      voiceTranscriptionEnvironmentId: "env-1",
      voiceTranscriptionDestination: { kind: "environment", environmentId: "env-1" },
      speechPostProcessingEnabled: true,
    };
    expect(decodeClientSettings({}).speechSilenceFiltering).toBe(true);
    expect(decodeClientSettings({}).speechStreaming).toBe(true);
    expect(decodeClientSettings({ speechStreaming: false }).speechStreaming).toBe(false);
    expect(decodeClientSettingsPatch({ speechStreaming: false })).toEqual({
      speechStreaming: false,
    });
    expect(decodeClientSettingsPatch({ speechSilenceFiltering: false })).toEqual({
      speechSilenceFiltering: false,
    });
    for (const key of Object.keys(imported)) {
      expect(decodeClientSettings(imported)).not.toHaveProperty(key);
      expect(decodeClientSettingsPatch(imported)).not.toHaveProperty(key);
    }
  });

  it("keeps the correction cue personal and project vocabulary on the environment", () => {
    expect(decodeClientSettings({}).speechCorrectionWord).toBe("");
    expect(() => decodeClientSettingsPatch({ speechCorrectionWord: "x".repeat(51) })).toThrow();
    expect(DEFAULT_SERVER_SETTINGS.speechProjectCustomWords).toEqual([]);
    expect(PROJECT_SCOPED_SERVER_SETTING_KEYS).toContain("speechProjectCustomWords");
  });
});

describe("notification mute settings", () => {
  it("defaults muteAgentTriggeredCompletions to true when missing and accepts patches", () => {
    expect(decodeClientSettings({}).muteAgentTriggeredCompletions).toBe(true);
    expect(
      decodeClientSettings({ muteAgentTriggeredCompletions: false }).muteAgentTriggeredCompletions,
    ).toBe(false);
    expect(decodeClientSettingsPatch({ muteAgentTriggeredCompletions: false })).toEqual({
      muteAgentTriggeredCompletions: false,
    });
    expect(decodeClientSettingsPatch({ muteAgentTriggeredCompletions: true })).toEqual({
      muteAgentTriggeredCompletions: true,
    });
  });
});

describe("thought translation settings", () => {
  it("defaults off with safe empty values and accepts valid patches", () => {
    expect(decodeClientSettings({})).toMatchObject({
      thoughtTranslationEnabled: false,
      thoughtTranslationMode: "bilingual",
      thoughtTranslationEndpoint: "",
      thoughtTranslationModel: "",
      thoughtTranslationApiKey: "",
    });
    expect(
      decodeClientSettingsPatch({
        thoughtTranslationEnabled: true,
        thoughtTranslationMode: "immersion",
        thoughtTranslationEndpoint: "http://localhost:11434/v1",
        thoughtTranslationModel: "qwen2.5:3b",
        thoughtTranslationApiKey: "sk-test",
      }),
    ).toEqual({
      thoughtTranslationEnabled: true,
      thoughtTranslationMode: "immersion",
      thoughtTranslationEndpoint: "http://localhost:11434/v1",
      thoughtTranslationModel: "qwen2.5:3b",
      thoughtTranslationApiKey: "sk-test",
    });
    expect(() =>
      decodeClientSettingsPatch({ thoughtTranslationMode: "invalid" as never }),
    ).toThrow();
  });
});

describe("reply style and room compact view settings", () => {
  it("defaults replyStyleMode to standard and roomCompactWorkflowView to true", () => {
    expect(decodeClientSettings({})).toMatchObject({
      replyStyleMode: "standard",
      roomCompactWorkflowView: true,
    });
    expect(
      decodeClientSettingsPatch({
        replyStyleMode: "boss",
        roomCompactWorkflowView: false,
      }),
    ).toEqual({
      replyStyleMode: "boss",
      roomCompactWorkflowView: false,
    });
    expect(decodeClientSettingsPatch({ replyStyleMode: "plain" })).toEqual({
      replyStyleMode: "plain",
    });
    expect(() => decodeClientSettingsPatch({ replyStyleMode: "invalid" as never })).toThrow();
  });
});

describe("sidebar working shelf settings", () => {
  it("defaults sidebarWorkingShelfEnabled to false and accepts opt-in patches", () => {
    expect(decodeClientSettings({}).sidebarWorkingShelfEnabled).toBe(false);
    expect(
      decodeClientSettings({ sidebarWorkingShelfEnabled: true }).sidebarWorkingShelfEnabled,
    ).toBe(true);
    expect(decodeClientSettingsPatch({ sidebarWorkingShelfEnabled: true })).toEqual({
      sidebarWorkingShelfEnabled: true,
    });
  });
});

describe("codex boost client preferences", () => {
  it("defaults codexBoostAutoDisableAtReset to true and accepts boolean patches", () => {
    expect(decodeClientSettings({}).codexBoostAutoDisableAtReset).toBe(true);
    expect(
      decodeClientSettings({ codexBoostAutoDisableAtReset: false }).codexBoostAutoDisableAtReset,
    ).toBe(false);
    expect(decodeClientSettingsPatch({ codexBoostAutoDisableAtReset: false })).toEqual({
      codexBoostAutoDisableAtReset: false,
    });
  });
});

describe("codex boost server settings contract", () => {
  it("defaults tier to ultrafast and backward-compatibly decodes legacy JSON without tier", () => {
    expect(DEFAULT_CODEX_BOOST_TIER).toBe("ultrafast");
    expect(decodeCodexBoostTier("fast")).toBe("fast");
    expect(decodeCodexBoostTier("ultrafast")).toBe("ultrafast");
    expect(() => decodeCodexBoostTier("turbo")).toThrow();

    expect(DEFAULT_SERVER_SETTINGS.codexBoostMode).toEqual({
      enabled: false,
      tier: "ultrafast",
      autoDisableAt: null,
    });
    expect(
      decodeServerSettings({
        codexBoostMode: {
          enabled: true,
          autoDisableAt: "2026-12-01T15:00:00.000Z",
        },
      }).codexBoostMode,
    ).toEqual({
      enabled: true,
      tier: "ultrafast",
      autoDisableAt: "2026-12-01T15:00:00.000Z",
    });
    expect(
      decodeCodexBoostModeSettings({
        enabled: false,
        autoDisableAt: null,
      }),
    ).toEqual({
      enabled: false,
      tier: "ultrafast",
      autoDisableAt: null,
    });
    expect(
      decodeServerSettings({
        codexBoostMode: {
          enabled: true,
          tier: "fast",
          autoDisableAt: null,
        },
      }).codexBoostMode,
    ).toEqual({
      enabled: true,
      tier: "fast",
      autoDisableAt: null,
    });
  });

  it("validates full, tier-only, and disable codexBoostMode patches", () => {
    expect(
      decodeServerSettingsPatch({
        codexBoostMode: {
          enabled: true,
          tier: "fast",
          autoDisableAt: "2026-12-01T15:00:00.000Z",
        },
      }).codexBoostMode,
    ).toEqual({
      enabled: true,
      tier: "fast",
      autoDisableAt: "2026-12-01T15:00:00.000Z",
    });
    expect(
      decodeServerSettingsPatch({
        codexBoostMode: { tier: "fast" },
      }).codexBoostMode,
    ).toEqual({ tier: "fast" });
    expect(
      decodeServerSettingsPatch({
        codexBoostMode: { enabled: false, tier: "fast", autoDisableAt: null },
      }).codexBoostMode,
    ).toEqual({
      enabled: false,
      tier: "fast",
      autoDisableAt: null,
    });
    expect(() =>
      decodeServerSettingsPatch({
        codexBoostMode: { enabled: true, tier: "turbo" as never },
      }),
    ).toThrow();
  });
});

describe("server model preferences", () => {
  it("distinguishes unmigrated lists from deliberately cleared lists", () => {
    expect(decodeServerSettings({})).toMatchObject({
      favorites: null,
      providerModelPreferences: null,
    });
    const input = { favorites: [], providerModelPreferences: {} };
    expect(encodeServerSettings(decodeServerSettings(input))).toMatchObject(input);
    expect(decodeServerSettingsPatch(input)).toEqual(input);
  });
});

describe("relayForceHttp2 setting", () => {
  it("defaults to false for legacy settings.json, decodes patches, and requires access:write scope", () => {
    expect(DEFAULT_SERVER_SETTINGS.relayForceHttp2).toBe(false);
    expect(decodeServerSettings({})).toMatchObject({ relayForceHttp2: false });
    expect(decodeServerSettings({ relayForceHttp2: true })).toMatchObject({
      relayForceHttp2: true,
    });
    expect(decodeServerSettingsPatch({ relayForceHttp2: true })).toEqual({
      relayForceHttp2: true,
    });
    expect(decodeServerSettingsPatch({ relayForceHttp2: false })).toEqual({
      relayForceHttp2: false,
    });
    expect(requiredScopesForServerSettingsPatch({ relayForceHttp2: true })).toEqual([
      "access:write",
    ]);
    expect(requiredScopesForServerSettingsPatch({ relayForceHttp2: false })).toEqual([
      "access:write",
    ]);
  });
});

describe("auto-lighten long threads settings", () => {
  it("defaults safely for legacy settings.json and enforces integer range [500, 50000]", () => {
    expect(AUTO_LIGHTEN_ITEM_THRESHOLD_OPTIONS).toEqual([1500, 3000, 5000, 10000]);
    expect(DEFAULT_SERVER_SETTINGS.autoLightenLongThreads).toBe(true);
    expect(DEFAULT_SERVER_SETTINGS.roleMemoryAutoDistill).toBe(false);
    expect(DEFAULT_SERVER_SETTINGS.autoLightenItemThreshold).toBe(
      DEFAULT_AUTO_LIGHTEN_ITEM_THRESHOLD,
    );
    expect(decodeServerSettings({})).toMatchObject({
      autoLightenLongThreads: true,
      autoLightenItemThreshold: 3_000,
      roleMemoryAutoDistill: false,
    });
    expect(
      decodeServerSettings({
        autoLightenLongThreads: false,
        autoLightenItemThreshold: 500,
        roleMemoryAutoDistill: true,
      }),
    ).toMatchObject({
      autoLightenLongThreads: false,
      autoLightenItemThreshold: 500,
      roleMemoryAutoDistill: true,
    });
    expect(
      decodeServerSettingsPatch({
        autoLightenLongThreads: false,
        autoLightenItemThreshold: 50_000,
        roleMemoryAutoDistill: true,
      }),
    ).toEqual({
      autoLightenLongThreads: false,
      autoLightenItemThreshold: 50_000,
      roleMemoryAutoDistill: true,
    });
    for (const invalid of [0, 499, 50_001, 2999.5, Number.NaN]) {
      expect(() => decodeServerSettings({ autoLightenItemThreshold: invalid })).toThrow();
      expect(() => decodeServerSettingsPatch({ autoLightenItemThreshold: invalid })).toThrow();
    }
  });
});

it.each(["chatgpt", "openai"])(
  "disables retired %s read aloud without resetting other preferences",
  (provider) => {
    const settings = decodeClientSettings({
      speechCorrectionWord: "correct",
      readAloud: {
        ...DEFAULT_READ_ALOUD_SETTINGS,
        provider,
        speed: 1.25,
        backgroundPlayback: false,
      },
    });
    expect(settings.readAloud).toEqual({
      ...DEFAULT_READ_ALOUD_SETTINGS,
      provider: "off",
      speed: 1.25,
      backgroundPlayback: false,
    });
    expect(settings.speechCorrectionWord).toBe("correct");
  },
);

describe("ServerSettings agent skills visibility", () => {
  it("defaults disabledGlobalSkillNames and disabledSkillsByProject for legacy configs", () => {
    expect(DEFAULT_SERVER_SETTINGS.disabledGlobalSkillNames).toEqual([]);
    expect(DEFAULT_SERVER_SETTINGS.disabledSkillsByProject).toEqual({});
    expect(decodeServerSettings({})).toMatchObject({
      disabledGlobalSkillNames: [],
      disabledSkillsByProject: {},
    });
  });

  it("decodes skill disable patches and enforces settings:write scope", () => {
    const projectId = ProjectId.make("project-eng");
    const patch = decodeServerSettingsPatch({
      disabledGlobalSkillNames: ["demo-blog-writer", "demo-article-writer"],
      disabledSkillsByProject: {
        [projectId]: ["human-writing"],
      },
    });
    expect(patch).toEqual({
      disabledGlobalSkillNames: ["demo-blog-writer", "demo-article-writer"],
      disabledSkillsByProject: {
        [projectId]: ["human-writing"],
      },
    });

    expect(
      requiredScopesForServerSettingsPatch({ disabledGlobalSkillNames: ["human-writing"] }),
    ).toEqual(["settings:write"]);
    expect(
      requiredScopesForServerSettingsPatch({
        disabledSkillsByProject: { [projectId]: ["human-writing"] },
      }),
    ).toEqual(["settings:write"]);
  });
});

describe("ServerSettings global computeMode", () => {
  it("defaults computeMode to mixed and decodes all three tiers", () => {
    expect(DEFAULT_SERVER_SETTINGS.computeMode).toBe("mixed");
    expect(decodeServerSettings({}).computeMode).toBe("mixed");
    for (const mode of ["mixed", "google_only", "codex_only"] as const) {
      expect(decodeServerSettings({ computeMode: mode }).computeMode).toBe(mode);
      expect(decodeServerSettingsPatch({ computeMode: mode }).computeMode).toBe(mode);
    }
    expect(() => decodeServerSettings({ computeMode: "invalid" })).toThrow();
    expect(() => decodeServerSettingsPatch({ computeMode: "invalid" })).toThrow();
  });

  it("enforces settings:write scope when patching computeMode or computeModeProfiles", () => {
    expect(requiredScopesForServerSettingsPatch({ computeMode: "google_only" })).toEqual([
      "settings:write",
    ]);
    expect(requiredScopesForServerSettingsPatch({ computeMode: "codex_only" })).toEqual([
      "settings:write",
    ]);
    expect(
      requiredScopesForServerSettingsPatch({
        computeModeProfiles: {
          mixed: {
            primary: { providerInstanceId: "antigravity", model: "gemini-4-neon", effort: "high" },
            engineering: null,
            review: { providerInstanceId: "codex", model: "gpt-6.3-astra", effort: "xhigh" },
          },
        },
      }),
    ).toEqual(["settings:write"]);
  });

  it("decodes custom computeModeProfiles and nullable per-mode reset patches", () => {
    expect(DEFAULT_SERVER_SETTINGS.computeModeProfiles).toEqual({});
    const decoded = decodeServerSettings({
      computeMode: "mixed",
      computeModeProfiles: {
        mixed: {
          primary: { providerInstanceId: "antigravity", model: "gemini-4-neon", effort: "high" },
          engineering: null,
          review: { providerInstanceId: "codex", model: "gpt-6.3-astra", effort: "xhigh" },
        },
      },
    });
    expect(decoded.computeModeProfiles.mixed).toEqual({
      primary: { providerInstanceId: "antigravity", model: "gemini-4-neon", effort: "high" },
      engineering: null,
      review: { providerInstanceId: "codex", model: "gpt-6.3-astra", effort: "xhigh" },
    });
    expect(decodeServerSettingsPatch({ computeModeProfiles: { mixed: null } })).toEqual({
      computeModeProfiles: { mixed: null },
    });
    expect(() =>
      decodeServerSettingsPatch({
        computeModeProfiles: {
          mixed: { primary: { model: "bad\nmodel" } },
        },
      }),
    ).toThrow();
    expect(() =>
      decodeServerSettingsPatch({
        computeModeProfiles: {
          mixed: { primary: { model: "ok", effort: "high\u2028level" } },
        },
      }),
    ).toThrow();
    // Single-vendor modes never allow an independent heavy-engineering model override.
    for (const singleVendorMode of ["google_only", "codex_only"] as const) {
      expect(() =>
        decodeServerSettingsPatch({
          computeModeProfiles: {
            [singleVendorMode]: {
              engineering: { providerInstanceId: "codex", model: "gpt-6.2-sol", effort: "high" },
            },
          },
        }),
      ).toThrow();
      expect(() =>
        decodeServerSettings({
          computeModeProfiles: {
            [singleVendorMode]: {
              engineering: { providerInstanceId: "codex", model: "gpt-6.2-sol", effort: "high" },
            },
          },
        }),
      ).toThrow();
      // Even unvalidated raw objects always resolve engineering to null on single-vendor modes.
      const rawProfiles = {
        [singleVendorMode]: {
          engineering: { providerInstanceId: "codex", model: "gpt-6.2-sol", effort: "high" },
        },
      } as unknown as Parameters<typeof resolveComputeModeProfile>[1];
      expect(resolveComputeModeProfile(singleVendorMode, rawProfiles).engineering).toBeNull();
      expect(isCustomComputeModeProfile(singleVendorMode, rawProfiles)).toBe(false);
    }
  });
});
