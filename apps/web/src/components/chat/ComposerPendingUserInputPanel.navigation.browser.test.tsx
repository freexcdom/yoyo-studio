import {
  EnvironmentId,
  NodeId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import { makeThreadRequestsResolvedAnnouncer } from "@t3tools/client-runtime/state/thread-requests";
import { useLayoutEffect, useRef, type ComponentProps } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

vi.mock(import("../ChatMarkdown"), async (importOriginal) => ({
  ...(await importOriginal()),
  default: (({ text }: { text: string }) => <p>{text}</p>) as never,
}));

import { act, fakeTimers, render } from "../../../test/render";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { makeThreadProjectionFixture } from "../../test-fixtures";
import { toastManager } from "../ui/toast";
import { ComposerPendingUserInputPanel } from "./ComposerPendingUserInputPanel";
import { usePendingThreadRequests, usePendingUserInputDraft } from "./usePendingThreadRequests";

const threadRef = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };

const prompt = {
  requestId: RuntimeRequestId.make("question-navigation"),
  createdAt: "2026-10-09T00:00:00.000Z",
  dismissible: false,
  responseCapability: "live" as const,
  questions: [0, 1, 2].map((index) => ({
    id: `question-${index}`,
    header: `Question ${index + 1}`,
    question: `Choose for question ${index + 1}`,
    options: [{ label: "Incremental", description: "One module at a time" }],
    multiSelect: false,
  })),
};

function questionProjection(threadId: ThreadId, requestIds = ["first", "second"]) {
  const projection = makeThreadProjectionFixture();
  return {
    ...projection,
    thread: { ...projection.thread, id: threadId },
    runtimeRequests: requestIds.map((id) => ({
      id: RuntimeRequestId.make(id),
      nodeId: NodeId.make(id),
      providerTurnId: null,
      nativeRequestRef: null,
      kind: "user_input" as const,
      status: "pending" as const,
      responseCapability: { type: "message" as const },
      createdAt: projection.updatedAt,
      resolvedAt: null,
    })),
    turnItems: requestIds.map((id, ordinal) => ({
      id: TurnItemId.make(id),
      threadId,
      runId: null,
      nodeId: NodeId.make(id),
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal,
      status: "completed" as const,
      title: null,
      startedAt: projection.updatedAt,
      completedAt: projection.updatedAt,
      updatedAt: projection.updatedAt,
      type: "user_input_request" as const,
      requestId: RuntimeRequestId.make(id),
      questions: prompt.questions,
    })),
  } satisfies OrchestrationV2ThreadProjection;
}

interface ProbeProps {
  environmentId: EnvironmentId;
  projection: OrchestrationV2ThreadProjection;
  loading?: boolean;
  draftTarget?: DraftId;
}

function useProbeRequests({ environmentId, projection, loading = false, draftTarget }: ProbeProps) {
  const promptRef = useRef("");
  const composerRef = useRef(null);
  const requests = usePendingThreadRequests({
    environmentId,
    activeThreadId: projection.thread.id,
    serverProjection: loading ? null : projection,
    supportsQuestionAttachments: false,
    composerDraftTarget: draftTarget ?? { environmentId, threadId: projection.thread.id },
    setComposerDraftPrompt: (target, prompt) =>
      useComposerDraftStore.getState().setPrompt(target, prompt),
    promptRef,
    composerRef,
    setThreadError: () => {},
  });
  const draft = usePendingUserInputDraft({
    environmentId,
    activeThreadId: projection.thread.id,
    activePendingUserInput: requests.activePendingUserInput,
    supportsQuestionAttachments: false,
  });
  return { ...requests, ...draft };
}

let requests: ReturnType<typeof useProbeRequests>;

function PendingRequestsProbe(props: ProbeProps) {
  const state = useProbeRequests(props);
  useLayoutEffect(() => {
    requests = state;
  });
  return null;
}

it("retains answers, selections and question position after leaving chat, including while the projection reloads", async () => {
  using _timers = fakeTimers();
  const environmentId = EnvironmentId.make("remount-environment");
  const projection = questionProjection(threadRef.threadId);
  const probe = (loading = false) => (
    <PendingRequestsProbe environmentId={environmentId} projection={projection} loading={loading} />
  );
  await using screen = await render(probe());
  await act(() =>
    requests.onChangeActivePendingUserInputCustomAnswer("question-0", "Keep my text"),
  );
  await act(() => requests.onAdvanceActivePendingUserInput());
  await act(() => requests.onSelectActivePendingUserInputOption("question-1", "Incremental"));
  await act(() => requests.onAdvanceActivePendingUserInput());
  const expected = {
    activePendingQuestionIndex: 2,
    activePendingDraftAnswers: {
      "question-0": { customAnswer: "Keep my text" },
      "question-1": { selectedOptionValues: ["Incremental"] },
    },
  };
  expect(requests).toMatchObject(expected);

  // New thread and Settings both unmount the chat that owns this hook.
  await screen.rerender(null);
  await screen.rerender(probe());
  expect(requests).toMatchObject(expected);

  await screen.rerender(null);
  await screen.rerender(probe(true));
  expect(requests.activePendingUserInput).toBeNull();
  await screen.rerender(probe());
  expect(requests).toMatchObject(expected);
});

it("tells the user when an option click moves their typed answer into the hidden composer draft", async () => {
  using _timers = fakeTimers();
  const environmentId = EnvironmentId.make("displaced-environment");
  const draftTarget = { environmentId, threadId: threadRef.threadId };
  const draftPrompt = () => useComposerDraftStore.getState().getComposerDraft(draftTarget)?.prompt;
  using toast = vi.spyOn(toastManager, "add");
  const probe = (threadId: ThreadId) => (
    <PendingRequestsProbe environmentId={environmentId} projection={questionProjection(threadId)} />
  );
  await using screen = await render(probe(threadRef.threadId));

  await act(() => requests.onSelectActivePendingUserInputOption("question-0", "Incremental"));
  expect(toast).not.toHaveBeenCalled();

  await act(() => requests.onChangeActivePendingUserInputCustomAnswer("question-0", "first try"));
  await act(() => requests.onSelectActivePendingUserInputOption("question-0", "Incremental"));
  expect(draftPrompt()).toBe("first try");
  expect(toast).toHaveBeenCalledTimes(1);
  expect(toast).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "info",
      title: "Your typed text was set aside",
      description: "It will be back in the composer once the question is answered.",
      data: { threadRef: draftTarget },
    }),
  );

  await act(() => requests.onChangeActivePendingUserInputCustomAnswer("question-0", "second try"));
  expect(draftPrompt()).toBe("first try");
  expect(requests.activePendingDraftAnswers["question-0"]).toMatchObject({
    customAnswer: "second try",
  });
  expect(toast).toHaveBeenCalledTimes(1);

  // The hook outlives a thread switch; text set aside in another thread is in another draft.
  await screen.rerender(probe(ThreadId.make("other-thread")));
  await act(() => requests.onChangeActivePendingUserInputCustomAnswer("question-0", "elsewhere"));
  await act(() => requests.onSelectActivePendingUserInputOption("question-0", "Incremental"));
  await screen.rerender(probe(threadRef.threadId));

  // regression: #35205 undo puts the set-aside text back, so the draft must not keep a copy to resend
  await act(() => requests.onChangeActivePendingUserInputCustomAnswer("question-0", "first try"));
  expect(draftPrompt() ?? "").toBe("");

  // Text set aside into a queued-message edit draft never withdraws from the thread draft.
  await screen.rerender(
    <PendingRequestsProbe
      environmentId={environmentId}
      projection={questionProjection(threadRef.threadId)}
      draftTarget={DraftId.make("queued-edit")}
    />,
  );
  await act(() => requests.onChangeActivePendingUserInputCustomAnswer("question-0", "foo"));
  await act(() => requests.onSelectActivePendingUserInputOption("question-0", "Incremental"));
  await screen.rerender(probe(threadRef.threadId));
  useComposerDraftStore.getState().setPrompt(draftTarget, "foo");
  await act(() => requests.onChangeActivePendingUserInputCustomAnswer("question-0", "foo"));
  expect(draftPrompt()).toBe("foo");
});

function QuestionPositionProbe(props: ProbeProps) {
  const state = useProbeRequests(props);
  return (
    <>
      <output>Question {state.activePendingQuestionIndex + 1}</output>
      <button
        type="button"
        onClick={() => state.onSelectActivePendingUserInputOption("question-0", "Incremental")}
      >
        Choose Incremental
      </button>
      <button type="button" onClick={() => state.onAdvanceActivePendingUserInput()}>
        Submit
      </button>
    </>
  );
}

it("stays on an unanswered question when the composer submits", async () => {
  await using screen = await render(
    <QuestionPositionProbe
      environmentId={EnvironmentId.make("unanswered-environment")}
      projection={questionProjection(threadRef.threadId)}
    />,
  );
  const submit = screen.getByRole("button", { name: "Submit" });
  await userEvent.click(submit);
  await expect.element(screen.getByRole("status")).toHaveTextContent("Question 1");

  await userEvent.click(screen.getByRole("button", { name: "Choose Incremental" }));
  await userEvent.click(submit);
  await expect.element(screen.getByRole("status")).toHaveTextContent("Question 2");
});

it("isolates drafts by environment, thread and request and discards only resolved requests", async () => {
  using _timers = fakeTimers();
  const environmentId = EnvironmentId.make("scope-environment");
  const projection = questionProjection(threadRef.threadId);
  const scopes = [
    { environmentId, projection },
    { environmentId: EnvironmentId.make("other-environment"), projection },
    { environmentId, projection: questionProjection(ThreadId.make("other-thread")) },
    { environmentId, projection: questionProjection(threadRef.threadId, ["second", "first"]) },
  ];
  await using screen = await render(null);
  const show = (scope: ComponentProps<typeof PendingRequestsProbe>) =>
    screen.rerender(<PendingRequestsProbe {...scope} />);
  for (const [index, scope] of scopes.entries()) {
    await show(scope);
    expect(requests.activePendingQuestionIndex).toBe(0);
    expect(requests.activePendingDraftAnswers["question-0"]?.customAnswer).toBeUndefined();
    await act(() =>
      requests.onChangeActivePendingUserInputCustomAnswer("question-0", `Answer ${index}`),
    );
    await act(() => requests.onAdvanceActivePendingUserInput());
  }

  // "first" was answered on another device.
  await show({
    environmentId,
    projection: {
      ...projection,
      runtimeRequests: projection.runtimeRequests.map((request) =>
        request.id === "first"
          ? { ...request, status: "resolved", resolvedAt: projection.updatedAt }
          : request,
      ),
    },
  });
  expect(requests.activePendingUserInput?.requestId).toBe("second");
  await act(() =>
    makeThreadRequestsResolvedAnnouncer(
      environmentId,
      threadRef.threadId,
    )([
      { id: RuntimeRequestId.make("first"), status: "resolved" },
      { id: RuntimeRequestId.make("second"), status: "pending" },
    ]),
  );
  for (const [index, scope] of scopes.entries()) {
    await show(scope);
    expect(requests.activePendingQuestionIndex).toBe(index === 0 ? 0 : 1);
    expect(requests.activePendingDraftAnswers["question-0"]?.customAnswer).toBe(
      index === 0 ? undefined : `Answer ${index}`,
    );
  }
});

function PanelNavigationProbe(props: ProbeProps) {
  const state = useProbeRequests(props);
  return (
    <>
      <output>Step {state.activePendingQuestionIndex + 1}</output>
      <ComposerPendingUserInputPanel
        pendingUserInputs={state.pendingUserInputs}
        cwd={undefined}
        threadRef={{ environmentId: props.environmentId, threadId: props.projection.thread.id }}
        respondingRequestIds={[]}
        answers={state.activePendingDraftAnswers}
        questionIndex={state.activePendingQuestionIndex}
        onToggleOption={state.onSelectActivePendingUserInputOption}
        onChangeCustomAnswer={state.onChangeActivePendingUserInputCustomAnswer}
        onChangeOptionNote={state.onChangeActivePendingUserInputOptionNote}
        onSelectAllRecommended={state.onSelectAllRecommendedPendingUserInput}
        onJumpToQuestion={state.onJumpToActivePendingUserInputQuestion}
        onPrevious={state.onPreviousActivePendingUserInputQuestion}
        onAdvance={state.onAdvanceActivePendingUserInput}
        onDismiss={vi.fn()}
      />
    </>
  );
}

it("keeps single-select on Question 1 after clicking an option until Next or Enter is pressed", async () => {
  using _timers = fakeTimers();
  await using screen = await render(
    <PanelNavigationProbe
      environmentId={EnvironmentId.make("panel-nav-environment")}
      projection={questionProjection(threadRef.threadId)}
    />,
  );

  await expect.element(screen.getByRole("status")).toHaveTextContent("Step 1");
  await screen.getByRole("button", { name: /Incremental/ }).click();
  vi.advanceTimersByTime(500);
  await expect.element(screen.getByRole("status")).toHaveTextContent("Step 1");

  await screen.getByRole("button", { name: /Next/ }).click();
  await expect.element(screen.getByRole("status")).toHaveTextContent("Step 2");

  await screen.getByRole("button", { name: /Incremental/ }).click();
  await userEvent.keyboard("{Enter}");
  await expect.element(screen.getByRole("status")).toHaveTextContent("Step 3");
});

it("clamps step jumps, jumps to first unanswered from last step, writes optionNote safely, and selects all recommended without auto-submitting", async () => {
  const environmentId = EnvironmentId.make("wave6-full-hook-environment");
  const draftTarget = { environmentId, threadId: threadRef.threadId };
  useComposerDraftStore.getState().setPrompt(draftTarget, "Existing thread draft");

  const base = questionProjection(threadRef.threadId, ["wave6-req"]);
  const projection: OrchestrationV2ThreadProjection = {
    ...base,
    turnItems: base.turnItems.map((item) =>
      item.type === "user_input_request"
        ? {
            ...item,
            questions: [
              {
                id: "q-db",
                header: "Database",
                question: "Pick a database",
                options: [
                  { label: "SQLite (Recommended)", value: "sqlite", description: "Embedded" },
                  { label: "Postgres", value: "postgres", description: "Server" },
                ],
                multiSelect: false,
              },
              {
                id: "q-surfaces",
                header: "Surfaces",
                question: "Pick surfaces",
                options: [
                  { label: "Web（推荐）", value: "web", description: "Browser" },
                  { label: "Desktop", value: "desktop", description: "Electron" },
                ],
                multiSelect: true,
              },
              {
                id: "q-locked",
                header: "Mode",
                question: "Pick mode",
                allowCustomAnswer: false,
                options: [
                  { label: "Safe", value: "safe", description: "Default" },
                  { label: "Fast", value: "fast", description: "Skip checks" },
                ],
                multiSelect: false,
              },
            ],
          }
        : item,
    ),
  };

  await using _screen = await render(
    <PendingRequestsProbe environmentId={environmentId} projection={projection} />,
  );

  // Jump clamps out-of-range indices safely.
  await act(() => requests.onJumpToActivePendingUserInputQuestion(99));
  expect(requests.activePendingQuestionIndex).toBe(2);
  await act(() => requests.onJumpToActivePendingUserInputQuestion(-5));
  expect(requests.activePendingQuestionIndex).toBe(0);

  // Jump to last question (index 2), answer it while index 0 & 1 are unanswered -> advance jumps to index 0 (never silently fails).
  await act(() => requests.onJumpToActivePendingUserInputQuestion(2));
  await act(() => requests.onSelectActivePendingUserInputOption("q-locked", "safe"));
  await act(() => requests.onChangeActivePendingUserInputOptionNote("q-locked", "blocked note"));
  expect(requests.activePendingDraftAnswers["q-locked"]?.optionNote).toBeUndefined();
  await act(() => requests.onAdvanceActivePendingUserInput());
  expect(requests.activePendingQuestionIndex).toBe(0);

  // Use recommended selects all recommended options without auto-submitting or wiping thread draft.
  await act(() => requests.onSelectAllRecommendedPendingUserInput());
  expect(requests.activePendingDraftAnswers["q-db"]?.selectedOptionValues).toEqual(["sqlite"]);
  expect(requests.activePendingDraftAnswers["q-surfaces"]?.selectedOptionValues).toEqual(["web"]);
  expect(requests.activePendingDraftAnswers["q-locked"]?.selectedOptionValues).toEqual(["safe"]);
  expect(requests.activePendingQuestionIndex).toBe(0);

  // Adding an optionNote keeps preset selection and does not disturb the composer thread draft.
  await act(() => requests.onChangeActivePendingUserInputOptionNote("q-db", "Enable WAL mode"));
  await act(() => requests.onSelectActivePendingUserInputOption("q-surfaces", "desktop"));
  await act(() =>
    requests.onChangeActivePendingUserInputOptionNote("q-surfaces", "Verify Chromium first"),
  );
  expect(useComposerDraftStore.getState().getComposerDraft(draftTarget)?.prompt).toBe(
    "Existing thread draft",
  );
  expect(requests.activePendingResolvedAnswers).toEqual({
    "q-db": { selectedOptionValues: ["sqlite"], optionNote: "Enable WAL mode" },
    "q-surfaces": {
      selectedOptionValues: ["web", "desktop"],
      optionNote: "Verify Chromium first",
    },
    "q-locked": "safe",
  });
});
