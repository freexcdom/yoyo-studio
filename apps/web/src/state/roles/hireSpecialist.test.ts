import { EnvironmentId, ProjectId, ROLE_PROFILE_MAX_BYTES, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import type { AvailableProviderModelEntry } from "~/state/rooms/squadBlueprints";
import { hireSpecialist, type HireSpecialistInput } from "./hireSpecialist";
import { getBuiltInSpecialistTemplates } from "./specialistTemplates";

const ENV_ID = EnvironmentId.make("env-specialist-test");
const PROJECT_ID = ProjectId.make("proj-specialist-test");
const THREAD_ID = ThreadId.make("thread-specialist-1");

const FULL_PROVIDERS: readonly AvailableProviderModelEntry[] = [
  {
    providerInstanceId: "codex-main",
    driverKind: "codex",
    enabled: true,
    models: [{ id: "gpt-6.2-sol", label: "GPT-6.2-Sol" }],
  },
  {
    providerInstanceId: "ag-main",
    driverKind: "antigravity",
    enabled: true,
    models: [{ id: "gemini-4-neon", label: "Gemini 4 Neon" }],
  },
];

function baseInput(overrides?: Partial<HireSpecialistInput>): HireSpecialistInput {
  const bugTriage = getBuiltInSpecialistTemplates()[0]!;
  return {
    environmentId: ENV_ID,
    projectId: PROJECT_ID,
    projectKey: `${ENV_ID}:${PROJECT_ID}`,
    specialistName: bugTriage.name,
    characterId: bugTriage.characterId,
    accent: bugTriage.accent,
    modelSpec: bugTriage.model,
    soulContent: bugTriage.soulTemplate,
    supportsRoleProfiles: true,
    supportsScheduledTaskThreadModes: true,
    enableSchedule: false,
    suggestedSchedule: bugTriage.suggestedSchedule,
    availableProviders: FULL_PROVIDERS,
    ...overrides,
  };
}

describe("hireSpecialist", () => {
  it("creates thread, writes SOUL.md, sets avatar, navigates, and makes ZERO scheduled task calls when enableSchedule is false", async () => {
    const createThread = vi.fn().mockResolvedValue({ ok: true });
    const writeRoleProfile = vi.fn().mockResolvedValue({ ok: true });
    const upsertScheduledTask = vi.fn().mockResolvedValue({ ok: true });
    const setCharacterOverride = vi.fn().mockReturnValue({ ok: true });
    const assignDepartment = vi.fn().mockResolvedValue({ ok: true });
    const navigateToThread = vi.fn();

    const result = await hireSpecialist(
      baseInput({
        departmentId: "dept-eng",
        enableSchedule: false,
        navigateToThread,
      }),
      {
        canOperateEnvironment: () => true,
        createThread,
        writeRoleProfile,
        upsertScheduledTask,
        setCharacterOverride,
        assignDepartment,
        createThreadId: () => THREAD_ID,
      },
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.threadId).toBe(THREAD_ID);
    expect(result.soulWritten).toBe(true);
    expect(result.scheduleCreated).toBe(false);
    expect(result.warnings).toEqual([]);
    expect(createThread).toHaveBeenCalledTimes(1);
    expect(writeRoleProfile).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      threadId: THREAD_ID,
      content: expect.stringContaining("# SOUL：故障分诊与根因排查专员"),
    });
    expect(setCharacterOverride).toHaveBeenCalledWith(result.threadKey, {
      characterId: "snowleopard-ops",
      accent: "rose",
    });
    expect(assignDepartment).toHaveBeenCalledWith(
      `${ENV_ID}:${PROJECT_ID}`,
      result.threadKey,
      "dept-eng",
    );
    expect(upsertScheduledTask).not.toHaveBeenCalled();
    expect(navigateToThread).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      threadId: THREAD_ID,
    });
  });

  it("creates a scheduled task bound to the new thread ONLY when enableSchedule is explicitly true", async () => {
    const createThread = vi.fn().mockResolvedValue({ ok: true });
    const writeRoleProfile = vi.fn().mockResolvedValue({ ok: true });
    const upsertScheduledTask = vi.fn().mockResolvedValue({ ok: true });
    const navigateToThread = vi.fn();

    const result = await hireSpecialist(
      baseInput({
        enableSchedule: true,
        navigateToThread,
      }),
      {
        canOperateEnvironment: () => true,
        createThread,
        writeRoleProfile,
        upsertScheduledTask,
        setCharacterOverride: () => ({ ok: true }),
        createThreadId: () => THREAD_ID,
      },
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.scheduleCreated).toBe(true);
    expect(result.warnings).toEqual([]);
    expect(upsertScheduledTask).toHaveBeenCalledTimes(1);
    expect(upsertScheduledTask).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: expect.objectContaining({
        title: "Bug Triage & Root-Cause Specialist",
        enabled: true,
        projectId: PROJECT_ID,
        threadId: THREAD_ID,
        threadMode: "fresh_session",
        workspaceStrategy: { type: "root" },
        schedule: {
          type: "fixed_time",
          timeOfDay: "09:30",
          weekdays: [1, 2, 3, 4, 5],
        },
        creationSource: "web",
      }),
    });
    expect(navigateToThread).toHaveBeenCalledTimes(1);
  });

  it("emits a warning and still navigates when SOUL.md write fails", async () => {
    const navigateToThread = vi.fn();
    const result = await hireSpecialist(
      baseInput({
        navigateToThread,
      }),
      {
        canOperateEnvironment: () => true,
        createThread: vi.fn().mockResolvedValue({ ok: true }),
        writeRoleProfile: vi.fn().mockResolvedValue({ ok: false, error: "disk read-only" }),
        upsertScheduledTask: vi.fn(),
        setCharacterOverride: () => ({ ok: true }),
        createThreadId: () => THREAD_ID,
      },
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.soulWritten).toBe(false);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain("disk read-only");
    expect(navigateToThread).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      threadId: THREAD_ID,
    });
  });

  it("skips writeRoleProfile when environment does not advertise roleProfiles capability", async () => {
    const writeRoleProfile = vi.fn();
    const result = await hireSpecialist(
      baseInput({
        supportsRoleProfiles: false,
      }),
      {
        canOperateEnvironment: () => true,
        createThread: vi.fn().mockResolvedValue({ ok: true }),
        writeRoleProfile,
        upsertScheduledTask: vi.fn(),
        setCharacterOverride: () => ({ ok: true }),
        createThreadId: () => THREAD_ID,
      },
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.soulWritten).toBe(false);
    expect(writeRoleProfile).not.toHaveBeenCalled();
  });

  it("falls back to an available abundant provider model when requested provider is unavailable", async () => {
    const createThread = vi.fn().mockResolvedValue({ ok: true });
    const dailyIntel = getBuiltInSpecialistTemplates().find((item) => item.id === "daily-intel")!;
    const result = await hireSpecialist(
      baseInput({
        specialistName: dailyIntel.name,
        modelSpec: dailyIntel.model,
        soulContent: dailyIntel.soulTemplate,
        availableProviders: [FULL_PROVIDERS[0]!], // only Codex enabled
      }),
      {
        canOperateEnvironment: () => true,
        createThread,
        writeRoleProfile: vi.fn().mockResolvedValue({ ok: true }),
        upsertScheduledTask: vi.fn(),
        setCharacterOverride: () => ({ ok: true }),
        createThreadId: () => THREAD_ID,
      },
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.modelSelection.model).toBe("gpt-6.2-sol");
  });

  it("blocks when lacking permission, missing name, no available models, or oversized SOUL.md", async () => {
    const denied = await hireSpecialist(baseInput(), {
      canOperateEnvironment: () => false,
    });
    expect(denied.ok).toBe(false);

    const blankName = await hireSpecialist(baseInput({ specialistName: "   " }), {
      canOperateEnvironment: () => true,
    });
    expect(blankName.ok).toBe(false);

    const noModels = await hireSpecialist(baseInput({ availableProviders: [] }), {
      canOperateEnvironment: () => true,
    });
    expect(noModels.ok).toBe(false);

    const oversized = await hireSpecialist(
      baseInput({ soulContent: "a".repeat(ROLE_PROFILE_MAX_BYTES + 1) }),
      {
        canOperateEnvironment: () => true,
      },
    );
    expect(oversized.ok).toBe(false);
  });

  it("honors explicit providerInstanceId when multiple instances share the same model and fails cleanly if it disappears", async () => {
    const multiCodexProviders = [
      {
        providerInstanceId: "codex-A",
        driverKind: "codex",
        enabled: true,
        models: [{ id: "gpt-6.2-sol", label: "GPT-6.2-Sol" }],
      },
      {
        providerInstanceId: "codex-B",
        driverKind: "codex",
        enabled: true,
        models: [{ id: "gpt-6.2-sol", label: "GPT-6.2-Sol" }],
      },
    ];
    const createThread = vi.fn().mockResolvedValue({ ok: true });
    const upsertScheduledTask = vi.fn().mockResolvedValue({ ok: true });
    const result = await hireSpecialist(
      baseInput({
        availableProviders: multiCodexProviders,
        providerInstanceId: "codex-B",
        enableSchedule: true,
      }),
      {
        canOperateEnvironment: () => true,
        createThread,
        writeRoleProfile: vi.fn().mockResolvedValue({ ok: true }),
        upsertScheduledTask,
        setCharacterOverride: () => ({ ok: true }),
        createThreadId: () => THREAD_ID,
      },
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.modelSelection.instanceId).toBe("codex-B");
    expect(createThread).toHaveBeenCalledWith(
      expect.objectContaining({
        modelSelection: expect.objectContaining({ instanceId: "codex-B", model: "gpt-6.2-sol" }),
      }),
    );
    expect(upsertScheduledTask).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({
          modelSelection: expect.objectContaining({ instanceId: "codex-B", model: "gpt-6.2-sol" }),
        }),
      }),
    );

    // If codex-B becomes unavailable, MUST fail cleanly instead of silently falling back to codex-A.
    const unavailable = await hireSpecialist(
      baseInput({
        availableProviders: [multiCodexProviders[0]!],
        providerInstanceId: "codex-B",
      }),
      {
        canOperateEnvironment: () => true,
      },
    );
    expect(unavailable.ok).toBe(false);

    // Same-instance incompatible model (e.g. review-lite only supports medium effort) MUST fail
    // instead of silently swapping to gpt-6.2-sol on codex-B.
    const incompatibleCreate = vi.fn().mockResolvedValue({ ok: true });
    const incompatibleUpsert = vi.fn().mockResolvedValue({ ok: true });
    const incompatibleResult = await hireSpecialist(
      baseInput({
        availableProviders: [
          {
            providerInstanceId: "codex-B",
            driverKind: "codex",
            enabled: true,
            models: [
              { id: "review-lite", label: "Review Lite" },
              { id: "gpt-6.2-sol", label: "GPT-6.2-Sol" },
            ],
          },
        ],
        serverProviders: [
          {
            instanceId: "codex-B",
            driver: "codex",
            enabled: true,
            installed: true,
            availability: "available",
            status: "ready",
            auth: { status: "authenticated" },
            checkedAt: "2026-04-16T00:00:00.000Z",
            models: [
              {
                slug: "review-lite",
                name: "Review Lite",
                isCustom: false,
                capabilities: {
                  optionDescriptors: [
                    {
                      id: "reasoningEffort",
                      label: "Reasoning effort",
                      role: "reasoning",
                      type: "select",
                      defaultValue: "medium",
                      options: [{ id: "medium", label: "Medium" }],
                    },
                  ],
                },
              },
              {
                slug: "gpt-6.2-sol",
                name: "GPT-6.2-Sol",
                isCustom: false,
                capabilities: {
                  optionDescriptors: [
                    {
                      id: "reasoningEffort",
                      label: "Reasoning effort",
                      role: "reasoning",
                      type: "select",
                      defaultValue: "high",
                      options: [
                        { id: "high", label: "High" },
                        { id: "xhigh", label: "Extra High" },
                      ],
                    },
                  ],
                },
              },
            ],
          } as unknown as NonNullable<HireSpecialistInput["serverProviders"]>[number],
        ],
        modelSpec: {
          driverKind: "codex",
          model: "review-lite",
          displayName: "Review Lite",
          effort: "high",
          serviceTier: "default",
        },
        providerInstanceId: "codex-B",
        enableSchedule: true,
      }),
      {
        canOperateEnvironment: () => true,
        createThread: incompatibleCreate,
        upsertScheduledTask: incompatibleUpsert,
      },
    );
    expect(incompatibleResult.ok).toBe(false);
    expect(incompatibleCreate).not.toHaveBeenCalled();
    expect(incompatibleUpsert).not.toHaveBeenCalled();
  });
});
