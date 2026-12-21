import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import type { ReactNode } from "react";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { fakeTimers, render } from "../../../test/render";
import type { PendingUserInput } from "../../session-logic";
import { Select, SelectTrigger } from "../ui/select";
import { ComposerPendingUserInputPanel } from "./ComposerPendingUserInputPanel";

const threadRef = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };

const prompt: PendingUserInput = {
  requestId: RuntimeRequestId.make("question-shortcuts"),
  createdAt: "2026-10-31T00:00:00.000Z",
  dismissible: false,
  responseCapability: "live",
  questions: [
    {
      id: "question",
      header: "Rollout",
      question: "How should this ship?",
      options: [{ label: "Incremental", description: "One module at a time" }],
      multiSelect: true,
    },
  ],
};

it.each<{ focus: string; control: ReactNode; toggles: boolean }>([
  { focus: "a page button", control: <button type="button" aria-label="Focused" />, toggles: true },
  {
    focus: "a dialog",
    control: (
      <div role="dialog">
        <button type="button" aria-label="Focused" />
      </div>
    ),
    toggles: false,
  },
  {
    focus: "a popup",
    control: (
      <div data-slot="menu-popup">
        <button type="button" aria-label="Focused" />
      </div>
    ),
    toggles: false,
  },
  {
    focus: "a menu",
    control: (
      <div role="menu">
        <button type="button" role="menuitem" aria-label="Focused" />
      </div>
    ),
    toggles: false,
  },
  {
    focus: "a select",
    control: (
      <select aria-label="Focused">
        <option>One</option>
      </select>
    ),
    toggles: false,
  },
  {
    focus: "a closed select menu",
    control: (
      <Select>
        <SelectTrigger aria-label="Focused" />
      </Select>
    ),
    toggles: false,
  },
  {
    focus: "a device screen that takes the key",
    control: (
      <div
        role="application"
        aria-label="Focused"
        tabIndex={0}
        onKeyDown={(event) => event.preventDefault()}
      />
    ),
    toggles: false,
  },
])(
  "digit shortcut with focus in $focus toggles an option: $toggles",
  async ({ control, toggles }) => {
    const onToggleOption = vi.fn();
    await using screen = await render(
      <>
        {control}
        <ComposerPendingUserInputPanel
          pendingUserInputs={[prompt]}
          cwd={undefined}
          threadRef={threadRef}
          respondingRequestIds={[]}
          answers={{}}
          questionIndex={0}
          onToggleOption={onToggleOption}
          onAdvance={vi.fn()}
          onDismiss={vi.fn()}
        />
      </>,
    );
    await expect.element(screen.getByText("Incremental")).toBeVisible();
    screen.getByLabelText("Focused").element().focus();

    await userEvent.keyboard("1");

    expect(onToggleOption.mock.calls).toEqual(toggles ? [["question", "Incremental"]] : []);
  },
);

it("does not auto-submit after 200ms on single-select and requires explicit Enter or button confirmation", async () => {
  using _timers = fakeTimers();
  const onAdvance = vi.fn();
  const singleSelectPrompt: PendingUserInput = {
    requestId: RuntimeRequestId.make("single-select-manual"),
    createdAt: "2026-10-31T00:00:00.000Z",
    dismissible: false,
    responseCapability: "live",
    questions: [
      {
        id: "strategy",
        header: "Strategy",
        question: "Pick a rollout strategy",
        options: [
          { label: "Canary (Recommended)", value: "canary", description: "Gradual traffic ramp" },
          { label: "Blue-green", value: "blue-green", description: "Instant switch" },
        ],
        multiSelect: false,
      },
    ],
  };

  function Harness() {
    const [selected, setSelected] = useState<string[]>([]);
    return (
      <ComposerPendingUserInputPanel
        pendingUserInputs={[singleSelectPrompt]}
        cwd={undefined}
        threadRef={threadRef}
        respondingRequestIds={[]}
        answers={selected.length > 0 ? { strategy: { selectedOptionValues: selected } } : {}}
        questionIndex={0}
        onToggleOption={(_qid, value) => setSelected([value])}
        onAdvance={onAdvance}
        onDismiss={vi.fn()}
      />
    );
  }

  await using screen = await render(<Harness />);
  const canaryButton = screen.getByRole("button", { name: /Canary/ });
  await expect.element(screen.getByText("Recommended", { exact: true })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Submit" })).toBeDisabled();

  await canaryButton.click();
  await expect.element(canaryButton).toHaveAttribute("aria-pressed", "true");
  vi.advanceTimersByTime(500);
  expect(onAdvance).not.toHaveBeenCalled();

  // ArrowDown moves selection to the second option without auto-submitting.
  await userEvent.keyboard("{ArrowDown}");
  const blueGreenButton = screen.getByRole("button", { name: /Blue-green/ });
  await expect.element(blueGreenButton).toHaveAttribute("aria-pressed", "true");
  vi.advanceTimersByTime(500);
  expect(onAdvance).not.toHaveBeenCalled();

  // Enter confirms the selected choice.
  await userEvent.keyboard("{Enter}");
  expect(onAdvance).toHaveBeenCalledTimes(1);

  // Explicit Submit button also confirms.
  await screen.getByRole("button", { name: "Submit" }).click();
  expect(onAdvance).toHaveBeenCalledTimes(2);
});

it("supports the Other / Custom answer card and hides custom UI when allowCustomAnswer is false", async () => {
  const onAdvance = vi.fn();
  const onChangeCustomAnswer = vi.fn();
  const onChangeOptionNote = vi.fn();
  const customPrompt: PendingUserInput = {
    requestId: RuntimeRequestId.make("custom-answer"),
    createdAt: "2026-10-31T00:00:00.000Z",
    dismissible: false,
    responseCapability: "live",
    questions: [
      {
        id: "framework",
        header: "Framework",
        question: "Which framework?",
        options: [
          { label: "React", description: "UI library" },
          { label: "Solid", description: "Fine-grained reactivity" },
        ],
        multiSelect: false,
      },
    ],
  };

  function CustomHarness() {
    const [draft, setDraft] = useState<{
      selectedOptionValues?: string[];
      customAnswer?: string;
      optionNote?: string;
    }>({});
    return (
      <ComposerPendingUserInputPanel
        pendingUserInputs={[customPrompt]}
        cwd={undefined}
        threadRef={threadRef}
        respondingRequestIds={[]}
        answers={{ framework: draft }}
        questionIndex={0}
        onToggleOption={(_qid, value) =>
          setDraft((prev) => ({ ...prev, selectedOptionValues: [value], customAnswer: "" }))
        }
        onChangeCustomAnswer={(qid, value) => {
          onChangeCustomAnswer(qid, value);
          setDraft((prev) => ({ ...prev, customAnswer: value }));
        }}
        onChangeOptionNote={(qid, note) => {
          onChangeOptionNote(qid, note);
          setDraft((prev) => ({ ...prev, optionNote: note }));
        }}
        onAdvance={onAdvance}
        onDismiss={vi.fn()}
      />
    );
  }

  await using screen = await render(<CustomHarness />);

  // Selecting a preset option reveals the optional note input.
  await screen.getByRole("button", { name: /React/ }).click();
  const noteInput = screen.getByPlaceholder("Add an optional note...");
  await expect.element(noteInput).toBeVisible();
  await userEvent.type(noteInput, "Prefer React 19");
  expect(onChangeOptionNote).toHaveBeenLastCalledWith("framework", "Prefer React 19");

  // Clicking Other / Custom answer opens & focuses the textarea, hides the preset note input,
  // blocks submitting the hidden old preset while blank, and restores the preset on Escape.
  await screen.getByRole("button", { name: /Other \/ Custom answer/ }).click();
  const textarea = screen.getByPlaceholder("Type your custom answer...");
  await expect.element(textarea).toBeVisible();
  expect(document.activeElement).toBe(textarea.element());
  expect(screen.container.querySelector('[data-pending-user-input-note-row="true"]')).toBeNull();
  await expect.element(screen.getByRole("button", { name: "Submit" })).toBeDisabled();
  await userEvent.keyboard("{Enter}");
  expect(onAdvance).not.toHaveBeenCalled();

  await userEvent.keyboard("{Escape}");
  await expect.element(textarea).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("button", { name: /React/ }))
    .toHaveAttribute("aria-pressed", "true");
  await expect.element(screen.getByRole("button", { name: "Submit" })).toBeEnabled();

  // Re-open Other / Custom answer and type a multi-line custom answer.
  await screen.getByRole("button", { name: /Other \/ Custom answer/ }).click();
  const activeTextarea = screen.getByPlaceholder("Type your custom answer...");
  await expect.element(activeTextarea).toBeVisible();

  // Shift+Enter inserts a newline without advancing; Enter submits.
  await userEvent.type(activeTextarea, "Svelte 5{Shift>}{Enter}{/Shift}with runes");
  expect(onAdvance).not.toHaveBeenCalled();
  expect(onChangeCustomAnswer).toHaveBeenLastCalledWith("framework", "Svelte 5\nwith runes");

  await userEvent.keyboard("{Enter}");
  expect(onAdvance).toHaveBeenCalledTimes(1);

  await userEvent.keyboard("{Escape}");
  expect(document.activeElement).not.toBe(activeTextarea.element());

  // When allowCustomAnswer === false, strictly hide custom card and optional note input.
  const lockedPrompt: PendingUserInput = {
    ...customPrompt,
    requestId: RuntimeRequestId.make("locked-custom"),
    questions: [
      {
        ...customPrompt.questions[0]!,
        allowCustomAnswer: false,
      },
    ],
  };
  await screen.rerender(
    <ComposerPendingUserInputPanel
      pendingUserInputs={[lockedPrompt]}
      cwd={undefined}
      threadRef={threadRef}
      respondingRequestIds={[]}
      answers={{ framework: { selectedOptionValues: ["React"] } }}
      questionIndex={0}
      onToggleOption={vi.fn()}
      onAdvance={vi.fn()}
      onDismiss={vi.fn()}
    />,
  );
  expect(screen.container.querySelector('[data-pending-user-input-other-card="true"]')).toBeNull();
  expect(screen.container.querySelector('[data-pending-user-input-note-row="true"]')).toBeNull();

  // When allowOptionNote === false (with custom answers still allowed), keep Other card but hide note input.
  const noOptionNotePrompt: PendingUserInput = {
    ...customPrompt,
    requestId: RuntimeRequestId.make("no-option-note"),
    questions: [
      {
        ...customPrompt.questions[0]!,
        allowOptionNote: false,
      },
    ],
  };
  await screen.rerender(
    <ComposerPendingUserInputPanel
      pendingUserInputs={[noOptionNotePrompt]}
      cwd={undefined}
      threadRef={threadRef}
      respondingRequestIds={[]}
      answers={{ framework: { selectedOptionValues: ["React"] } }}
      questionIndex={0}
      onToggleOption={vi.fn()}
      onAdvance={vi.fn()}
      onDismiss={vi.fn()}
    />,
  );
  expect(
    screen.container.querySelector('[data-pending-user-input-other-card="true"]'),
  ).not.toBeNull();
  expect(screen.container.querySelector('[data-pending-user-input-note-row="true"]')).toBeNull();
});

it("renders step pills, Use recommended button, and Previous/Next/Submit actions for multi-question prompts", async () => {
  const onJumpToQuestion = vi.fn();
  const onPrevious = vi.fn();
  const onAdvance = vi.fn();
  const onSelectAllRecommended = vi.fn();
  const multiPrompt: PendingUserInput = {
    requestId: RuntimeRequestId.make("multi-step"),
    createdAt: "2026-10-31T00:00:00.000Z",
    dismissible: false,
    responseCapability: "live",
    questions: [
      {
        id: "q1",
        header: "Database",
        question: "Choose a database",
        options: [
          { label: "SQLite（推荐）", value: "sqlite", description: "Embedded" },
          { label: "Postgres", value: "postgres", description: "Server" },
        ],
        multiSelect: false,
      },
      {
        id: "q2",
        header: "Cache",
        question: "Choose caching",
        options: [
          { label: "(Recommended) Memory", value: "memory", description: "Zero ops" },
          { label: "Redis", value: "redis", description: "Distributed" },
        ],
        multiSelect: false,
      },
    ],
  };

  await using screen = await render(
    <ComposerPendingUserInputPanel
      pendingUserInputs={[multiPrompt]}
      cwd={undefined}
      threadRef={threadRef}
      respondingRequestIds={[]}
      answers={{ q1: { selectedOptionValues: ["sqlite"] } }}
      questionIndex={0}
      onToggleOption={vi.fn()}
      onAdvance={onAdvance}
      onPrevious={onPrevious}
      onJumpToQuestion={onJumpToQuestion}
      onSelectAllRecommended={onSelectAllRecommended}
      onDismiss={vi.fn()}
    />,
  );

  // Clean stripped label + Recommended badge + step pills + answered count.
  await expect.element(screen.getByText("SQLite", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Recommended", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("1/2 answered")).toBeVisible();
  expect(
    screen.container
      .querySelector('[data-pending-user-input-step="0"]')
      ?.getAttribute("data-answered"),
  ).toBe("true");
  expect(
    screen.container
      .querySelector('[data-pending-user-input-step="1"]')
      ?.getAttribute("data-answered"),
  ).toBe("false");

  // Use recommended selects recommendations without auto-submitting.
  await screen.getByRole("button", { name: /Use recommended/ }).click();
  expect(onSelectAllRecommended).toHaveBeenCalledTimes(1);
  expect(onAdvance).not.toHaveBeenCalled();

  // Clicking step pill 2 jumps to index 1.
  await screen.getByRole("tab", { name: /Cache/ }).click();
  expect(onJumpToQuestion).toHaveBeenCalledWith(1);

  // Previous is disabled on question 0; Next is enabled because q1 is answered.
  await expect.element(screen.getByRole("button", { name: /Previous/ })).toBeDisabled();
  await screen.getByRole("button", { name: /Next/ }).click();
  expect(onAdvance).toHaveBeenCalledTimes(1);

  // On the last question, Previous is enabled and Submit requires all questions answered.
  await screen.rerender(
    <ComposerPendingUserInputPanel
      pendingUserInputs={[multiPrompt]}
      cwd={undefined}
      threadRef={threadRef}
      respondingRequestIds={[]}
      answers={{
        q1: { selectedOptionValues: ["sqlite"] },
        q2: { selectedOptionValues: ["memory"] },
      }}
      questionIndex={1}
      onToggleOption={vi.fn()}
      onAdvance={onAdvance}
      onPrevious={onPrevious}
      onJumpToQuestion={onJumpToQuestion}
      onSelectAllRecommended={onSelectAllRecommended}
      onDismiss={vi.fn()}
    />,
  );
  await screen.getByRole("button", { name: /Previous/ }).click();
  expect(onPrevious).toHaveBeenCalledTimes(1);
  await expect.element(screen.getByRole("button", { name: /Submit/ })).toBeEnabled();
  await expect.element(screen.getByRole("button", { name: /Use recommended/ })).toBeDisabled();

  // When attachments are still preparing/uploading on a non-last question, Next stays disabled even with custom text.
  const blockedAdvance = vi.fn();
  await screen.rerender(
    <ComposerPendingUserInputPanel
      pendingUserInputs={[multiPrompt]}
      cwd={undefined}
      threadRef={threadRef}
      respondingRequestIds={[]}
      answers={{
        q1: { customAnswer: "Typed custom answer", attachmentCount: 1, attachmentsBlocked: true },
      }}
      questionIndex={0}
      onToggleOption={vi.fn()}
      onChangeCustomAnswer={vi.fn()}
      onAdvance={blockedAdvance}
      onPrevious={onPrevious}
      onJumpToQuestion={onJumpToQuestion}
      onSelectAllRecommended={onSelectAllRecommended}
      onDismiss={vi.fn()}
    />,
  );
  await expect.element(screen.getByRole("button", { name: /Next/ })).toBeDisabled();
  await userEvent.keyboard("{Enter}");
  expect(blockedAdvance).not.toHaveBeenCalled();
});

it("keeps blank-custom blocking across step jumps and allows ready attachment-only custom answers", async () => {
  const multiPrompt: PendingUserInput = {
    requestId: RuntimeRequestId.make("blank-custom-step-jump"),
    createdAt: "2026-10-31T00:00:00.000Z",
    dismissible: false,
    responseCapability: "live",
    questions: [
      {
        id: "q1",
        header: "Database",
        question: "Choose a database",
        options: [{ label: "SQLite", value: "sqlite", description: "Embedded" }],
        multiSelect: false,
      },
      {
        id: "q2",
        header: "Cache",
        question: "Choose caching",
        options: [{ label: "Redis", value: "redis", description: "Distributed" }],
        multiSelect: false,
      },
    ],
  };

  function StepJumpHarness() {
    const [questionIndex, setQuestionIndex] = useState(0);
    const [blockedIds, setBlockedIds] = useState<ReadonlyArray<string>>([]);
    return (
      <>
        <output data-testid="blocked-ids">{blockedIds.join(",")}</output>
        <ComposerPendingUserInputPanel
          pendingUserInputs={[multiPrompt]}
          cwd={undefined}
          threadRef={threadRef}
          respondingRequestIds={[]}
          answers={{
            q1: { selectedOptionValues: ["sqlite"] },
            q2: { selectedOptionValues: ["redis"] },
          }}
          questionIndex={questionIndex}
          onToggleOption={vi.fn()}
          onChangeCustomAnswer={vi.fn()}
          onJumpToQuestion={setQuestionIndex}
          onBlankCustomQuestionIdsChange={setBlockedIds}
          onAdvance={vi.fn()}
          onDismiss={vi.fn()}
        />
      </>
    );
  }

  await using screen = await render(<StepJumpHarness />);
  // Open blank "Other / Custom answer" on Q1, then jump to already-answered Q2 (last question).
  await screen.getByRole("button", { name: /Other \/ Custom answer/ }).click();
  await expect.element(screen.getByTestId("blocked-ids")).toHaveTextContent("q1");

  await screen.getByRole("tab", { name: /Cache/ }).click();
  await expect.element(screen.getByText("1/2 answered")).toBeVisible();
  expect(
    screen.container
      .querySelector('[data-pending-user-input-step="0"]')
      ?.getAttribute("data-answered"),
  ).toBe("false");
  await expect.element(screen.getByRole("button", { name: /Next unanswered/ })).toBeVisible();
  await expect.element(screen.getByTestId("blocked-ids")).toHaveTextContent("q1");

  // Ready attachment-only custom answer on a single question enables Submit.
  const onAttachmentSubmit = vi.fn();
  const singlePrompt: PendingUserInput = {
    requestId: RuntimeRequestId.make("attachment-only-custom"),
    createdAt: "2026-10-31T00:00:00.000Z",
    dismissible: false,
    responseCapability: "live",
    questions: [
      {
        id: "q-attach",
        header: "Screenshot",
        question: "Share details or a screenshot",
        options: [{ label: "None", value: "none", description: "No details" }],
        multiSelect: false,
      },
    ],
  };

  await screen.rerender(
    <ComposerPendingUserInputPanel
      pendingUserInputs={[singlePrompt]}
      cwd={undefined}
      threadRef={threadRef}
      respondingRequestIds={[]}
      answers={{
        "q-attach": { attachmentCount: 1, attachmentsBlocked: false },
      }}
      questionIndex={0}
      onToggleOption={vi.fn()}
      onChangeCustomAnswer={vi.fn()}
      onAdvance={onAttachmentSubmit}
      onDismiss={vi.fn()}
    />,
  );
  await screen.getByRole("button", { name: /Other \/ Custom answer/ }).click();
  const submitBtn = screen.getByRole("button", { name: "Submit" });
  await expect.element(submitBtn).toBeEnabled();
  await submitBtn.click();
  expect(onAttachmentSubmit).toHaveBeenCalledTimes(1);
});
