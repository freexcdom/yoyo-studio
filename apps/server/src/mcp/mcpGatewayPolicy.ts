import type { ProjectId, ServerSettings, ThreadToolOverrides } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { McpGatewayUpstream } from "./McpGateway.ts";
import type { StdioServer } from "./StdioMcp.ts";
import { resolveEnvironmentReferences } from "./mcpEnvironmentReferences.ts";
import { resolveAgentTools } from "./resolveAgentTools.ts";

/** Key order can differ between a read and a copy; values can't. */
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, entry: unknown) =>
    entry !== null && typeof entry === "object" && !Array.isArray(entry)
      ? Object.fromEntries(
          Object.entries(entry as Record<string, unknown>).toSorted(([left], [right]) =>
            left.localeCompare(right),
          ),
        )
      : entry,
  );

export const sameMcpGatewayUpstream = (
  left: McpGatewayUpstream,
  right: McpGatewayUpstream,
): boolean => left.name === right.name && canonical(left.transport) === canonical(right.transport);

/**
 * Whether current settings still give a thread this server, configured exactly as it was routed with
 * (after expanding `${ENV_VAR}` references through the same path as session preparation).
 */
export const gatewayStillAllows = Effect.fn("McpGatewayPolicy.gatewayStillAllows")(function* (
  settings: ServerSettings,
  thread: {
    readonly projectId: ProjectId | null;
    readonly toolOverrides?: ThreadToolOverrides | undefined;
  } | null,
  upstream: McpGatewayUpstream | StdioServer,
  spawner: Option.Option<ChildProcessSpawner.ChildProcessSpawner["Service"]> = Option.none(),
) {
  if (!settings.mcpGatewayEnabled || thread === null) return false;
  // User-configured Claude servers live in ~/.claude.json (outside T3 settings) and remain
  // active until the gateway switch is turned off or the Claude session restarts.
  if ("fromClaude" in upstream && upstream.fromClaude) return true;
  const resolved = resolveAgentTools(settings, thread.projectId, thread.toolOverrides).servers.find(
    (candidate) => candidate.name === upstream.name,
  );
  if (!resolved || resolved.transport.type !== upstream.transport.type) return false;
  const expanded = yield* resolveEnvironmentReferences([resolved], spawner);
  const server = expanded.servers[0];
  if (!server || server.transport.type !== upstream.transport.type) return false;
  // The whole effective configuration, secrets included: a rotated or removed header or client
  // secret ends the route just as a new address does, so a route never outlives its credentials.
  return canonical(server.transport) === canonical(upstream.transport);
});

/**
 * The server the gateway would route this thread to under current settings, for one its session
 * doesn't route yet, such as one an agent just added. Undefined when the gateway wouldn't. Its
 * address may still hold `${NAME}` references; callers check it once they are expanded.
 */
export const gatewayCandidate = (
  settings: ServerSettings,
  thread: Parameters<typeof gatewayStillAllows>[1],
  name: string,
): McpGatewayUpstream | undefined => {
  if (!settings.mcpGatewayEnabled || thread === null) return undefined;
  const server = resolveAgentTools(settings, thread.projectId, thread.toolOverrides).servers.find(
    (candidate) => candidate.name === name,
  );
  return server?.transport.type === "http"
    ? { name: server.name, transport: server.transport }
    : undefined;
};
