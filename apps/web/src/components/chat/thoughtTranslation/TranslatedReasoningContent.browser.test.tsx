import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../../test/render";
import "../../../index.css";

import {
  ensureClientSettingsHydrated,
  persistClientSettingsPatch,
} from "../../../hooks/useSettings";
import { serverEnvironment } from "../../../state/server";
import {
  TimelineRowActivityCtx,
  TimelineRowCtx,
  type TimelineRowActivityState,
  type TimelineRowSharedState,
  type TimelineWorkEntry,
} from "../timelineRowContext";
import { ReasoningTraceContent } from "../TimelineWorkEntryRow";
import { clearThoughtTranslationCache } from "./thoughtTranslation.logic";

const ENV_ID = EnvironmentId.make("env-thought-test");

function makeWorkEntry(detail: string): TimelineWorkEntry {
  return {
    id: "work-reasoning-1",
    createdAt: "2026-11-26T00:00:00.000Z",
    label: "Thought",
    detail,
    tone: "thinking",
  };
}

const ROW_SHARED_STATE = {
  pendingApprovals: new Map(),
  respondingRequestIds: [],
  canOperateThread: true,
  onRespondToApproval: undefined,
  citationRequest: null,
  onReplyToResponse: undefined,
  listRef: { current: null },
  timestampFormat: "24-hour",
  routeThreadKey: "thread-test",
  threadRef: null,
  markdownCwd: undefined,
  resolvedTheme: "dark",
  workspaceRoot: undefined,
  skills: [],
  runs: [],
  activeThreadEnvironmentId: ENV_ID,
  onRevertToTurnCount: () => {},
  onUseArtifactTemplate: () => {},
  onSendAppMessage: undefined,
  onAppFullscreenChange: () => {},
  onRunShellCommand: undefined,
  findActive: false,
  onImageExpand: () => {},
  onOpenToolDiff: undefined,
  onOpenTurnDiff: undefined,
  renderHtmlRender: undefined,
  turnItemSource: undefined,
  onOpenThread: () => {},
  workflowOpening: null,
  onForkFromRun: undefined,
  onToggleTurnFold: () => {},
  onToggleAttemptFold: () => {},
  onFileOpen: () => {},
  onFileDownload: () => {},
  openPullRequest: () => {},
  onToggleWorkGroup: () => {},
  onToggleWorkEntry: () => {},
  onCancelWorktreeSetup: null,
  retryableWorkspacePreparationRunIds: new Set(),
  onRetryWorkspacePreparation: null,
  onWorktreeSetupWorkLocally: null,
  onOpenWorktreeSetupTerminal: null,
  workGroupViewState: {
    scrollPositions: new Map(),
    expandedEntries: new Set(),
  },
} satisfies TimelineRowSharedState;

const ROW_ACTIVITY_STATE = {
  isWorking: false,
  isCompacting: false,
  isRevertingCheckpoint: false,
  awaitingUser: false,
  isPreparingWorktree: false,
  providerStartingLabel: null,
  providerStarting: null,
  latestRunId: null,
  backgroundWorktreeSetup: null,
  liveAnswerPreview: null,
} satisfies TimelineRowActivityState;

async function resetThoughtTranslationSettings(patch?: {
  readonly thoughtTranslationEnabled?: boolean;
  readonly thoughtTranslationMode?: "bilingual" | "immersion";
  readonly thoughtTranslationEndpoint?: string;
  readonly thoughtTranslationModel?: string;
  readonly thoughtTranslationApiKey?: string;
}) {
  clearThoughtTranslationCache();
  await ensureClientSettingsHydrated();
  await act(() =>
    persistClientSettingsPatch(
      {
        thoughtTranslationEnabled: patch?.thoughtTranslationEnabled ?? false,
        thoughtTranslationMode: patch?.thoughtTranslationMode ?? "bilingual",
        thoughtTranslationEndpoint: patch?.thoughtTranslationEndpoint ?? "",
        thoughtTranslationModel: patch?.thoughtTranslationModel ?? "",
        thoughtTranslationApiKey: patch?.thoughtTranslationApiKey ?? "",
      },
      async () => {},
    ),
  );
}

function renderReasoning(detail: string) {
  return render(
    <TimelineRowCtx value={ROW_SHARED_STATE}>
      <TimelineRowActivityCtx value={ROW_ACTIVITY_STATE}>
        <ReasoningTraceContent entries={[makeWorkEntry(detail)]} />
      </TimelineRowActivityCtx>
    </TimelineRowCtx>,
    { router: false },
  );
}

it("mounts zero translation UI and triggers zero RPC calls when disabled", async () => {
  await resetThoughtTranslationSettings();
  using runSpy = vi.spyOn(serverEnvironment.translateThought, "run");

  await using screen = await renderReasoning("Inspecting the routing tree for regressions.");
  await expect
    .element(screen.getByText("Inspecting the routing tree for regressions."))
    .toBeVisible();
  await expect.element(screen.getByTestId("thought-translation-bar")).not.toBeInTheDocument();
  expect(runSpy).not.toHaveBeenCalled();
});

it("translates English paragraphs, skips Chinese paragraphs, supports mode toggle, and retries on failure", async () => {
  await resetThoughtTranslationSettings({
    thoughtTranslationEnabled: true,
    thoughtTranslationMode: "bilingual",
    thoughtTranslationEndpoint: "http://localhost:11434/v1",
    thoughtTranslationModel: "qwen2.5:3b",
  });

  using permSpy = vi
    .spyOn(serverEnvironment.translateThought, "permissionAtom")
    .mockImplementation(() => Atom.make(true));

  let attempts = 0;
  using runSpy = vi
    .spyOn(serverEnvironment.translateThought, "run")
    .mockImplementation((_registry, target) => {
      attempts += 1;
      if (attempts === 1) {
        return Effect.fail({ detail: "Temporary timeout" } as never);
      }
      return Effect.succeed({
        translatedText: `中文译文：${target.input.text}`,
        latencyMs: 12,
      });
    });

  const detail = [
    "Checking the sticky header layout in MarkdownCodeBlock.",
    "",
    "这一段本来就是中文，不需要重复翻译。",
  ].join("\n");

  await using screen = await renderReasoning(detail);

  // First attempt fails gracefully while original English remains visible.
  await expect
    .element(screen.getByTestId("thought-translation-error"))
    .toHaveTextContent("Temporary timeout");
  await expect
    .element(screen.getByText("Checking the sticky header layout in MarkdownCodeBlock."))
    .toBeVisible();
  expect(runSpy).toHaveBeenCalledTimes(1);

  // Clicking Retry succeeds and only translates the English paragraph (not the Chinese paragraph).
  await screen.getByRole("button", { name: "Retry" }).click();
  await expect
    .element(screen.getByTestId("thought-translation-zh"))
    .toHaveTextContent("中文译文：Checking the sticky header layout in MarkdownCodeBlock.");
  expect(runSpy).toHaveBeenCalledTimes(2);
  expect(permSpy).toHaveBeenCalled();

  // Switch per-block toggle to Original -> hides translated block.
  await screen.getByRole("button", { name: "Original" }).click();
  await expect.element(screen.getByTestId("thought-translation-zh")).not.toBeInTheDocument();

  // Switch to Chinese (immersion) -> shows translated Chinese without duplicate English paragraph.
  await screen.getByRole("button", { name: "Chinese" }).click();
  await expect
    .element(screen.getByText("中文译文：Checking the sticky header layout in MarkdownCodeBlock."))
    .toBeVisible();
});
