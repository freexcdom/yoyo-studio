import { createMemoryHistory } from "@tanstack/react-router";
import {
  NodeId,
  RunId,
  RuntimeRequestId,
  TurnItemId,
  type OrchestrationV2TurnItem,
  type UserInputQuestion,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  CODEX_PROVIDER,
  dispatchedCommands,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
  type FakeThread,
} from "../../test/fakeEnvironment";
import { render } from "../../test/render";

vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

const AT = DateTime.makeUnsafe("2026-11-27T01:00:00.000Z");

function threadWithPendingQuestions(
  name: string,
  requestIdValue: string,
  questions: ReadonlyArray<UserInputQuestion>,
): FakeThread {
  const thread = threadWithHistory(name, 1);
  const requestId = RuntimeRequestId.make(requestIdValue);
  const questionItem: OrchestrationV2TurnItem = {
    id: TurnItemId.make(`${name}-question-item`),
    threadId: thread.id,
    runId: RunId.make(`${name}-run-0`),
    nodeId: NodeId.make(`${name}-node`),
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 2,
    status: "completed",
    title: null,
    startedAt: AT,
    completedAt: AT,
    updatedAt: AT,
    type: "user_input_request",
    requestId,
    responseMode: "message",
    questions,
  };
  return {
    ...thread,
    items: [...thread.items, questionItem],
    runtimeRequests: [
      {
        id: requestId,
        nodeId: NodeId.make(`${name}-node`),
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input",
        status: "pending",
        responseCapability: { type: "message" },
        createdAt: AT,
        resolvedAt: null,
      },
    ],
  };
}

describe("ChatView pending user input end-to-end", () => {
  it("wires step jumps, Use recommended, optionNote, custom textarea <-> composer sync, focus isolation, and final RPC submission", async () => {
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);

    const multiQuestionThread = threadWithPendingQuestions(
      "thread-wave6-multi",
      "req-wave6-multi",
      [
        {
          id: "q-db",
          header: "Database",
          question: "Which database should we use?",
          options: [
            { label: "SQLite (Recommended)", value: "sqlite", description: "Embedded store" },
            { label: "Postgres", value: "postgres", description: "Managed server" },
          ],
          multiSelect: false,
        },
        {
          id: "q-surfaces",
          header: "Surfaces",
          question: "Which surfaces should be included?",
          options: [
            { label: "Web（推荐）", value: "web", description: "Browser UI" },
            { label: "Desktop", value: "desktop", description: "Electron wrapper" },
          ],
          multiSelect: true,
        },
        {
          id: "q-notes",
          header: "Custom",
          question: "Pick a rollout plan or write your own",
          options: [
            { label: "Canary", value: "canary", description: "Gradual ramp" },
            { label: "Full", value: "full", description: "Immediate cutover" },
          ],
          multiSelect: false,
        },
      ],
    );

    const lockedThread = threadWithPendingQuestions("thread-wave6-locked", "req-wave6-locked", [
      {
        id: "q-strict",
        header: "Strict choice",
        question: "Choose a strict option",
        allowCustomAnswer: false,
        options: [
          { label: "Alpha", value: "alpha", description: "First strict option" },
          { label: "Beta", value: "beta", description: "Second strict option" },
        ],
        multiSelect: false,
      },
    ]);

    using _env = installFakeEnvironment([multiQuestionThread, lockedThread], {
      providers: [CODEX_PROVIDER],
      acceptCommands: true,
    });

    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${multiQuestionThread.id}`] }),
    );
    await router.load();

    await using _app = await render(<AppRoot router={router} />, { router: false });

    await expect.element(page.getByText("Which database should we use?")).toBeVisible();

    // 1. Jump straight to last question (index 2) via step pill while Q1 & Q2 are unanswered.
    await page.getByRole("tab", { name: /Custom/ }).click();
    await expect.element(page.getByText("Pick a rollout plan or write your own")).toBeVisible();

    // Answer Q3 with Other / Custom answer; verify digits 1/2 do not hijack focus or toggle preset options
    // and that the bottom composer mirrors the card textarea.
    await page.getByRole("button", { name: /Other \/ Custom answer/ }).click();
    const customTextarea = page.getByPlaceholder("Type your custom answer...");
    await expect.element(customTextarea).toBeVisible();
    await userEvent.type(customTextarea, "Rollout 12 steps");
    expect(document.activeElement).toBe(customTextarea.element());
    await expect.element(customTextarea).toHaveValue("Rollout 12 steps");
    const bottomEditor = document.querySelector<HTMLElement>('[data-testid="composer-editor"]');
    expect(bottomEditor?.textContent).toContain("Rollout 12 steps");

    // On last question with earlier unanswered questions, primary CTA jumps to first unanswered (Q1) instead of silently failing.
    const nextUnansweredBtn = page.getByRole("button", { name: /Next unanswered/ });
    await expect.element(nextUnansweredBtn).toBeEnabled();
    await nextUnansweredBtn.click();
    await expect.element(page.getByText("Which database should we use?")).toBeVisible();

    // 2. Use recommended selects Q1 & Q2 recommendations WITHOUT auto-submitting.
    await page.getByRole("button", { name: /Use recommended/ }).click();
    expect(
      dispatchedCommands().filter((command) => command.type === "runtime-request.respond"),
    ).toHaveLength(0);

    // Add optionNote on Q1 (digits 1/2 inside input must NOT trigger option shortcuts).
    const q1Note = page.getByPlaceholder("Add an optional note...");
    await expect.element(q1Note).toBeVisible();
    await userEvent.type(q1Note, "WAL mode 12");
    expect(document.activeElement).toBe(q1Note.element());
    await expect.element(q1Note).toHaveValue("WAL mode 12");

    // Advance to Q2, toggle Desktop in addition to recommended Web, and add multi-select optionNote.
    const clickPanelAction = async (action: "next" | "previous" | "submit") => {
      const btn = document.querySelector<HTMLButtonElement>(
        `[data-pending-user-input-action="${action}"]`,
      );
      expect(btn).not.toBeNull();
      await userEvent.click(btn!);
    };
    await clickPanelAction("next");
    await expect.element(page.getByText("Which surfaces should be included?")).toBeVisible();
    await page.getByRole("button", { name: /Desktop/ }).click();
    const q2Note = page.getByPlaceholder("Add an optional note...");
    await userEvent.type(q2Note, "Ship web first");

    // Navigate to Q3 via Next, verify reverse bottom composer -> card sync & Previous/Next, then Submit all 3 answers!
    await clickPanelAction("next");
    await expect.element(page.getByText("Pick a rollout plan or write your own")).toBeVisible();
    await expect
      .element(page.getByPlaceholder("Type your custom answer..."))
      .toHaveValue("Rollout 12 steps");

    const composerEditor = page.getByTestId("composer-editor");
    await composerEditor.click();
    await userEvent.type(composerEditor, " total");
    await expect
      .element(page.getByPlaceholder("Type your custom answer..."))
      .toHaveValue("Rollout 12 steps total");

    await clickPanelAction("previous");
    await expect.element(page.getByText("Which surfaces should be included?")).toBeVisible();
    await clickPanelAction("next");

    await clickPanelAction("submit");
    await vi.waitFor(() => {
      const responses = dispatchedCommands().filter(
        (command) => command.type === "runtime-request.respond",
      );
      expect(responses).toHaveLength(1);
      expect(responses[0]).toMatchObject({
        type: "runtime-request.respond",
        requestId: "req-wave6-multi",
        answers: {
          "q-db": { selectedOptionValues: ["sqlite"], optionNote: "WAL mode 12" },
          "q-surfaces": {
            selectedOptionValues: ["web", "desktop"],
            optionNote: "Ship web first",
          },
          "q-notes": "Rollout 12 steps total",
        },
      });
    });

    // 3. Switch to allowCustomAnswer: false thread -> strictly hides Other card and note row.
    await router.navigate({ href: `/${ENVIRONMENT_ID}/${lockedThread.id}` });
    await expect.element(page.getByText("Choose a strict option")).toBeVisible();
    await page.getByRole("button", { name: /Alpha/ }).click();
    expect(document.querySelector('[data-pending-user-input-other-card="true"]')).toBeNull();
    expect(document.querySelector('[data-pending-user-input-note-row="true"]')).toBeNull();
  });
});
