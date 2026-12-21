import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
  MIN_SCHEDULED_TASK_INTERVAL_MS,
  clampManagedRuntimeMode,
  type EnvironmentId,
  type ManagedPolicySummary,
  type ModelSelection,
  type ProjectId,
  type ProviderInteractionMode,
  type RuntimeMode,
  type ScheduledTaskUpsertInput,
  type ServerProvider,
  type ThreadId,
} from "@t3tools/contracts";
import { msg } from "gt-react";

import { exceedsRoleProfileMaxBytes } from "~/components/roles/roleProfileLogic";
import type { CharacterId } from "~/components/rooms/characterIdentity";
import { m } from "~/i18n/messages";
import { newThreadId, randomUUID } from "~/lib/utils";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { assignThreadToProjectDepartment } from "~/state/departments/storage";
import { setThreadCharacterOverride } from "~/state/rooms/characterOverrides";
import type { AvailableProviderModelEntry, SquadModelSpec } from "~/state/rooms/squadBlueprints";
import { resolveSquadModelSelection } from "~/state/rooms/squadModelSelection";
import type { RoomMemberAccent } from "~/state/rooms/types";
import { serverEnvironment } from "~/state/server";
import { readEnvironmentScope } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import {
  toScheduledTaskUpsertSchedule,
  type SpecialistSuggestedSchedule,
} from "./specialistTemplates";

export interface HireSpecialistInput {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly projectKey?: string | undefined;
  readonly departmentId?: string | null | undefined;
  readonly specialistName: string;
  readonly characterId?: CharacterId | undefined;
  readonly accent?: RoomMemberAccent | undefined;
  readonly modelSpec: SquadModelSpec;
  /** Explicit provider instance chosen in the UI; when set, never silently fall back to another instance. */
  readonly providerInstanceId?: string | null | undefined;
  readonly soulContent: string;
  readonly supportsRoleProfiles: boolean;
  readonly supportsScheduledTaskThreadModes?: boolean | undefined;
  readonly enableSchedule: boolean;
  readonly suggestedSchedule?: SpecialistSuggestedSchedule | null | undefined;
  readonly availableProviders: readonly AvailableProviderModelEntry[];
  readonly serverProviders?: readonly ServerProvider[] | undefined;
  readonly runtimeMode?: RuntimeMode | undefined;
  readonly interactionMode?: ProviderInteractionMode | undefined;
  readonly managedPolicy?: ManagedPolicySummary | undefined;
  readonly navigateToThread?:
    | ((target: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId }) => void)
    | undefined;
}

export interface HireSpecialistDeps {
  readonly canOperateEnvironment?: (environmentId: EnvironmentId) => boolean;
  readonly createThread?: (params: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly projectId: ProjectId;
    readonly title: string;
    readonly modelSelection: ModelSelection;
    readonly runtimeMode: RuntimeMode;
    readonly interactionMode: ProviderInteractionMode;
  }) => Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }>;
  readonly writeRoleProfile?: (params: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly content: string;
  }) => Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }>;
  readonly upsertScheduledTask?: (params: {
    readonly environmentId: EnvironmentId;
    readonly input: ScheduledTaskUpsertInput;
  }) => Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }>;
  readonly setCharacterOverride?: typeof setThreadCharacterOverride;
  readonly assignDepartment?: typeof assignThreadToProjectDepartment;
  readonly createThreadId?: () => ThreadId;
}

export type HireSpecialistResult =
  | {
      readonly ok: true;
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly threadKey: string;
      readonly modelSelection: ModelSelection;
      readonly soulWritten: boolean;
      readonly scheduleCreated: boolean;
      readonly warnings: readonly string[];
    }
  | {
      readonly ok: false;
      readonly error: string;
    };

async function defaultCreateThread(params: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly modelSelection: ModelSelection;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
}): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }> {
  const result = await runAtomCommand(
    appAtomRegistry,
    threadEnvironment.create,
    {
      environmentId: params.environmentId,
      input: {
        commandId: CommandId.make(randomUUID()),
        threadId: params.threadId,
        projectId: params.projectId,
        title: params.title,
        modelSelection: params.modelSelection,
        runtimeMode: params.runtimeMode,
        interactionMode: params.interactionMode,
        branch: null,
        worktreePath: null,
        createdAt: new Date().toISOString(),
      },
    },
    { reportFailure: false },
  );
  if (result._tag === "Failure") {
    const cause = squashAtomCommandFailure(result);
    return {
      ok: false,
      error: thrownErrorMessage(cause, m) ?? m(msg("Could not create specialist thread.")),
    };
  }
  return { ok: true };
}

async function defaultWriteRoleProfile(params: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly content: string;
}): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }> {
  const result = await runAtomCommand(
    appAtomRegistry,
    serverEnvironment.writeRoleProfile,
    {
      environmentId: params.environmentId,
      input: {
        threadId: params.threadId,
        kind: "soul",
        content: params.content,
        expectedHash: null,
      },
    },
    { reportFailure: false },
  );
  if (result._tag === "Failure") {
    const cause = squashAtomCommandFailure(result);
    return {
      ok: false,
      error: thrownErrorMessage(cause, m) ?? m(msg("Could not save SOUL.md.")),
    };
  }
  return { ok: true };
}

async function defaultUpsertScheduledTask(params: {
  readonly environmentId: EnvironmentId;
  readonly input: ScheduledTaskUpsertInput;
}): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }> {
  const result = await runAtomCommand(
    appAtomRegistry,
    serverEnvironment.upsertScheduledTask,
    {
      environmentId: params.environmentId,
      input: params.input,
    },
    { reportFailure: false },
  );
  if (result._tag === "Failure") {
    const cause = squashAtomCommandFailure(result);
    return {
      ok: false,
      error: thrownErrorMessage(cause, m) ?? m(msg("Could not save scheduled task.")),
    };
  }
  return { ok: true };
}

/**
 * Runs `hireSpecialist` with `finally` cleanup outside React components so React Compiler
 * never bails out on inline `try/finally` blocks.
 */
export async function runHireSpecialist(
  input: HireSpecialistInput,
  handlers: {
    readonly onError: (error: string) => void;
    readonly onSuccess: (result: Extract<HireSpecialistResult, { readonly ok: true }>) => void;
    readonly onFinally: () => void;
  },
  deps?: HireSpecialistDeps,
): Promise<void> {
  try {
    const result = await hireSpecialist(input, deps);
    if (!result.ok) {
      handlers.onError(result.error);
      return;
    }
    handlers.onSuccess(result);
  } catch (error) {
    handlers.onError(thrownErrorMessage(error, m) ?? m(msg("Could not create specialist thread.")));
  } finally {
    handlers.onFinally();
  }
}

/**
 * Hires a single specialist role into a project: resolves an available model, creates the
 * thread, applies avatar/department metadata, persists `SOUL.md` when supported, optionally
 * creates an opt-in scheduled task bound to the new thread, and navigates into it.
 */
export function resolveSpecialistModelSelection(input: {
  readonly modelSpec: SquadModelSpec;
  readonly providerInstanceId?: string | null | undefined;
  readonly availableProviders: readonly AvailableProviderModelEntry[];
  readonly serverProviders?: readonly ServerProvider[] | undefined;
}): ModelSelection | null {
  const explicitInstanceId = input.providerInstanceId?.trim() || null;
  if (explicitInstanceId !== null) {
    const explicitProvider = input.availableProviders.find(
      (provider) => provider.enabled && provider.providerInstanceId === explicitInstanceId,
    );
    const exactModel = explicitProvider?.models.find((model) => model.id === input.modelSpec.model);
    if (!explicitProvider || !exactModel) {
      return null;
    }
    const selection = resolveSquadModelSelection(
      input.modelSpec,
      [{ ...explicitProvider, models: [exactModel] }],
      input.serverProviders,
      { allowScarceFallback: false },
    );
    if (
      !selection ||
      selection.instanceId !== explicitInstanceId ||
      selection.model !== exactModel.id
    ) {
      return null;
    }
    return selection;
  }

  return resolveSquadModelSelection(
    input.modelSpec,
    input.availableProviders,
    input.serverProviders,
    { allowScarceFallback: false },
  );
}

export async function hireSpecialist(
  input: HireSpecialistInput,
  deps: HireSpecialistDeps = {},
): Promise<HireSpecialistResult> {
  const canOperate =
    deps.canOperateEnvironment ??
    ((environmentId: EnvironmentId) =>
      readEnvironmentScope(environmentId, AuthOrchestrationOperateScope));
  if (!canOperate(input.environmentId)) {
    return {
      ok: false,
      error: m(msg("This connection cannot change threads or projects.")),
    };
  }

  const specialistName = input.specialistName.trim();
  if (!specialistName) {
    return {
      ok: false,
      error: m(msg("Enter a specialist name.")),
    };
  }

  if (input.supportsRoleProfiles && exceedsRoleProfileMaxBytes(input.soulContent)) {
    return {
      ok: false,
      error: m(msg("SOUL.md exceeds the 64 KiB limit.")),
    };
  }

  const hasExplicitInstance = Boolean(input.providerInstanceId?.trim());
  const modelSelection = resolveSpecialistModelSelection({
    modelSpec: input.modelSpec,
    providerInstanceId: input.providerInstanceId,
    availableProviders: input.availableProviders,
    serverProviders: input.serverProviders,
  });
  if (!modelSelection) {
    return {
      ok: false,
      error: hasExplicitInstance
        ? m(msg("The selected provider instance is no longer available. Choose another model."))
        : m(msg("No enabled provider model available for this specialist.")),
    };
  }

  const requestedRuntimeMode = input.runtimeMode ?? DEFAULT_RUNTIME_MODE;
  const runtimeMode =
    clampManagedRuntimeMode(input.managedPolicy, requestedRuntimeMode) ?? requestedRuntimeMode;
  const interactionMode = input.interactionMode ?? DEFAULT_PROVIDER_INTERACTION_MODE;

  const createThreadFn = deps.createThread ?? defaultCreateThread;
  const writeRoleProfileFn = deps.writeRoleProfile ?? defaultWriteRoleProfile;
  const upsertScheduledTaskFn = deps.upsertScheduledTask ?? defaultUpsertScheduledTask;
  const setOverrideFn = deps.setCharacterOverride ?? setThreadCharacterOverride;
  const assignDepartmentFn = deps.assignDepartment ?? assignThreadToProjectDepartment;
  const threadId = (deps.createThreadId ?? newThreadId)();

  const created = await createThreadFn({
    environmentId: input.environmentId,
    threadId,
    projectId: input.projectId,
    title: specialistName,
    modelSelection,
    runtimeMode,
    interactionMode,
  });
  if (!created.ok) {
    return created;
  }

  const threadKey = scopedThreadKey(scopeThreadRef(input.environmentId, threadId));
  const warnings: string[] = [];

  if (input.characterId !== undefined || input.accent !== undefined) {
    setOverrideFn(threadKey, {
      ...(input.characterId !== undefined ? { characterId: input.characterId } : {}),
      ...(input.accent !== undefined ? { accent: input.accent } : {}),
    });
  }

  if (input.projectKey && input.departmentId) {
    const assigned = await assignDepartmentFn(input.projectKey, threadKey, input.departmentId);
    if (!assigned.ok) {
      warnings.push(
        m(
          msg("Thread created, but could not assign department: {error}", {
            error: assigned.error,
          }),
        ),
      );
    }
  }

  let soulWritten = false;
  if (input.supportsRoleProfiles && input.soulContent.trim().length > 0) {
    const written = await writeRoleProfileFn({
      environmentId: input.environmentId,
      threadId,
      content: input.soulContent,
    });
    if (written.ok) {
      soulWritten = true;
    } else {
      warnings.push(
        m(msg("Thread created, but SOUL.md could not be saved: {error}", { error: written.error })),
      );
    }
  }

  let scheduleCreated = false;
  if (input.enableSchedule === true && input.suggestedSchedule != null) {
    const { schedule, prompt } = input.suggestedSchedule;
    const trimmedPrompt = prompt.trim();
    const isValidInterval =
      schedule.type !== "interval" ||
      (Number.isSafeInteger(schedule.everyMs) &&
        schedule.everyMs >= MIN_SCHEDULED_TASK_INTERVAL_MS);

    if (!trimmedPrompt || !isValidInterval) {
      warnings.push(
        m(msg("Thread created, but the scheduled task configuration was invalid and skipped.")),
      );
    } else {
      const taskInput: ScheduledTaskUpsertInput = {
        title: specialistName,
        prompt: trimmedPrompt,
        enabled: true,
        schedule: toScheduledTaskUpsertSchedule(schedule),
        projectId: input.projectId,
        threadId,
        ...(input.supportsScheduledTaskThreadModes === true
          ? { threadMode: "fresh_session" as const }
          : {}),
        workspaceStrategy: { type: "root" },
        modelSelection,
        runtimeMode,
        interactionMode,
        creationSource: "web",
      };
      const scheduled = await upsertScheduledTaskFn({
        environmentId: input.environmentId,
        input: taskInput,
      });
      if (scheduled.ok) {
        scheduleCreated = true;
      } else {
        warnings.push(
          m(
            msg("Thread created, but the scheduled task could not be created: {error}", {
              error: scheduled.error,
            }),
          ),
        );
      }
    }
  }

  input.navigateToThread?.({ environmentId: input.environmentId, threadId });

  return {
    ok: true,
    environmentId: input.environmentId,
    threadId,
    threadKey,
    modelSelection,
    soulWritten,
    scheduleCreated,
    warnings,
  };
}
