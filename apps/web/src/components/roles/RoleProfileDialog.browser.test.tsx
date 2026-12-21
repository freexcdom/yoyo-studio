import {
  AuthOrchestrationOperateScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  RoleProfileError,
  ThreadId,
  type AutoDraftRoleSoulInput,
  type AutoDraftRoleSoulResult,
  type DeleteRoleProfileInput,
  type DeleteRoleProfileResult,
  type DistillRoleMemoryInput,
  type DistillRoleMemoryResult,
  type ReadRoleProfileInput,
  type ReadRoleProfileResult,
  type RoleProfileDocument,
  type WriteRoleProfileInput,
  type WriteRoleProfileResult,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { toastManager } from "../ui/toast";
import { RoleProfileDialog } from "./RoleProfileDialog";

type AtomSuccess<T> = { readonly _tag: "Success"; readonly value: T };
type AtomFailure = { readonly _tag: "Failure"; readonly cause: unknown };
type AtomResult<T> = AtomSuccess<T> | AtomFailure;

function ok<T>(value: T): AtomSuccess<T> {
  return { _tag: "Success", value };
}

function fail(error: unknown): AtomFailure {
  return { _tag: "Failure", cause: error };
}

function makeDoc(overrides?: Partial<RoleProfileDocument>): RoleProfileDocument {
  return {
    kind: "soul",
    exists: false,
    content: "",
    contentHash: null,
    sizeBytes: 0,
    updatedAt: null,
    estimatedTokens: 0,
    ...overrides,
  };
}

const ENV_ID = EnvironmentId.make("env-role-test");
const THREAD_ID = ThreadId.make("thread-role-test");

const state = vi.hoisted(() => ({
  roleProfilesCapability: true as boolean | undefined,
  roleProfileAutoDraftCapability: true as boolean | undefined,
  canOperate: true,
  readMock:
    vi.fn<
      (args: {
        environmentId: EnvironmentId;
        input: ReadRoleProfileInput;
      }) => Promise<AtomResult<ReadRoleProfileResult>>
    >(),
  writeMock:
    vi.fn<
      (args: {
        environmentId: EnvironmentId;
        input: WriteRoleProfileInput;
      }) => Promise<AtomResult<WriteRoleProfileResult>>
    >(),
  deleteMock:
    vi.fn<
      (args: {
        environmentId: EnvironmentId;
        input: DeleteRoleProfileInput;
      }) => Promise<AtomResult<DeleteRoleProfileResult>>
    >(),
  distillMock:
    vi.fn<
      (args: {
        environmentId: EnvironmentId;
        input: DistillRoleMemoryInput;
      }) => Promise<AtomResult<DistillRoleMemoryResult>>
    >(),
  autoDraftSoulMock:
    vi.fn<
      (args: {
        environmentId: EnvironmentId;
        input: AutoDraftRoleSoulInput;
      }) => Promise<AtomResult<AutoDraftRoleSoulResult>>
    >(),
}));

vi.mock("~/state/entities", () => ({
  useServerConfigs: () =>
    new Map([
      [
        ENV_ID,
        {
          environment: {
            environmentId: ENV_ID,
            capabilities: {
              ...(state.roleProfilesCapability === undefined
                ? {}
                : { roleProfiles: state.roleProfilesCapability }),
              ...(state.roleProfileAutoDraftCapability === undefined
                ? {}
                : { roleProfileAutoDraft: state.roleProfileAutoDraftCapability }),
            },
          },
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            roleMemoryAutoDistill: false,
          },
        },
      ],
    ]),
  useThreadShell: () => undefined,
}));

vi.mock("~/state/session", () => ({
  useEnvironmentScope: (_envId: EnvironmentId, scope: string) =>
    scope === AuthOrchestrationOperateScope ? state.canOperate : true,
}));

vi.mock("~/state/server", () => ({
  serverEnvironment: {
    readRoleProfile: "readRoleProfile",
    writeRoleProfile: "writeRoleProfile",
    deleteRoleProfile: "deleteRoleProfile",
    distillRoleMemory: "distillRoleMemory",
    autoDraftRoleSoul: "autoDraftRoleSoul",
  },
}));

vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: (command: string) => {
    switch (command) {
      case "readRoleProfile":
        return state.readMock;
      case "writeRoleProfile":
        return state.writeMock;
      case "deleteRoleProfile":
        return state.deleteMock;
      case "distillRoleMemory":
        return state.distillMock;
      case "autoDraftRoleSoul":
        return state.autoDraftSoulMock;
      default:
        return vi.fn();
    }
  },
}));

vi.mock(import("@t3tools/client-runtime/state/runtime"), async (importOriginal) => ({
  ...(await importOriginal()),
  isAtomCommandInterrupted: () => false,
  squashAtomCommandFailure: (result: { readonly cause?: unknown }) => result.cause,
}));

vi.mock("../ChatMarkdown", () => ({
  default: ({ text }: { readonly text: string }) => <div data-testid="mock-markdown">{text}</div>,
}));

function resetMocks(overrides?: {
  readonly roleProfilesCapability?: boolean | undefined;
  readonly roleProfileAutoDraftCapability?: boolean | undefined;
  readonly canOperate?: boolean;
}) {
  state.roleProfilesCapability =
    overrides && "roleProfilesCapability" in overrides ? overrides.roleProfilesCapability : true;
  state.roleProfileAutoDraftCapability =
    overrides && "roleProfileAutoDraftCapability" in overrides
      ? overrides.roleProfileAutoDraftCapability
      : true;
  state.canOperate = overrides?.canOperate ?? true;
  state.readMock.mockReset();
  state.writeMock.mockReset();
  state.deleteMock.mockReset();
  state.distillMock.mockReset();
  state.autoDraftSoulMock.mockReset();
}

describe("RoleProfileDialog", () => {
  it("shows unsupported notice and avoids RPCs on legacy servers without roleProfiles capability", async () => {
    resetMocks({ roleProfilesCapability: undefined });
    await using screen = await render(
      <RoleProfileDialog
        open
        onOpenChange={() => {}}
        environmentId={ENV_ID}
        threadId={THREAD_ID}
        threadTitle="Release Captain"
      />,
      { router: false }, // Dialog does not use router directly; settings link is passed via prop.
    );

    await expect.element(screen.getByTestId("role-profile-unsupported")).toBeVisible();
    expect(state.readMock).not.toHaveBeenCalled();
  });

  it("never renders an editable textarea before initial read completes, then supports template insert, preview, save, tab isolation, and delete", async () => {
    resetMocks();
    let resolveRead!: (value: AtomResult<ReadRoleProfileResult>) => void;
    state.readMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRead = resolve;
        }),
    );

    await using screen = await render(
      <RoleProfileDialog
        open
        onOpenChange={() => {}}
        environmentId={ENV_ID}
        threadId={THREAD_ID}
        threadTitle="Release Captain"
      />,
      { router: false }, // Dialog does not require router context.
    );

    await expect.element(screen.getByTestId("role-profile-loading")).toBeVisible();
    expect(screen.getByTestId("role-profile-textarea").query()).toBeNull();

    resolveRead(
      ok({
        threadId: THREAD_ID,
        writable: true,
        soul: makeDoc({ kind: "soul", exists: false, content: "", contentHash: null }),
        memory: makeDoc({
          kind: "memory",
          exists: true,
          content: "# MEMORY\n- Initial note",
          contentHash: "hash-mem-1",
          sizeBytes: 24,
          updatedAt: "2026-12-15T06:00:00.000Z",
          estimatedTokens: 6,
        }),
        autoDistillEnabled: false,
      }),
    );

    await expect.element(screen.getByTestId("role-profile-textarea")).toBeVisible();
    await expect.element(screen.getByTestId("role-profile-insert-template")).toBeVisible();

    // Clicking already-selected SOUL.md tab does NOT trigger a redundant read or reset loading.
    await userEvent.click(screen.getByTestId("role-profile-tab-soul"));
    expect(state.readMock).toHaveBeenCalledTimes(1);

    // Insert template into SOUL.md and save with expectedHash: null.
    await userEvent.click(screen.getByTestId("role-profile-insert-template"));
    await expect
      .element(screen.getByTestId("role-profile-textarea"))
      .toHaveValue(expect.stringContaining("# SOUL: Release Captain"));

    // Preview mode renders markdown cleanly.
    await userEvent.click(screen.getByTestId("role-profile-mode-preview"));
    await expect.element(screen.getByTestId("mock-markdown")).toBeVisible();
    await userEvent.click(screen.getByTestId("role-profile-mode-edit"));

    // Switch to MEMORY.md and back — unsaved SOUL.md draft stays intact.
    await userEvent.click(screen.getByTestId("role-profile-tab-memory"));
    await expect
      .element(screen.getByTestId("role-profile-textarea"))
      .toHaveValue("# MEMORY\n- Initial note");
    await userEvent.click(screen.getByTestId("role-profile-tab-soul"));
    await expect
      .element(screen.getByTestId("role-profile-textarea"))
      .toHaveValue(expect.stringContaining("# SOUL: Release Captain"));

    state.writeMock.mockResolvedValueOnce(
      ok({
        threadId: THREAD_ID,
        document: makeDoc({
          kind: "soul",
          exists: true,
          content: "# SOUL: Release Captain\n",
          contentHash: "hash-soul-1",
          sizeBytes: 25,
          updatedAt: "2026-12-15T06:01:00.000Z",
          estimatedTokens: 6,
        }),
      }),
    );

    await userEvent.click(screen.getByTestId("role-profile-save"));
    await vi.waitFor(() => {
      expect(state.writeMock).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: expect.objectContaining({
          threadId: THREAD_ID,
          kind: "soul",
          expectedHash: null,
        }),
      });
    });

    // Clear file flow sends locked expectedHash.
    state.deleteMock.mockResolvedValueOnce(
      ok({ threadId: THREAD_ID, kind: "soul", deleted: true }),
    );
    await userEvent.click(screen.getByTestId("role-profile-delete-trigger"));
    await expect.element(screen.getByTestId("role-profile-delete-confirm")).toBeVisible();
    await userEvent.click(screen.getByTestId("role-profile-delete-confirm-button"));

    await vi.waitFor(() => {
      expect(state.deleteMock).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: {
          threadId: THREAD_ID,
          kind: "soul",
          expectedHash: "hash-soul-1",
        },
      });
    });
  });

  it("keeps draft baseHash locked on external drift, surfaces conflict banner, and recovers via reload", async () => {
    resetMocks();
    state.readMock
      .mockResolvedValueOnce(
        ok({
          threadId: THREAD_ID,
          writable: true,
          soul: makeDoc({
            kind: "soul",
            exists: true,
            content: "v1",
            contentHash: "hash-v1",
            sizeBytes: 2,
            updatedAt: "2026-12-15T06:00:00.000Z",
            estimatedTokens: 1,
          }),
          memory: makeDoc({ kind: "memory" }),
          autoDistillEnabled: false,
        }),
      )
      .mockResolvedValueOnce(
        ok({
          threadId: THREAD_ID,
          writable: true,
          soul: makeDoc({
            kind: "soul",
            exists: true,
            content: "external-v2",
            contentHash: "hash-v2",
            sizeBytes: 11,
            updatedAt: "2026-12-15T06:02:00.000Z",
            estimatedTokens: 3,
          }),
          memory: makeDoc({ kind: "memory" }),
          autoDistillEnabled: false,
        }),
      )
      .mockResolvedValueOnce(
        ok({
          threadId: THREAD_ID,
          writable: true,
          soul: makeDoc({
            kind: "soul",
            exists: true,
            content: "external-v2",
            contentHash: "hash-v2",
            sizeBytes: 11,
            updatedAt: "2026-12-15T06:02:00.000Z",
            estimatedTokens: 3,
          }),
          memory: makeDoc({ kind: "memory" }),
          autoDistillEnabled: false,
        }),
      );

    await using screen = await render(
      <RoleProfileDialog
        open
        onOpenChange={() => {}}
        environmentId={ENV_ID}
        threadId={THREAD_ID}
      />,
      { router: false }, // Dialog does not require router context.
    );

    const textarea = screen.getByTestId("role-profile-textarea");
    await expect.element(textarea).toHaveValue("v1");
    await textarea.fill("v1-local");

    // Reload brings hash-v2 from disk -> conflict banner appears immediately, draft stays intact.
    await userEvent.click(screen.getByTestId("role-profile-reload"));
    await expect.element(screen.getByTestId("role-profile-conflict-banner")).toBeVisible();
    await expect.element(textarea).toHaveValue("v1-local");

    // Saving still sends locked baseHash ("hash-v1"), never stealing "hash-v2".
    state.writeMock.mockResolvedValueOnce(
      fail(new RoleProfileError({ code: "conflict", kind: "soul" })),
    );
    await userEvent.click(screen.getByTestId("role-profile-save"));
    await vi.waitFor(() => {
      expect(state.writeMock).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: {
          threadId: THREAD_ID,
          kind: "soul",
          content: "v1-local",
          expectedHash: "hash-v1",
        },
      });
    });

    // Clicking "Reload from disk" discards conflicting draft and loads external-v2.
    await userEvent.click(screen.getByTestId("role-profile-conflict-reload"));
    await expect.element(textarea).toHaveValue("external-v2");
    expect(screen.getByTestId("role-profile-conflict-banner").query()).toBeNull();
  });

  it("supports manual incremental memory distillation and respects read-only archived threads", async () => {
    resetMocks();
    const onOpenThreadSettings = vi.fn();
    state.readMock.mockResolvedValueOnce(
      ok({
        threadId: THREAD_ID,
        writable: true,
        soul: makeDoc({ kind: "soul" }),
        memory: makeDoc({
          kind: "memory",
          exists: true,
          content: "# MEMORY\n- Keep zero migrations",
          contentHash: "hash-m1",
          sizeBytes: 31,
          updatedAt: "2026-12-15T06:00:00.000Z",
          estimatedTokens: 8,
        }),
        autoDistillEnabled: true,
      }),
    );
    state.distillMock.mockResolvedValueOnce(
      ok({
        threadId: THREAD_ID,
        document: makeDoc({
          kind: "memory",
          exists: true,
          content:
            "# MEMORY\n- Keep zero migrations\n\n### Distilled Memory (2026-12-15)\n- Shipped Wave 45A",
          contentHash: "hash-m2",
          sizeBytes: 92,
          updatedAt: "2026-12-15T06:05:00.000Z",
          estimatedTokens: 20,
        }),
        distilledRunCount: 2,
        appended: true,
      }),
    );

    await using screen = await render(
      <RoleProfileDialog
        open
        onOpenChange={() => {}}
        environmentId={ENV_ID}
        threadId={THREAD_ID}
        onOpenThreadSettings={onOpenThreadSettings}
      />,
      { router: false }, // Settings navigation callback is injected via prop.
    );

    await expect
      .element(screen.getByTestId("role-profile-auto-distill-status"))
      .toHaveTextContent("Auto-distill on idle lighten: On");

    await userEvent.click(screen.getByTestId("role-profile-distill"));
    await vi.waitFor(() => {
      expect(state.distillMock).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: { threadId: THREAD_ID },
      });
    });
    await expect
      .element(screen.getByTestId("role-profile-textarea"))
      .toHaveValue(expect.stringContaining("Shipped Wave 45A"));

    await userEvent.click(screen.getByTestId("role-profile-open-thread-settings"));
    expect(onOpenThreadSettings).toHaveBeenCalledOnce();
  });

  it("renders read-only notice and disables mutations for archived threads", async () => {
    resetMocks();
    state.readMock.mockResolvedValueOnce(
      ok({
        threadId: THREAD_ID,
        writable: false,
        soul: makeDoc({
          kind: "soul",
          exists: true,
          content: "# Archived SOUL",
          contentHash: "hash-arch",
          sizeBytes: 15,
          updatedAt: "2026-12-15T06:00:00.000Z",
          estimatedTokens: 4,
        }),
        memory: makeDoc({ kind: "memory" }),
        autoDistillEnabled: false,
      }),
    );

    await using screen = await render(
      <RoleProfileDialog
        open
        onOpenChange={() => {}}
        environmentId={ENV_ID}
        threadId={THREAD_ID}
      />,
      { router: false }, // Dialog does not require router context.
    );

    await expect.element(screen.getByTestId("role-profile-readonly-badge")).toBeVisible();
    await expect.element(screen.getByTestId("role-profile-readonly-notice")).toBeVisible();
    await expect
      .element(screen.getByTestId("role-profile-byte-count"))
      .toHaveTextContent("15 B / 64 KiB");
    await expect.element(screen.getByTestId("role-profile-save")).toBeDisabled();
    await expect.element(screen.getByTestId("role-profile-distill")).toBeDisabled();
    await expect
      .element(screen.getByTestId("role-profile-insert-worktree-protocol"))
      .toBeDisabled();
    expect(screen.getByTestId("role-profile-delete-trigger").query()).toBeNull();
  });

  it("revokes SOUL.md delete confirmation when an in-flight distill resolves so MEMORY.md is never mistakenly cleared", async () => {
    resetMocks();
    state.readMock.mockResolvedValueOnce(
      ok({
        threadId: THREAD_ID,
        writable: true,
        soul: makeDoc({
          kind: "soul",
          exists: true,
          content: "# SOUL v1",
          contentHash: "hash-s1",
          sizeBytes: 9,
          updatedAt: "2026-12-15T06:00:00.000Z",
          estimatedTokens: 3,
        }),
        memory: makeDoc({
          kind: "memory",
          exists: true,
          content: "# MEMORY v1",
          contentHash: "hash-m1",
          sizeBytes: 11,
          updatedAt: "2026-12-15T06:00:00.000Z",
          estimatedTokens: 3,
        }),
        autoDistillEnabled: false,
      }),
    );

    type DistillMockResult = Awaited<ReturnType<typeof state.distillMock>>;
    let resolveDistill: ((value: DistillMockResult) => void) | undefined;
    state.distillMock.mockImplementationOnce(
      () =>
        new Promise<DistillMockResult>((resolve) => {
          resolveDistill = resolve;
        }),
    );

    await using screen = await render(
      <RoleProfileDialog
        open
        onOpenChange={() => {}}
        environmentId={ENV_ID}
        threadId={THREAD_ID}
      />,
      { router: false },
    );

    await expect.element(screen.getByTestId("role-profile-textarea")).toHaveValue("# SOUL v1");
    await expect
      .element(screen.getByTestId("role-profile-byte-count"))
      .toHaveTextContent("9 B / 64 KiB");

    // 1. Trigger in-flight distill.
    await userEvent.click(screen.getByTestId("role-profile-distill"));
    await vi.waitFor(() => {
      expect(state.distillMock).toHaveBeenCalledOnce();
    });

    // 2. While distill is pending, open the SOUL.md clear confirmation bar.
    await userEvent.click(screen.getByTestId("role-profile-delete-trigger"));
    await expect.element(screen.getByTestId("role-profile-delete-confirm")).toBeVisible();
    expect(screen.getByTestId("role-profile-delete-confirm").element().textContent).toContain(
      "SOUL.md",
    );

    // 3. Distill resolves with hash-m2 -> confirmation bar MUST close automatically and never switch/delete MEMORY.md.
    resolveDistill?.(
      ok({
        threadId: THREAD_ID,
        document: makeDoc({
          kind: "memory",
          exists: true,
          content: "# MEMORY v2",
          contentHash: "hash-m2",
          sizeBytes: 11,
          updatedAt: "2026-12-15T06:05:00.000Z",
          estimatedTokens: 3,
        }),
        distilledRunCount: 1,
        appended: true,
      }),
    );

    await vi.waitFor(() => {
      expect(screen.getByTestId("role-profile-delete-confirm").query()).toBeNull();
    });
    // Still on SOUL.md (not hijacked to MEMORY.md) and zero delete calls issued.
    await expect.element(screen.getByTestId("role-profile-textarea")).toHaveValue("# SOUL v1");
    expect(state.deleteMock).not.toHaveBeenCalled();
  });

  it("revokes clear confirmation when reload updates contentHash from s1 to s2", async () => {
    resetMocks();
    state.readMock
      .mockResolvedValueOnce(
        ok({
          threadId: THREAD_ID,
          writable: true,
          soul: makeDoc({
            kind: "soul",
            exists: true,
            content: "# SOUL s1",
            contentHash: "hash-s1",
            sizeBytes: 9,
            updatedAt: "2026-12-15T06:00:00.000Z",
            estimatedTokens: 3,
          }),
          memory: makeDoc({ kind: "memory" }),
          autoDistillEnabled: false,
        }),
      )
      .mockResolvedValueOnce(
        ok({
          threadId: THREAD_ID,
          writable: true,
          soul: makeDoc({
            kind: "soul",
            exists: true,
            content: "# SOUL s2",
            contentHash: "hash-s2",
            sizeBytes: 9,
            updatedAt: "2026-12-15T06:02:00.000Z",
            estimatedTokens: 3,
          }),
          memory: makeDoc({ kind: "memory" }),
          autoDistillEnabled: false,
        }),
      );

    await using screen = await render(
      <RoleProfileDialog
        open
        onOpenChange={() => {}}
        environmentId={ENV_ID}
        threadId={THREAD_ID}
      />,
      { router: false },
    );

    await expect.element(screen.getByTestId("role-profile-textarea")).toHaveValue("# SOUL s1");

    // Open clear confirmation locked to hash-s1.
    await userEvent.click(screen.getByTestId("role-profile-delete-trigger"));
    await expect.element(screen.getByTestId("role-profile-delete-confirm")).toBeVisible();

    // Reload brings hash-s2 -> confirmation bar MUST be revoked automatically and never send hash-s2.
    await userEvent.click(screen.getByTestId("role-profile-reload"));
    await expect.element(screen.getByTestId("role-profile-textarea")).toHaveValue("# SOUL s2");
    await vi.waitFor(() => {
      expect(screen.getByTestId("role-profile-delete-confirm").query()).toBeNull();
    });
    expect(state.deleteMock).not.toHaveBeenCalled();
  });

  it("shows a capacity-full warning toast instead of up-to-date when MEMORY.md cannot fit any new distilled run", async () => {
    resetMocks();
    const toastSpy = vi.spyOn(toastManager, "add");
    const fullContent = "U".repeat(65_340);
    const fullMemoryDoc = makeDoc({
      kind: "memory",
      exists: true,
      content: fullContent,
      contentHash: "hash-full",
      sizeBytes: 65_340,
      updatedAt: "2026-12-15T06:00:00.000Z",
      estimatedTokens: 16_335,
    });

    state.readMock.mockResolvedValueOnce(
      ok({
        threadId: THREAD_ID,
        writable: true,
        soul: makeDoc({ kind: "soul" }),
        memory: fullMemoryDoc,
        autoDistillEnabled: false,
      }),
    );
    state.distillMock.mockResolvedValueOnce(
      ok({
        threadId: THREAD_ID,
        document: fullMemoryDoc,
        distilledRunCount: 0,
        appended: false,
        skippedReason: "capacity_full",
      }),
    );

    await using screen = await render(
      <RoleProfileDialog
        open
        onOpenChange={() => {}}
        environmentId={ENV_ID}
        threadId={THREAD_ID}
      />,
      { router: false },
    );

    await expect.element(screen.getByTestId("role-profile-textarea")).toBeVisible();
    await userEvent.click(screen.getByTestId("role-profile-distill"));

    await vi.waitFor(() => {
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "warning",
          title: "MEMORY.md is full",
          description: expect.stringContaining("64 KiB"),
        }),
      );
    });
    expect(toastSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({
        title: "MEMORY.md is up to date",
      }),
    );
    toastSpy.mockRestore();
  });

  it("ignores late stale distill responses after an in-window save or reload updated MEMORY.md", async () => {
    resetMocks();
    const toastSpy = vi.spyOn(toastManager, "add");
    const v2Memory = makeDoc({
      kind: "memory",
      exists: true,
      content: "# MEMORY v2",
      contentHash: "hash-m2",
      sizeBytes: 11,
      updatedAt: "2026-12-15T06:00:00.000Z",
      estimatedTokens: 3,
    });
    const savedMemory = makeDoc({
      kind: "memory",
      exists: true,
      content: "# MEMORY v2\n## User Note",
      contentHash: "hash-m-saved",
      sizeBytes: 24,
      updatedAt: "2026-12-15T06:01:00.000Z",
      estimatedTokens: 6,
    });
    const reloadedMemory = makeDoc({
      kind: "memory",
      exists: true,
      content: "# MEMORY v1\n## Rolled Back Note",
      contentHash: "hash-m-reloaded",
      sizeBytes: 31,
      updatedAt: "2026-12-15T06:02:00.000Z",
      estimatedTokens: 8,
    });

    state.readMock
      .mockResolvedValueOnce(
        ok({
          threadId: THREAD_ID,
          writable: true,
          soul: makeDoc({ kind: "soul" }),
          memory: v2Memory,
          autoDistillEnabled: false,
        }),
      )
      .mockResolvedValueOnce(
        ok({
          threadId: THREAD_ID,
          writable: true,
          soul: makeDoc({ kind: "soul" }),
          memory: reloadedMemory,
          autoDistillEnabled: false,
        }),
      );
    state.writeMock.mockResolvedValueOnce(
      ok({
        threadId: THREAD_ID,
        document: savedMemory,
      }),
    );

    type DistillMockResult = Awaited<ReturnType<typeof state.distillMock>>;
    let resolveDistill1!: (value: DistillMockResult) => void;
    let resolveDistill2!: (value: DistillMockResult) => void;
    state.distillMock
      .mockImplementationOnce(
        () =>
          new Promise<DistillMockResult>((resolve) => {
            resolveDistill1 = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<DistillMockResult>((resolve) => {
            resolveDistill2 = resolve;
          }),
      );

    await using screen = await render(
      <RoleProfileDialog
        open
        onOpenChange={() => {}}
        environmentId={ENV_ID}
        threadId={THREAD_ID}
      />,
      { router: false },
    );

    await userEvent.click(screen.getByTestId("role-profile-tab-memory"));
    await expect.element(screen.getByTestId("role-profile-textarea")).toHaveValue("# MEMORY v2");

    // 1. Start distill (pending), edit and save MEMORY.md in the same dialog, then let stale distill resolve.
    await userEvent.click(screen.getByTestId("role-profile-distill"));
    await userEvent.fill(screen.getByTestId("role-profile-textarea"), "# MEMORY v2\n## User Note");
    await userEvent.click(screen.getByTestId("role-profile-save"));
    await expect
      .element(screen.getByTestId("role-profile-textarea"))
      .toHaveValue("# MEMORY v2\n## User Note");

    resolveDistill1(
      ok({
        threadId: THREAD_ID,
        document: v2Memory,
        distilledRunCount: 0,
        appended: false,
        skippedReason: "up_to_date",
      }),
    );
    await Promise.resolve();
    await Promise.resolve();
    await expect
      .element(screen.getByTestId("role-profile-textarea"))
      .toHaveValue("# MEMORY v2\n## User Note");
    expect(toastSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({ title: "MEMORY.md is up to date" }),
    );

    // 2. Start another distill (pending), click Reload which brings rolled-back content, then let stale distill resolve.
    await userEvent.click(screen.getByTestId("role-profile-distill"));
    await userEvent.click(screen.getByTestId("role-profile-reload"));
    await expect
      .element(screen.getByTestId("role-profile-textarea"))
      .toHaveValue("# MEMORY v1\n## Rolled Back Note");

    resolveDistill2(
      ok({
        threadId: THREAD_ID,
        document: savedMemory,
        distilledRunCount: 0,
        appended: false,
        skippedReason: "up_to_date",
      }),
    );
    await Promise.resolve();
    await Promise.resolve();
    await expect
      .element(screen.getByTestId("role-profile-textarea"))
      .toHaveValue("# MEMORY v1\n## Rolled Back Note");
    expect(toastSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({ title: "MEMORY.md is up to date" }),
    );
    toastSpy.mockRestore();
  });

  it("keeps save and clear conflict banners intact when an earlier distill returns stale up_to_date", async () => {
    resetMocks();
    const toastSpy = vi.spyOn(toastManager, "add");
    const v2Memory = makeDoc({
      kind: "memory",
      exists: true,
      content: "# MEMORY v2",
      contentHash: "hash-m2",
      sizeBytes: 11,
      updatedAt: "2026-12-15T06:00:00.000Z",
      estimatedTokens: 3,
    });

    state.readMock.mockResolvedValue(
      ok({
        threadId: THREAD_ID,
        writable: true,
        soul: makeDoc({ kind: "soul" }),
        memory: v2Memory,
        autoDistillEnabled: false,
      }),
    );
    state.writeMock.mockResolvedValueOnce(
      fail(new RoleProfileError({ code: "conflict", kind: "memory", threadId: THREAD_ID })),
    );
    state.deleteMock.mockResolvedValueOnce(
      fail(new RoleProfileError({ code: "conflict", kind: "memory", threadId: THREAD_ID })),
    );

    type DistillMockResult = Awaited<ReturnType<typeof state.distillMock>>;
    let resolveDistillAfterSaveConflict!: (value: DistillMockResult) => void;
    let resolveDistillAfterDeleteConflict!: (value: DistillMockResult) => void;
    state.distillMock
      .mockImplementationOnce(
        () =>
          new Promise<DistillMockResult>((resolve) => {
            resolveDistillAfterSaveConflict = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<DistillMockResult>((resolve) => {
            resolveDistillAfterDeleteConflict = resolve;
          }),
      );

    await using screen = await render(
      <RoleProfileDialog
        open
        onOpenChange={() => {}}
        environmentId={ENV_ID}
        threadId={THREAD_ID}
      />,
      { router: false },
    );

    await userEvent.click(screen.getByTestId("role-profile-tab-memory"));
    await expect.element(screen.getByTestId("role-profile-textarea")).toHaveValue("# MEMORY v2");

    // 1. Start distill (pending), then save fails with conflict -> banner appears -> late stale distill must NOT clear banner or draft.
    await userEvent.click(screen.getByTestId("role-profile-distill"));
    await userEvent.fill(screen.getByTestId("role-profile-textarea"), "# MEMORY v2 + draft");
    await userEvent.click(screen.getByTestId("role-profile-save"));
    await expect.element(screen.getByTestId("role-profile-conflict-banner")).toBeVisible();

    resolveDistillAfterSaveConflict(
      ok({
        threadId: THREAD_ID,
        document: v2Memory,
        distilledRunCount: 0,
        appended: false,
        skippedReason: "up_to_date",
      }),
    );
    await Promise.resolve();
    await Promise.resolve();
    await expect.element(screen.getByTestId("role-profile-conflict-banner")).toBeVisible();
    await expect
      .element(screen.getByTestId("role-profile-textarea"))
      .toHaveValue("# MEMORY v2 + draft");
    expect(toastSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({ title: "MEMORY.md is up to date" }),
    );

    // Reload to clear the save conflict before testing clear conflict.
    await userEvent.click(screen.getByTestId("role-profile-conflict-reload"));
    await vi.waitFor(() => {
      expect(screen.getByTestId("role-profile-conflict-banner").query()).toBeNull();
    });

    // 2. Start distill (pending), then confirm clear fails with conflict -> banner appears -> late stale distill must NOT clear banner.
    await userEvent.click(screen.getByTestId("role-profile-distill"));
    await userEvent.click(screen.getByTestId("role-profile-delete-trigger"));
    await userEvent.click(screen.getByTestId("role-profile-delete-confirm-button"));
    await expect.element(screen.getByTestId("role-profile-conflict-banner")).toBeVisible();

    resolveDistillAfterDeleteConflict(
      ok({
        threadId: THREAD_ID,
        document: v2Memory,
        distilledRunCount: 0,
        appended: false,
        skippedReason: "up_to_date",
      }),
    );
    await Promise.resolve();
    await Promise.resolve();
    await expect.element(screen.getByTestId("role-profile-conflict-banner")).toBeVisible();
    expect(toastSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({ title: "MEMORY.md is up to date" }),
    );
    toastSpy.mockRestore();
  });

  it("inserts the worktree delegation protocol into SOUL.md, activates Save without auto-saving, stays idempotent on repeat, and hides on MEMORY.md", async () => {
    resetMocks();
    const toastSpy = vi.spyOn(toastManager, "add");
    state.readMock.mockResolvedValueOnce(
      ok({
        threadId: THREAD_ID,
        writable: true,
        soul: makeDoc({
          kind: "soul",
          exists: true,
          content: "# SOUL: Release Captain\n\n## Mission\n- Coordinate releases cleanly.",
          contentHash: "hash-soul-proto",
          sizeBytes: 66,
          updatedAt: "2026-12-15T06:00:00.000Z",
          estimatedTokens: 17,
        }),
        memory: makeDoc({ kind: "memory" }),
        autoDistillEnabled: false,
      }),
    );

    await using screen = await render(
      <RoleProfileDialog
        open
        onOpenChange={() => {}}
        environmentId={ENV_ID}
        threadId={THREAD_ID}
        threadTitle="Release Captain"
      />,
      { router: false },
    );

    const textarea = screen.getByTestId("role-profile-textarea");
    const insertButton = screen.getByTestId("role-profile-insert-worktree-protocol");
    const saveButton = screen.getByTestId("role-profile-save");

    await expect.element(insertButton).toBeEnabled();
    await expect.element(saveButton).toBeDisabled();

    // First click appends protocol to draft, enables Save, and does not auto-save.
    await userEvent.click(insertButton);
    await expect.element(textarea).toHaveValue(expect.stringContaining("## Working Protocol"));
    await expect.element(textarea).toHaveValue(expect.stringContaining("## Decisions Needed"));
    await expect.element(saveButton).toBeEnabled();
    expect(state.writeMock).not.toHaveBeenCalled();
    expect(toastSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "success",
        title: "Worktree delegation protocol inserted",
      }),
    );

    const insertedDraft = (textarea.element() as HTMLTextAreaElement).value;

    // Second click is idempotent: draft unchanged and info toast shown.
    await userEvent.click(insertButton);
    await expect.element(textarea).toHaveValue(insertedDraft);
    expect(toastSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "info",
        title: "Worktree delegation protocol already included",
      }),
    );

    // Switching to MEMORY.md hides the SOUL-only protocol button.
    await userEvent.click(screen.getByTestId("role-profile-tab-memory"));
    expect(screen.getByTestId("role-profile-insert-worktree-protocol").query()).toBeNull();
    toastSpy.mockRestore();
  });

  it("auto-drafts Chinese SOUL.md from session into editor and activates Save without writing to disk", async () => {
    resetMocks();
    const toastSpy = vi.spyOn(toastManager, "add");
    state.readMock.mockResolvedValueOnce(
      ok({
        threadId: THREAD_ID,
        writable: true,
        soul: makeDoc({ kind: "soul", exists: false }),
        memory: makeDoc({ kind: "memory", exists: false }),
        autoDistillEnabled: false,
      }),
    );
    state.autoDraftSoulMock.mockResolvedValueOnce(
      ok({
        threadId: THREAD_ID,
        content:
          "# Acme 后端工程师 · 角色档案（SOUL）\n\n## 职责与边界\n- 负责服务端接口\n\n## 原则与红线\n- 严禁跳测\n\n## 工作协议\n- 先跑门禁再交付\n",
        estimatedTokens: 48,
        sampledRunCount: 3,
      }),
    );

    await using screen = await render(
      <RoleProfileDialog
        open
        onOpenChange={() => {}}
        environmentId={ENV_ID}
        threadId={THREAD_ID}
        threadTitle="Acme 后端工程师"
      />,
      { router: false },
    );

    const autoDraftBtn = screen.getByTestId("role-profile-auto-draft-soul");
    const saveButton = screen.getByTestId("role-profile-save");
    const textarea = screen.getByTestId("role-profile-textarea");

    await expect.element(autoDraftBtn).toBeEnabled();
    await expect.element(saveButton).toBeDisabled();

    await userEvent.click(autoDraftBtn);

    expect(state.autoDraftSoulMock).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: { threadId: THREAD_ID },
    });
    await expect.element(textarea).toHaveValue(expect.stringContaining("## 职责与边界"));
    await expect.element(textarea).toHaveValue(expect.stringContaining("## 工作协议"));
    await expect.element(saveButton).toBeEnabled();
    expect(state.writeMock).not.toHaveBeenCalled();

    // Switching to MEMORY.md hides the SOUL-only auto-draft button.
    await userEvent.click(screen.getByTestId("role-profile-tab-memory"));
    expect(screen.getByTestId("role-profile-auto-draft-soul").query()).toBeNull();
    toastSpy.mockRestore();
  });

  it("hides auto-draft button on legacy servers without roleProfileAutoDraft capability", async () => {
    resetMocks({ roleProfilesCapability: true, roleProfileAutoDraftCapability: undefined });
    state.readMock.mockResolvedValueOnce(
      ok({
        threadId: THREAD_ID,
        writable: true,
        soul: makeDoc({ kind: "soul", exists: false }),
        memory: makeDoc({ kind: "memory", exists: false }),
        autoDistillEnabled: false,
      }),
    );

    await using screen = await render(
      <RoleProfileDialog
        open
        onOpenChange={() => {}}
        environmentId={ENV_ID}
        threadId={THREAD_ID}
        threadTitle="老服角色"
      />,
      { router: false },
    );

    await expect.element(screen.getByTestId("role-profile-textarea")).toBeVisible();
    expect(screen.getByTestId("role-profile-auto-draft-soul").query()).toBeNull();
  });

  it("drops late auto-draft SOUL.md reply if user typed handwritten edits in flight, and never forces tab/edit switch from MEMORY.md preview", async () => {
    resetMocks();
    state.readMock.mockResolvedValueOnce(
      ok({
        threadId: THREAD_ID,
        writable: true,
        soul: makeDoc({ kind: "soul", exists: false }),
        memory: makeDoc({
          kind: "memory",
          exists: true,
          content: "# Existing Memory",
          contentHash: "hash-mem-1",
          sizeBytes: 17,
        }),
        autoDistillEnabled: false,
      }),
    );

    let resolveDraft1!: (value: AtomResult<AutoDraftRoleSoulResult>) => void;
    state.autoDraftSoulMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveDraft1 = resolve;
        }),
    );

    await using screen = await render(
      <RoleProfileDialog
        open
        onOpenChange={() => {}}
        environmentId={ENV_ID}
        threadId={THREAD_ID}
        threadTitle="并发测试角色"
      />,
      { router: false },
    );

    const textarea = screen.getByTestId("role-profile-textarea");
    await expect.element(textarea).toBeVisible();

    // 1. Trigger auto-draft, then type handwritten SOUL content while request is still in flight.
    await userEvent.click(screen.getByTestId("role-profile-auto-draft-soul"));
    await userEvent.fill(textarea, "HANDWRITTEN SOUL EDITS");
    await expect.element(textarea).toHaveValue("HANDWRITTEN SOUL EDITS");

    // Late auto-draft arrives -> MUST be dropped without overwriting handwritten content.
    resolveDraft1(
      ok({
        threadId: THREAD_ID,
        content: "# LATE AUTO DRAFT THAT MUST BE DROPPED",
        estimatedTokens: 12,
        sampledRunCount: 2,
      }),
    );
    await Promise.resolve();
    await Promise.resolve();
    await expect.element(textarea).toHaveValue("HANDWRITTEN SOUL EDITS");

    // 2. Trigger a second auto-draft, then switch to MEMORY.md tab and Preview mode while in flight.
    let resolveDraft2!: (value: AtomResult<AutoDraftRoleSoulResult>) => void;
    state.autoDraftSoulMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveDraft2 = resolve;
        }),
    );
    await userEvent.click(screen.getByTestId("role-profile-auto-draft-soul"));
    await userEvent.click(screen.getByTestId("role-profile-tab-memory"));
    await userEvent.click(screen.getByTestId("role-profile-mode-preview"));
    await expect
      .element(screen.getByTestId("mock-markdown"))
      .toHaveTextContent("# Existing Memory");

    // Late auto-draft arrives -> MUST NOT force-switch back to SOUL.md or Edit mode!
    resolveDraft2(
      ok({
        threadId: THREAD_ID,
        content: "# SECOND AUTO DRAFT",
        estimatedTokens: 10,
        sampledRunCount: 2,
      }),
    );
    await Promise.resolve();
    await Promise.resolve();
    await expect
      .element(screen.getByTestId("mock-markdown"))
      .toHaveTextContent("# Existing Memory");
    expect(screen.getByTestId("role-profile-textarea").query()).toBeNull();
  });

  it("invalidates in-flight auto-draft immediately when Save or Discard is clicked, keeping handwritten content across save success/conflict/error", async () => {
    resetMocks();
    const initialSoul = makeDoc({
      kind: "soul",
      exists: true,
      content: "# INITIAL ON DISK",
      contentHash: "hash-s1",
      sizeBytes: 17,
    });
    state.readMock.mockResolvedValue(
      ok({
        threadId: THREAD_ID,
        writable: true,
        soul: initialSoul,
        memory: makeDoc({ kind: "memory" }),
        autoDistillEnabled: false,
      }),
    );

    await using screen = await render(
      <RoleProfileDialog
        open
        onOpenChange={() => {}}
        environmentId={ENV_ID}
        threadId={THREAD_ID}
        threadTitle="保存竞态测试"
      />,
      { router: false },
    );
    const textarea = screen.getByTestId("role-profile-textarea");
    await expect.element(textarea).toHaveValue("# INITIAL ON DISK");

    // 1. Handwrite -> Auto-draft (pending) -> Save (pending) -> Auto-draft resolves first -> Save fails (IO error):
    // handwritten content MUST remain intact (never overwritten by stale auto-draft).
    let resolveDraftA!: (value: AtomResult<AutoDraftRoleSoulResult>) => void;
    let resolveWriteA!: (value: Awaited<ReturnType<typeof state.writeMock>>) => void;
    state.autoDraftSoulMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveDraftA = resolve;
        }),
    );
    state.writeMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveWriteA = resolve;
        }),
    );

    await userEvent.fill(textarea, "# HANDWRITTEN KEEP");
    await userEvent.click(screen.getByTestId("role-profile-auto-draft-soul"));
    await userEvent.click(screen.getByTestId("role-profile-save"));

    resolveDraftA(
      ok({
        threadId: THREAD_ID,
        content: "# STALE GENERATED DRAFT A",
        estimatedTokens: 10,
        sampledRunCount: 1,
      }),
    );
    await Promise.resolve();
    await Promise.resolve();

    resolveWriteA(
      fail(new RoleProfileError({ code: "io_error", kind: "soul", threadId: THREAD_ID })),
    );
    await Promise.resolve();
    await Promise.resolve();
    await expect.element(textarea).toHaveValue("# HANDWRITTEN KEEP");

    // 2. Auto-draft (pending) -> Save (pending) -> Auto-draft resolves first -> Save succeeds:
    // editor MUST show saved handwritten text and Save button becomes disabled.
    let resolveDraftB!: (value: AtomResult<AutoDraftRoleSoulResult>) => void;
    let resolveWriteB!: (value: Awaited<ReturnType<typeof state.writeMock>>) => void;
    state.autoDraftSoulMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveDraftB = resolve;
        }),
    );
    state.writeMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveWriteB = resolve;
        }),
    );

    await userEvent.click(screen.getByTestId("role-profile-auto-draft-soul"));
    await userEvent.click(screen.getByTestId("role-profile-save"));

    resolveDraftB(
      ok({
        threadId: THREAD_ID,
        content: "# STALE GENERATED DRAFT B",
        estimatedTokens: 10,
        sampledRunCount: 1,
      }),
    );
    await Promise.resolve();
    await Promise.resolve();

    resolveWriteB(
      ok({
        threadId: THREAD_ID,
        document: makeDoc({
          kind: "soul",
          exists: true,
          content: "# HANDWRITTEN KEEP",
          contentHash: "hash-s2",
          sizeBytes: 18,
        }),
      }),
    );
    await expect.element(textarea).toHaveValue("# HANDWRITTEN KEEP");
    await expect.element(screen.getByTestId("role-profile-save")).toBeDisabled();

    // 3. Edit -> Auto-draft (pending) -> Discard -> Auto-draft resolves late -> editor stays at saved content.
    let resolveDraftC!: (value: AtomResult<AutoDraftRoleSoulResult>) => void;
    state.autoDraftSoulMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveDraftC = resolve;
        }),
    );
    await userEvent.fill(textarea, "# TEMP BEFORE DISCARD");
    await userEvent.click(screen.getByTestId("role-profile-auto-draft-soul"));
    await userEvent.click(screen.getByTestId("role-profile-discard"));
    await expect.element(textarea).toHaveValue("# HANDWRITTEN KEEP");

    resolveDraftC(
      ok({
        threadId: THREAD_ID,
        content: "# STALE GENERATED DRAFT C",
        estimatedTokens: 10,
        sampledRunCount: 1,
      }),
    );
    await Promise.resolve();
    await Promise.resolve();
    await expect.element(textarea).toHaveValue("# HANDWRITTEN KEEP");
  });
});
