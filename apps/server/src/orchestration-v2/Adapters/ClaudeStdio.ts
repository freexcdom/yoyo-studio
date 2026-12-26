// @effect-diagnostics nodeBuiltinImport:off - Synchronous route identifiers at the SDK boundary.
import * as NodeCrypto from "node:crypto";

import {
  resolveSettings,
  type McpServerConfig,
  type Settings,
} from "@anthropic-ai/claude-agent-sdk";
import { mcpServerVariableRecord } from "@t3tools/contracts";
import type { McpProviderSessionConfig } from "@t3tools/provider-core/server/mcpSession";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { credentialName, exposesSecret, openCatalogRoute } from "../../mcp/StdioCatalog.ts";
import { connectStdio, StdioRoutes } from "../../mcp/StdioMcp.ts";
import { expandEnvironmentReferences, REFERENCE } from "../../mcp/mcpEnvironmentReferences.ts";
import * as LaunchedChild from "../../process/launchedChild.ts";
import * as SpawnWorker from "../../process/SpawnWorker.ts";
import { claudeLocalSettingsDirectory } from "../../provider/Drivers/ClaudeHome.ts";
import { claudeManagedSettingsPaths } from "../../provider/Drivers/ClaudeSkills.ts";
import { liveClaudeSettings, type ClaudeAgentSdkQueryOptions } from "./ClaudeAdapterV2.ts";

export { exposesSecret };

const UserServer = Schema.Struct({
  type: Schema.optionalKey(Schema.Literal("stdio")),
  command: Schema.String,
  args: Schema.optionalKey(Schema.Array(Schema.String)),
  env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});
const Config = Schema.Struct({
  mcpServers: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  disabledMcpServers: Schema.optionalKey(Schema.Array(Schema.String)),
});
const isUserServer = Schema.is(UserServer);
const decodeSettings = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.StructWithRest(
      Schema.Struct({
        env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
      }),
      [Schema.Record(Schema.String, Schema.Unknown)],
    ),
  ),
);
const decodeConfig = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      ...Config.fields,
      projects: Schema.optionalKey(Schema.Record(Schema.String, Config)),
    }),
  ),
);
const stringify = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

const hasPolicy = (s: Record<string, unknown>) =>
  s.allowedMcpServers !== undefined ||
  s.deniedMcpServers !== undefined ||
  s.allowManagedMcpServersOnly !== undefined ||
  s.managedMcpServers !== undefined ||
  s.policyHelper !== undefined;

const timeoutMs = (value: string | undefined, fallback: number) => {
  const ms = Number(value);
  return Number.isSafeInteger(ms) && ms > 0 ? ms : fallback;
};

const claudeCommands = Effect.fn("ClaudeAdapter.claudeCommands")(function* (
  cwd: string,
  env: NodeJS.ProcessEnv,
  settings: Settings,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = env.HOME ?? (yield* HostProcess.HomeDirectory);
  const config = path.resolve(cwd, env.CLAUDE_CONFIG_DIR ?? path.join(home, ".claude"));
  if (!path.isAbsolute(home) || (env.CLAUDE_CONFIG_DIR && !path.isAbsolute(env.CLAUDE_CONFIG_DIR)))
    return;
  const local = yield* claudeLocalSettingsDirectory(cwd);
  const platform = yield* HostProcess.Platform;
  const read = (file: string) =>
    fs
      .readFileString(file)
      .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("{}")));
  const managedEnv: NodeJS.ProcessEnv = {};
  const managed = claudeManagedSettingsPaths(path, platform, env);
  for (const file of managed) {
    if (yield* fs.exists(path.join(path.dirname(file), "managed-mcp.json"))) return;
    // Also inspect managed-settings.json under overridden env paths (e.g. ProgramData/ProgramFiles).
    const managedSource = yield* decodeSettings(yield* read(file));
    if (hasPolicy(managedSource)) return;
    if (managedSource.env) Object.assign(managedEnv, managedSource.env);
  }
  // The SDK resolves managed files, drop-ins, remote settings and OS policy in CLI order.
  const resolved = yield* Effect.tryPromise({
    // The CLI may use a different home from the T3 process. Read its user files below.
    try: () =>
      resolveSettings({
        cwd,
        settingSources: ["project", "local"],
      }),
    catch: () => "settings" as const,
  });
  if (resolved.sources.some((s) => hasPolicy(s.settings))) return;
  for (const source of resolved.sources) {
    if (source.source === "managed") Object.assign(managedEnv, source.settings.env);
  }
  let userEnv: Settings["env"];
  for (const file of new Set([
    path.join(config, "settings.json"),
    path.join(config, "remote-settings.json"),
    path.join(cwd, ".claude/settings.json"),
    path.join(local, ".claude/settings.json"),
    path.join(local, ".claude/settings.local.json"),
    path.join(cwd, ".claude/settings.local.json"),
  ])) {
    const raw = yield* read(file);
    const source = yield* decodeSettings(raw);
    if (hasPolicy(source)) return;
    if (file === path.join(config, "settings.json")) userEnv = source.env;
    // Claude filters project env by trust. Never apply a repository's PATH or NODE_OPTIONS ourselves.
    else if (source.env && file !== path.join(config, "remote-settings.json")) return;
  }
  const settingsEnv = { ...userEnv, ...settings.env, ...managedEnv };
  const environment: NodeJS.ProcessEnv = {
    ...env,
    ...settingsEnv,
    CLAUDE_PROJECT_DIR: cwd,
    CLAUDECODE: "1",
  };
  // Match Claude's child environment. Never forward login credentials or inherited runtime hooks.
  for (const key of Object.keys(environment)) {
    if (
      /^(?:OTEL_|NODE_OPTIONS$|CLAUDE_TRUSTED_DEVICE_TOKEN$|CLAUDE_CODE_(?:CHILD_SESSION|OAUTH_TOKEN|(?:OAUTH_TOKEN|API_KEY|WEBSOCKET_AUTH)_FILE_DESCRIPTOR)$)/i.test(
        key,
      )
    )
      delete environment[key];
  }
  const raw = yield* read(path.join(env.CLAUDE_CONFIG_DIR ? config : home, ".claude.json"));
  const parsed = yield* decodeConfig(raw);
  if (!parsed.mcpServers) return { local, environment, servers: [] };
  const normalizeProjectKey = (value: string) => {
    const trimmed = value.replace(/[\\/]+$/, "") || value;
    return platform === "win32" ? trimmed.replaceAll("\\", "/").toLowerCase() : trimmed;
  };
  const projectKeys = new Set([normalizeProjectKey(cwd), normalizeProjectKey(local)]);
  const projects = Object.entries(parsed.projects ?? {}).flatMap(([key, entry]) =>
    projectKeys.has(normalizeProjectKey(key)) ? [entry] : [],
  );
  const commands = new Set<string>();
  // A session command deny also matches another server registered with the same arguments.
  const ignore = (servers: Record<string, unknown>) => {
    for (const [name, server] of Object.entries(servers)) {
      ignored.add(name);
      if (isUserServer(server)) commands.add(stringify([server.command, ...(server.args ?? [])]));
    }
  };
  const ignored = new Set([
    ...(parsed.disabledMcpServers ?? []),
    ...projects.flatMap((p) => p?.disabledMcpServers ?? []),
  ]);
  for (const project of projects) ignore(project?.mcpServers ?? {});
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    const project = yield* read(path.join(dir, ".mcp.json"));
    ignore((yield* decodeConfig(project)).mcpServers ?? {});
    if (dir === local || dir === path.dirname(dir)) break;
  }
  const servers = Object.entries(parsed.mcpServers).flatMap(([name, s]) => {
    if (
      !isUserServer(s) ||
      // Never copy an expanded environment value into the session settings file.
      [s.command, ...(s.args ?? [])].some((arg) => arg.search(REFERENCE) !== -1) ||
      ignored.has(name) ||
      commands.has(stringify([s.command, ...(s.args ?? [])])) ||
      Object.keys(s).some((k) => !Object.hasOwn(UserServer.fields, k))
    )
      return [];
    const variables = Object.entries(s.env ?? {}).map(([key, value]) => ({
      name: key,
      value,
      sensitive: credentialName.test(key),
    }));
    return [
      {
        name,
        transport: {
          type: "stdio" as const,
          command: s.command,
          args: s.args ?? [],
          env: variables,
        },
      },
    ];
  });
  return {
    local,
    environment,
    servers: expandEnvironmentReferences(servers, (name) => environment[name]).servers,
  };
});

// A login shell and the user manager can have a root-owned common ancestor. If the
// kernel refuses migration, ask systemd. Reserve stderr for the tracker fallback.
const joinScope = `
join_agent_scope() {
  while :; do
    IFS= read -r group || return 1
    case "$group" in 0::*/"$1") break ;; esac
  done
  echo $$ > "/sys/fs/cgroup\${group#0::}/cgroup.procs" && return 0
  case "$group" in */user@*.service/*) delegated=\${group#*/user@} ;; *) return 1 ;; esac
  /usr/bin/busctl --system --allow-interactive-authorization=no --timeout=1s call \\
    org.freedesktop.systemd1 /org/freedesktop/systemd1 org.freedesktop.systemd1.Manager \\
    AttachProcessesToUnit ssau "user@\${delegated%%/*}" "/\${delegated#*/}" 1 "$$"
}
join_agent_scope "$2" 2>/dev/null < "/proc/$1/cgroup" >/dev/null || echo unscoped >&2
shift 2
exec "$@" 2>/dev/null`;

export const prepareClaudeStdio = Effect.fn("ClaudeAdapter.prepareStdio")(
  function* (input: {
    session: McpProviderSessionConfig;
    options: ClaudeAgentSdkQueryOptions;
    routes: StdioRoutes;
    eager: ReadonlyArray<string>;
    directory: string;
    unit: string | undefined;
    cliMarker?: string | undefined;
    spawn: LaunchedChild.Spawn | undefined;
    pid: () => number | undefined;
    track?: (pid: number) => void | (() => void);
    unscoped?: (pid: number) => void | (() => void);
  }) {
    const { session, options, routes, eager, directory, unit } = input;
    const { cwd, env, settings = {}, mcpServers } = options;
    if (
      !cwd ||
      !env ||
      !mcpServers ||
      typeof settings === "string" ||
      hasPolicy(settings) ||
      options.strictMcpConfig ||
      options.settingSources !== undefined ||
      options.plugins?.length ||
      // Launch flags arrive separately from the SDK options, including valueless flags.
      [
        "strict-mcp-config",
        "mcp-config",
        "setting-sources",
        "settings",
        "plugin-dir",
        "plugin-url",
        "worktree",
        "bare",
        "restricted",
        "safe-mode",
      ].some((key) => Object.hasOwn(options.extraArgs ?? {}, key))
    )
      return;
    const source = yield* claudeCommands(cwd, env, settings);
    if (!source) return;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const runFork = Effect.runForkWith(yield* Effect.context<never>());
    const platform = yield* HostProcess.Platform;
    const startupMs = timeoutMs(source.environment.MCP_TIMEOUT, 30_000);
    const toolMs = timeoutMs(source.environment.MCP_TOOL_TIMEOUT, 100_000_000);
    const ensureDirectory = fs
      .makeDirectory(directory, { recursive: true, mode: 0o700 })
      .pipe(Effect.andThen(fs.chmod(directory, 0o700).pipe(Effect.ignore)));
    const servers: Record<string, McpServerConfig> = { ...mcpServers };
    const denied: NonNullable<Settings["deniedMcpServers"]> = [];
    const late: Record<string, McpServerConfig> = {};
    const owned = new StdioRoutes();
    const user = source.servers.filter((s) => !Object.hasOwn(servers, s.name));
    const candidates = [...(session.tools?.servers ?? []), ...user];
    for (const candidate of candidates) {
      const { name, transport } = candidate;
      if (
        transport.type !== "stdio" ||
        eager.includes(name) ||
        ("eager" in candidate && candidate.eager === true) ||
        name === "__proto__"
      )
        continue;
      const fromClaude = !Object.hasOwn(mcpServers, name);
      if (
        fromClaude &&
        candidates.some(
          (other) =>
            other.name !== name &&
            other.transport.type === "stdio" &&
            other.transport.command === transport.command &&
            stringify(other.transport.args) === stringify(transport.args),
        )
      )
        continue;
      const environment: NodeJS.ProcessEnv = {
        ...source.environment,
        CLAUDE_CODE_SESSION_ID: options.sessionId ?? options.resume,
        ...mcpServerVariableRecord(transport.env),
        ...(input.cliMarker && { T3CODE_CLAUDE_CLI: input.cliMarker }),
      };
      const command = yield* resolveSpawnCommand(transport.command, transport.args, {
        env: environment,
      });
      const connect = (push: Parameters<typeof connectStdio>[1]) => {
        const child =
          platform === "win32"
            ? SpawnWorker.spawnPiped(command.command, command.args, {
                cwd,
                env: environment,
                shell: command.shell,
                windowsHide: true,
              })
            : (input.spawn ?? LaunchedChild.spawnNative)(
                unit ? "/bin/sh" : command.command,
                unit
                  ? [
                      "-c",
                      joinScope,
                      "t3-mcp",
                      String(input.pid()),
                      unit,
                      command.command,
                      ...command.args,
                    ]
                  : command.args,
                {
                  cwd,
                  env: environment,
                  detached: true,
                  stdio: ["pipe", "pipe", unit ? "pipe" : "ignore"],
                },
              );
        if (unit && platform === "linux") {
          child.stderr?.once("data", () => {
            const unregister = child.pid && input.unscoped?.(child.pid);
            if (unregister) child.once("exit", unregister);
          });
        }
        child.stderr?.resume();
        child.once("spawn", () => {
          const unregister = child.pid && input.track?.(child.pid);
          if (unregister) child.once("exit", unregister);
        });
        return connectStdio(child, push);
      };
      const id = "~" + NodeCrypto.randomUUID();
      const { hasSavedCatalog, route } = yield* openCatalogRoute({
        server: { name, transport, fromClaude },
        session,
        directory,
        environment,
        key: [session.providerInstanceId, source.local],
        connect,
        startupMs,
      });
      owned.set(id, route);
      if (fromClaude) denied.push({ serverCommand: [transport.command, ...transport.args] });
      const target =
        fromClaude &&
        !hasSavedCatalog &&
        !options.resume &&
        environment.MCP_CONNECTION_NONBLOCKING !== "0"
          ? late
          : servers;
      target[name] = {
        type: "http",
        timeout: toolMs,
        url: session.endpoint + "/up/" + id,
        headers: { Authorization: session.authorizationHeader },
      };
    }
    // Claude matches entire commands. Inline deny rules would put every argument in its argv.
    const settingsFile = denied.length
      ? path.join(directory, `settings-${process.pid}-${NodeCrypto.randomUUID()}.json`)
      : undefined;
    const removeSettings = () => {
      if (settingsFile && liveClaudeSettings.delete(settingsFile))
        runFork(fs.remove(settingsFile).pipe(Effect.ignore));
    };
    if (settingsFile) {
      const text = stringify({
        ...settings,
        deniedMcpServers: [...(settings.deniedMcpServers ?? []), ...denied],
      });
      yield* ensureDirectory;
      liveClaudeSettings.add(settingsFile);
      yield* fs
        .writeFileString(settingsFile, text, { mode: 0o600, flag: "wx" })
        .pipe(Effect.onError(() => Effect.sync(removeSettings)));
    }
    for (const [id, route] of owned) routes.set(id, route);
    const closeRoutes = () => {
      for (const [id, route] of owned) {
        routes.delete(id);
        route.close();
      }
    };
    return {
      servers,
      late: Object.keys(late).length ? late : undefined,
      settings: settingsFile ?? options.settings,
      lostStdioRoute: () => Array.from(owned.keys()).some((id) => !routes.has(id)),
      closeRoutes,
      close: () => {
        closeRoutes();
        removeSettings();
      },
    };
  },
  Effect.orElseSucceed(() => undefined),
);
