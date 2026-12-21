// @effect-diagnostics nodeBuiltinImport:off -- Node provides filesystem lock ownership and executable hashing.
import type { CodexSettings } from "@t3tools/contracts";
import { tokenizeCliArgs } from "@t3tools/shared/cliArgs";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSpawnCommand, SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SynchronizedRef from "effect/SynchronizedRef";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import { parse as parseToml } from "smol-toml";
import { isLauncherExecutable, localBinaryFingerprint } from "../localBinaryProbe.ts";

const VALIDATION_TIMEOUT = "5 seconds";
const VALIDATION_MAX_BYTES = 8 * 1024 * 1024;
const VALIDATION_STDERR_LIMIT = 32 * 1024;
const TRANSIENT_RETRY_MS = 30_000;
const LOCK_ATTEMPTS = 20;
const LOCK_RETRY_DELAY = "50 millis";
const CUSTOM_ROUTE_ENV_KEYS: ReadonlySet<string> = new Set([
  "openai_base_url",
  "codex_base_url",
  "openai_api_base",
  "openai_api_key",
  "codex_api_key",
  "chatgpt_base_url",
  "openai_organization",
  "openai_project",
]);
const OPENAI_AUTH_CLAIM = "https://api.openai.com/auth";
const OPENAI_PROFILE_CLAIM = "https://api.openai.com/profile";

// The published 0.174.0 alpha tags share a cache version and use distinct version headers.
const publishedCatalogBuilds: ReadonlyMap<string, readonly string[]> = new Map([
  ["0.174.0", Array.from({ length: 17 }, (_, index) => "0.174.0-alpha." + (index + 1))],
]);
const codexBuildVersionPattern = /^(\d+\.\d+\.\d+)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u;

const planVariants: ReadonlyMap<string, string> = new Map([
  ["free", "Free"],
  ["go", "Go"],
  ["plus", "Plus"],
  ["pro", "Pro"],
  ["prolite", "ProLite"],
  ["promax", "ProMax"],
  ["team", "Team"],
  ["self_serve_business_prolite", "SelfServeBusinessProLite"],
  ["self_serve_business_usage_based", "SelfServeBusinessUsageBased"],
  ["business", "Business"],
  ["ent26", "Ent26"],
  ["enterprise_cbp_automation", "EnterpriseCbpAutomation"],
  ["enterprise_cbp_usage_based", "EnterpriseCbpUsageBased"],
  ["enterprise", "Enterprise"],
  ["edu", "Edu"],
  ["edu_plus", "EduPlus"],
  ["edu_pro", "EduPro"],
  ["sci", "Sci"],
  ["sci_plus", "SciPlus"],
]);

const Catalog = Schema.Struct({ models: Schema.Array(Schema.Unknown) });
const CatalogJson = Schema.fromJsonString(Catalog);
const decodeCatalog = Schema.decodeUnknownOption(CatalogJson);
const encodeCatalog = Schema.encodeSync(CatalogJson);
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const encodeString = Schema.encodeSync(Schema.fromJsonString(Schema.String));
const decodeSource = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      ...Catalog.fields,
      fetched_at: Schema.optionalKey(Schema.String),
      client_version: Schema.optionalKey(Schema.NullOr(Schema.String)),
      identity: Schema.optionalKey(Schema.NullOr(Schema.String)),
    }),
  ),
);
const decodeAuth = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      tokens: Schema.optionalKey(
        Schema.NullOr(
          Schema.Struct({
            account_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
            id_token: Schema.optionalKey(Schema.String),
          }),
        ),
      ),
      auth_mode: Schema.optionalKey(Schema.String),
      OPENAI_API_KEY: Schema.optionalKey(Schema.NullOr(Schema.String)),
    }),
  ),
);
const decodeClaims = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      email: Schema.optionalKey(Schema.NullOr(Schema.String)),
      [OPENAI_PROFILE_CLAIM]: Schema.optionalKey(
        Schema.NullOr(
          Schema.Struct({
            email: Schema.optionalKey(Schema.NullOr(Schema.String)),
          }),
        ),
      ),
      [OPENAI_AUTH_CLAIM]: Schema.optionalKey(
        Schema.NullOr(
          Schema.Struct({
            chatgpt_account_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
            chatgpt_user_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
            user_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
            chatgpt_plan_type: Schema.optionalKey(Schema.NullOr(Schema.String)),
            chatgpt_account_is_fedramp: Schema.optionalKey(Schema.Boolean),
          }),
        ),
      ),
    }),
  ),
);

const Revision = Schema.Struct({
  fetchedAt: Schema.String,
  clientVersion: Schema.String,
  buildVersion: Schema.optionalKey(Schema.String),
  mtimeMs: Schema.Number,
  size: Schema.Number,
  documentSha256: Schema.String,
  identitySha256: Schema.optionalKey(Schema.String),
});
type Revision = typeof Revision.Type;

const LegacyActiveSnapshot = Schema.Struct({
  activeSnapshotFile: Schema.String,
  contentSha256: Schema.String,
  source: Revision,
  publicationId: Schema.optionalKey(Schema.String),
  baselineRevocationEpoch: Schema.optionalKey(Schema.NullOr(Schema.String)),
  baselineRevocationFence: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
const ActiveSnapshot = Schema.Struct({
  ...LegacyActiveSnapshot.fields,
  confirmed: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
});
type ActiveSnapshot = typeof ActiveSnapshot.Type;
const encodeLegacyActiveSnapshot = Schema.encodeSync(Schema.fromJsonString(LegacyActiveSnapshot));

const Metadata = Schema.Struct({
  authFingerprint: Schema.NullOr(Schema.String),
  binaryFingerprint: Schema.String,
  revocationEpoch: Schema.optionalKey(Schema.String),
  active: Schema.optionalKey(ActiveSnapshot),
  pending: Schema.optionalKey(ActiveSnapshot),
  failure: Schema.optionalKey(
    Schema.Struct({
      source: Revision,
      retryAfterMs: Schema.optionalKey(Schema.Number),
    }),
  ),
});
type Metadata = typeof Metadata.Type;
type ObservedPublications = ReadonlyArray<ActiveSnapshot | undefined>;
type SourceObservation = {
  readonly raw: Option.Option<string | undefined>;
  readonly metadata: Metadata | undefined;
  readonly beforeSource: ObservedPublications;
};
const MetadataJson = Schema.fromJsonString(Metadata);
const decodeMetadata = Schema.decodeUnknownOption(MetadataJson);
const encodeMetadata = Schema.encodeSync(MetadataJson);

type Config = Record<string, unknown>;

function asConfig(value: unknown): Config | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null ? (value as Config) : undefined;
}

function mergeConfig(base: Config, overrides: Config): Config {
  return Object.fromEntries([
    ...Object.entries(base),
    ...Object.entries(overrides).map(([key, value]) => {
      const previous = Object.hasOwn(base, key) ? asConfig(base[key]) : undefined;
      const next = asConfig(value);
      return [key, previous && next ? mergeConfig(previous, next) : value];
    }),
  ]);
}

function parseConfigOverride(assignment: string): Config {
  try {
    return parseToml(assignment);
  } catch {
    // Codex treats an unquoted value that is not TOML as a string.
    const equals = assignment.indexOf("=");
    if (equals < 0) throw new Error("Missing Codex config value");
    return parseToml(
      `${assignment.slice(0, equals)} = ${encodeString(assignment.slice(equals + 1).trim())}`,
    );
  }
}

function hasOpenAiProviderOverride(config: Config) {
  if (config.model_providers === undefined) return false;
  const providers = asConfig(config.model_providers);
  if (!providers) return true;
  if (!Object.hasOwn(providers, "openai")) return false;
  const openai = asConfig(providers.openai);
  if (!openai) return true;
  return Object.entries(openai).some(
    ([key, value]) =>
      (key !== "base_url" && key !== "model_catalog_url") ||
      typeof value !== "string" ||
      value.trim() !== "",
  );
}

function effectiveCodexConfig(homeConfig: Config, launchArgs: string | undefined) {
  let config = homeConfig;
  let profileFlag: string | undefined;
  const args = tokenizeCliArgs(launchArgs);
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "--") break;
    if (arg === "--oss" || arg === "--local-provider" || arg.startsWith("--local-provider=")) {
      return undefined;
    }
    if (arg === "--config-profile" || arg.startsWith("--config-profile=")) {
      // Separate profile files are outside the legacy config.toml overlay.
      return undefined;
    }
    if (arg === "-p" || arg === "--profile") {
      profileFlag = args[++index] ?? "";
    } else if (arg.startsWith("--profile=") || arg.startsWith("-p")) {
      profileFlag = arg.startsWith("--profile=")
        ? arg.slice(10)
        : arg.slice(arg.startsWith("-p=") ? 3 : 2);
    } else if (arg === "-c" || arg === "--config") {
      config = mergeConfig(config, parseConfigOverride(args[++index] ?? ""));
    } else if (arg.startsWith("--config=") || arg.startsWith("-c")) {
      const offset = arg.startsWith("--config=") ? 9 : arg.startsWith("-c=") ? 3 : 2;
      config = mergeConfig(config, parseConfigOverride(arg.slice(offset)));
    }
  }
  // Reserved provider definitions are validated at the top level before profiles are resolved.
  if (hasOpenAiProviderOverride(config)) return undefined;
  const profile = profileFlag ?? config.profile;
  if (profile === undefined) return config;
  if (typeof profile !== "string" || profile.length === 0) return undefined;
  const profiles = asConfig(config.profiles);
  const selected =
    profiles && Object.hasOwn(profiles, profile) ? asConfig(profiles[profile]) : undefined;
  return selected ? mergeConfig(config, selected) : undefined;
}

function usesDefaultCatalog(config: Config) {
  return (
    (config.model_provider === undefined || config.model_provider === "openai") &&
    config.model_catalog_json === undefined &&
    config.openai_base_url === undefined &&
    config.chatgpt_base_url === undefined &&
    !hasOpenAiProviderOverride(config) &&
    (config.cli_auth_credentials_store === undefined ||
      config.cli_auth_credentials_store === "file") &&
    config.forced_chatgpt_workspace_id === undefined
  );
}

interface IsolationConfigInput {
  readonly setupMode: CodexSettings["setupMode"];
  readonly launchArgs?: string | undefined;
  readonly environment?: NodeJS.ProcessEnv | undefined;
  readonly configToml?: string | undefined;
  readonly systemConfigToml?: string | undefined;
}

function resolveIsolationConfig(input: IsolationConfigInput) {
  if (input.setupMode === "managed") return undefined;
  if (
    Object.entries(input.environment ?? {}).some(
      ([key, value]) => CUSTOM_ROUTE_ENV_KEYS.has(key.toLowerCase()) && Boolean(value?.trim()),
    )
  ) {
    return undefined;
  }
  try {
    const system = input.systemConfigToml === undefined ? {} : parseToml(input.systemConfigToml);
    const home = input.configToml === undefined ? {} : parseToml(input.configToml);
    const effective = effectiveCodexConfig(mergeConfig(system, home), input.launchArgs);
    return effective && usesDefaultCatalog(effective) ? { home, effective } : undefined;
  } catch {
    return undefined;
  }
}

export function shouldIsolateCodexModelCatalog(input: IsolationConfigInput): boolean {
  return resolveIsolationConfig(input) !== undefined;
}

function sha256(text: string) {
  return NodeCrypto.createHash("sha256").update(text).digest("hex");
}

function rustOption(value: string | undefined) {
  return value === undefined ? "None" : "Some(" + encodeString(value) + ")";
}

function lengthPrefixedDigest(fields: readonly (string | Uint8Array)[]) {
  const digest = NodeCrypto.createHash("sha256");
  const length = Buffer.alloc(8);
  for (const field of fields) {
    length.writeBigUInt64LE(
      BigInt(typeof field === "string" ? Buffer.byteLength(field) : field.length),
    );
    digest.update(length);
    digest.update(field);
  }
  return digest.digest("hex");
}

const readCatalogAccount = Effect.fn("CodexModelCatalogCache.readCatalogAccount")(function* (
  authPath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const text = yield* fs.readFileString(authPath).pipe(Effect.option);
  if (Option.isNone(text)) return undefined;
  const auth = decodeAuth(text.value);
  if (Option.isNone(auth) || auth.value.OPENAI_API_KEY) return undefined;
  const mode = auth.value.auth_mode ?? "chatgpt";
  if (mode !== "chatgpt" && mode !== "chatgptAuthTokens") return undefined;
  const accountId = auth.value.tokens?.account_id;
  const jwt = auth.value.tokens?.id_token;
  const payload = jwt && /^[\w-]+\.[\w-]+\.[\w-]+$/u.test(jwt) ? jwt.split(".")[1] : undefined;
  if (!accountId || !payload) return undefined;
  const claims = decodeClaims(Buffer.from(payload, "base64url").toString("utf8"));
  if (Option.isNone(claims)) return undefined;
  const owner = claims.value[OPENAI_AUTH_CLAIM];
  if (
    owner?.chatgpt_account_is_fedramp ||
    (owner?.chatgpt_account_id && owner.chatgpt_account_id !== accountId)
  )
    return undefined;
  const user = owner?.chatgpt_user_id ?? owner?.user_id ?? undefined;
  const email = claims.value.email ?? claims.value[OPENAI_PROFILE_CLAIM]?.email ?? undefined;
  if (!user && !email) return undefined;
  const rawPlan = owner?.chatgpt_plan_type ?? undefined;
  const plan = rawPlan === "hc" ? "enterprise" : rawPlan === "education" ? "edu" : rawPlan;
  if (
    [accountId, user, email, plan].some(
      (value) => value !== undefined && !/^[\x20-\x7e]+$/u.test(value),
    )
  ) {
    return undefined;
  }
  const ownerFields = [
    mode === "chatgpt" ? "Some(Chatgpt)" : "Some(ChatgptAuthTokens)",
    rustOption(accountId),
    rustOption(user),
    rustOption(email),
    "Some(" + (planVariants.get(plan ?? "") ?? "Unknown") + ")",
    rustOption(plan),
  ];
  return {
    fingerprint: lengthPrefixedDigest(ownerFields),
    matchBuild: (
      source: Pick<Revision, "clientVersion" | "buildVersion" | "identitySha256">,
      ...observedBuilds: ReadonlyArray<string | undefined>
    ) => {
      if (!source.identitySha256 || !/^\d+\.\d+\.\d+$/u.test(source.clientVersion))
        return undefined;
      const candidates = [
        source.buildVersion,
        ...observedBuilds,
        source.clientVersion,
        ...(publishedCatalogBuilds.get(source.clientVersion) ?? []),
      ];
      return candidates.find(
        (build) =>
          build !== undefined &&
          codexBuildVersionPattern.exec(build)?.[1] === source.clientVersion &&
          source.identitySha256 ===
            sha256(
              lengthPrefixedDigest([
                "models-cache-v1",
                "OpenAI",
                "https://chatgpt.com/backend-api/codex",
                Buffer.alloc(8),
                Uint8Array.of(1),
                Uint8Array.of(0),
                ...ownerFields,
                Uint8Array.of(0),
                Buffer.of(1, 0, 0, 0, 0, 0, 0, 0),
                "version",
                build,
              ]),
            ),
      );
    },
  };
});

const readSourceContents = Effect.fn("CodexModelCatalogCache.readSourceContents")(function* (
  sourcePath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const read = yield* fs.readFileString(sourcePath).pipe(
    Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
    Effect.option,
  );
  if (Option.isNone(read)) return { kind: "unreadable" } as const;
  const text = read.value;
  if (text === undefined) return { kind: "unavailable" } as const;
  const parsed = decodeSource(text);
  if (Option.isNone(parsed)) {
    return Option.isSome(decodeJson(text))
      ? ({ kind: "revoked" } as const)
      : ({ kind: "unavailable" } as const);
  }
  if (parsed.value.models.length === 0) return { kind: "revoked" } as const;
  return {
    kind: "ready",
    text,
    models: parsed.value.models,
    fetchedAt: parsed.value.fetched_at ?? "",
    clientVersion: parsed.value.client_version ?? "",
    ...(parsed.value.identity ? { identitySha256: sha256(parsed.value.identity) } : {}),
  } as const;
});

const readSource = Effect.fn("CodexModelCatalogCache.readSource")(function* (sourcePath: string) {
  const fs = yield* FileSystem.FileSystem;
  const catalog = yield* readSourceContents(sourcePath);
  if (catalog.kind !== "ready") return catalog;
  const stat = yield* fs.stat(sourcePath).pipe(Effect.option);
  if (Option.isNone(stat) || Number(stat.value.size) !== Buffer.byteLength(catalog.text)) {
    return { kind: "unavailable" } as const;
  }
  const source: Revision = {
    fetchedAt: catalog.fetchedAt,
    clientVersion: catalog.clientVersion,
    mtimeMs: Option.getOrUndefined(stat.value.mtime)?.getTime() ?? 0,
    size: Number(stat.value.size),
    documentSha256: sha256(catalog.text),
    ...(catalog.identitySha256 ? { identitySha256: catalog.identitySha256 } : {}),
  };
  return {
    kind: "ready",
    source,
    models: catalog.models,
  } as const;
});
type ReadySource = Extract<Effect.Success<ReturnType<typeof readSource>>, { kind: "ready" }>;

function sameSource(a: Revision, b: Revision) {
  return a.documentSha256 === b.documentSha256 && a.mtimeMs === b.mtimeMs && a.size === b.size;
}

function samePublication(a: ActiveSnapshot, b: ActiveSnapshot) {
  return (
    a.publicationId === b.publicationId &&
    a.baselineRevocationEpoch === b.baselineRevocationEpoch &&
    a.baselineRevocationFence === b.baselineRevocationFence &&
    a.activeSnapshotFile === b.activeSnapshotFile &&
    a.contentSha256 === b.contentSha256 &&
    sameSource(a.source, b.source)
  );
}

function compareSourceFreshness(a: Revision, b: Revision) {
  const aTime = Date.parse(a.fetchedAt);
  const bTime = Date.parse(b.fetchedAt);
  if (Number.isFinite(aTime) && Number.isFinite(bTime) && aTime !== bTime) {
    return aTime - bTime;
  }
  const versionOrder = a.clientVersion.localeCompare(b.clientVersion, "en", { numeric: true });
  return versionOrder || a.mtimeMs - b.mtimeMs;
}

function normalizePath(value: string, platform: NodeJS.Platform) {
  return platform === "win32" ? value.replaceAll("/", "\\").toLowerCase() : value;
}

const readBinaryFingerprint = Effect.fn("CodexModelCatalogCache.readBinaryFingerprint")(
  function* (executablePath: string) {
    const fs = yield* FileSystem.FileSystem;
    const realExecutablePath = yield* fs.realPath(executablePath);
    const info = yield* fs.stat(realExecutablePath);
    if (info.type !== "File" || Number(info.size) === 0) return undefined;
    return {
      realExecutablePath,
      fingerprint: localBinaryFingerprint({
        info,
        realExecutablePath,
        extra: Option.getOrUndefined(info.birthtime)?.getTime().toString() ?? null,
      }),
    };
  },
  Effect.orElseSucceed(() => undefined),
);

function npmCodexBinary(
  entry: string,
  platform: NodeJS.Platform,
  arch: NodeJS.Architecture,
  path: Path.Path,
) {
  const targetArch = arch === "x64" ? "x86_64" : arch === "arm64" ? "aarch64" : undefined;
  if (!targetArch) return undefined;
  const targetOs =
    platform === "win32"
      ? "pc-windows-msvc"
      : platform === "darwin"
        ? "apple-darwin"
        : platform === "linux"
          ? "unknown-linux-musl"
          : undefined;
  if (!targetOs) return undefined;
  let vendor = path.join(path.dirname(entry), "..", "vendor");
  try {
    const manifest = NodeModule.createRequire(entry).resolve(
      "@openai/codex-" + platform + "-" + arch + "/package.json",
    );
    vendor = path.join(path.dirname(manifest), "vendor");
  } catch {
    // Older distributions ship the platform payload inside the main package.
  }
  return path.join(
    vendor,
    targetArch + "-" + targetOs,
    "bin",
    platform === "win32" ? "codex.exe" : "codex",
  );
}

function readDirectWindowsShimTarget(text: string, shimPath: string, path: Path.Path) {
  const powershell = path.extname(shimPath).toLowerCase() === ".ps1";
  const command = powershell
    ? text.trim()
    : text
        .trim()
        .replace(/^@?echo off\s*\r?\n/iu, "")
        .trim();
  const target = (
    powershell ? /^&\s+"([^"\r\n]+\.exe)"\s+@args$/iu : /^@?"([^"\r\n]+\.exe)"\s+%\*$/iu
  ).exec(command)?.[1];
  if (target === undefined) return undefined;
  const relative = (powershell ? /^\$PSScriptRoot[/\\](.*)$/iu : /^%~dp0[/\\]?(.*)$/iu).exec(
    target,
  )?.[1];
  const executable =
    relative && !path.isAbsolute(relative) && !/[%$!\x60^]/u.test(relative)
      ? path.resolve(path.dirname(shimPath), relative)
      : path.isAbsolute(target) && !/[%$!\x60^]/u.test(target)
        ? target
        : undefined;
  return executable && path.basename(executable).toLowerCase() === "codex.exe"
    ? executable
    : undefined;
}

// Published launchers whose native payload layout has been verified.
const npmCodexEntrypointDigests: ReadonlySet<string> = new Set([
  "e14fc83739c13c1074b12bd1acce4010c893c7f6fbfc1593b4a31d74cabb57af", // 0.166.0
  "2df5872e22d0da48d1a4bcc4791ce30ae7e00f9b9214b2dd261ba6d9baae590b", // 0.174.0
]);

function readNpmWindowsShimEntry(text: string, shimPath: string, path: Path.Path) {
  const powershell = path.extname(shimPath).toLowerCase() === ".ps1";
  const comment = powershell ? /^#/u : /^(?:@?rem(?:\s|$)|::)/iu;
  const lines = text.split(/\r?\n/u).map((line) => line.trim());
  if (
    lines.some(
      (line) =>
        comment.test(line) && (powershell ? /^#requires\b/iu.test(line) : /[&|<>^]/u.test(line)),
    )
  )
    return undefined;
  const script = lines
    .filter((line) => line && !comment.test(line))
    .map((line) => line.replace(/[ \t]+/gu, " "))
    .join("\n")
    .toLowerCase();
  const js = "node_modules\\@openai\\codex\\bin\\codex.js";
  const target = '"%dp0%\\' + js + '"';
  const npmHead = [
    "@echo off",
    "goto start",
    ":find_dp0",
    "set dp0=%~dp0",
    "exit /b",
    ":start",
    "setlocal",
    "call :find_dp0",
    'if exist "%dp0%\\node.exe" (',
    'set "_prog=%dp0%\\node.exe"',
    ") else (",
    'set "_prog=node"',
  ];
  const npmTail = "endlocal & goto #_undefined_# 2>nul || title %comspec% & ";
  const pathFilter = "set pathext=%pathext:;.js;=;%";
  const run = ('"%_prog%" ' + target + " %*").toLowerCase();
  const oldNpm = [...npmHead, pathFilter, ")", npmTail + run].join("\n");
  const npm = [...npmHead, ")", npmTail + pathFilter + " & " + run].join("\n");

  if (!powershell) {
    if (script === oldNpm || script === npm) return path.join(path.dirname(shimPath), js);
    const direct = /^@?(?:"node(?:\.exe)?"|node(?:\.exe)?) "%~dp0[/\\]([.\w+@/\\-]+)" %\*$/iu.exec(
      script,
    )?.[1];
    const pnpm =
      /^@setlocal\n@if exist "%~dp0\\node\.exe" \(\n"%~dp0\\node\.exe" "%~dp0\\([.\w+@/\\-]+)" %\*\n\) else \(\n@set pathext=%pathext:;\.js;=;%\nnode "%~dp0\\\1" %\*\n\)$/iu.exec(
        script,
      )?.[1];
    const relative = direct ?? pnpm;
    return relative &&
      !path.isAbsolute(relative) &&
      /(?:^|[/\\])@openai[/\\]codex[/\\]bin[/\\]codex\.js$/iu.test(relative)
      ? path.resolve(path.dirname(shimPath), relative)
      : undefined;
  }

  const psTarget = '"$basedir/node_modules/@openai/codex/bin/codex.js"';
  const psNpm = [
    "$basedir=split-path $myinvocation.mycommand.definition -parent",
    '$exe=""',
    'if ($psversiontable.psversion -lt "6.0" -or $iswindows) {',
    '$exe=".exe"',
    "}",
    "$ret=0",
    'if (test-path "$basedir/node$exe") {',
    "if ($myinvocation.expectinginput) {",
    '$input | & "$basedir/node$exe" ' + psTarget + " $args",
    "} else {",
    '& "$basedir/node$exe" ' + psTarget + " $args",
    "}",
    "$ret=$lastexitcode",
    "} else {",
    "if ($myinvocation.expectinginput) {",
    '$input | & "node$exe" ' + psTarget + " $args",
    "} else {",
    '& "node$exe" ' + psTarget + " $args",
    "}",
    "$ret=$lastexitcode",
    "}",
    "exit $ret",
  ];
  return script === psNpm.join("\n") ? path.join(path.dirname(shimPath), js) : undefined;
}

function isVoltaShimDirectory(directory: string, env: NodeJS.ProcessEnv, path: Path.Path) {
  const readEnv = (name: string) =>
    Object.entries(env).find(([key]) => key.toUpperCase() === name)?.[1];
  const voltaHome = readEnv("VOLTA_HOME");
  const localAppData = readEnv("LOCALAPPDATA");
  const normalized = normalizePath(directory, "win32");
  return (
    (voltaHome && normalized === normalizePath(path.join(voltaHome, "bin"), "win32")) ||
    (localAppData && normalized === normalizePath(path.join(localAppData, "Volta", "bin"), "win32"))
  );
}

const resolveBinary = Effect.fn("CodexModelCatalogCache.resolveBinary")(function* (
  command: string,
  env: NodeJS.ProcessEnv,
) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const platform = yield* HostProcess.Platform;
  const resolveExecutable = yield* SpawnExecutableResolution;
  const resolved = yield* Effect.promise(async () => resolveExecutable(command, platform, env));
  if (!resolved || !path.isAbsolute(resolved)) return undefined;

  const launcher = yield* readBinaryFingerprint(resolved);
  if (!launcher) return undefined;
  const extension = path.extname(resolved).toLowerCase();
  const isWindowsScript = platform === "win32" && [".cmd", ".bat", ".ps1"].includes(extension);
  const npmEntry = /[/\\]@openai[/\\]codex[/\\]bin[/\\]codex\.js$/iu;
  let entryPath = npmEntry.test(launcher.realExecutablePath)
    ? launcher.realExecutablePath
    : undefined;
  let targetPath: string | undefined;
  if (isWindowsScript) {
    const text = yield* fs.readFileString(launcher.realExecutablePath).pipe(Effect.option);
    if (Option.isNone(text)) return undefined;
    targetPath = readDirectWindowsShimTarget(text.value, resolved, path);
    if (!targetPath) entryPath = readNpmWindowsShimEntry(text.value, resolved, path);
    if (!targetPath && !entryPath) return undefined;
  }

  const entry = entryPath ? yield* readBinaryFingerprint(entryPath) : undefined;
  if (entryPath && !entry) return undefined;
  if (entry) {
    const entryText = yield* fs.readFileString(entry.realExecutablePath).pipe(Effect.option);
    if (Option.isNone(entryText) || !npmCodexEntrypointDigests.has(sha256(entryText.value)))
      return undefined;
    targetPath = npmCodexBinary(
      entry.realExecutablePath,
      platform,
      yield* HostProcess.Architecture,
      path,
    );
  }
  if (entry && !targetPath) return undefined;
  const target = targetPath ? yield* readBinaryFingerprint(targetPath) : undefined;
  if (targetPath && !target) return undefined;
  const realExecutablePath = target?.realExecutablePath ?? launcher.realExecutablePath;
  const directory = path.dirname(realExecutablePath);
  if (
    platform === "win32" &&
    (isVoltaShimDirectory(directory, env, path) ||
      (yield* fs
        .exists(path.join(directory, "volta-shim.exe"))
        .pipe(Effect.orElseSucceed(() => true))))
  ) {
    return undefined;
  }
  if (
    yield* isLauncherExecutable({
      realExecutablePath,
      platform,
      fs,
      path,
    })
  )
    return undefined;
  // Pin the native payload so validation and app-server cannot dispatch to different targets.
  return {
    executablePath: target?.realExecutablePath ?? resolved,
    realExecutablePath,
    fingerprint: sha256(
      [launcher.fingerprint, entry?.fingerprint ?? "", target?.fingerprint ?? ""].join("\0"),
    ),
  };
});
type ResolvedBinary = NonNullable<Effect.Success<ReturnType<typeof resolveBinary>>>;

function processIsAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

const removeEmptyDirectory = (directory: string) =>
  Effect.promise(() => NodeFSP.rmdir(directory).catch(() => undefined));

const acquireLock = Effect.fn("CodexModelCatalogCache.acquireLock")(function* (
  cacheDir: string,
  key: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const lockPath = path.join(cacheDir, key + ".lock");
  const releaseOwner = (owner: string) =>
    fs
      .remove(path.join(lockPath, owner), { force: true })
      .pipe(Effect.ignore, Effect.andThen(removeEmptyDirectory(lockPath)));
  const owner = process.pid + "-" + NodeCrypto.randomUUID();
  const candidate = yield* fs.makeTempDirectoryScoped({
    directory: cacheDir,
    prefix: ".tmp-lock-",
  });
  yield* fs.writeFileString(path.join(candidate, owner), "").pipe(Effect.uninterruptible);
  for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt++) {
    let owners = yield* fs.readDirectory(lockPath).pipe(Effect.option);
    if (Option.isNone(owners) || owners.value.length === 0) {
      if (Option.isSome(owners)) yield* removeEmptyDirectory(lockPath);
      const acquired = yield* Effect.acquireRelease(
        // The owner marker must be visible at the same time as the lock.
        fs.rename(candidate, lockPath),
        () => releaseOwner(owner),
      ).pipe(Effect.option);
      if (Option.isSome(acquired)) return true;
      owners = yield* fs.readDirectory(lockPath).pipe(Effect.option);
    }
    if (Option.isSome(owners)) {
      let recovered = false;
      for (const entry of owners.value) {
        const match = /^([1-9]\d*)-[a-f0-9-]{36}$/u.exec(entry);
        const pid = Number(match?.[1]);
        if (Number.isSafeInteger(pid) && pid <= 0xffffffff && !processIsAlive(pid)) {
          yield* releaseOwner(entry);
          recovered = true;
        }
      }
      if (recovered) continue;
    }
    if (attempt + 1 < LOCK_ATTEMPTS) yield* Effect.sleep(LOCK_RETRY_DELAY);
  }
  return false;
});

const writeAtomicText = Effect.fn("CodexModelCatalogCache.writeAtomicText")(function* (
  target: string,
  content: string,
  canReplace?: Effect.Effect<boolean, never, FileSystem.FileSystem | Path.Path>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const temp = path.join(path.dirname(target), ".tmp-" + NodeCrypto.randomUUID());
  return yield* fs.writeFileString(temp, content).pipe(
    Effect.andThen(canReplace ?? Effect.succeed(true)),
    Effect.flatMap((allowed) =>
      allowed ? fs.rename(temp, target).pipe(Effect.as(true)) : Effect.succeed(false),
    ),
    // A native rename must settle before interruption can release the lock.
    Effect.uninterruptible,
    Effect.ensuring(fs.remove(temp, { force: true }).pipe(Effect.ignore)),
  );
});

const writeMetadata = (
  metaPath: string,
  meta: Metadata,
  canReplace?: Effect.Effect<boolean, never, FileSystem.FileSystem | Path.Path>,
) => writeAtomicText(metaPath, encodeMetadata(meta), canReplace);

const readSnapshot = Effect.fn("CodexModelCatalogCache.readSnapshot")(function* (
  cacheDir: string,
  key: string,
  active: ActiveSnapshot | undefined,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!active || !/^[a-f0-9]{64}$/u.test(active.contentSha256)) return undefined;
  const filename = key + "-" + active.contentSha256.slice(0, 16) + ".json";
  if (active.activeSnapshotFile !== filename) return undefined;
  const target = path.join(cacheDir, filename);
  const content = yield* fs.readFileString(target).pipe(Effect.option);
  return Option.isSome(content) &&
    content.value.length > 0 &&
    sha256(content.value) === active.contentSha256
    ? target
    : undefined;
});

type Validation = "valid" | "incompatible" | "transient";

const collectValidationOutput = (limit: number) =>
  Stream.runFold(
    () => "",
    (content: string, chunk: string) => content + chunk.slice(0, limit - content.length),
  );

function reportsCatalogSchemaError(stderr: string) {
  return (
    /\bfailed to (?:parse|deserialize) model_catalog_json\b/iu.test(stderr) ||
    /\bmodel_catalog_json\b[^\r\n]*(?:json parse error|unknown variant|missing field|invalid type)\b/iu.test(
      stderr,
    )
  );
}

const validateCatalog = Effect.fn("CodexModelCatalogCache.validateCatalog")(function* (
  binary: ResolvedBinary,
  candidate: string,
  cacheDir: string,
  environment: NodeJS.ProcessEnv,
): Effect.fn.Return<
  Validation,
  never,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const home = path.join(cacheDir, ".validate-home-" + NodeCrypto.randomUUID());
  const env = Object.fromEntries(
    Object.entries(environment).filter(([key]) => key.toLowerCase() !== "codex_home"),
  );
  env.CODEX_HOME = home;
  const validate = Effect.gen(function* () {
    yield* fs.makeDirectory(home).pipe(Effect.uninterruptible);
    const command = yield* resolveSpawnCommand(
      binary.executablePath,
      ["-c", "model_catalog_json=" + encodeString(candidate), "debug", "models"],
      { env, extendEnv: false },
    );
    const handle = yield* spawner.spawn(
      ChildProcess.make(command.command, command.args, {
        env,
        extendEnv: false,
        shell: command.shell,
      }),
    );
    const [code, stdout, stderr] = yield* Effect.all(
      [
        handle.exitCode,
        handle.stdout.pipe(Stream.decodeText(), collectValidationOutput(VALIDATION_MAX_BYTES)),
        handle.stderr.pipe(Stream.decodeText(), collectValidationOutput(VALIDATION_STDERR_LIMIT)),
      ],
      { concurrency: "unbounded" },
    );
    if (code !== 0) return reportsCatalogSchemaError(stderr) ? "incompatible" : "transient";
    const parsed = decodeCatalog(stdout);
    return Option.isSome(parsed) && parsed.value.models.length > 0 ? "valid" : "transient";
  }).pipe(Effect.scoped, Effect.timeout(VALIDATION_TIMEOUT));
  const outcome = yield* validate.pipe(
    Effect.ensuring(fs.remove(home, { recursive: true, force: true }).pipe(Effect.ignore)),
    Effect.forkScoped,
    Effect.flatMap(Fiber.await),
    Effect.scoped,
  );
  return Exit.isSuccess(outcome) ? outcome.value : "transient";
});

interface SnapshotInput {
  readonly stateDir: string;
  readonly codexHome: string;
  readonly cwd?: string | null | undefined;
  readonly binaryPath: string;
  readonly setupMode: CodexSettings["setupMode"];
  readonly launchArgs?: string | undefined;
  readonly environment?: NodeJS.ProcessEnv | undefined;
  readonly runningBuildVersion?: string | undefined;
  readonly systemConfigPath?: string | undefined;
}

export interface CodexModelCatalogSnapshot {
  readonly executablePath: string;
  readonly catalogPath: string;
}

type Decision =
  | {
      readonly kind: "use";
      readonly snapshot: CodexModelCatalogSnapshot;
      readonly authFingerprint: string;
      readonly buildVersions: ReadonlyArray<string | undefined>;
      readonly active: ActiveSnapshot;
      readonly observedPublications: ObservedPublications;
    }
  | {
      readonly kind: "validate";
      readonly source: ReadySource;
      readonly authFingerprint: string;
      readonly revocationFence: string | undefined;
      readonly revocationEpoch: string | undefined;
      readonly observedPublications: ObservedPublications;
    };

const findProjectRoot = Effect.fn("CodexModelCatalogCache.findProjectRoot")(function* (
  cwd: string,
  markers: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (markers.length === 0) return undefined;
  for (let directory = cwd; ; directory = path.dirname(directory)) {
    for (const marker of markers) {
      const markerPath = path.resolve(directory, marker);
      const info = yield* fs.stat(markerPath).pipe(Effect.option);
      if (Option.isNone(info)) continue;
      if (
        marker === ".git" &&
        info.value.type === "Directory" &&
        !(yield* fs.exists(path.join(markerPath, "HEAD")).pipe(Effect.orElseSucceed(() => false)))
      )
        continue;
      return directory;
    }
    if (path.dirname(directory) === directory) return undefined;
  }
});

const readGitPointer = Effect.fn("CodexModelCatalogCache.readGitPointer")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const info = yield* fs.lstat(file).pipe(Effect.option);
  if (Option.isNone(info) || info.value.type !== "File" || Number(info.value.size) > 4_096)
    return "";
  return (yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => ""))).trim();
});

const gitTrustRoot = Effect.fn("CodexModelCatalogCache.gitTrustRoot")(function* (checkout: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dotGit = path.join(checkout, ".git");
  const info = yield* fs.stat(dotGit).pipe(Effect.option);
  if (Option.isSome(info) && info.value.type === "Directory") return checkout;
  const pointer = yield* readGitPointer(dotGit);
  const target = /^gitdir:[ \t]*(.+)$/u.exec(pointer)?.[1];
  if (!target) return undefined;
  const targetDir = path.resolve(checkout, target);
  const targetInfo = yield* fs.lstat(targetDir).pipe(Effect.option);
  if (Option.isNone(targetInfo) || targetInfo.value.type !== "Directory") return undefined;
  const gitDir = yield* fs.realPath(targetDir).pipe(Effect.orElseSucceed(() => ""));
  if (!gitDir || path.basename(path.dirname(gitDir)) !== "worktrees") return undefined;
  const commonDir = path.dirname(path.dirname(gitDir));
  const [registration, common] = yield* Effect.all(
    [readGitPointer(path.join(gitDir, "gitdir")), readGitPointer(path.join(gitDir, "commondir"))],
    { concurrency: "unbounded" },
  );
  if (!registration || !common || path.basename(path.resolve(gitDir, registration)) !== ".git")
    return undefined;
  const main = path.dirname(commonDir);
  const mainDotGit = path.join(main, ".git");
  const mainPointer = /^gitdir:[ \t]*(.+)$/u.exec(yield* readGitPointer(mainDotGit))?.[1];
  const resolved = yield* Effect.all([
    fs.realPath(path.dirname(path.resolve(gitDir, registration))),
    fs.realPath(checkout),
    fs.realPath(path.resolve(gitDir, common)),
    fs.realPath(mainPointer ? path.resolve(main, mainPointer) : mainDotGit),
  ]).pipe(Effect.option);
  if (Option.isNone(resolved)) return undefined;
  const [registered, current, linkedCommon, ownedCommon] = resolved.value;
  return registered === current && linkedCommon === commonDir && ownedCommon === commonDir
    ? main
    : undefined;
});

function projectTrustEntries(config: Config) {
  return Object.entries(asConfig(config.projects) ?? {}).flatMap(([directory, value]) => {
    const trust = asConfig(value)?.trust_level;
    return trust === "trusted" || trust === "untrusted" ? [[directory, trust] as const] : [];
  });
}

function usesDefaultProjectCatalog(text: string) {
  try {
    return usesDefaultCatalog(parseToml(text));
  } catch {
    return false;
  }
}

const readTrustedProjectConfigs = Effect.fn("CodexModelCatalogCache.readTrustedProjectConfigs")(
  function* (home: Config, effective: Config, input: SnapshotInput) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const platform = yield* HostProcess.Platform;
    const entries = [...projectTrustEntries(home), ...projectTrustEntries(effective)].filter(
      ([directory]) => path.isAbsolute(directory),
    );
    const key = (directory: string) => normalizePath(path.resolve(directory), platform);
    const trustLevels = new Map(entries.map(([directory, trust]) => [key(directory), trust]));
    const directories = new Map(
      entries.flatMap(([directory, trust]) =>
        trust === "trusted" ? [[key(directory), directory] as const] : [],
      ),
    );

    if (input.cwd && directories.size > 0) {
      const current = path.resolve(input.cwd);
      const declaredMarkers = effective.project_root_markers;
      if (
        declaredMarkers !== undefined &&
        (!Array.isArray(declaredMarkers) ||
          !declaredMarkers.every((marker) => typeof marker === "string"))
      )
        return false;
      const checkout = yield* findProjectRoot(current, [".git"]);
      const projectRoot =
        (declaredMarkers === undefined
          ? checkout
          : yield* findProjectRoot(current, declaredMarkers)) ?? current;
      const trustFor = (directory: string) =>
        fs.realPath(directory).pipe(
          Effect.map((real) => trustLevels.get(key(real)) ?? trustLevels.get(key(directory))),
          Effect.orElseSucceed(() => trustLevels.get(key(directory))),
        );
      let rootTrust = yield* trustFor(projectRoot);
      if (rootTrust === undefined && checkout) {
        const repo = yield* gitTrustRoot(checkout);
        if (repo) rootTrust = yield* trustFor(repo);
      }
      for (let directory = current; ; directory = path.dirname(directory)) {
        if (((yield* trustFor(directory)) ?? rootTrust) === "trusted") {
          directories.set(key(directory), directory);
        }
        if (directory === projectRoot || path.dirname(directory) === directory) break;
      }
    }

    if (directories.size === 0) return true;
    const realHome = yield* fs
      .realPath(input.codexHome)
      .pipe(Effect.orElseSucceed(() => input.codexHome));
    for (const directory of directories.values()) {
      const dotCodex = path.join(directory, ".codex");
      const info = yield* fs
        .stat(dotCodex)
        .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined));
      if (info?.type !== "Directory") continue;
      if ((yield* fs.realPath(dotCodex).pipe(Effect.orElseSucceed(() => dotCodex))) === realHome)
        continue;
      const text = yield* fs
        .readFileString(path.join(dotCodex, "config.toml"))
        .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined));
      if (text !== undefined && !usesDefaultProjectCatalog(text)) return false;
    }
    return true;
  },
);

const readIsolationConfig = Effect.fn("CodexModelCatalogCache.readIsolationConfig")(
  function* (input: SnapshotInput, environment: NodeJS.ProcessEnv, systemConfigPath: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const readConfig = (file: string) =>
      fs
        .readFileString(file)
        .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined));
    const [systemConfigToml, configToml] = yield* Effect.all(
      [readConfig(systemConfigPath), readConfig(path.join(input.codexHome, "config.toml"))],
      { concurrency: "unbounded" },
    );
    const config = resolveIsolationConfig({ ...input, systemConfigToml, configToml, environment });
    return (
      config !== undefined &&
      (yield* readTrustedProjectConfigs(config.home, config.effective, input))
    );
  },
  Effect.orElseSucceed(() => false),
);

const knownFolderScript = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class CodexProgramData {
  [DllImport("shell32.dll")]
  public static extern int SHGetKnownFolderPath(ref Guid id, uint flags, IntPtr token, out IntPtr path);
}
'@
$id = [Guid]'62AB5D82-FDC1-4DC3-A9DD-070D1D495D97'
$buffer = [IntPtr]::Zero
try {
  $status = [CodexProgramData]::SHGetKnownFolderPath([ref]$id, 0, [IntPtr]::Zero, [ref]$buffer)
  if ($status -lt 0) {
    [Console]::WriteLine("native-error:$status")
  } elseif ($status -eq 0 -and $buffer -ne [IntPtr]::Zero) {
    [Console]::WriteLine('path:' + [Runtime.InteropServices.Marshal]::PtrToStringUni($buffer))
  }
} finally {
  [Runtime.InteropServices.Marshal]::FreeCoTaskMem($buffer)
}
`;

export const resolveCodexSystemConfigPath = Effect.fn(
  "CodexModelCatalogCache.resolveSystemConfigPath",
)(function* () {
  if ((yield* HostProcess.Platform) !== "win32") return "/etc/codex/config.toml";
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const hostEnvironment = yield* HostProcess.Environment;
  const windowsDirectory = Object.entries(hostEnvironment).find(
    ([key]) => key.toLowerCase() === "systemroot",
  )?.[1];
  const powershell = path.join(
    windowsDirectory && path.isAbsolute(windowsDirectory) ? windowsDirectory : "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  const knownFolder = yield* Effect.gen(function* () {
    const child = yield* spawner.spawn(
      ChildProcess.make(powershell, [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-WindowStyle",
        "Hidden",
        "-Command",
        knownFolderScript,
      ]),
    );
    const [code, stdout] = yield* Effect.all(
      [
        child.exitCode,
        child.stdout.pipe(Stream.decodeText(), collectValidationOutput(4096)),
        child.stderr.pipe(Stream.runDrain),
      ],
      { concurrency: "unbounded" },
    );
    if (code !== 0 || stdout.length >= 4096) return undefined;
    const result = stdout.replace(/\r?\n$/u, "");
    const nativeError = /^native-error:(-[1-9]\d{0,9})$/u.exec(result)?.[1];
    if (nativeError && Number(nativeError) >= -2147483648) return "C:\\ProgramData";
    const directory = /^path:([^\r\n\0]+)$/u.exec(result)?.[1];
    return directory &&
      /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+(?:[\\/]|$))/iu.test(directory) &&
      path.isAbsolute(directory)
      ? directory
      : undefined;
  }).pipe(
    Effect.scoped,
    Effect.timeout("5 seconds"),
    Effect.orElseSucceed(() => undefined),
  );
  return knownFolder === undefined
    ? undefined
    : path.join(knownFolder, "OpenAI", "Codex", "config.toml");
});

export const makeCodexSystemConfigPathResolver = Effect.fn(
  "CodexModelCatalogCache.makeSystemConfigPathResolver",
)(function* () {
  const confirmed = yield* SynchronizedRef.make<string | undefined>(undefined);
  return SynchronizedRef.modifyEffect(confirmed, (cached) =>
    cached !== undefined
      ? Effect.succeed([cached, cached])
      : resolveCodexSystemConfigPath().pipe(Effect.map((resolved) => [resolved, resolved])),
  );
});

export const resolveCodexModelCatalogSnapshot = Effect.fn("CodexModelCatalogCache.resolveSnapshot")(
  function* (input: SnapshotInput) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const platform = yield* HostProcess.Platform;
    const environment = input.environment ?? (yield* HostProcess.Environment);
    const systemConfigPath = input.systemConfigPath ?? (yield* resolveCodexSystemConfigPath());
    if (systemConfigPath === undefined) return undefined;
    if (!(yield* readIsolationConfig(input, environment, systemConfigPath))) return undefined;
    const command = input.binaryPath.trim() || "codex";
    const binary = yield* resolveBinary(command, environment);
    if (!binary) return undefined;

    const cacheDir = path.join(input.stateDir, "caches", "codex-model-catalog");
    const home = yield* fs.realPath(input.codexHome);
    const key = sha256(
      [normalizePath(home, platform), normalizePath(binary.realExecutablePath, platform)].join(
        "\0",
      ),
    ).slice(0, 16);
    const metaPath = path.join(cacheDir, key + ".meta.json");
    const fencePath = path.join(cacheDir, key + "-revocation.epoch");
    const sourcePath = path.join(home, "models_cache.json");
    const authPath = path.join(home, "auth.json");
    yield* fs.makeDirectory(cacheDir, { recursive: true });

    const readMetadata = fs.readFileString(metaPath).pipe(
      Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
      Effect.option,
    );
    const readFence = fs.readFileString(fencePath).pipe(
      Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
      Effect.option,
    );
    const advanceFence = Effect.fn("CodexModelCatalogCache.advanceFence")(function* () {
      const epoch = NodeCrypto.randomUUID();
      yield* writeAtomicText(fencePath, epoch).pipe(Effect.ignore);
      return epoch;
    });
    const parseMetadata = (text: string | undefined) => Option.getOrUndefined(decodeMetadata(text));
    const observeSource = Effect.fn("CodexModelCatalogCache.observeSource")(function* <A, R>(
      read: Effect.Effect<A, never, R>,
      known: ObservedPublications = [],
    ) {
      const before = parseMetadata(Option.getOrUndefined(yield* readMetadata));
      const value = yield* read;
      const raw = yield* readMetadata;
      const observation: SourceObservation = {
        raw,
        metadata: parseMetadata(Option.getOrUndefined(raw)),
        beforeSource: [...known, before?.active, before?.pending],
      };
      return { value, observation };
    });
    const revocationPath = (active: ActiveSnapshot) => {
      const id =
        active.publicationId && /^[0-9a-f-]{36}$/u.test(active.publicationId)
          ? active.publicationId
          : sha256(encodeLegacyActiveSnapshot(active));
      return path.join(cacheDir, key + "-revoked-" + id + ".flag");
    };
    const isRevoked = (active: ActiveSnapshot) =>
      fs.exists(revocationPath(active)).pipe(Effect.orElseSucceed(() => true));
    const publicationIsLive = Effect.fn("CodexModelCatalogCache.publicationIsLive")(function* (
      active: ActiveSnapshot,
    ) {
      if (!active.confirmed || (yield* isRevoked(active))) return false;
      const fence = yield* readFence;
      return Option.isSome(fence) && fence.value === (active.baselineRevocationFence ?? undefined);
    });
    const markRevoked = (active: ActiveSnapshot) =>
      fs
        .writeFileString(revocationPath(active), "", { flag: "wx" })
        .pipe(Effect.uninterruptible, Effect.ignore);
    const clearMetadata = (metadata: Metadata) =>
      writeMetadata(metaPath, metadata).pipe(
        // A failed pointer replacement must still revoke the previous pointer.
        Effect.catch(() => fs.remove(metaPath, { force: true }).pipe(Effect.ignore)),
      );

    const readPublicationSourceState = Effect.fn(
      "CodexModelCatalogCache.readPublicationSourceState",
    )(function* (
      active: ActiveSnapshot,
      fingerprint: string | null,
      previous: ActiveSnapshot | undefined,
    ) {
      const account = yield* readCatalogAccount(authPath);
      const source = yield* readSource(sourcePath);
      if (source.kind === "revoked") return "revoked" as const;
      if (source.kind !== "ready") return "changed" as const;
      if (!account || account.fingerprint !== fingerprint) return "changed" as const;
      if (
        !account.matchBuild(
          source.source,
          active.source.buildVersion,
          previous?.source.buildVersion,
          input.runningBuildVersion,
        )
      )
        return "revoked" as const;
      return sameSource(active.source, source.source) ? ("matches" as const) : ("changed" as const);
    });

    const compareAndSetMetadata = Effect.fn("CodexModelCatalogCache.compareAndSetMetadata")(
      function* (
        expected: string | undefined,
        next: Metadata,
        active: ActiveSnapshot | undefined,
        expectedFence: string | undefined,
      ) {
        if (!(yield* acquireLock(cacheDir, key).pipe(Effect.orElseSucceed(() => false))))
          return false;
        const current = yield* readMetadata;
        if (Option.isNone(current)) return false;
        const previous = parseMetadata(current.value);
        if (previous?.revocationEpoch !== parseMetadata(expected)?.revocationEpoch)
          return "revoked" as const;
        if (current.value !== expected) return false;
        if (active && (yield* isRevoked(active))) return "revoked" as const;
        const before = yield* readFence;
        if (Option.isNone(before) || before.value !== expectedFence) return "revoked" as const;
        const publishing =
          next.active?.publicationId !== active?.publicationId ? next.active : undefined;
        if (!publishing) {
          const written = yield* writeMetadata(metaPath, next).pipe(
            Effect.orElseSucceed(() => false),
          );
          return written ? next : false;
        }
        const { active: _nextActive, ...nextFields } = next;
        const baseline: Metadata = previous ?? nextFields;
        const { active: oldActive, pending: _oldPending, ...oldFields } = baseline;
        const retained = oldActive?.confirmed ? { ...oldFields, active: oldActive } : oldFields;
        const verifySource = readPublicationSourceState(
          publishing,
          next.authFingerprint,
          oldActive,
        ).pipe(
          Effect.tap((state) =>
            state === "revoked" && oldActive ? markRevoked(oldActive) : Effect.void,
          ),
        );
        const canReplace = Effect.gen(function* () {
          const state = yield* verifySource;
          if (state === "revoked") {
            yield* clearMetadata({
              authFingerprint: next.authFingerprint,
              binaryFingerprint: next.binaryFingerprint,
              revocationEpoch: yield* advanceFence(),
            });
          }
          return state === "matches";
        });
        const rollback = Effect.fn("CodexModelCatalogCache.rollbackPublication")(function* (
          epoch: string | undefined,
        ) {
          yield* markRevoked(publishing);
          if (oldActive?.confirmed && !(yield* isRevoked(oldActive))) {
            yield* writeMetadata(metaPath, retained).pipe(Effect.ignore);
          } else {
            yield* clearMetadata({
              authFingerprint: next.authFingerprint,
              binaryFingerprint: next.binaryFingerprint,
              revocationEpoch: epoch ?? NodeCrypto.randomUUID(),
            });
          }
        }, Effect.uninterruptible);
        return yield* Effect.gen(function* () {
          const staged = { ...retained, pending: { ...publishing, confirmed: false } };
          const committed = yield* writeMetadata(metaPath, staged, canReplace).pipe(Effect.option);
          if (Option.isNone(committed)) return false;
          if (!committed.value) return "revoked" as const;
          const after = yield* readFence;
          const fenceMatches = Option.isSome(after) && after.value === expectedFence;
          const confirmed =
            fenceMatches &&
            (yield* writeMetadata(
              metaPath,
              next,
              Effect.gen(function* () {
                if (yield* isRevoked(publishing)) return false;
                return (yield* verifySource) === "matches";
              }),
            ).pipe(Effect.orElseSucceed(() => false)));
          if (!confirmed || (yield* isRevoked(publishing))) {
            yield* rollback(Option.getOrUndefined(after));
            return "revoked" as const;
          }
          return next;
        }).pipe(
          Effect.onInterrupt(() =>
            Effect.gen(function* () {
              const current = parseMetadata(Option.getOrUndefined(yield* readMetadata));
              if (
                (current?.pending && samePublication(current.pending, publishing)) ||
                (current?.active && samePublication(current.active, publishing))
              ) {
                yield* rollback(expectedFence);
              }
            }),
          ),
        );
      },
      Effect.scoped,
    );
    const readRevocationSourceState = Effect.fn("CodexModelCatalogCache.readRevocationSourceState")(
      function* (metadata: Metadata | undefined) {
        const account = yield* readCatalogAccount(authPath);
        const source = yield* readSourceContents(sourcePath);
        if (source.kind !== "ready") return source.kind;
        if (!account) return "unreadable" as const;
        return account.matchBuild(
          source,
          input.runningBuildVersion,
          metadata?.active?.source.buildVersion,
          metadata?.pending?.source.buildVersion,
          metadata?.failure?.source.buildVersion,
        )
          ? ("ready" as const)
          : ("revoked" as const);
      },
    );

    const invalidate = Effect.fn("CodexModelCatalogCache.invalidate")(function* (
      observation: SourceObservation,
      next: Metadata,
      sourceRevoked: boolean,
    ) {
      if (Option.isNone(observation.raw)) return;
      const expected = observation.raw.value;
      const previous = observation.metadata;
      const confirmed = previous?.active?.confirmed ? previous.active : undefined;
      const pending =
        previous?.pending ?? (previous?.active?.confirmed === false ? previous.active : undefined);
      const recheckTarget =
        sourceRevoked &&
        confirmed !== undefined &&
        !observation.beforeSource.some(
          (initial) =>
            initial &&
            (confirmed.publicationId === undefined
              ? samePublication(confirmed, initial)
              : confirmed.publicationId === initial.publicationId),
        );
      const observedState =
        sourceRevoked && (recheckTarget || pending)
          ? yield* readRevocationSourceState(previous)
          : undefined;
      const targetActive = !recheckTarget || observedState === "revoked" ? confirmed : undefined;
      const targetPending = observedState !== "ready" ? pending : undefined;
      if (!targetActive && !targetPending && (confirmed || pending)) return;
      if (
        !sourceRevoked &&
        (yield* readCatalogAccount(authPath))?.fingerprint === previous?.authFingerprint
      )
        return;
      if (targetPending) yield* markRevoked(targetPending);
      if (targetActive) yield* markRevoked(targetActive);

      if (!(yield* acquireLock(cacheDir, key).pipe(Effect.orElseSucceed(() => false)))) return;
      const current = yield* readMetadata;
      if (Option.isNone(current)) return;
      const metadata = parseMetadata(current.value);
      const { active: currentActive, pending: currentPending, ...fields } = metadata ?? next;
      if (current.value !== undefined && !metadata) return;
      if (
        (targetActive || targetPending) &&
        metadata?.authFingerprint !== previous?.authFingerprint
      )
        return;
      if (
        !sourceRevoked &&
        ((yield* readCatalogAccount(authPath))?.fingerprint === metadata?.authFingerprint ||
          (!targetActive && !targetPending && current.value !== expected))
      )
        return;
      const state = sourceRevoked ? yield* readRevocationSourceState(metadata) : undefined;
      const matchesPending = (publication: ActiveSnapshot | undefined) =>
        targetPending && publication && samePublication(publication, targetPending);
      const removeActive =
        matchesPending(currentActive) ||
        (targetActive &&
          currentActive &&
          samePublication(currentActive, targetActive) &&
          (!recheckTarget || state === "revoked"));
      const removePending = matchesPending(currentPending);
      if (
        !removeActive &&
        !removePending &&
        (currentActive || currentPending || targetActive || targetPending)
      )
        return;
      const keepActive = removeActive ? undefined : currentActive;
      const keepPending = removePending ? undefined : currentPending;
      if (keepActive || keepPending) {
        yield* writeMetadata(metaPath, {
          ...fields,
          ...(keepActive ? { active: keepActive } : {}),
          ...(keepPending ? { pending: keepPending } : {}),
        }).pipe(Effect.ignore);
        return;
      }
      const advance =
        sourceRevoked && (state === "revoked" || state === "unavailable" || targetPending);
      if (!removeActive && !removePending && sourceRevoked && !advance) return;
      const revocationEpoch = advance ? yield* advanceFence() : metadata?.revocationEpoch;
      yield* clearMetadata({
        ...next,
        ...(revocationEpoch === undefined ? {} : { revocationEpoch }),
      });
    }, Effect.scoped);

    const publishFile = Effect.fn("CodexModelCatalogCache.publishFile")(function* (
      candidatePath: string,
      target: string,
    ) {
      if (!(yield* acquireLock(cacheDir, key).pipe(Effect.orElseSucceed(() => false)))) return;
      if (!(yield* fs.exists(target).pipe(Effect.orElseSucceed(() => true)))) {
        yield* fs.rename(candidatePath, target).pipe(Effect.uninterruptible, Effect.ignore);
      }
    }, Effect.scoped);

    const decide = Effect.fn("CodexModelCatalogCache.decide")(function* (
      validated:
        | (Extract<Decision, { kind: "validate" }> & {
            readonly candidatePath: string;
            readonly contentSha256: string;
            readonly result: Validation;
          })
        | undefined,
    ): Effect.fn.Return<Decision | undefined, never, FileSystem.FileSystem | Path.Path> {
      if (!(yield* readIsolationConfig(input, environment, systemConfigPath))) return undefined;
      const currentBinary = yield* resolveBinary(command, environment);
      if (!currentBinary || currentBinary.fingerprint !== binary.fingerprint) return undefined;

      const fence = yield* readFence;
      if (Option.isNone(fence)) return undefined;
      const {
        value: [account, shared],
        observation,
      } = yield* observeSource(
        Effect.all([readCatalogAccount(authPath), readSource(sourcePath)], {
          concurrency: "unbounded",
        }),
        validated?.observedPublications,
      );
      const { metadata: meta, raw: observed } = observation;
      let observedPublications = [...observation.beforeSource, meta?.active, meta?.pending];
      const revocationEpoch = fence.value ?? meta?.revocationEpoch;
      const base = {
        authFingerprint: account?.fingerprint ?? null,
        binaryFingerprint: binary.fingerprint,
        ...(revocationEpoch === undefined ? {} : { revocationEpoch }),
      } satisfies Metadata;

      if (shared.kind === "revoked") {
        yield* invalidate(observation, base, true);
        return undefined;
      }
      if (Option.isNone(observed)) return undefined;
      if (!account || (meta && meta.authFingerprint !== account.fingerprint)) {
        if (meta && meta.authFingerprint !== base.authFingerprint)
          yield* invalidate(observation, base, false);
        return undefined;
      }

      if (shared.kind === "unreadable") return undefined;
      const buildVersion =
        shared.kind === "ready"
          ? account.matchBuild(
              shared.source,
              meta?.active?.source.buildVersion,
              meta?.pending?.source.buildVersion,
              meta?.failure?.source.buildVersion,
              input.runningBuildVersion,
            )
          : undefined;
      if (shared.kind === "ready" && !buildVersion) {
        yield* invalidate(observation, base, true);
        return undefined;
      }
      if (
        validated &&
        (validated.revocationFence !== fence.value ||
          validated.revocationEpoch !== meta?.revocationEpoch)
      ) {
        return undefined;
      }

      const recorded =
        meta?.active &&
        account.matchBuild(meta.active.source, input.runningBuildVersion) &&
        (yield* publicationIsLive(meta.active))
          ? meta.active
          : undefined;
      const active = meta?.binaryFingerprint === binary.fingerprint ? recorded : undefined;
      const use = (catalogPath: string | undefined, selected = active): Decision | undefined =>
        catalogPath && selected
          ? {
              kind: "use",
              snapshot: { executablePath: binary.executablePath, catalogPath },
              authFingerprint: account.fingerprint,
              buildVersions: [buildVersion, selected.source.buildVersion],
              active: selected,
              observedPublications: [...observedPublications, selected],
            }
          : undefined;
      const existing = yield* readSnapshot(cacheDir, key, active);
      if (shared.kind === "unavailable") return use(existing);
      const revision = { ...shared.source, ...(buildVersion ? { buildVersion } : {}) };
      if (
        (recorded && compareSourceFreshness(recorded.source, revision) > 0) ||
        (active && existing && sameSource(active.source, revision))
      ) {
        return use(existing);
      }

      const failure = meta?.binaryFingerprint === binary.fingerprint ? meta.failure : undefined;
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      if (
        failure &&
        sameSource(failure.source, revision) &&
        (failure.retryAfterMs === undefined || now < failure.retryAfterMs)
      ) {
        return use(existing);
      }
      if (!validated)
        return {
          kind: "validate",
          source: { ...shared, source: revision },
          authFingerprint: account.fingerprint,
          revocationFence: fence.value,
          revocationEpoch: meta?.revocationEpoch,
          observedPublications,
        };
      if (
        validated.authFingerprint !== account.fingerprint ||
        !sameSource(validated.source.source, revision)
      ) {
        return use(existing);
      }

      if (validated.result !== "valid") {
        const cachedFailure = yield* compareAndSetMetadata(
          observed.value,
          {
            ...base,
            ...(active && existing ? { active } : {}),
            failure: {
              source: revision,
              ...(validated.result === "transient"
                ? { retryAfterMs: now + TRANSIENT_RETRY_MS }
                : {}),
            },
          },
          active,
          fence.value,
        );
        return cachedFailure === "revoked" ? undefined : use(existing);
      }

      const { contentSha256 } = validated;
      const activeSnapshotFile = key + "-" + contentSha256.slice(0, 16) + ".json";
      const nextSnapshot = {
        activeSnapshotFile,
        contentSha256,
        source: revision,
        publicationId: NodeCrypto.randomUUID(),
        confirmed: true,
        baselineRevocationEpoch: validated.revocationEpoch ?? null,
        baselineRevocationFence: validated.revocationFence ?? null,
      };
      const target = path.join(cacheDir, activeSnapshotFile);
      let published = yield* readSnapshot(cacheDir, key, nextSnapshot);
      if (!published) {
        yield* publishFile(validated.candidatePath, target);
        published = yield* readSnapshot(cacheDir, key, nextSnapshot);
      }
      if (!published) return use(existing);

      const {
        value: [latestAccount, latestSource],
        observation: latestObservation,
      } = yield* observeSource(
        Effect.all([readCatalogAccount(authPath), readSource(sourcePath)]),
        observedPublications,
      );
      const latestMeta = latestObservation.metadata;
      observedPublications = [
        ...latestObservation.beforeSource,
        latestMeta?.active,
        latestMeta?.pending,
      ];
      const latestAuthFingerprint = latestAccount?.fingerprint ?? null;
      const latestBase = { ...base, authFingerprint: latestAuthFingerprint };
      if (latestSource.kind === "revoked") {
        yield* invalidate(latestObservation, latestBase, true);
        return undefined;
      }
      if (latestAccount?.fingerprint !== account.fingerprint) {
        if (latestMeta && latestMeta.authFingerprint !== latestAuthFingerprint)
          yield* invalidate(latestObservation, latestBase, false);
        return undefined;
      }
      if (
        latestSource.kind === "ready" &&
        !latestAccount.matchBuild(
          latestSource.source,
          revision.buildVersion,
          latestMeta?.active?.source.buildVersion,
          latestMeta?.pending?.source.buildVersion,
        )
      ) {
        yield* invalidate(latestObservation, latestBase, true);
        return undefined;
      }
      if (latestSource.kind !== "ready" || !sameSource(latestSource.source, revision))
        return undefined;
      const committed = yield* compareAndSetMetadata(
        observed.value,
        { ...base, active: nextSnapshot },
        active,
        fence.value,
      );
      if (committed === "revoked") return undefined;
      return committed && committed.active ? use(published, committed.active) : use(existing);
    });

    let decision = yield* decide(undefined);
    if (decision?.kind === "validate") {
      const pending = decision;
      const candidatePath = path.join(
        cacheDir,
        ".candidate-" + key + "-" + NodeCrypto.randomUUID() + ".json",
      );
      decision = yield* Effect.gen(function* () {
        const catalogJson = encodeCatalog({ models: pending.source.models });
        yield* fs.writeFileString(candidatePath, catalogJson).pipe(Effect.uninterruptible);
        const result = yield* validateCatalog(binary, candidatePath, cacheDir, environment);
        return yield* decide({
          ...pending,
          candidatePath,
          result,
          contentSha256: sha256(catalogJson),
        });
      }).pipe(Effect.ensuring(fs.remove(candidatePath, { force: true }).pipe(Effect.ignore)));
    }
    if (decision?.kind !== "use") return undefined;
    const configPermitsIsolation = yield* readIsolationConfig(input, environment, systemConfigPath);
    const { value: latestSource, observation } = yield* observeSource(
      readSourceContents(sourcePath),
      decision.observedPublications,
    );
    const current = observation.metadata;
    const eligible =
      current?.active &&
      current.binaryFingerprint === binary.fingerprint &&
      current.authFingerprint === decision.authFingerprint &&
      samePublication(current.active, decision.active) &&
      (yield* publicationIsLive(current.active));
    const reread = yield* readMetadata;
    const stable = Option.isSome(reread) && reread.value === Option.getOrUndefined(observation.raw);
    // Account identity must be the last asynchronous check before returning a path.
    const latestAccount = yield* readCatalogAccount(authPath);
    const sameAccount = latestAccount?.fingerprint === decision.authFingerprint;
    if (
      latestSource.kind === "revoked" ||
      (latestSource.kind === "ready" &&
        sameAccount &&
        !latestAccount.matchBuild(
          latestSource,
          input.runningBuildVersion,
          ...decision.buildVersions,
          current?.active?.source.buildVersion,
          current?.pending?.source.buildVersion,
        ))
    ) {
      yield* invalidate(
        observation,
        {
          authFingerprint: latestAccount?.fingerprint ?? null,
          binaryFingerprint: binary.fingerprint,
        },
        true,
      );
      return undefined;
    }
    if (
      !eligible ||
      !stable ||
      !configPermitsIsolation ||
      !sameAccount ||
      latestSource.kind === "unreadable"
    )
      return undefined;
    return decision.snapshot;
  },
  Effect.orElseSucceed(() => undefined),
);
