import { type RuntimeRequestId, type ScopedThreadRef } from "@t3tools/contracts";
import {
  allowsPendingUserInputOptionNote,
  isPendingUserInputOptionSelected,
  normalizeSelectedOptionValues,
  resolvePendingUserInputAnswer,
  type PendingUserInputDraftAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";
import { T, useGT } from "gt-react";
import {
  CheckCheckIcon,
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CornerDownRightIcon,
  PencilLineIcon,
  StarIcon,
} from "lucide-react";
import { memo, use, useEffect, useEffectEvent, useRef, useState } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { isInSideChatPane } from "~/lib/sideChatPane";
import { cn } from "~/lib/utils";
import { markdownProseDirection, textDirection } from "~/textDirection";
import { derivePendingUserInputProgress } from "../../pendingUserInput";
import { type PendingUserInput } from "../../session-logic";
import ChatMarkdown from "../ChatMarkdown";
import { Button } from "../ui/button";
import { CheckboxMark } from "../ui/checkbox";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Kbd } from "../ui/kbd";
import { BackgroundThreadContext } from "./backgroundThread";
import { ComposerBanner } from "./ComposerBanner";
import {
  findRecommendedOptionValue,
  hasAnyRecommendedOption,
  parsePendingUserInputOptionLabel,
} from "./pendingUserInputPresentation.logic";

interface PendingUserInputPanelProps {
  pendingUserInputs: PendingUserInput[];
  cwd: string | undefined;
  threadRef: ScopedThreadRef;
  disabled?: boolean;
  respondingRequestIds: RuntimeRequestId[];
  answers: Record<string, PendingUserInputDraftAnswer>;
  questionIndex: number;
  onToggleOption: (questionId: string, optionValue: string) => void;
  onAdvance: () => void;
  onDismiss: (requestId: RuntimeRequestId) => void;
  onPrevious?: () => void;
  onJumpToQuestion?: (index: number) => void;
  onChangeCustomAnswer?: (questionId: string, value: string) => void;
  onChangeOptionNote?: (questionId: string, note: string) => void;
  onSelectAllRecommended?: () => void;
  onBlankCustomQuestionIdsChange?: (blockedQuestionIds: ReadonlyArray<string>) => void;
}

export const ComposerPendingUserInputPanel = memo(function ComposerPendingUserInputPanel({
  pendingUserInputs,
  cwd,
  threadRef,
  disabled = false,
  respondingRequestIds,
  answers,
  questionIndex,
  onToggleOption,
  onAdvance,
  onDismiss,
  onPrevious,
  onJumpToQuestion,
  onChangeCustomAnswer,
  onChangeOptionNote,
  onSelectAllRecommended,
  onBlankCustomQuestionIdsChange,
}: PendingUserInputPanelProps) {
  if (pendingUserInputs.length === 0) return null;
  const activePrompt = pendingUserInputs[0];
  if (!activePrompt) return null;

  return (
    <ComposerPendingUserInputCard
      key={activePrompt.requestId}
      prompt={activePrompt}
      cwd={cwd}
      threadRef={threadRef}
      disabled={disabled}
      isResponding={respondingRequestIds.includes(activePrompt.requestId)}
      answers={answers}
      questionIndex={questionIndex}
      onToggleOption={onToggleOption}
      onAdvance={onAdvance}
      onDismiss={onDismiss}
      onPrevious={onPrevious}
      onJumpToQuestion={onJumpToQuestion}
      onChangeCustomAnswer={onChangeCustomAnswer}
      onChangeOptionNote={onChangeOptionNote}
      onSelectAllRecommended={onSelectAllRecommended}
      onBlankCustomQuestionIdsChange={onBlankCustomQuestionIdsChange}
    />
  );
});

const ComposerPendingUserInputCard = memo(function ComposerPendingUserInputCard({
  prompt,
  cwd,
  threadRef,
  disabled,
  isResponding,
  answers,
  questionIndex,
  onToggleOption,
  onAdvance,
  onDismiss,
  onPrevious,
  onJumpToQuestion,
  onChangeCustomAnswer,
  onChangeOptionNote,
  onSelectAllRecommended,
  onBlankCustomQuestionIdsChange,
}: {
  prompt: PendingUserInput;
  cwd: string | undefined;
  threadRef: ScopedThreadRef;
  disabled: boolean;
  isResponding: boolean;
  answers: Record<string, PendingUserInputDraftAnswer>;
  questionIndex: number;
  onToggleOption: (questionId: string, optionValue: string) => void;
  onAdvance: () => void;
  onDismiss: (requestId: RuntimeRequestId) => void;
  onPrevious?: (() => void) | undefined;
  onJumpToQuestion?: ((index: number) => void) | undefined;
  onChangeCustomAnswer?: ((questionId: string, value: string) => void) | undefined;
  onChangeOptionNote?: ((questionId: string, note: string) => void) | undefined;
  onSelectAllRecommended?: (() => void) | undefined;
  onBlankCustomQuestionIdsChange?:
    | ((blockedQuestionIds: ReadonlyArray<string>) => void)
    | undefined;
}) {
  const gt = useGT();
  // Message-mode requests remain answerable after their provider turn ends.
  const canRespond = prompt.responseCapability !== "not_resumable";
  const responseDisabled = disabled || isResponding || !canRespond;
  const advance = useStableCallback(onAdvance);
  const [collapsedQuestionId, setCollapsedQuestionId] = useState<string | null>(null);
  const [expandedCustomQuestionIds, setExpandedCustomQuestionIds] = useState<ReadonlyArray<string>>(
    [],
  );
  const [localCustomByQuestion, setLocalCustomByQuestion] = useState<Record<string, string>>({});
  const [localNoteByQuestion, setLocalNoteByQuestion] = useState<Record<string, string>>({});

  const panelRef = useRef<HTMLDivElement | null>(null);
  const optionButtonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const customTriggerRef = useRef<HTMLButtonElement | null>(null);
  const customTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const pendingCustomFocusRef = useRef(false);

  // Keep question identity stable for its shortcut listener.
  const progress = derivePendingUserInputProgress(prompt.questions, answers, questionIndex);
  const activeQuestion = progress.activeQuestion;
  const activeQuestionId = activeQuestion?.id ?? null;
  const allowCustomAnswer = activeQuestion?.allowCustomAnswer !== false;
  const allowOptionNote =
    activeQuestion !== null && allowsPendingUserInputOptionNote(activeQuestion);
  const customAnswerValue = !allowCustomAnswer
    ? ""
    : onChangeCustomAnswer !== undefined
      ? progress.customAnswer
      : (localCustomByQuestion[activeQuestion?.id ?? ""] ?? progress.customAnswer);
  const customAnswerHasText = customAnswerValue.trim().length > 0;
  const isCustomModeActive =
    allowCustomAnswer &&
    ((activeQuestionId !== null && expandedCustomQuestionIds.includes(activeQuestionId)) ||
      customAnswerHasText);
  const isQuestionInBlankCustomMode = (question: PendingUserInput["questions"][number]) => {
    if (question.allowCustomAnswer === false || question.initialAnswer !== undefined) {
      return false;
    }
    if (!expandedCustomQuestionIds.includes(question.id)) {
      return false;
    }
    const draft = Object.hasOwn(answers, question.id) ? answers[question.id] : undefined;
    const value =
      onChangeCustomAnswer !== undefined
        ? (draft?.customAnswer ?? "")
        : (localCustomByQuestion[question.id] ?? draft?.customAnswer ?? "");
    if (value.trim().length > 0) {
      return false;
    }
    // Ready attachment-only answers are valid even without text, unless a hidden preset option
    // would otherwise be submitted instead of the attachment.
    if (
      (draft?.attachmentCount ?? 0) > 0 &&
      !draft?.attachmentsBlocked &&
      normalizeSelectedOptionValues(question, draft?.selectedOptionValues).length === 0
    ) {
      return false;
    }
    return true;
  };
  const blankCustomQuestionIds = prompt.questions
    .filter((question) => isQuestionInBlankCustomMode(question))
    .map((question) => question.id);
  const blankCustomQuestionIdsKey = blankCustomQuestionIds.join("\u0000");
  const isBlankCustomMode =
    activeQuestion !== null && blankCustomQuestionIds.includes(activeQuestion.id);
  const activeAttachmentsBlocked = progress.activeDraft?.attachmentsBlocked === true;
  const hasSelectedPresetOption = !isCustomModeActive && progress.selectedOptionValues.length > 0;
  const draftOptionNote = progress.activeDraft?.optionNote ?? "";
  const optionNoteValue =
    onChangeOptionNote !== undefined
      ? draftOptionNote
      : (localNoteByQuestion[activeQuestion?.id ?? ""] ?? draftOptionNote);
  const uncontrolledCustomCanAdvance =
    onChangeCustomAnswer === undefined &&
    allowCustomAnswer &&
    customAnswerHasText &&
    !activeAttachmentsBlocked;
  const canAdvanceActive =
    !isBlankCustomMode &&
    !activeAttachmentsBlocked &&
    (progress.canAdvance || uncontrolledCustomCanAdvance);

  const isQuestionEffectivelyAnswered = (question: PendingUserInput["questions"][number]) => {
    const draft = Object.hasOwn(answers, question.id) ? answers[question.id] : undefined;
    if (draft?.attachmentsBlocked) return false;
    if (blankCustomQuestionIds.includes(question.id)) return false;
    if (resolvePendingUserInputAnswer(question, draft) !== null) return true;
    return (
      question.allowCustomAnswer !== false &&
      onChangeCustomAnswer === undefined &&
      (localCustomByQuestion[question.id]?.trim().length ?? 0) > 0
    );
  };
  const effectiveAnsweredCount = prompt.questions.reduce(
    (count, question) => (isQuestionEffectivelyAnswered(question) ? count + 1 : count),
    0,
  );
  const firstUnansweredIndex = prompt.questions.findIndex(
    (question) => !isQuestionEffectivelyAnswered(question),
  );
  const effectiveIsComplete =
    prompt.questions.length > 0 && effectiveAnsweredCount >= prompt.questions.length;
  const needsJumpToUnansweredOnLast =
    progress.isLastQuestion &&
    !effectiveIsComplete &&
    canAdvanceActive &&
    firstUnansweredIndex >= 0 &&
    firstUnansweredIndex !== progress.questionIndex;
  const canConfirmAction = progress.isLastQuestion
    ? effectiveIsComplete || needsJumpToUnansweredOnLast
    : canAdvanceActive;

  // Read before later hooks to preserve the question's compiler cache.
  const draftSelectedOptions = activeQuestion?.options.map(
    (option) =>
      !isCustomModeActive && progress.selectedOptionValues.includes(option.value ?? option.label),
  );
  const isCollapsed = collapsedQuestionId !== null && collapsedQuestionId === activeQuestion?.id;

  const hasRecommendations = hasAnyRecommendedOption(prompt.questions);
  const allRecommendedSelected =
    hasRecommendations &&
    prompt.questions.every((question) => {
      const recommendedValue = findRecommendedOptionValue(question);
      if (recommendedValue === null) return true;
      return isPendingUserInputOptionSelected(question, answers[question.id], recommendedValue);
    });

  const notifyBlankCustomQuestionIds = useStableCallback((ids: ReadonlyArray<string>) => {
    onBlankCustomQuestionIdsChange?.(ids);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors per-question blank-custom blocks to the composer submit guard so jumping across steps cannot submit hidden preset options
  useEffect(() => {
    notifyBlankCustomQuestionIds(
      blankCustomQuestionIdsKey.length > 0 ? blankCustomQuestionIdsKey.split("\u0000") : [],
    );
    return () => notifyBlankCustomQuestionIds([]);
  }, [blankCustomQuestionIdsKey, notifyBlankCustomQuestionIds]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- focuses the newly expanded custom-answer textarea once mounted
  useEffect(() => {
    if (!isCustomModeActive || !pendingCustomFocusRef.current) return;
    pendingCustomFocusRef.current = false;
    customTextareaRef.current?.focus();
  }, [isCustomModeActive]);

  const clearExpandedCustomQuestion = (questionId: string) => {
    setExpandedCustomQuestionIds((prev) =>
      prev.includes(questionId) ? prev.filter((id) => id !== questionId) : prev,
    );
  };

  const selectPresetOption = (questionId: string, optionValue: string) => {
    if (responseDisabled) return;
    clearExpandedCustomQuestion(questionId);
    if (onChangeCustomAnswer === undefined && localCustomByQuestion[questionId]) {
      setLocalCustomByQuestion((prev) => ({ ...prev, [questionId]: "" }));
    }
    onToggleOption(questionId, optionValue);
  };

  const openCustomAnswerMode = (focusTextarea = true) => {
    if (responseDisabled || !activeQuestion || !allowCustomAnswer) return;
    setExpandedCustomQuestionIds((prev) =>
      prev.includes(activeQuestion.id) ? prev : [...prev, activeQuestion.id],
    );
    if (focusTextarea) {
      pendingCustomFocusRef.current = true;
      customTextareaRef.current?.focus();
    }
  };

  const handleCustomAnswerChange = (value: string) => {
    if (!activeQuestion || !allowCustomAnswer || responseDisabled) return;
    if (onChangeCustomAnswer) {
      onChangeCustomAnswer(activeQuestion.id, value);
    } else {
      setLocalCustomByQuestion((prev) => ({ ...prev, [activeQuestion.id]: value }));
    }
  };

  const handleOptionNoteChange = (note: string) => {
    if (!activeQuestion || !allowOptionNote || responseDisabled) return;
    if (onChangeOptionNote) {
      onChangeOptionNote(activeQuestion.id, note);
    } else {
      setLocalNoteByQuestion((prev) => ({ ...prev, [activeQuestion.id]: note }));
    }
  };

  const handleKeyCommand = useEffectEvent((event: globalThis.KeyboardEvent) => {
    if (
      !activeQuestion ||
      event.defaultPrevented ||
      event.metaKey ||
      event.ctrlKey ||
      event.altKey
    ) {
      return;
    }
    const target = event.target;
    if (isInSideChatPane(target)) return;
    if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
      return;
    }
    if (
      target instanceof HTMLElement &&
      target.closest(
        'select, [contenteditable]:not([contenteditable="false"]), [role="dialog"], [aria-modal="true"], [role="menu"], [role="combobox"], [data-slot$="popup"]',
      )
    ) {
      return;
    }

    const totalChoices = activeQuestion.options.length + (allowCustomAnswer ? 1 : 0);

    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (totalChoices === 0) return;
      const focusedOptionIndex = activeQuestion.options.findIndex(
        (_, idx) => optionButtonRefs.current[idx] === target,
      );
      const isFocusedCustom =
        customTriggerRef.current !== null && customTriggerRef.current === target;
      const selectedPresetIndex = activeQuestion.options.findIndex(
        (option) =>
          !isCustomModeActive &&
          progress.selectedOptionValues.includes(option.value ?? option.label),
      );
      const currentIndex =
        focusedOptionIndex >= 0
          ? focusedOptionIndex
          : isFocusedCustom
            ? activeQuestion.options.length
            : isCustomModeActive
              ? activeQuestion.options.length
              : selectedPresetIndex;

      const delta = event.key === "ArrowDown" ? 1 : -1;
      const nextIndex =
        currentIndex < 0
          ? delta > 0
            ? 0
            : totalChoices - 1
          : (currentIndex + delta + totalChoices) % totalChoices;

      event.preventDefault();
      if (nextIndex < activeQuestion.options.length) {
        const option = activeQuestion.options[nextIndex];
        optionButtonRefs.current[nextIndex]?.focus();
        if (option && !activeQuestion.multiSelect) {
          selectPresetOption(activeQuestion.id, option.value ?? option.label);
        }
      } else if (allowCustomAnswer) {
        customTriggerRef.current?.focus();
      }
      return;
    }

    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      const targetEl = target instanceof HTMLElement ? target : null;
      const isInteractiveNonOption =
        targetEl !== null &&
        targetEl.closest(
          "a, [data-pending-user-input-toggle], [data-pending-user-input-dismiss], [data-pending-user-input-step], [data-pending-user-input-action], [data-pending-user-input-other-trigger], [data-pending-user-input-use-recommended]",
        ) !== null;
      if (isInteractiveNonOption) return;
      const isExternalButton =
        targetEl !== null &&
        targetEl.closest("button, [role='button']") !== null &&
        panelRef.current !== null &&
        !panelRef.current.contains(targetEl);
      if (isExternalButton) return;
      if (!canConfirmAction) return;
      event.preventDefault();
      advance();
      return;
    }

    const digit = Number.parseInt(event.key, 10);
    if (Number.isNaN(digit) || digit < 1 || digit > 9) return;
    const choiceIndex = digit - 1;
    if (choiceIndex < activeQuestion.options.length) {
      const option = activeQuestion.options[choiceIndex];
      if (!option) return;
      event.preventDefault();
      selectPresetOption(activeQuestion.id, option.value ?? option.label);
      optionButtonRefs.current[choiceIndex]?.focus();
      return;
    }
    if (allowCustomAnswer && choiceIndex === activeQuestion.options.length) {
      event.preventDefault();
      openCustomAnswerMode(true);
    }
  });

  const backgroundThread = use(BackgroundThreadContext);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes a document keydown listener for option shortcuts and keyboard confirmation while a question is answerable
  useEffect(() => {
    if (!activeQuestion || responseDisabled || isCollapsed || backgroundThread) return;
    const listener = (event: globalThis.KeyboardEvent) => handleKeyCommand(event);
    document.addEventListener("keydown", listener);
    return () => document.removeEventListener("keydown", listener);
  }, [activeQuestion, backgroundThread, isCollapsed, responseDisabled]);

  if (!activeQuestion) {
    return null;
  }

  const promptDirection = markdownProseDirection(
    prompt.questions
      .flatMap((question) => [
        question.header,
        question.question,
        ...question.options.flatMap((option) => [option.label, option.description ?? ""]),
      ])
      .join(" "),
  );
  const questionTextAlign = promptDirection === "rtl" ? "text-right" : "text-left";
  const otherShortcutNumber =
    allowCustomAnswer && activeQuestion.options.length < 9
      ? activeQuestion.options.length + 1
      : null;
  const showToolbar =
    prompt.questions.length > 1 || (hasRecommendations && onSelectAllRecommended !== undefined);

  return (
    <div ref={panelRef} data-pending-user-input-panel="true">
      <Collapsible
        dir={promptDirection}
        open={!isCollapsed}
        onOpenChange={(open) => {
          setCollapsedQuestionId(open ? null : activeQuestion.id);
        }}
      >
        <CollapsibleTrigger
          render={<ComposerBanner.Row render={<button type="button" />} />}
          title={
            isCollapsed
              ? gt("Show the question and its options")
              : gt("Hide the question and its options")
          }
          data-pending-user-input-toggle={isCollapsed ? "collapsed" : "expanded"}
          className="px-4 py-2"
        >
          <ComposerBanner.Content className="gap-2">
            <span aria-hidden className="size-2 shrink-0 rounded-full bg-primary" />
            <span
              className={cn(
                "min-w-0 truncate text-xs font-semibold text-foreground",
                isCollapsed && "max-w-1/2",
              )}
              dir={textDirection(activeQuestion.header)}
            >
              {activeQuestion.header}
            </span>
            {isCollapsed ? (
              <>
                <ComposerBanner.Separator />
                <span
                  className={cn("min-w-0 flex-1 truncate text-secondary-label", questionTextAlign)}
                  dir={markdownProseDirection(activeQuestion.question)}
                >
                  {activeQuestion.question}
                </span>
              </>
            ) : null}
          </ComposerBanner.Content>
          <ComposerBanner.Actions className="gap-1">
            {prompt.questions.length > 1 ? (
              <ComposerBanner.Count>
                {progress.questionIndex + 1}/{prompt.questions.length}
              </ComposerBanner.Count>
            ) : null}
            <span className="hidden items-center rounded-md border border-border/60 bg-background/60 px-2 py-0.5 text-3xs font-medium text-muted-foreground sm:inline-flex">
              {isCollapsed ? <T>Expand question</T> : <T>Hide to view chat</T>}
            </span>
            <ComposerBanner.ToggleIcon expanded={!isCollapsed} />
            {prompt.dismissible ? (
              <ComposerBanner.Dismiss
                render={<span role="button" tabIndex={0} />}
                aria-label={gt("Dismiss question without answering")}
                title={gt("Dismiss question without answering")}
                disabled={isResponding}
                data-pending-user-input-dismiss
                onClick={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  onDismiss(prompt.requestId);
                }}
                onKeyDown={(event) => {
                  if (event.key !== "Enter" && event.key !== " ") return;
                  event.preventDefault();
                  event.stopPropagation();
                  onDismiss(prompt.requestId);
                }}
              />
            ) : null}
          </ComposerBanner.Actions>
        </CollapsibleTrigger>

        <CollapsiblePanel>
          {showToolbar ? (
            <div
              data-pending-user-input-toolbar="true"
              className="flex flex-wrap items-center justify-between gap-2 border-t border-border/50 px-4 py-1.5"
            >
              {prompt.questions.length > 1 ? (
                <div
                  role="tablist"
                  aria-label={gt("Question steps")}
                  data-pending-user-input-steps="true"
                  className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5"
                >
                  {prompt.questions.map((question, idx) => {
                    const isCurrent = idx === progress.questionIndex;
                    const isAnswered = isQuestionEffectivelyAnswered(question);
                    return (
                      <button
                        key={question.id}
                        type="button"
                        role="tab"
                        aria-selected={isCurrent}
                        aria-current={isCurrent ? "step" : undefined}
                        data-pending-user-input-step={idx}
                        data-answered={isAnswered ? "true" : "false"}
                        disabled={responseDisabled || onJumpToQuestion === undefined}
                        onClick={() => onJumpToQuestion?.(idx)}
                        className={cn(
                          "inline-flex max-w-44 items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-2xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                          onJumpToQuestion !== undefined && !responseDisabled
                            ? "cursor-pointer"
                            : "cursor-default",
                          isCurrent
                            ? "border-primary/45 bg-primary/10 font-medium text-foreground"
                            : isAnswered
                              ? "border-success/30 bg-success/8 text-foreground/85 hover:bg-success/14"
                              : "border-border/65 bg-muted/30 text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                        )}
                      >
                        <span
                          className={cn(
                            "inline-flex size-4 shrink-0 items-center justify-center rounded-full text-3xs font-semibold tabular-nums",
                            isAnswered
                              ? "bg-success/18 text-success"
                              : isCurrent
                                ? "bg-primary/18 text-primary"
                                : "bg-muted text-muted-foreground",
                          )}
                        >
                          {isAnswered ? <CheckIcon aria-hidden className="size-2.5" /> : idx + 1}
                        </span>
                        <span className="truncate" dir={textDirection(question.header)}>
                          {question.header}
                        </span>
                      </button>
                    );
                  })}
                </div>
              ) : (
                <span />
              )}

              {hasRecommendations && onSelectAllRecommended !== undefined ? (
                <Button
                  size="xs"
                  variant="ghost"
                  data-pending-user-input-use-recommended="true"
                  disabled={responseDisabled || allRecommendedSelected}
                  onClick={() => {
                    setExpandedCustomQuestionIds((prev) =>
                      prev.filter((id) => {
                        const question = prompt.questions.find((entry) => entry.id === id);
                        return question ? findRecommendedOptionValue(question) === null : false;
                      }),
                    );
                    onSelectAllRecommended();
                  }}
                >
                  <CheckCheckIcon aria-hidden className="size-3 shrink-0 text-primary" />
                  <T>Use recommended</T>
                </Button>
              ) : null}
            </div>
          ) : null}

          <ComposerBanner.Scroll className="max-h-[min(28rem,48dvh)]">
            <ComposerBanner.Body className="px-4 pt-2 pb-2.5 wrap-anywhere">
              <ChatMarkdown
                text={activeQuestion.question}
                cwd={cwd}
                threadRef={threadRef}
                lineBreaks
                className={cn("text-sm text-foreground/90", questionTextAlign)}
              />

              <div className="mt-2.5 flex flex-col gap-1.5">
                {activeQuestion.options.map((option, index) => {
                  const optionValue = option.value ?? option.label;
                  const isSelected = draftSelectedOptions?.[index] === true;
                  const parsed = parsePendingUserInputOptionLabel(option.label);

                  return (
                    <div
                      key={`${activeQuestion.id}:${optionValue}`}
                      className={cn(
                        "rounded-xl border transition-colors duration-150",
                        isSelected
                          ? "border-primary/45 bg-primary/8"
                          : "border-border/60 bg-background/45 hover:border-border hover:bg-muted/35",
                      )}
                    >
                      <button
                        ref={(element) => {
                          optionButtonRefs.current[index] = element;
                        }}
                        type="button"
                        data-pending-user-input-option={index}
                        aria-pressed={isSelected}
                        disabled={responseDisabled}
                        onClick={() => selectPresetOption(activeQuestion.id, optionValue)}
                        className={cn(
                          questionTextAlign,
                          "group flex w-full items-start gap-2.5 rounded-xl bg-transparent px-3 py-2.5 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                          isSelected ? "text-foreground" : "text-foreground/85",
                          responseDisabled ? "cursor-not-allowed opacity-50" : "cursor-pointer",
                        )}
                      >
                        <span className="pointer-events-none flex h-5 shrink-0 items-center">
                          {activeQuestion.multiSelect ? (
                            <CheckboxMark checked={isSelected} variant="contrast" />
                          ) : (
                            <OptionRadio checked={isSelected} />
                          )}
                        </span>
                        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <span className="flex flex-wrap items-center gap-1.5">
                            <span
                              className="text-sm font-medium leading-snug"
                              dir={textDirection(parsed.displayLabel)}
                            >
                              {parsed.displayLabel}
                            </span>
                            {parsed.recommended ? (
                              <span
                                data-pending-user-input-recommended-badge="true"
                                className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-primary/12 px-1.5 py-0.5 text-3xs font-medium text-primary"
                              >
                                <StarIcon aria-hidden className="size-2.5 shrink-0 fill-current" />
                                <T>Recommended</T>
                              </span>
                            ) : null}
                          </span>
                          {option.description && option.description !== option.label ? (
                            <span
                              className="text-xs leading-relaxed text-secondary-label"
                              dir={textDirection(option.description)}
                            >
                              {option.description}
                            </span>
                          ) : null}
                        </div>
                        {index < 9 ? (
                          <span className="flex h-5 w-7 shrink-0 items-center justify-center sm:w-6">
                            <Kbd>{index + 1}</Kbd>
                          </span>
                        ) : null}
                      </button>
                      {option.preview ? (
                        <ChatMarkdown
                          text={option.preview}
                          cwd={cwd}
                          threadRef={threadRef}
                          lineBreaks
                          className="ps-10 pe-3 pb-2.5 text-xs text-foreground/70"
                        />
                      ) : null}
                    </div>
                  );
                })}

                {allowCustomAnswer ? (
                  <div
                    data-pending-user-input-other-card="true"
                    className={cn(
                      "rounded-xl border transition-colors duration-150",
                      isCustomModeActive
                        ? "border-primary/45 bg-primary/8"
                        : "border-dashed border-border/75 bg-background/35 hover:border-border hover:bg-muted/35",
                    )}
                  >
                    <button
                      ref={customTriggerRef}
                      type="button"
                      data-pending-user-input-other-trigger="true"
                      aria-pressed={isCustomModeActive}
                      disabled={responseDisabled}
                      onClick={() => openCustomAnswerMode(true)}
                      className={cn(
                        questionTextAlign,
                        "group flex w-full items-start gap-2.5 rounded-xl bg-transparent px-3 py-2.5 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                        isCustomModeActive ? "text-foreground" : "text-foreground/80",
                        responseDisabled ? "cursor-not-allowed opacity-50" : "cursor-pointer",
                      )}
                    >
                      <span className="pointer-events-none flex h-5 shrink-0 items-center">
                        <OptionRadio checked={isCustomModeActive} />
                      </span>
                      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <span className="flex items-center gap-1.5 text-sm font-medium leading-snug">
                          <PencilLineIcon aria-hidden className="size-3.5 shrink-0 text-primary" />
                          <T>Other / Custom answer</T>
                        </span>
                        <span className="text-xs leading-relaxed text-secondary-label">
                          <T>None of these fit? Write your own answer</T>
                        </span>
                      </div>
                      {otherShortcutNumber !== null ? (
                        <span className="flex h-5 w-7 shrink-0 items-center justify-center sm:w-6">
                          <Kbd>{otherShortcutNumber}</Kbd>
                        </span>
                      ) : null}
                    </button>

                    {isCustomModeActive ? (
                      <div className="px-3 pb-2.5 ps-10">
                        <textarea
                          ref={customTextareaRef}
                          data-pending-user-input-custom-textarea="true"
                          rows={2}
                          value={customAnswerValue}
                          disabled={responseDisabled}
                          placeholder={gt("Type your custom answer...")}
                          onChange={(event) => handleCustomAnswerChange(event.target.value)}
                          onKeyDown={(event) => {
                            if (event.key === "Escape") {
                              event.preventDefault();
                              event.stopPropagation();
                              event.currentTarget.blur();
                              if (customAnswerValue.trim().length === 0) {
                                clearExpandedCustomQuestion(activeQuestion.id);
                              }
                              return;
                            }
                            if (
                              event.key === "Enter" &&
                              !event.shiftKey &&
                              !event.nativeEvent.isComposing
                            ) {
                              event.preventDefault();
                              event.stopPropagation();
                              if (canConfirmAction) {
                                advance();
                              }
                            }
                          }}
                          className="w-full resize-y rounded-lg border border-border bg-background/85 px-2.5 py-2 text-xs leading-relaxed text-foreground placeholder:text-muted-foreground outline-none focus-visible:border-primary/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
                        />
                        <div className="mt-1 flex items-center justify-between gap-2 text-3xs text-muted-foreground">
                          <span>
                            <T>Enter to confirm · Shift+Enter for newline · Esc to leave</T>
                          </span>
                        </div>
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>

              {allowOptionNote && hasSelectedPresetOption ? (
                <div
                  data-pending-user-input-note-row="true"
                  className="mt-2.5 flex items-center gap-2 rounded-lg border border-border/60 bg-background/55 px-2.5 py-1.5"
                >
                  <CornerDownRightIcon
                    aria-hidden
                    className="size-3.5 shrink-0 text-muted-foreground rtl:scale-x-[-1]"
                  />
                  <input
                    type="text"
                    data-pending-user-input-note-input="true"
                    value={optionNoteValue}
                    disabled={responseDisabled}
                    placeholder={gt("Add an optional note...")}
                    aria-label={gt("Add an optional note...")}
                    onChange={(event) => handleOptionNoteChange(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Escape") {
                        event.preventDefault();
                        event.stopPropagation();
                        event.currentTarget.blur();
                        return;
                      }
                      if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                        event.preventDefault();
                        event.stopPropagation();
                        if (canConfirmAction) {
                          advance();
                        }
                      }
                    }}
                    className="min-w-0 flex-1 bg-transparent text-xs text-foreground placeholder:text-muted-foreground outline-none disabled:cursor-not-allowed disabled:opacity-50"
                  />
                </div>
              ) : null}
            </ComposerBanner.Body>
          </ComposerBanner.Scroll>

          <div
            data-pending-user-input-footer="true"
            className="flex flex-wrap items-center justify-between gap-2 border-t border-border/55 px-4 py-2"
          >
            <div className="flex items-center gap-2">
              {prompt.questions.length > 1 ? (
                <Button
                  size="xs"
                  variant="ghost"
                  data-pending-user-input-action="previous"
                  disabled={
                    responseDisabled || progress.questionIndex <= 0 || onPrevious === undefined
                  }
                  onClick={() => onPrevious?.()}
                >
                  <ChevronLeftIcon aria-hidden className="size-3.5 rtl:rotate-180" />
                  <T>Previous</T>
                </Button>
              ) : null}
              <span
                data-pending-user-input-progress="true"
                className="text-2xs text-muted-foreground tabular-nums"
              >
                {prompt.questions.length > 1 ? (
                  gt("{answered}/{total} answered", {
                    answered: effectiveAnsweredCount,
                    total: prompt.questions.length,
                  })
                ) : (
                  <T>↑↓ select · Enter to confirm</T>
                )}
              </span>
            </div>

            <div className="flex items-center gap-1.5">
              <Button
                size="xs"
                variant="default"
                data-pending-user-input-action={
                  needsJumpToUnansweredOnLast
                    ? "next-unanswered"
                    : progress.isLastQuestion
                      ? "submit"
                      : "next"
                }
                title={
                  progress.isLastQuestion && !effectiveIsComplete && !needsJumpToUnansweredOnLast
                    ? gt("Answer all questions to submit")
                    : undefined
                }
                disabled={responseDisabled || !canConfirmAction}
                onClick={() => advance()}
              >
                {needsJumpToUnansweredOnLast ? (
                  <>
                    <T>Next unanswered</T>
                    <ChevronRightIcon aria-hidden className="size-3.5 rtl:rotate-180" />
                  </>
                ) : progress.isLastQuestion ? (
                  <>
                    <CheckIcon aria-hidden className="size-3.5" />
                    <T>Submit</T>
                  </>
                ) : (
                  <>
                    <T>Next</T>
                    <ChevronRightIcon aria-hidden className="size-3.5 rtl:rotate-180" />
                  </>
                )}
              </Button>
            </div>
          </div>
        </CollapsiblePanel>
      </Collapsible>
    </div>
  );
});

// Drawn with ui/radio-group's look instead of using its Radio so custom keyboard navigation
// can cleanly move across preset options and the custom-answer card without trapping focus.
function OptionRadio({ checked }: { checked: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        "relative inline-flex size-4.5 shrink-0 items-center justify-center rounded-full border border-foreground/55 bg-background not-dark:bg-clip-padding sm:size-4 dark:bg-input/32",
        checked ? "border-primary shadow-none" : "shadow-xs/5",
      )}
    >
      {checked ? (
        <span className="-inset-px absolute flex items-center justify-center rounded-full bg-primary before:size-2 before:rounded-full before:bg-primary-foreground sm:before:size-1.5" />
      ) : null}
    </span>
  );
}
