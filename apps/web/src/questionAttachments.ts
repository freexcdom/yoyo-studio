import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { PendingUserInputDraftAnswer } from "@t3tools/client-runtime/state/pending-user-input";
import {
  onThreadRequestsResolved,
  pruneResolvedUserInputDrafts,
  resolvedQuestionDraftKeys,
  userInputDraftKey,
} from "@t3tools/client-runtime/state/thread-requests";
import type {
  EnvironmentId,
  RuntimeRequestId,
  ScopedThreadRef,
  ThreadContextRecord,
  ThreadId,
} from "@t3tools/contracts";
import { create } from "zustand";
import { movePendingKeys, pendingKeyOwners } from "./components/chat/pendingKeys";
import { DraftId, useComposerDraftStore } from "./composerDraftStore";
import {
  cancelPreparingComposerImages,
  countPreparingComposerImages,
  movePreparingComposerImagesToThread,
} from "./components/chat/preparingComposerImages";
import { releaseDraftAttachments } from "./lib/attachmentUploadQueue";
import {
  carryDisplacedCustomAnswerIntoPrompt,
  threadContextsReferencedByAnswer,
} from "./pendingUserInput";

/** Edited question answers, keyed by `userInputDraftKey`; suggested answers are not stored. */
export const usePendingUserInputAnswers = create<
  Record<string, Record<string, PendingUserInputDraftAnswer>>
>(() => ({}));
export const usePendingUserInputQuestionIndex = create<Record<string, number>>(() => ({}));

export function questionAttachmentDraftPrefix(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): string {
  return `${encodeURIComponent(JSON.stringify(environmentId))}:question-${encodeURIComponent(JSON.stringify(threadId))}-`;
}

export function questionAttachmentDraftId(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  requestId: string,
  questionId: string,
): DraftId {
  return DraftId.make(
    `${questionAttachmentDraftPrefix(environmentId, threadId)}${encodeURIComponent(JSON.stringify([requestId, questionId]))}`,
  );
}

type OpenQuestionAttachmentDraft = {
  readonly draftId: DraftId;
  readonly requestKeys: ReadonlyArray<DraftId>;
};

const openQuestionDrafts = new Map<string, OpenQuestionAttachmentDraft>();

export function openQuestionAttachmentDraft(
  threadRef: ScopedThreadRef,
): OpenQuestionAttachmentDraft | null {
  return openQuestionDrafts.get(scopedThreadKey(threadRef)) ?? null;
}

export function countQuestionRequestAttachments(draftId: DraftId): number | null {
  for (const draft of openQuestionDrafts.values()) {
    if (draft.draftId === draftId) return countQuestionAttachments(draft.requestKeys);
  }
  return null;
}

export function trackOpenQuestionAttachmentDraft(
  threadRef: ScopedThreadRef,
  draft: OpenQuestionAttachmentDraft,
): () => void {
  const key = scopedThreadKey(threadRef);
  openQuestionDrafts.set(key, draft);
  return () => {
    if (openQuestionDrafts.get(key) === draft) openQuestionDrafts.delete(key);
  };
}

export const useQuestionAttachmentPreparation = create<{ counts: Record<string, number> }>(() => ({
  counts: {},
}));

export function countQuestionAttachments(keys: ReadonlyArray<DraftId>): number {
  const store = useComposerDraftStore.getState();
  const { counts } = useQuestionAttachmentPreparation.getState();
  return keys.reduce((total, key) => {
    const draft = store.getComposerDraft(key);
    return total + (draft?.images.length ?? 0) + (draft?.files.length ?? 0) + (counts[key] ?? 0);
  }, 0);
}

export function changeQuestionAttachmentPreparation(key: DraftId, delta: number): void {
  useQuestionAttachmentPreparation.setState((state) =>
    delta < 0 && !(key in state.counts)
      ? state
      : {
          counts: { ...state.counts, [key]: Math.max(0, (state.counts[key] ?? 0) + delta) },
        },
  );
}

/** Releases the draft's attachments except `keepIds`, which have moved to another draft. */
export function clearQuestionAttachmentDraft(
  key: DraftId,
  keepIds: ReadonlySet<string> = new Set(),
): void {
  const store = useComposerDraftStore.getState();
  const draft = store.getComposerDraft(key);
  if (draft) {
    releaseDraftAttachments([...draft.images, ...draft.files].filter(({ id }) => !keepIds.has(id)));
    for (const image of draft.images) {
      if (!keepIds.has(image.id) && image.previewUrl.startsWith("blob:")) {
        URL.revokeObjectURL(image.previewUrl);
      }
    }
  }
  store.clearComposerContent(key);
  if (countPreparingComposerImages(key) > 0) cancelPreparingComposerImages(key);
  useQuestionAttachmentPreparation.setState(({ counts }) => {
    const next = { ...counts };
    delete next[key];
    return { counts: next };
  });
}

type ComposerDraftEntry = NonNullable<
  ReturnType<ReturnType<typeof useComposerDraftStore.getState>["getComposerDraft"]>
>;

interface StashedQuestionRequestDraft {
  readonly answers: Record<string, PendingUserInputDraftAnswer> | undefined;
  readonly questionIndex: number | undefined;
  readonly attachmentDrafts: ReadonlyArray<{
    readonly draftId: DraftId;
    readonly images: ComposerDraftEntry["images"];
    readonly files: ComposerDraftEntry["files"];
    readonly persistedAttachments: ComposerDraftEntry["persistedAttachments"];
    readonly threadContexts: ComposerDraftEntry["threadContexts"];
  }>;
}

const MAX_STASHED_RESOLVED_REQUEST_DRAFTS = 16;
const resolvedRequestDraftStash = new Map<string, StashedQuestionRequestDraft>();

function releaseStashedRequestDraft(stashed: StashedQuestionRequestDraft): void {
  for (const draft of stashed.attachmentDrafts) {
    releaseDraftAttachments([...draft.images, ...draft.files]);
    for (const image of draft.images) {
      if (image.previewUrl.startsWith("blob:")) {
        URL.revokeObjectURL(image.previewUrl);
      }
    }
  }
}

function stashResolvedRequestDrafts(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  resolvedRequestIds: ReadonlyArray<RuntimeRequestId>,
  unansweredRequestIds: ReadonlyArray<RuntimeRequestId>,
): ReadonlySet<string> {
  const stashedAttachmentIds = new Set<string>();
  const unansweredSet = new Set<string>(unansweredRequestIds);
  const store = useComposerDraftStore.getState();
  const answersState = usePendingUserInputAnswers.getState();
  const indexState = usePendingUserInputQuestionIndex.getState();
  const threadPrefix = questionAttachmentDraftPrefix(environmentId, threadId);

  for (const requestId of resolvedRequestIds) {
    if (unansweredSet.has(requestId)) continue;
    const draftKey = userInputDraftKey(environmentId, threadId, requestId);
    const answers = answersState[draftKey];
    const questionIndex = indexState[draftKey];
    const requestPrefix = `${threadPrefix}${encodeURIComponent(JSON.stringify([requestId, ""]).slice(0, -3))}`;
    const attachmentDrafts: Array<StashedQuestionRequestDraft["attachmentDrafts"][number]> = [];
    for (const [key, draft] of Object.entries(store.draftsByThreadKey)) {
      if (!key.startsWith(requestPrefix)) continue;
      if (
        draft.images.length === 0 &&
        draft.files.length === 0 &&
        draft.persistedAttachments.length === 0 &&
        draft.threadContexts.length === 0
      ) {
        continue;
      }
      attachmentDrafts.push({
        draftId: DraftId.make(key),
        images: [...draft.images],
        files: [...draft.files],
        persistedAttachments: [...draft.persistedAttachments],
        threadContexts: [...draft.threadContexts],
      });
      for (const attachment of [...draft.images, ...draft.files]) {
        stashedAttachmentIds.add(attachment.id);
      }
    }
    if (answers === undefined && questionIndex === undefined && attachmentDrafts.length === 0) {
      continue;
    }
    const previous = resolvedRequestDraftStash.get(draftKey);
    if (previous !== undefined) {
      releaseStashedRequestDraft(previous);
      resolvedRequestDraftStash.delete(draftKey);
    }
    resolvedRequestDraftStash.set(draftKey, {
      answers,
      questionIndex,
      attachmentDrafts,
    });
    while (resolvedRequestDraftStash.size > MAX_STASHED_RESOLVED_REQUEST_DRAFTS) {
      const oldestKey = resolvedRequestDraftStash.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = resolvedRequestDraftStash.get(oldestKey);
      resolvedRequestDraftStash.delete(oldestKey);
      if (oldest !== undefined) releaseStashedRequestDraft(oldest);
    }
  }
  return stashedAttachmentIds;
}

function restoreReopenedRequestDrafts(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  reopenedRequestIds: ReadonlyArray<RuntimeRequestId>,
): void {
  if (reopenedRequestIds.length === 0) return;
  const store = useComposerDraftStore.getState();
  for (const requestId of reopenedRequestIds) {
    const draftKey = userInputDraftKey(environmentId, threadId, requestId);
    const stashed = resolvedRequestDraftStash.get(draftKey);
    if (stashed === undefined) continue;
    resolvedRequestDraftStash.delete(draftKey);
    if (stashed.answers !== undefined) {
      usePendingUserInputAnswers.setState((existing) =>
        Object.hasOwn(existing, draftKey)
          ? existing
          : { ...existing, [draftKey]: stashed.answers! },
      );
    }
    if (stashed.questionIndex !== undefined) {
      usePendingUserInputQuestionIndex.setState((existing) =>
        Object.hasOwn(existing, draftKey)
          ? existing
          : { ...existing, [draftKey]: stashed.questionIndex! },
      );
    }
    for (const draft of stashed.attachmentDrafts) {
      if (draft.images.length > 0) store.addImages(draft.draftId, draft.images);
      if (draft.files.length > 0) store.addFiles(draft.draftId, draft.files);
      if (draft.images.length > 0 || draft.persistedAttachments.length > 0) {
        void store.appendPersistedAttachments(
          draft.draftId,
          draft.images,
          draft.persistedAttachments,
        );
      }
      if (draft.threadContexts.length > 0) {
        store.addThreadContexts(draft.draftId, draft.threadContexts, { appendReference: false });
      }
    }
  }
}

/** Clears the thread's question attachment drafts for every request outside `pendingRequestIds`. */
function pruneResolvedQuestionAttachmentDrafts(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  pendingRequestIds: ReadonlyArray<string>,
  keepIds: ReadonlySet<string> = new Set(),
): void {
  const keys = new Set([
    ...Object.keys(useComposerDraftStore.getState().draftsByThreadKey),
    ...Object.keys(useQuestionAttachmentPreparation.getState().counts),
    ...pendingKeyOwners(),
  ]);
  const prefix = questionAttachmentDraftPrefix(environmentId, threadId);
  for (const key of resolvedQuestionDraftKeys(keys, prefix, pendingRequestIds)) {
    clearQuestionAttachmentDraft(DraftId.make(key), keepIds);
  }
}

/**
 * Stop cancels an open question and a provider timeout expires it; neither sent
 * the typed answers, so they move to the thread's own draft (not a queued-message
 * edit the composer may be showing) with the thread chips they reference and
 * every file or image attached to them.
 */
function returnUnsentAnswersToThreadDraft(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  unansweredRequestIds: ReadonlyArray<RuntimeRequestId>,
): void {
  const answers = usePendingUserInputAnswers.getState();
  const store = useComposerDraftStore.getState();
  const target = scopeThreadRef(environmentId, threadId);
  const currentPrompt = store.getComposerDraft(target)?.prompt ?? "";
  let prompt = currentPrompt;
  const threadContexts: ThreadContextRecord[] = [];
  for (const requestId of unansweredRequestIds) {
    const drafts = answers[userInputDraftKey(environmentId, threadId, requestId)] ?? {};
    for (const [questionId, { customAnswer }] of Object.entries(drafts)) {
      const nextPrompt = carryDisplacedCustomAnswerIntoPrompt(prompt, customAnswer);
      if (nextPrompt === prompt) continue;
      prompt = nextPrompt;
      const questionDraft = store.getComposerDraft(
        questionAttachmentDraftId(environmentId, threadId, requestId, questionId),
      );
      threadContexts.push(
        ...threadContextsReferencedByAnswer(
          customAnswer ?? "",
          questionDraft?.threadContexts ?? [],
        ),
      );
    }
  }
  if (prompt !== currentPrompt) {
    store.setPrompt(target, prompt);
    store.addThreadContexts(target, threadContexts, { appendReference: false });
  }

  const threadPrefix = questionAttachmentDraftPrefix(environmentId, threadId);
  const preparingKeys = Object.keys(useQuestionAttachmentPreparation.getState().counts);
  const keyOwners = [...pendingKeyOwners()];
  const otherRequestKeys = new Set(
    resolvedQuestionDraftKeys(
      [...preparingKeys, ...keyOwners, ...Object.keys(store.draftsByThreadKey)],
      threadPrefix,
      unansweredRequestIds,
    ),
  );
  const wasUnanswered = (key: string) => key.startsWith(threadPrefix) && !otherRequestKeys.has(key);
  for (const key of keyOwners.filter(wasUnanswered)) movePendingKeys(key, scopedThreadKey(target));
  for (const key of preparingKeys.filter(wasUnanswered)) {
    movePreparingComposerImagesToThread(key, target);
  }
  const questionDrafts = Object.entries(store.draftsByThreadKey).filter(([key]) =>
    wasUnanswered(key),
  );
  const images = questionDrafts.flatMap(([, draft]) => draft.images);
  const files = questionDrafts.flatMap(([, draft]) => draft.files);
  if (images.length === 0 && files.length === 0) return;
  store.addImages(target, images);
  store.addFiles(target, files);
  const moved = useComposerDraftStore.getState().getComposerDraft(target);
  const movedIds = new Set([...(moved?.images ?? []), ...(moved?.files ?? [])].map(({ id }) => id));
  // Only a mounted composer re-serializes images, so carry their saved copies for a reload.
  void store.appendPersistedAttachments(
    target,
    images,
    questionDrafts.flatMap(([, draft]) => draft.persistedAttachments),
  );
  for (const [key] of questionDrafts) clearQuestionAttachmentDraft(DraftId.make(key), movedIds);
}

// Resolution can come from anywhere: another device, an interrupt, the turn
// ending, or a reload over drafts for requests resolved meanwhile. One listener,
// so unsent answers and their chips are read before their drafts are pruned.
onThreadRequestsResolved(
  ({
    environmentId,
    threadId,
    pendingRequestIds,
    unansweredRequestIds,
    resolvedRequestIds = [],
    reopenedRequestIds = [],
  }) => {
    restoreReopenedRequestDrafts(
      environmentId,
      threadId,
      Array.from(new Set([...pendingRequestIds, ...reopenedRequestIds])),
    );
    for (const requestId of unansweredRequestIds) {
      const draftKey = userInputDraftKey(environmentId, threadId, requestId);
      const stashed = resolvedRequestDraftStash.get(draftKey);
      if (stashed !== undefined) {
        resolvedRequestDraftStash.delete(draftKey);
        releaseStashedRequestDraft(stashed);
      }
    }
    const stashedAttachmentIds = stashResolvedRequestDrafts(
      environmentId,
      threadId,
      resolvedRequestIds,
      unansweredRequestIds,
    );
    returnUnsentAnswersToThreadDraft(environmentId, threadId, unansweredRequestIds);
    usePendingUserInputAnswers.setState(
      (existing) =>
        pruneResolvedUserInputDrafts(existing, environmentId, threadId, pendingRequestIds),
      true,
    );
    usePendingUserInputQuestionIndex.setState(
      (existing) =>
        pruneResolvedUserInputDrafts(existing, environmentId, threadId, pendingRequestIds),
      true,
    );
    pruneResolvedQuestionAttachmentDrafts(
      environmentId,
      threadId,
      pendingRequestIds,
      stashedAttachmentIds,
    );
  },
);
