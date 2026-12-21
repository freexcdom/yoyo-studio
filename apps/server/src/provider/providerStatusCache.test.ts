import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { createModelCapabilities } from "@t3tools/shared/model";
import { assert, it } from "@effect/vitest";

import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Effect from "effect/Effect";
import {
  hydrateCachedProvider,
  isCachedProviderCorrelated,
  readProviderStatusCacheEntry,
  writeProviderStatusCache,
} from "./providerStatusCache.ts";

const emptyCapabilities = createModelCapabilities({ optionDescriptors: [] });
const CODEX_DRIVER = ProviderDriverKind.make("codex");

const makeProvider = (
  provider: ProviderDriverKind,
  overrides?: Partial<ServerProvider>,
): ServerProvider => ({
  instanceId: defaultInstanceIdForDriver(provider),
  driver: provider,
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-04-11T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
  ...overrides,
});

it.layer(NodeServices.layer)("providerStatusCache", (it) => {
  it("hydrates cached provider status while preserving current settings-derived models", () => {
    const cachedCodex = makeProvider(CODEX_DRIVER, {
      checkedAt: "2026-04-10T12:00:00.000Z",
      models: [
        {
          slug: "gpt-5-mini",
          name: "GPT-5 Mini",
          isCustom: false,
          capabilities: emptyCapabilities,
        },
      ],
      message: "Cached message",
      skills: [
        {
          name: "github:gh-fix-ci",
          path: "/tmp/skills/gh-fix-ci/SKILL.md",
          enabled: true,
          displayName: "CI Debug",
        },
      ],
    });
    const fallbackCodex = makeProvider(CODEX_DRIVER, {
      models: [
        {
          slug: "gpt-5.4",
          name: "GPT-5.4",
          isCustom: false,
          capabilities: emptyCapabilities,
        },
      ],
      message: "Pending refresh",
    });

    assert.deepStrictEqual(
      hydrateCachedProvider({
        cachedProvider: cachedCodex,
        fallbackProvider: fallbackCodex,
      }),
      {
        ...fallbackCodex,
        models: [
          ...fallbackCodex.models,
          {
            slug: "gpt-5-mini",
            name: "GPT-5 Mini",
            isCustom: false,
            capabilities: emptyCapabilities,
          },
        ],
        installed: cachedCodex.installed,
        version: cachedCodex.version,
        status: cachedCodex.status,
        auth: cachedCodex.auth,
        checkedAt: cachedCodex.checkedAt,
        slashCommands: cachedCodex.slashCommands,
        skills: cachedCodex.skills,
        message: cachedCodex.message,
      },
    );
  });

  it("does not resurrect cached custom models that settings no longer declare", () => {
    const builtIn = {
      slug: "gpt-5.4",
      name: "GPT-5.4",
      isCustom: false,
      capabilities: emptyCapabilities,
    } as const;
    const cachedCodex = makeProvider(CODEX_DRIVER, {
      models: [
        builtIn,
        {
          slug: "removed-custom",
          name: "removed-custom",
          isCustom: true,
          capabilities: emptyCapabilities,
        },
      ],
    });
    const fallbackCodex = makeProvider(CODEX_DRIVER, { models: [builtIn] });

    assert.deepStrictEqual(
      hydrateCachedProvider({
        cachedProvider: cachedCodex,
        fallbackProvider: fallbackCodex,
      }).models,
      [builtIn],
    );
  });

  it("ignores stale cached enabled state when the provider is now disabled", () => {
    const cachedCodex = makeProvider(CODEX_DRIVER, {
      checkedAt: "2026-04-10T12:00:00.000Z",
      message: "Cached ready status",
    });
    const disabledFallback = makeProvider(CODEX_DRIVER, {
      enabled: false,
      installed: false,
      version: null,
      status: "disabled",
      auth: { status: "unknown" },
      message: "Codex is disabled in T3 Code settings.",
    });

    assert.deepStrictEqual(
      hydrateCachedProvider({
        cachedProvider: cachedCodex,
        fallbackProvider: disabledFallback,
      }),
      disabledFallback,
    );
  });

  it("rejects cached snapshots that are not correlated to the fallback instance", () => {
    const fallbackCodex = makeProvider(CODEX_DRIVER, {
      models: [
        {
          slug: "gpt-5.4",
          name: "GPT-5.4",
          isCustom: false,
          capabilities: emptyCapabilities,
        },
      ],
    });
    const legacyCachedCodex = {
      provider: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-04-10T12:00:00.000Z",
      models: [
        {
          slug: "cached-legacy-model",
          name: "Cached Legacy Model",
          isCustom: false,
          capabilities: emptyCapabilities,
        },
      ],
      slashCommands: [],
      skills: [],
    } as unknown as ServerProvider;
    const mismatchedCachedCodex = makeProvider(CODEX_DRIVER, {
      instanceId: ProviderInstanceId.make("codex_personal"),
    });

    assert.strictEqual(
      isCachedProviderCorrelated({
        cachedProvider: legacyCachedCodex,
        fallbackProvider: fallbackCodex,
      }),
      false,
    );
    assert.deepStrictEqual(
      hydrateCachedProvider({
        cachedProvider: legacyCachedCodex,
        fallbackProvider: fallbackCodex,
      }),
      fallbackCodex,
    );
    assert.strictEqual(
      isCachedProviderCorrelated({
        cachedProvider: mismatchedCachedCodex,
        fallbackProvider: fallbackCodex,
      }),
      false,
    );
    assert.deepStrictEqual(
      hydrateCachedProvider({
        cachedProvider: mismatchedCachedCodex,
        fallbackProvider: fallbackCodex,
      }),
      fallbackCodex,
    );
  });

  it("rejects cached snapshots when continuation homePath or runtimePaths changed", () => {
    const fallbackCodex = makeProvider(CODEX_DRIVER, {
      continuation: { groupKey: "codex:home:/users/test/.codex-new" },
      runtimePaths: { homePath: "/users/test/.codex-new", shadowHomePath: null },
      models: [],
    });
    const staleHomeCache = makeProvider(CODEX_DRIVER, {
      continuation: { groupKey: "codex:home:/users/test/.codex-old" },
      runtimePaths: { homePath: "/users/test/.codex-old", shadowHomePath: null },
      models: [
        {
          slug: "gpt-6.2-sol",
          name: "GPT-6.2-Sol",
          isCustom: false,
          capabilities: emptyCapabilities,
        },
      ],
    });
    const staleShadowCache = makeProvider(CODEX_DRIVER, {
      continuation: { groupKey: "codex:home:/users/test/.codex-new" },
      runtimePaths: {
        homePath: "/users/test/.codex-new",
        shadowHomePath: "/state/providers/codex/shadow-a",
      },
      models: staleHomeCache.models,
    });

    assert.strictEqual(
      isCachedProviderCorrelated({
        cachedProvider: staleHomeCache,
        fallbackProvider: fallbackCodex,
      }),
      false,
    );
    assert.deepStrictEqual(
      hydrateCachedProvider({
        cachedProvider: staleHomeCache,
        fallbackProvider: fallbackCodex,
      }),
      fallbackCodex,
    );
    assert.strictEqual(
      isCachedProviderCorrelated({
        cachedProvider: staleShadowCache,
        fallbackProvider: fallbackCodex,
      }),
      false,
    );
  });

  it.effect("binds disk cache hydration to modelRetentionKey across binaryPath changes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-provider-cache-retention-" });
      const filePath = path.join(dir, "codex.json");

      const cachedCodex = makeProvider(CODEX_DRIVER, {
        status: "ready",
        models: [
          {
            slug: "gpt-6.2-sol",
            name: "GPT-6.2-Sol",
            isCustom: false,
            capabilities: emptyCapabilities,
          },
        ],
      });
      const pendingFallback = makeProvider(CODEX_DRIVER, {
        status: "warning",
        installed: false,
        auth: { status: "unknown" },
        models: [],
        message: "Pending check",
      });

      yield* writeProviderStatusCache({
        filePath,
        provider: cachedCodex,
        modelRetentionKey: "local\0/bin/codex-a\0/home/.codex",
      });
      const entry = yield* readProviderStatusCacheEntry(filePath);
      assert.strictEqual(entry?.modelRetentionKey, "local\0/bin/codex-a\0/home/.codex");

      assert.strictEqual(
        isCachedProviderCorrelated({
          cachedProvider: entry!.provider,
          fallbackProvider: pendingFallback,
          cachedModelRetentionKey: entry!.modelRetentionKey,
          fallbackModelRetentionKey: "local\0/bin/codex-a\0/home/.codex",
        }),
        true,
      );
      assert.deepStrictEqual(
        hydrateCachedProvider({
          cachedProvider: entry!.provider,
          fallbackProvider: pendingFallback,
          cachedModelRetentionKey: entry!.modelRetentionKey,
          fallbackModelRetentionKey: "local\0/bin/codex-a\0/home/.codex",
        }).models,
        cachedCodex.models,
      );

      assert.strictEqual(
        isCachedProviderCorrelated({
          cachedProvider: entry!.provider,
          fallbackProvider: pendingFallback,
          cachedModelRetentionKey: entry!.modelRetentionKey,
          fallbackModelRetentionKey: "local\0/bin/codex-b\0/home/.codex",
        }),
        false,
      );
      assert.deepStrictEqual(
        hydrateCachedProvider({
          cachedProvider: entry!.provider,
          fallbackProvider: pendingFallback,
          cachedModelRetentionKey: entry!.modelRetentionKey,
          fallbackModelRetentionKey: "local\0/bin/codex-b\0/home/.codex",
        }),
        pendingFallback,
      );

      assert.strictEqual(
        isCachedProviderCorrelated({
          cachedProvider: cachedCodex,
          fallbackProvider: pendingFallback,
          cachedModelRetentionKey: undefined,
          fallbackModelRetentionKey: "local\0/bin/codex-b\0/home/.codex",
        }),
        false,
      );
    }),
  );
});
