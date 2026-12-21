import {
  makeThreadRequestsResolvedAnnouncer,
  userInputDraftKey,
} from "@t3tools/client-runtime/state/thread-requests";
import { ApprovalRequestId, EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import { threadContextRecord } from "@t3tools/shared/composerContextReferences";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import { composerTargetKey, useComposerDraftStore } from "./composerDraftStore";
import {
  addPreparingComposerImages,
  cancelPreparingComposerImages,
  getPreparingComposerImages,
} from "./components/chat/preparingComposerImages";
import { formatInlineContextReference } from "./lib/composerContextReferences";
import { threadContextReference } from "./lib/composerContextRecords";
import {
  questionAttachmentDraftId,
  countQuestionAttachments,
  questionAttachmentDraftPrefix,
  changeQuestionAttachmentPreparation,
  clearQuestionAttachmentDraft,
  usePendingUserInputAnswers,
  useQuestionAttachmentPreparation,
} from "./questionAttachments";

const release = vi.hoisted(() => vi.fn());
vi.mock("./lib/attachmentUploadQueue", () => ({ releaseDraftAttachments: release }));
const environmentId = EnvironmentId.make("environment-1");
const threadId = ThreadId.make("thread-1");
const requestId = ApprovalRequestId.make("request-1");
beforeEach(() => {
  useComposerDraftStore.setState({ draftsByThreadKey: {}, draftThreadsByThreadKey: {} });
  useQuestionAttachmentPreparation.setState({ counts: {} });
  usePendingUserInputAnswers.setState({}, true);
  release.mockClear();
});
it("keeps question files separate from the normal draft and other questions", () => {
  const revoke = vi.spyOn(URL, "revokeObjectURL");
  const store = useComposerDraftStore.getState();
  const first = questionAttachmentDraftId(environmentId, threadId, requestId, "first");
  const second = questionAttachmentDraftId(environmentId, threadId, requestId, "second");
  store.setPrompt({ environmentId, threadId }, "Unsent prompt");
  const image = {
    type: "image" as const,
    id: "image-1",
    name: "image.png",
    mimeType: "image/png",
    sizeBytes: 5,
    previewUrl: "blob:question-image",
    file: new File(["image"], "image.png", { type: "image/png" }),
  };
  store.addImages(first, [image]);
  store.addFiles(second, [
    {
      type: "file",
      id: "file-1",
      name: "spec.txt",
      mimeType: "text/plain",
      sizeBytes: 4,
      file: new File(["spec"], "spec.txt", { type: "text/plain" }),
    },
  ]);
  changeQuestionAttachmentPreparation(first, 1);
  expect(store.getComposerDraft(first)?.images).toHaveLength(1);
  expect(store.getComposerDraft(second)?.files).toHaveLength(1);
  clearQuestionAttachmentDraft(first);
  expect(store.getComposerDraft(first)).toBeNull();
  expect(store.getComposerDraft(second)?.files).toHaveLength(1);
  expect(store.getComposerDraft({ environmentId, threadId })?.prompt).toBe("Unsent prompt");
  expect(useQuestionAttachmentPreparation.getState().counts[first]).toBeUndefined();
  expect(release).toHaveBeenCalledWith([image]);
  expect(revoke).toHaveBeenCalledWith(image.previewUrl);
  revoke.mockRestore();
});
it("does not clear another environment whose id contains a question prefix", () => {
  const otherEnvironment = EnvironmentId.make(
    `${environmentId}:question-${encodeURIComponent(JSON.stringify(threadId))}-nested`,
  );
  const otherKey = questionAttachmentDraftId(otherEnvironment, threadId, requestId, "q");
  const ownKey = questionAttachmentDraftId(environmentId, threadId, requestId, "q");
  const store = useComposerDraftStore.getState();
  store.setPrompt(otherKey, "Keep this answer");
  store.setPrompt(ownKey, "Discard this answer");
  const prefix = questionAttachmentDraftPrefix(environmentId, threadId);
  for (const key of [ownKey, otherKey]) {
    if (key.startsWith(prefix)) clearQuestionAttachmentDraft(key);
  }
  expect(store.getComposerDraft(ownKey)).toBeNull();
  expect(store.getComposerDraft(otherKey)?.prompt).toBe("Keep this answer");
});

it("counts files, images, and pending preparation across the shared question budget", () => {
  const first = questionAttachmentDraftId(environmentId, threadId, requestId, "first");
  const second = questionAttachmentDraftId(environmentId, threadId, requestId, "second");
  const other = questionAttachmentDraftId(
    EnvironmentId.make("other"),
    threadId,
    requestId,
    "first",
  );
  const store = useComposerDraftStore.getState();
  store.addFiles(
    second,
    Array.from({ length: 6 }, (_, index) => ({
      type: "file" as const,
      id: `file-${index}`,
      name: `spec-${index}.txt`,
      mimeType: "text/plain",
      sizeBytes: 4,
      file: new File(["spec"], `spec-${index}.txt`),
    })),
  );
  store.addImages(first, [
    {
      type: "image",
      id: "image",
      name: "image.png",
      mimeType: "image/png",
      sizeBytes: 5,
      previewUrl: "blob:count-test",
      file: new File(["image"], "image.png"),
    },
  ]);
  changeQuestionAttachmentPreparation(second, 1);
  changeQuestionAttachmentPreparation(other, 8);
  expect(countQuestionAttachments([first, second])).toBe(8);
  expect(countQuestionAttachments([second])).toBe(7);
  changeQuestionAttachmentPreparation(second, -1);
  expect(countQuestionAttachments([first, second])).toBe(7);
});

it("clears attachment drafts for requests the thread resolved, wherever they were answered", () => {
  const store = useComposerDraftStore.getState();
  const pending = RuntimeRequestId.make("pending");
  const resolved = RuntimeRequestId.make("resolved");
  const otherThread = ThreadId.make("thread-2");
  const keep = questionAttachmentDraftId(environmentId, threadId, pending, "first");
  const drop = questionAttachmentDraftId(environmentId, threadId, resolved, "first");
  const elsewhere = questionAttachmentDraftId(environmentId, otherThread, resolved, "first");
  for (const key of [keep, drop, elsewhere]) store.setPrompt(key, "Answer context");
  changeQuestionAttachmentPreparation(drop, 1);
  usePendingUserInputAnswers.setState({
    [userInputDraftKey(environmentId, threadId, resolved)]: { first: { customAnswer: "Sent" } },
  });

  // The thread's projection synchronizes with only `pending` left, e.g. after
  // `resolved` was answered on another device while no composer showed it.
  makeThreadRequestsResolvedAnnouncer(
    environmentId,
    threadId,
  )([
    { id: pending, status: "pending" },
    { id: resolved, status: "resolved" },
  ]);

  expect(store.getComposerDraft(keep)?.prompt).toBe("Answer context");
  expect(store.getComposerDraft(drop)).toBeNull();
  expect(store.getComposerDraft(elsewhere)?.prompt).toBe("Answer context");
  expect(useQuestionAttachmentPreparation.getState().counts[drop]).toBeUndefined();
  // An answered question's text was sent, so it does not come back as a draft.
  expect(store.getComposerDraft({ environmentId, threadId })).toBeNull();
  expect(usePendingUserInputAnswers.getState()).toEqual({});
});

// Stop cancels an open question; a provider timeout expires it. Neither sends the answer.
it.each(["cancelled", "expired"] as const)(
  "returns typed answers and their thread chips to the thread draft when a question is %s",
  (status) => {
    const store = useComposerDraftStore.getState();
    const request = RuntimeRequestId.make("stopped");
    const reference = threadContextRecord(
      { environmentId, threadId: ThreadId.make("reference-thread") },
      "Reference work",
    );
    const answer = `Purple, like ${formatInlineContextReference(threadContextReference(reference))}`;
    store.setPrompt({ environmentId, threadId }, "Earlier draft");
    const questionDraft = questionAttachmentDraftId(environmentId, threadId, request, "first");
    store.setThreadContexts(questionDraft, [reference]);
    store.addFiles(questionDraft, [
      {
        type: "file",
        id: "notes",
        name: "notes.txt",
        mimeType: "text/plain",
        sizeBytes: 5,
        file: new File(["notes"], "notes.txt", { type: "text/plain" }),
      },
    ]);
    const photo = {
      type: "image" as const,
      id: "photo",
      name: "photo.png",
      mimeType: "image/png",
      sizeBytes: 5,
      previewUrl: "blob:photo",
      file: new File(["photo"], "photo.png", { type: "image/png" }),
    };
    store.addImages(questionDraft, [photo]);
    const savedPhoto = {
      id: "photo",
      name: "photo.png",
      mimeType: "image/png",
      sizeBytes: 5,
      dataUrl: "data:image/png;base64,cGhvdG8=",
    };
    void store.syncPersistedAttachments(questionDraft, [savedPhoto]);
    usePendingUserInputAnswers.setState({
      [userInputDraftKey(environmentId, threadId, request)]: {
        first: { customAnswer: answer },
        second: { customAnswer: "  " },
        third: { customAnswer: "Also this" },
      },
    });

    makeThreadRequestsResolvedAnnouncer(environmentId, threadId)([{ id: request, status }]);

    expect(store.getComposerDraft({ environmentId, threadId })).toMatchObject({
      prompt: `Earlier draft\n\n${answer}\n\nAlso this`,
      threadContexts: [reference],
      files: [expect.objectContaining({ name: "notes.txt" })],
      images: [expect.objectContaining({ id: "photo" })],
      persistedAttachments: [savedPhoto],
    });
    expect(usePendingUserInputAnswers.getState()).toEqual({});
  },
);

it.each(["cancelled", "expired"] as const)(
  "returns preparing images to the thread draft when a question is %s",
  (status) => {
    const unanswered = RuntimeRequestId.make("request");
    const answered = RuntimeRequestId.make("request-other");
    const target = composerTargetKey({ environmentId, threadId });
    const preparing = [
      [threadId, unanswered, "first", "move-first"],
      [threadId, unanswered, "second", "move-second"],
      [threadId, answered, "first", "discard"],
      [ThreadId.make("other-thread"), unanswered, "first", "stay"],
    ] as const;
    const keys = preparing.map(([thread, request, question, id]) => {
      const key = questionAttachmentDraftId(environmentId, thread, request, question);
      addPreparingComposerImages(key, [
        { id, name: "screenshot.png", file: new File(["image"], "screenshot.png"), hidden: false },
      ]);
      changeQuestionAttachmentPreparation(key, 1);
      return key;
    });
    using _cleanup = {
      [Symbol.dispose]: () => {
        for (const key of [...keys, target]) cancelPreparingComposerImages(key);
      },
    };

    makeThreadRequestsResolvedAnnouncer(
      environmentId,
      threadId,
    )([
      { id: unanswered, status },
      { id: answered, status: "resolved" },
    ]);

    expect(getPreparingComposerImages(target).map(({ id }) => id)).toEqual([
      "move-first",
      "move-second",
    ]);
    expect(keys.slice(0, 3).flatMap(getPreparingComposerImages)).toEqual([]);
    expect(getPreparingComposerImages(keys[3]!).map(({ id }) => id)).toEqual(["stay"]);
  },
);

it("restores selected options and attachment drafts when a resolved request is reopened", () => {
  const revoke = vi.spyOn(URL, "revokeObjectURL");
  const store = useComposerDraftStore.getState();
  const reopenedId = RuntimeRequestId.make("reopened-request");
  const draftKey = userInputDraftKey(environmentId, threadId, reopenedId);
  const questionDraft = questionAttachmentDraftId(environmentId, threadId, reopenedId, "q1");
  const photo = {
    type: "image" as const,
    id: "reopen-photo",
    name: "screen.png",
    mimeType: "image/png",
    sizeBytes: 5,
    previewUrl: "blob:reopen-photo",
    file: new File(["image"], "screen.png", { type: "image/png" }),
  };
  const savedPhoto = {
    id: "reopen-photo",
    name: "screen.png",
    mimeType: "image/png",
    sizeBytes: 5,
    dataUrl: "data:image/png;base64,aW1hZ2U=",
  };
  store.addImages(questionDraft, [photo]);
  void store.syncPersistedAttachments(questionDraft, [savedPhoto]);
  usePendingUserInputAnswers.setState({
    [draftKey]: {
      q1: { selectedOptionValues: ["Docker/Compose"] },
    },
  });

  const announce = makeThreadRequestsResolvedAnnouncer(environmentId, threadId);
  announce([{ id: reopenedId, status: "pending" }]);
  announce([{ id: reopenedId, status: "resolved" }]);

  expect(usePendingUserInputAnswers.getState()[draftKey]).toBeUndefined();
  expect(store.getComposerDraft(questionDraft)).toBeNull();
  expect(release).not.toHaveBeenCalledWith([photo]);
  expect(revoke).not.toHaveBeenCalledWith(photo.previewUrl);

  announce([{ id: reopenedId, status: "pending" }]);

  expect(usePendingUserInputAnswers.getState()[draftKey]).toEqual({
    q1: { selectedOptionValues: ["Docker/Compose"] },
  });
  expect(store.getComposerDraft(questionDraft)).toMatchObject({
    images: [expect.objectContaining({ id: "reopen-photo", previewUrl: "blob:reopen-photo" })],
    persistedAttachments: [savedPhoto],
  });

  // Also works across a fresh detail subscription (resubscribe after navigating away)
  // and releases stashed attachments immediately if a resolved request is subsequently cancelled.
  const resubscribedId = RuntimeRequestId.make("resubscribed-request");
  const resubKey = userInputDraftKey(environmentId, threadId, resubscribedId);
  const resubDraft = questionAttachmentDraftId(environmentId, threadId, resubscribedId, "q1");
  const resubPhoto = {
    type: "image" as const,
    id: "resub-photo",
    name: "resub.png",
    mimeType: "image/png",
    sizeBytes: 5,
    previewUrl: "blob:resub-photo",
    file: new File(["image"], "resub.png", { type: "image/png" }),
  };
  store.addImages(resubDraft, [resubPhoto]);
  usePendingUserInputAnswers.setState({
    [resubKey]: { q1: { selectedOptionValues: ["Docker/Compose"] } },
  });
  const firstSubscription = makeThreadRequestsResolvedAnnouncer(environmentId, threadId);
  firstSubscription([{ id: resubscribedId, status: "pending" }]);
  firstSubscription([{ id: resubscribedId, status: "resolved" }]);
  expect(usePendingUserInputAnswers.getState()[resubKey]).toBeUndefined();
  expect(store.getComposerDraft(resubDraft)).toBeNull();

  const secondSubscription = makeThreadRequestsResolvedAnnouncer(environmentId, threadId);
  secondSubscription([{ id: resubscribedId, status: "pending" }]);
  expect(usePendingUserInputAnswers.getState()[resubKey]).toEqual({
    q1: { selectedOptionValues: ["Docker/Compose"] },
  });
  expect(store.getComposerDraft(resubDraft)?.images).toEqual([
    expect.objectContaining({ id: "resub-photo" }),
  ]);

  // pending -> resolved -> cancelled releases stashed attachments immediately.
  secondSubscription([{ id: resubscribedId, status: "resolved" }]);
  expect(release).not.toHaveBeenCalledWith([resubPhoto]);
  secondSubscription([{ id: resubscribedId, status: "cancelled" }]);
  expect(release).toHaveBeenCalledWith([resubPhoto]);
  expect(revoke).toHaveBeenCalledWith(resubPhoto.previewUrl);

  // If the first subscription closed while pending and the new subscription's very first
  // snapshot already shows `resolved`, drafts are still stashed and restored on reopen.
  const missedResolvedId = RuntimeRequestId.make("missed-resolved-request");
  const missedKey = userInputDraftKey(environmentId, threadId, missedResolvedId);
  const missedDraft = questionAttachmentDraftId(environmentId, threadId, missedResolvedId, "q1");
  const missedPhoto = {
    type: "image" as const,
    id: "missed-photo",
    name: "missed.png",
    mimeType: "image/png",
    sizeBytes: 5,
    previewUrl: "blob:missed-photo",
    file: new File(["image"], "missed.png", { type: "image/png" }),
  };
  store.addImages(missedDraft, [missedPhoto]);
  usePendingUserInputAnswers.setState({
    [missedKey]: { q1: { selectedOptionValues: ["Docker/Compose"] } },
  });
  const freshSubscription = makeThreadRequestsResolvedAnnouncer(environmentId, threadId);
  freshSubscription([{ id: missedResolvedId, status: "resolved" }]);
  expect(usePendingUserInputAnswers.getState()[missedKey]).toBeUndefined();
  expect(store.getComposerDraft(missedDraft)).toBeNull();
  expect(release).not.toHaveBeenCalledWith([missedPhoto]);
  expect(revoke).not.toHaveBeenCalledWith(missedPhoto.previewUrl);

  freshSubscription([{ id: missedResolvedId, status: "pending" }]);
  expect(usePendingUserInputAnswers.getState()[missedKey]).toEqual({
    q1: { selectedOptionValues: ["Docker/Compose"] },
  });
  expect(store.getComposerDraft(missedDraft)?.images).toEqual([
    expect.objectContaining({ id: "missed-photo" }),
  ]);
  revoke.mockRestore();
});
