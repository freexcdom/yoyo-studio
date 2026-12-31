import {
  type AgentToolsList,
  type AgentToolsMcpServer,
  type AgentToolsSkill,
  mcpServerTransportSummary,
  type ProjectId,
  type ProviderInstanceId,
  type ResolvedMcpServer,
  type ServerProvider,
  type ServerSettings,
  type ThreadToolOverrides,
} from "@t3tools/contracts";
import { applyThreadToolOverrides, isSkillDisabled } from "@t3tools/shared/agentTools";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";

import type { McpProviderSessionTools } from "@t3tools/provider-core/server/mcpSession";

import {
  extractSkillFolderSlug,
  isSkillMatchedByDisabledList,
  normalizeSkillDisableKey,
  resolveEffectiveDisabledSkills,
  resolveSkillActivationModeForSkill,
  type SkillPolicySettings,
} from "../skills/skillDisableFilter.ts";

export interface ResolveAgentToolsOptions {
  readonly providers?: ReadonlyArray<Pick<ServerProvider, "skills" | "workspaceSnapshots">>;
  readonly cwd?: string | null | undefined;
}

interface GroupedDiscoveredSkill {
  readonly name: string;
  readonly nameKey: string;
  readonly paths: ReadonlyArray<string>;
}

function buildThreadSkillOverrideMap(
  threadOverrides: ThreadToolOverrides | undefined,
): ReadonlyMap<string, boolean> {
  const map = new Map<string, boolean>();
  for (const [name, on] of Object.entries(threadOverrides?.skills ?? {})) {
    const key = normalizeSkillDisableKey(name);
    if (key.length > 0) {
      map.set(key, on);
    }
  }
  return map;
}

function evaluateGroupedSkillAvailability(
  skill: { readonly name: string; readonly nameKey: string; readonly paths: ReadonlyArray<string> },
  projectDisabledSkills: ReadonlyArray<string>,
  settings: SkillPolicySettings,
  projectId: ProjectId | null,
  threadOverrideByName: ReadonlyMap<string, boolean>,
): { readonly settingsEnabled: boolean; readonly enabled: boolean } {
  const legacyDisabled =
    isSkillDisabled(projectDisabledSkills, skill.name) ||
    skill.paths.some((path) =>
      isSkillMatchedByDisabledList({ name: skill.name, path }, projectDisabledSkills),
    );
  const policyMode = resolveSkillActivationModeForSkill({
    settings,
    name: skill.name,
    paths: skill.paths,
    projectId,
  });
  const settingsEnabled = !legacyDisabled && policyMode === "auto";
  const explicitOverride = threadOverrideByName.get(skill.nameKey);
  return {
    settingsEnabled,
    enabled: explicitOverride !== undefined ? explicitOverride : settingsEnabled,
  };
}

function collectDiscoveredSkills(
  providers: ReadonlyArray<Pick<ServerProvider, "skills" | "workspaceSnapshots">> | undefined,
  cwd: string | null | undefined,
): ReadonlyArray<GroupedDiscoveredSkill> {
  if (!providers || providers.length === 0) return [];
  const normalizedCwd = cwd?.trim() || null;
  const grouped = new Map<string, { name: string; nameKey: string; paths: string[] }>();
  for (const provider of providers) {
    const candidateLists: Array<
      ReadonlyArray<{
        readonly name: string;
        readonly path: string;
        readonly enabled: boolean;
        readonly disabledByPolicy?: boolean | undefined;
      }>
    > = [];
    const matchingWorkspace =
      normalizedCwd !== null
        ? provider.workspaceSnapshots?.find((snapshot) => snapshot.cwd === normalizedCwd)
        : undefined;
    if (matchingWorkspace) {
      candidateLists.push(matchingWorkspace.skills);
    } else {
      candidateLists.push(provider.skills);
      if (normalizedCwd === null && provider.workspaceSnapshots) {
        for (const workspace of provider.workspaceSnapshots) {
          candidateLists.push(workspace.skills);
        }
      }
    }
    for (const list of candidateLists) {
      for (const skill of list) {
        if (!skill.enabled && skill.disabledByPolicy !== true) continue;
        const nameKey = normalizeSkillDisableKey(skill.name);
        if (nameKey.length === 0) continue;
        let entry = grouped.get(nameKey);
        if (!entry) {
          entry = { name: skill.name, nameKey, paths: [] };
          grouped.set(nameKey, entry);
        }
        if (!entry.paths.includes(skill.path)) {
          entry.paths.push(skill.path);
        }
      }
    }
  }
  return [...grouped.values()];
}

function resolveDisabledSkillsWithThreadOverrides(input: {
  readonly projectDisabledSkills: ReadonlyArray<string>;
  readonly baseDisabledSkills: ReadonlyArray<string>;
  readonly settings: SkillPolicySettings;
  readonly projectId: ProjectId | null;
  readonly threadOverrides: ThreadToolOverrides | undefined;
  readonly providers:
    | ReadonlyArray<Pick<ServerProvider, "skills" | "workspaceSnapshots">>
    | undefined;
  readonly cwd: string | null | undefined;
}): ReadonlyArray<string> {
  const threadOverrideByName = buildThreadSkillOverrideMap(input.threadOverrides);
  const baseDisabledKeys = new Set(
    input.baseDisabledSkills.map(normalizeSkillDisableKey).filter((key) => key.length > 0),
  );
  const discoveredSkills = collectDiscoveredSkills(input.providers, input.cwd);

  const enabledNativeKeys = new Set<string>();
  for (const [key, on] of threadOverrideByName) {
    if (on) enabledNativeKeys.add(key);
  }

  const claimedBaseKeys = new Set<string>();
  const discoveredNameKeys = new Set<string>();
  const evaluatedSkills = discoveredSkills.map((skill) => {
    discoveredNameKeys.add(skill.nameKey);
    if (baseDisabledKeys.has(skill.nameKey)) {
      claimedBaseKeys.add(skill.nameKey);
    }
    for (const path of skill.paths) {
      const slug = extractSkillFolderSlug(path);
      if (!slug) continue;
      const slugKey = normalizeSkillDisableKey(slug);
      if (baseDisabledKeys.has(slugKey)) {
        claimedBaseKeys.add(slugKey);
      }
    }
    const availability = evaluateGroupedSkillAvailability(
      skill,
      input.projectDisabledSkills,
      input.settings,
      input.projectId,
      threadOverrideByName,
    );
    if (availability.enabled) {
      enabledNativeKeys.add(skill.nameKey);
    }
    return { skill, availability };
  });

  const seen = new Set<string>();
  const result: string[] = [];
  const append = (raw: string) => {
    const trimmed = raw.trim();
    const key = normalizeSkillDisableKey(trimmed);
    if (key.length === 0 || seen.has(key)) return;
    seen.add(key);
    result.push(trimmed);
  };

  for (const { skill, availability } of evaluatedSkills) {
    if (availability.enabled) continue;
    append(skill.name);
    const nameDirectlyDisabled =
      baseDisabledKeys.has(skill.nameKey) || threadOverrideByName.get(skill.nameKey) === false;
    for (const path of skill.paths) {
      const slug = extractSkillFolderSlug(path);
      if (!slug) continue;
      const slugKey = normalizeSkillDisableKey(slug);
      // Never emit a folder-slug alias that collides with another enabled skill's native name.
      if (enabledNativeKeys.has(slugKey)) continue;
      if (nameDirectlyDisabled || baseDisabledKeys.has(slugKey)) {
        append(slug);
      }
    }
  }

  for (const entry of input.baseDisabledSkills) {
    const key = normalizeSkillDisableKey(entry);
    if (key.length === 0 || claimedBaseKeys.has(key) || enabledNativeKeys.has(key)) continue;
    append(entry);
  }

  for (const [rawName, on] of Object.entries(input.threadOverrides?.skills ?? {})) {
    if (on) continue;
    const key = normalizeSkillDisableKey(rawName);
    if (key.length === 0 || discoveredNameKeys.has(key)) continue;
    append(rawName);
  }

  return result;
}

/**
 * A thread's tools from secret-materialized settings: project overrides, then
 * the thread's own, disabled servers dropped. The fingerprint covers the full
 * config (a rotated secret counts) and is only compared, never sent.
 */
export function resolveAgentTools(
  settings: ServerSettings,
  projectId: ProjectId | null,
  threadOverrides?: ThreadToolOverrides,
  options?: ResolveAgentToolsOptions,
): McpProviderSessionTools {
  const project = resolveProjectSettings(settings, projectId).settings;
  const baseDisabledSkills = resolveEffectiveDisabledSkills(
    project.disabledSkills,
    settings,
    projectId,
  );
  const effective = applyThreadToolOverrides(project, threadOverrides);
  const finalDisabledSkills = resolveDisabledSkillsWithThreadOverrides({
    projectDisabledSkills: project.disabledSkills,
    baseDisabledSkills,
    settings,
    projectId,
    threadOverrides,
    providers: options?.providers,
    cwd: options?.cwd,
  });
  const servers: ResolvedMcpServer[] = Object.entries(effective.mcpServers)
    .filter(([, server]) => server.enabled)
    .map(([name, server]) => ({
      name,
      transport: server.transport,
      ...(server.transport.type === "stdio" && settings.eagerMcpServers.includes(name)
        ? { eager: true }
        : {}),
    }))
    .toSorted((left, right) => left.name.localeCompare(right.name));
  return agentTools(servers, finalDisabledSkills);
}

export function agentTools(
  servers: ReadonlyArray<ResolvedMcpServer>,
  skills: ReadonlyArray<string>,
): McpProviderSessionTools {
  const disabledSkills = [...new Set(skills)].toSorted();
  const fingerprint =
    servers.length === 0 && disabledSkills.length === 0
      ? ""
      : JSON.stringify({ servers, disabledSkills });
  return { servers, disabledSkills, fingerprint };
}

const byName = (left: { readonly name: string }, right: { readonly name: string }) =>
  left.name.localeCompare(right.name);

/**
 * What a thread's sessions get, for a client to show. Skills come from the
 * providers' own scans; one a provider's config already turns off is left out,
 * since T3 can only add "off" rules.
 */
export function listAgentTools(input: {
  readonly settings: ServerSettings;
  readonly projectId: ProjectId | null;
  readonly overrides: ThreadToolOverrides | undefined;
  readonly providers: ReadonlyArray<ServerProvider>;
  /** The folder the thread's agents work in; its scanned skills replace the machine's, as in the composer. */
  readonly cwd?: string | undefined;
}): AgentToolsList {
  const project = resolveProjectSettings(input.settings, input.projectId).settings;
  const effective = applyThreadToolOverrides(project, input.overrides);
  const threadOverrideByName = buildThreadSkillOverrideMap(input.overrides);
  const projectEntries =
    input.projectId === null
      ? undefined
      : input.settings.projectSettingsOverrides[input.projectId]?.mcpServers;
  const mcpServers = Object.entries(project.mcpServers)
    .map(([name, server]): AgentToolsMcpServer => {
      const own = projectEntries !== undefined && Object.hasOwn(projectEntries, name);
      return {
        name,
        summary: mcpServerTransportSummary(server.transport),
        definedBy: own && projectEntries[name]!.transport !== undefined ? "project" : "settings",
        settingsEnabled: server.enabled,
        enabled: effective.mcpServers[name]!.enabled,
      };
    })
    .toSorted(byName);
  const skills = new Map<
    string,
    {
      name: string;
      nameKey: string;
      paths: string[];
      description?: string;
      providers: ProviderInstanceId[];
    }
  >();
  for (const provider of input.providers) {
    const workspace = provider.workspaceSnapshots?.find((snapshot) => snapshot.cwd === input.cwd);
    for (const skill of workspace?.skills ?? provider.skills) {
      // Retain only skills transitioned true -> false by T3's Skills Panel policy;
      // skills turned off natively inside the provider CLI stay omitted even if also in T3 policy.
      if (!skill.enabled && skill.disabledByPolicy !== true) continue;
      const key = normalizeSkillDisableKey(skill.name);
      const entry = skills.get(key) ?? {
        name: skill.name,
        nameKey: key,
        paths: [],
        ...(skill.description === undefined ? {} : { description: skill.description }),
        providers: [],
      };
      if (!entry.paths.includes(skill.path)) entry.paths.push(skill.path);
      if (!entry.providers.includes(provider.instanceId)) entry.providers.push(provider.instanceId);
      skills.set(key, entry);
    }
  }
  return {
    mcpServers,
    skills: [...skills.values()]
      .map((skill): AgentToolsSkill => {
        const { settingsEnabled, enabled } = evaluateGroupedSkillAvailability(
          skill,
          project.disabledSkills,
          input.settings,
          input.projectId,
          threadOverrideByName,
        );
        return {
          name: skill.name,
          ...(skill.description === undefined ? {} : { description: skill.description }),
          providers: skill.providers,
          settingsEnabled,
          enabled,
        };
      })
      .toSorted(byName),
  };
}
