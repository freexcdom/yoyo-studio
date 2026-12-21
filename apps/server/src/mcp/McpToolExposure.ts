import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type { McpInvocationScope } from "./McpInvocationContext.ts";

export const TOOL_SEARCH = "tool_search";

/** What a deferring client lists before it searches. Pi's extension declares the same three. */
const DIRECT_TOOLS: ReadonlySet<string> = new Set([
  "orchestrator_capabilities",
  "delegate_task",
  "task_status",
  TOOL_SEARCH,
]);

// Antigravity preloads a fixed catalogue. Keep image tools native and the rest searchable.
const COMPACT_TOOLS: ReadonlySet<string> = new Set([
  ...DIRECT_TOOLS,
  "task_cancel",
  "t3_thread_launch",
  "t3_thread_send",
  "t3_thread_read",
  "t3_thread_list",
  "t3_thread_wait",
  "schedule_task",
  "request_secret",
  "send_to_user",
  "device_list",
  "device_open",
  "device_close",
  "device_screenshot",
  "html_preview",
  "t3_preview_list",
  "t3_preview_close",
  "t3_workflow_get",
  "t3_workflow_save",
  "t3_role_hire",
  "t3_role_profile_get",
  "t3_role_profile_save",
]);

export const isCompactDirectTool = (name: string): boolean =>
  COMPACT_TOOLS.has(name) || name.startsWith("preview_");

const MAX_RESULTS = 10;
// Sessions that ended are never reported here, so keep only the newest.
const MAX_SESSIONS = 256;

export interface ListedTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema?: Readonly<Record<string, unknown>>;
}

export class McpToolExposure extends Context.Service<
  McpToolExposure,
  {
    /** Compact clients get schemas. Deferring clients also get a list-change notification. */
    readonly search: (
      providerSessionId: string,
      query: string,
      scope: McpInvocationScope,
    ) => Effect.Effect<ReadonlyArray<ListedTool>>;
    readonly isListed: (providerSessionId: string, tool: string) => boolean;
    readonly isAvailable: (
      name: string,
      scope: McpInvocationScope | undefined,
    ) => Effect.Effect<boolean>;
  }
>()("t3/mcp/McpToolExposure") {}

const score = (tool: ListedTool, terms: ReadonlyArray<string>) => {
  const name = tool.name.toLowerCase();
  const description = tool.description.toLowerCase();
  let total = 0;
  for (const term of terms) {
    if (term === name) total += 100;
    else if (name.includes(term)) total += 3;
    else if (description.includes(term)) total += 1;
  }
  return total;
};

export const make = (
  tools: () => ReadonlyArray<ListedTool>,
  announceListChanged: () => Effect.Effect<void>,
  isAvailable: McpToolExposure["Service"]["isAvailable"],
) => {
  const loaded = new Map<string, Set<string>>();
  const load = (providerSessionId: string, names: ReadonlyArray<string>) => {
    const listed = loaded.get(providerSessionId) ?? new Set<string>();
    loaded.delete(providerSessionId);
    loaded.set(providerSessionId, listed);
    for (const name of names) listed.add(name);
    for (const oldest of loaded.keys()) {
      if (loaded.size <= MAX_SESSIONS) break;
      loaded.delete(oldest);
    }
  };
  return McpToolExposure.of({
    search: Effect.fn("McpToolExposure.search")(function* (providerSessionId, query, scope) {
      const terms = query
        .toLowerCase()
        .split(/[^a-z0-9_]+/u)
        .filter(Boolean);
      const ranked = tools()
        .filter((tool) => tool.name !== TOOL_SEARCH)
        .map((tool) => ({ tool, score: score(tool, terms) }))
        .filter((match) => match.score > 0)
        .sort((a, b) => b.score - a.score);
      const available = yield* Effect.filter(ranked, ({ tool }) => isAvailable(tool.name, scope));
      const found = available.slice(0, MAX_RESULTS).map((match) => match.tool);
      if (scope.compactToolCatalog === true) return found;
      if (found.length > 0) {
        load(
          providerSessionId,
          found.map((tool) => tool.name),
        );
        yield* announceListChanged();
      }
      return found.map(({ name, description }) => ({ name, description }));
    }),
    isListed: (providerSessionId, tool) =>
      DIRECT_TOOLS.has(tool) || loaded.get(providerSessionId)?.has(tool) === true,
    isAvailable,
  });
};
