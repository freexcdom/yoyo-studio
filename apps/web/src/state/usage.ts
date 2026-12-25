import { useAtomValue } from "@effect/atom-react";
import {
  AuthDiagnosticsReadScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  USAGE_CONTRACT_VERSION,
  type EnvironmentId,
  type UsageAccessRequest,
  type UsageBreakdownInput,
  type UsageBreakdownResult,
  type UsageBucket,
  type UsageModelRatePerMillion,
  type UsageProjectBreakdown,
  type UsageProviderKind,
  type UsageSummary,
  type UsageSummaryInput,
} from "@t3tools/contracts";
import { refreshUsage, usageSummaryInput } from "@t3tools/client-runtime/state/usage";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import {
  resolveUsageAccess,
  unansweredUsageAccessRequests,
} from "@t3tools/client-runtime/state/usage-access";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg } from "gt-react";
import { useState } from "react";

import { mergeUsage, type EnvironmentUsage, type MergedUsage } from "@t3tools/shared/usageMerge";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations } from "./presentation";
import { serverEnvironment } from "./server";
import { environmentSession, readEnvironmentScope, sessionHasScope } from "./session";
import { m } from "../i18n/messages";

export interface EnvironmentUsageStatus {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly isPending: boolean;
  readonly canReadDiagnostics: boolean;
  /** Agents still waiting for a usage access answer that this session may save. */
  readonly accessRequests: readonly UsageAccessRequest[];
  readonly isConnected: boolean;
  readonly error: string | null;
  readonly summary: UsageSummary | null;
}

const usageByWindowAtom = Atom.family((windowKey: string) =>
  Atom.make((get): readonly EnvironmentUsageStatus[] => {
    const input = JSON.parse(windowKey) as UsageSummaryInput;
    const presentations = get(environmentPresentations.presentationsAtom);

    const statuses: EnvironmentUsageStatus[] = [];
    for (const [environmentId, presentation] of presentations) {
      const isConnected = presentation.connection.phase === "connected";
      const sessionResult = get(environmentSession.sessionStateAtom(environmentId));
      const access = resolveUsageAccess({
        connectionPhase: presentation.connection.phase,
        session: AsyncResult.getOrElse(sessionResult, () => null),
        hasSessionError: sessionResult._tag === "Failure",
      });
      if (!access.canReadDiagnostics) {
        statuses.push({
          environmentId,
          label: presentation.entry.target.label,
          isConnected,
          ...access,
          accessRequests: [],
          summary: null,
        });
        continue;
      }
      const result = get(
        serverEnvironment.usageSummary({
          environmentId,
          input: usageSummaryInput(
            input,
            get(serverEnvironment.usageModelFilterAtom(environmentId)),
          ),
        }),
      );
      const summary = AsyncResult.getOrElse(result, () => null);
      statuses.push({
        environmentId,
        label: presentation.entry.target.label,
        isPending: result.waiting,
        canReadDiagnostics: true,
        accessRequests: unansweredUsageAccessRequests({
          canAnswer: sessionHasScope(sessionResult, AuthProvidersManageScope),
          summary,
          config: get(serverEnvironment.configValueAtom(environmentId)),
        }),
        isConnected,
        error:
          result._tag === "Failure" ? m(msg("This environment could not report usage.")) : null,
        summary,
      });
    }
    return statuses;
  }).pipe(Atom.withLabel(`web-usage:window:${windowKey}`)),
);

export interface UsageView {
  readonly merged: MergedUsage;
  readonly environments: readonly EnvironmentUsageStatus[];
  readonly selectedEnvironments: readonly EnvironmentUsageStatus[];
  readonly isPending: boolean;
  readonly shown: { readonly window: UsageSummaryInput; readonly merged: MergedUsage } | null;
  readonly isPartial: boolean;
  readonly refresh: (input?: UsageSummaryInput) => Promise<void>;
}

export function mergeAnsweredUsage(
  environments: readonly EnvironmentUsageStatus[],
  keepBucket?: (bucket: UsageBucket) => boolean,
): MergedUsage {
  const answered: EnvironmentUsage[] = environments.flatMap(({ environmentId, label, summary }) =>
    summary === null
      ? []
      : [
          {
            environmentId,
            label,
            summary:
              keepBucket === undefined
                ? summary
                : { ...summary, buckets: summary.buckets.filter(keepBucket) },
          },
        ],
  );
  return mergeUsage(answered, USAGE_CONTRACT_VERSION);
}

const NO_HIDDEN_PROVIDERS: ReadonlySet<UsageProviderKind> = new Set();

function withoutProviders(
  environments: readonly EnvironmentUsageStatus[],
  hiddenProviders: ReadonlySet<UsageProviderKind>,
): readonly EnvironmentUsageStatus[] {
  if (hiddenProviders.size === 0) return environments;
  return environments.map((environment) =>
    environment.summary === null
      ? environment
      : {
          ...environment,
          summary: {
            ...environment.summary,
            buckets: environment.summary.buckets.filter(
              (bucket) => !hiddenProviders.has(bucket.provider),
            ),
            sources: environment.summary.sources.filter(
              (source) => !hiddenProviders.has(source.fingerprint.provider),
            ),
          },
        },
  );
}

function deriveSelection(
  environments: readonly EnvironmentUsageStatus[],
  selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null,
  hiddenProviders: ReadonlySet<UsageProviderKind>,
) {
  const selectedEnvironments =
    selectedEnvironmentIds === null
      ? environments
      : environments.filter((environment) => selectedEnvironmentIds.has(environment.environmentId));
  return {
    environments,
    selectedEnvironmentIds,
    hiddenProviders,
    selectedEnvironments,
    merged: mergeAnsweredUsage(withoutProviders(selectedEnvironments, hiddenProviders)),
  };
}

export function useUsage(
  input: UsageSummaryInput,
  selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null = null,
  hiddenProviders: ReadonlySet<UsageProviderKind> = NO_HIDDEN_PROVIDERS,
): UsageView {
  const windowKey = JSON.stringify({
    sinceDay: input.sinceDay,
    untilDay: input.untilDay,
    timeZone: input.timeZone,
    resolution: input.resolution,
    sinceTime: input.sinceTime,
    untilTime: input.untilTime,
  });
  const atom = usageByWindowAtom(windowKey);
  const environments = useAtomValue(atom);
  // Identity-based render sync needs a derivation retained by inputs across renders.
  const [derived, setDerived] = useState(() =>
    deriveSelection(environments, selectedEnvironmentIds, hiddenProviders),
  );
  let current = derived;
  if (
    derived.environments !== environments ||
    derived.selectedEnvironmentIds !== selectedEnvironmentIds ||
    derived.hiddenProviders !== hiddenProviders
  ) {
    current = deriveSelection(environments, selectedEnvironmentIds, hiddenProviders);
    setDerived(current);
  }
  const { selectedEnvironments, merged } = current;

  const refresh = (nextInput?: UsageSummaryInput) =>
    refreshUsage({
      registry: appAtomRegistry,
      server: serverEnvironment,
      presentations: environmentPresentations,
      environmentIds: selectedEnvironments
        .filter(
          (environment) =>
            environment.canReadDiagnostics &&
            readEnvironmentScope(environment.environmentId, AuthDiagnosticsReadScope),
        )
        .map(({ environmentId }) => environmentId),
      input: nextInput ?? (JSON.parse(windowKey) as UsageSummaryInput),
    });

  const answeredCount = selectedEnvironments.filter(
    (environment) => environment.summary !== null,
  ).length;
  const stillReporting = selectedEnvironments.filter(
    (environment) => environment.summary === null && environment.error === null,
  ).length;
  const isPending = answeredCount === 0 && stillReporting > 0;

  const [lastAnswered, setLastAnswered] = useState<
    | (NonNullable<UsageView["shown"]> & {
        readonly selection: typeof selectedEnvironmentIds;
        readonly hidden: typeof hiddenProviders;
      })
    | null
  >(null);
  if (
    answeredCount > 0 &&
    (lastAnswered?.merged !== merged ||
      lastAnswered.window !== input ||
      lastAnswered.selection !== selectedEnvironmentIds ||
      lastAnswered.hidden !== hiddenProviders)
  ) {
    setLastAnswered({
      window: input,
      merged,
      selection: selectedEnvironmentIds,
      hidden: hiddenProviders,
    });
  }
  const kept =
    lastAnswered?.selection === selectedEnvironmentIds && lastAnswered.hidden === hiddenProviders
      ? lastAnswered
      : null;
  const shown =
    answeredCount > 0
      ? { window: input, merged }
      : (kept ?? (isPending ? null : { window: input, merged }));

  return {
    merged,
    environments,
    selectedEnvironments,
    isPending,
    shown,
    isPartial: answeredCount > 0 && stillReporting > 0,
    refresh,
  };
}

const modelRatesByKeyAtom = Atom.family((requestKey: string) =>
  Atom.make((get): Readonly<Record<string, UsageModelRatePerMillion>> | undefined => {
    const parsed = JSON.parse(requestKey) as {
      readonly environmentId: EnvironmentId | null;
      readonly models: readonly string[];
      readonly provider?: UsageProviderKind;
    };
    if (parsed.environmentId === null || parsed.models.length === 0) return undefined;
    const presentation = get(environmentPresentations.presentationAtom(parsed.environmentId));
    if (presentation?.connection.phase !== "connected") return undefined;
    const sessionResult = get(environmentSession.sessionStateAtom(parsed.environmentId));
    if (!sessionHasScope(sessionResult, AuthOrchestrationReadScope)) return undefined;
    const result = get(
      serverEnvironment.usageModelRates({
        environmentId: parsed.environmentId,
        input: {
          models: [...parsed.models],
          ...(parsed.provider !== undefined ? { provider: parsed.provider } : {}),
        },
      }),
    );
    return AsyncResult.getOrElse(result, () => null)?.rates;
  }).pipe(Atom.withLabel(`web-usage:model-rates:${requestKey}`)),
);

/** Reads live daily LiteLLM USD-per-1M rates from the server for the active thread's models. */
export function useUsageModelRates(
  environmentId: EnvironmentId | null,
  models: ReadonlyArray<string>,
  provider?: UsageProviderKind,
): Readonly<Record<string, UsageModelRatePerMillion>> | undefined {
  const uniqueSorted: string[] = [];
  const seen = new Set<string>();
  for (const raw of models) {
    const trimmed = raw.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    uniqueSorted.push(trimmed);
    if (uniqueSorted.length >= 64) break;
  }
  uniqueSorted.sort();
  const key = JSON.stringify({
    environmentId: uniqueSorted.length > 0 ? environmentId : null,
    models: uniqueSorted,
    ...(provider !== undefined ? { provider } : {}),
  });
  return useAtomValue(modelRatesByKeyAtom(key));
}

export interface EnvironmentUsageBreakdownStatus {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly isPending: boolean;
  readonly canReadOrchestration: boolean;
  readonly error: string | null;
  readonly result: UsageBreakdownResult | null;
}

export interface ScopedUsageProjectBreakdown extends UsageProjectBreakdown {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
}

const breakdownByWindowAtom = Atom.family((requestKey: string) =>
  Atom.make((get): readonly EnvironmentUsageBreakdownStatus[] => {
    const parsed = JSON.parse(requestKey) as {
      readonly enabled: boolean;
      readonly input: UsageBreakdownInput;
    };
    if (!parsed.enabled) return [];
    const presentations = get(environmentPresentations.presentationsAtom);
    const statuses: EnvironmentUsageBreakdownStatus[] = [];
    for (const [environmentId, presentation] of presentations) {
      const sessionResult = get(environmentSession.sessionStateAtom(environmentId));
      const canReadOrchestration = sessionHasScope(sessionResult, AuthOrchestrationReadScope);
      if (presentation.connection.phase !== "connected" || !canReadOrchestration) {
        statuses.push({
          environmentId,
          label: presentation.entry.target.label,
          isPending: presentation.connection.phase === "connecting",
          canReadOrchestration,
          error: null,
          result: null,
        });
        continue;
      }
      const queryResult = get(
        serverEnvironment.usageBreakdown({
          environmentId,
          input: parsed.input,
        }),
      );
      statuses.push({
        environmentId,
        label: presentation.entry.target.label,
        isPending: queryResult.waiting,
        canReadOrchestration: true,
        error:
          queryResult._tag === "Failure"
            ? m(msg("Could not load project breakdown for this environment."))
            : null,
        result: AsyncResult.getOrElse(queryResult, () => null),
      });
    }
    return statuses;
  }).pipe(Atom.withLabel(`web-usage:breakdown:${requestKey}`)),
);

export interface UsageBreakdownView {
  readonly projects: readonly ScopedUsageProjectBreakdown[];
  readonly totalTokens: number;
  readonly totalCostUsd: number;
  readonly isPending: boolean;
  readonly errors: readonly { readonly environmentLabel: string; readonly message: string }[];
  readonly refresh: (nextInput?: UsageBreakdownInput) => Promise<void>;
}

export function useUsageBreakdown(
  input: UsageBreakdownInput,
  selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null,
  enabled: boolean,
): UsageBreakdownView {
  const normalizedInput: UsageBreakdownInput = {
    sinceDay: input.sinceDay,
    untilDay: input.untilDay,
    timeZone: input.timeZone,
    ...(input.sinceTime !== undefined ? { sinceTime: input.sinceTime } : {}),
    ...(input.untilTime !== undefined ? { untilTime: input.untilTime } : {}),
    ...(input.providers !== undefined ? { providers: [...input.providers].toSorted() } : {}),
  };
  const requestKey = JSON.stringify({ enabled, input: normalizedInput });
  const statuses = useAtomValue(breakdownByWindowAtom(requestKey));

  const selected =
    selectedEnvironmentIds === null
      ? statuses
      : statuses.filter((entry) => selectedEnvironmentIds.has(entry.environmentId));

  const projects: ScopedUsageProjectBreakdown[] = [];
  let totalTokens = 0;
  let totalCostUsd = 0;
  const errors: Array<{ readonly environmentLabel: string; readonly message: string }> = [];

  for (const entry of selected) {
    if (entry.error !== null) {
      errors.push({ environmentLabel: entry.label, message: entry.error });
    }
    if (entry.result === null) continue;
    totalTokens += entry.result.totalTokens;
    totalCostUsd += entry.result.totalCostUsd;
    for (const project of entry.result.projects) {
      projects.push({
        ...project,
        environmentId: entry.environmentId,
        environmentLabel: entry.label,
      });
    }
  }

  projects.sort(
    (a, b) =>
      b.totals.uncachedInputTokens +
        b.totals.cachedInputTokens +
        b.totals.cacheCreationTokens +
        b.totals.outputTokens -
        (a.totals.uncachedInputTokens +
          a.totals.cachedInputTokens +
          a.totals.cacheCreationTokens +
          a.totals.outputTokens) ||
      b.costUsd - a.costUsd ||
      a.projectTitle.localeCompare(b.projectTitle),
  );

  const answeredCount = selected.filter((entry) => entry.result !== null).length;
  const waitingCount = selected.filter((entry) => entry.isPending).length;

  const refresh = async (nextInput?: UsageBreakdownInput) => {
    const targetInput = nextInput ?? normalizedInput;
    await Promise.all(
      selected
        .filter(
          (entry) =>
            entry.canReadOrchestration &&
            readEnvironmentScope(entry.environmentId, AuthOrchestrationReadScope),
        )
        .map(async (entry) => {
          const query = serverEnvironment.usageBreakdown({
            environmentId: entry.environmentId,
            input: targetInput,
          });
          appAtomRegistry.refresh(query);
          await executeAtomQuery(appAtomRegistry, query, { reportFailure: false });
        }),
    );
  };

  return {
    projects,
    totalTokens,
    totalCostUsd,
    isPending: enabled && answeredCount === 0 && waitingCount > 0,
    errors,
    refresh,
  };
}
