import {
  AuthOrchestrationOperateScope,
  ChatAttachmentId,
  getProviderAttachmentLimitError,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES,
  type AssetResource,
  type ChatAttachment,
  type EnvironmentId,
} from "@t3tools/contracts";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import { attachmentUploadError } from "@t3tools/client-runtime/state/attachment-uploads";
import {
  deletePendingAttachmentUpload,
  fileAttachmentTooLargeMessage,
  formatAttachmentSize,
  runAttachmentUploadCycle,
} from "@t3tools/client-runtime/state/attachments";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { msg } from "gt-react";

import {
  classifyComposerAttachmentFile,
  composerFileAttachmentMimeType,
  normalizeComposerImageFileMimeType,
} from "../../components/chat/composerAttachmentFiles";
import { m } from "../../i18n/messages";
import { prepareImageForAttachment } from "../../lib/imageCompression";
import { randomUUID } from "../../lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { assetEnvironment } from "../assets";
import { attachmentEnvironment } from "../attachments";
import { readEnvironmentScope, readPreparedConnection } from "../session";
import type {
  RoomDraftAttachment,
  RoomMessageAttachment,
  RoomUploadedAttachmentRef,
} from "./types";

const UPLOAD_TIMEOUT_MS = 5 * 60_000;

export { formatAttachmentSize as formatRoomAttachmentSize };

export interface PreparedRoomDraftFiles {
  readonly accepted: readonly RoomDraftAttachment[];
  readonly errors: readonly string[];
}

export async function prepareRoomDraftFiles(
  files: readonly File[],
  existingAttachments: readonly Pick<RoomDraftAttachment, "type" | "mimeType" | "sizeBytes">[],
): Promise<PreparedRoomDraftFiles> {
  const accepted: RoomDraftAttachment[] = [];
  const errors: string[] = [];
  const accumulated: Array<Pick<RoomDraftAttachment, "type" | "mimeType" | "sizeBytes">> = [
    ...existingAttachments,
  ];

  for (const rawFile of files) {
    if (accumulated.length >= PROVIDER_SEND_TURN_MAX_ATTACHMENTS) {
      errors.push(
        m(
          msg("You can attach up to {max} files per message.", {
            max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
          }),
        ),
      );
      break;
    }

    const normalized = normalizeComposerImageFileMimeType(rawFile);
    const displayName = normalized.name || "file";
    if (normalized.size === 0) {
      errors.push(m(msg("File {name} is empty and cannot be attached.", { name: displayName })));
      continue;
    }

    const kind = classifyComposerAttachmentFile(normalized);
    if (kind === "unsupported-image") {
      errors.push(
        m(
          msg("Unsupported image type for {name}.", {
            name: normalized.name || "image",
          }),
        ),
      );
      continue;
    }

    if (kind === "image") {
      const prepared = await prepareImageForAttachment(
        normalized,
        PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
      );
      if (!prepared.ok) {
        errors.push(
          prepared.reason === "too-large"
            ? m(
                msg("Image {name} exceeds the maximum size limit.", {
                  name: normalized.name || "image",
                }),
              )
            : m(
                msg("Could not read image {name}.", {
                  name: normalized.name || "image",
                }),
              ),
        );
        continue;
      }
      const mimeType =
        PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES.find(
          (supported) => supported === prepared.file.type.toLowerCase(),
        ) ?? prepared.file.type.toLowerCase();
      const candidate = {
        type: "image" as const,
        mimeType,
        sizeBytes: prepared.file.size,
      };
      const limitError = getProviderAttachmentLimitError([...accumulated, candidate]);
      if (limitError) {
        errors.push(limitError);
        continue;
      }
      accumulated.push(candidate);
      accepted.push({
        id: randomUUID(),
        type: "image",
        name: prepared.file.name || normalized.name || "image.png",
        mimeType,
        sizeBytes: prepared.file.size,
        file: prepared.file,
        previewUrl: URL.createObjectURL(prepared.file),
      });
      continue;
    }

    if (normalized.size > PROVIDER_SEND_TURN_MAX_FILE_BYTES) {
      errors.push(fileAttachmentTooLargeMessage(displayName, PROVIDER_SEND_TURN_MAX_FILE_BYTES, m));
      continue;
    }
    const fileMimeType = composerFileAttachmentMimeType(normalized);
    const candidate = {
      type: "file" as const,
      mimeType: fileMimeType,
      sizeBytes: normalized.size,
    };
    const limitError = getProviderAttachmentLimitError([...accumulated, candidate]);
    if (limitError) {
      errors.push(limitError);
      continue;
    }
    accumulated.push(candidate);
    accepted.push({
      id: randomUUID(),
      type: "file",
      name: displayName,
      mimeType: fileMimeType,
      sizeBytes: normalized.size,
      file: normalized,
    });
  }

  return { accepted, errors };
}

export function revokeRoomDraftAttachments(attachments: readonly RoomDraftAttachment[]): void {
  for (const attachment of attachments) {
    if (attachment.previewUrl) {
      URL.revokeObjectURL(attachment.previewUrl);
    }
  }
}

export function cleanupPendingRoomAttachments(uploads: readonly RoomUploadedAttachmentRef[]): void {
  const seen = new Set<string>();
  for (const { environmentId, attachmentId } of uploads) {
    const key = `${environmentId}:${attachmentId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) continue;
    deletePendingAttachmentUpload({
      registry: appAtomRegistry,
      remove: attachmentEnvironment.remove,
      environmentId,
      attachmentId,
    });
  }
}

function uploadBytes(input: {
  readonly url: string;
  readonly file: File;
  readonly mimeType: string;
  readonly signal: AbortSignal;
}): Promise<void> {
  const xhr = new XMLHttpRequest();
  return new Promise<void>((resolve, reject) => {
    if (input.signal.aborted) {
      reject(new Error(m(msg("Upload cancelled"))));
      return;
    }
    xhr.open("POST", input.url, true);
    xhr.timeout = UPLOAD_TIMEOUT_MS;
    xhr.setRequestHeader("Content-Type", input.mimeType);
    xhr.addEventListener("load", () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve();
      } else {
        reject(new Error(m(msg("Upload rejected ({status})", { status: xhr.status }))));
      }
    });
    xhr.addEventListener("error", () => reject(new Error(m(msg("Upload failed")))));
    xhr.addEventListener("timeout", () => reject(new Error(m(msg("Upload timed out")))));
    xhr.addEventListener("abort", () => reject(new Error(m(msg("Upload cancelled")))));
    input.signal.addEventListener("abort", () => xhr.abort(), { once: true });
    xhr.send(input.file);
  });
}

type SingleUploadOutcome =
  | { readonly ok: true; readonly chatAttachment: ChatAttachment }
  | {
      readonly ok: false;
      readonly error: string;
      readonly aborted?: boolean;
      readonly mintedAttachmentId?: string;
    };

async function uploadSingleAttachmentToEnvironment(
  environmentId: EnvironmentId,
  attachment: RoomDraftAttachment,
  signal?: AbortSignal,
): Promise<SingleUploadOutcome> {
  if (signal?.aborted) {
    return { ok: false, error: m(msg("Upload cancelled")), aborted: true };
  }
  if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) {
    return { ok: false, error: m(msg("This connection cannot upload attachments.")) };
  }
  const mimeType = attachment.mimeType.toLowerCase();
  const effect = runAttachmentUploadCycle({
    registry: appAtomRegistry,
    createUploadUrl: attachmentEnvironment.createUploadUrl,
    remove: attachmentEnvironment.remove,
    environmentId,
    upload: {
      ...(attachment.type === "file" ? { type: "file" as const } : {}),
      name: attachment.name,
      mimeType,
      sizeBytes: attachment.file.size,
    },
    resolveUploadUrl: (relativeUrl) => {
      const connection = readPreparedConnection(environmentId);
      return connection ? resolveAssetUrl(connection.httpBaseUrl, relativeUrl) : null;
    },
    transport: (url) =>
      Effect.tryPromise({
        try: (effectSignal) =>
          uploadBytes({
            url,
            file: attachment.file,
            mimeType,
            signal: signal ? AbortSignal.any([effectSignal, signal]) : effectSignal,
          }),
        catch: attachmentUploadError,
      }),
  });

  const fiber = Effect.runFork(effect);
  const onAbort = () => {
    void Effect.runPromise(Fiber.interrupt(fiber));
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  const exit = await Effect.runPromise(Fiber.await(fiber));
  signal?.removeEventListener("abort", onAbort);

  if (exit._tag === "Failure") {
    return {
      ok: false,
      error: m(msg("Upload cancelled")),
      aborted: signal?.aborted === true,
    };
  }

  const result = exit.value;
  if (result.status === "uploaded") {
    return {
      ok: true,
      chatAttachment: {
        type: attachment.type,
        id: ChatAttachmentId.make(result.attachmentId),
        name: attachment.name,
        mimeType,
        sizeBytes: attachment.sizeBytes,
      },
    };
  }

  const error =
    result.step === "mint"
      ? m(msg("Upload could not start"))
      : result.step === "resolve-url"
        ? m(msg("Not connected"))
        : result.error instanceof Error
          ? (errorDisplayMessage(result.error, m) ?? result.error.message)
          : m(msg("Upload failed"));
  return {
    ok: false,
    error,
    ...(signal?.aborted ? { aborted: true } : {}),
    ...(result.attachmentId ? { mintedAttachmentId: result.attachmentId } : {}),
  };
}

export type RoomAttachmentUploadBatchResult =
  | {
      readonly ok: true;
      readonly byEnvironment: ReadonlyMap<EnvironmentId, readonly ChatAttachment[]>;
      readonly messageAttachments: readonly RoomMessageAttachment[];
      readonly allocatedUploads: readonly RoomUploadedAttachmentRef[];
    }
  | {
      readonly ok: false;
      readonly error: string;
      readonly aborted?: boolean;
    };

export async function uploadRoomAttachmentsForEnvironments(
  attachments: readonly RoomDraftAttachment[],
  environmentIds: readonly EnvironmentId[],
  signal?: AbortSignal,
): Promise<RoomAttachmentUploadBatchResult> {
  const uniqueEnvironments = [...new Set(environmentIds)];
  const byEnvironment = new Map<EnvironmentId, ChatAttachment[]>();
  const uploadsByDraftId = new Map<string, RoomUploadedAttachmentRef[]>();
  const allocatedUploads: RoomUploadedAttachmentRef[] = [];
  for (const attachment of attachments) {
    uploadsByDraftId.set(attachment.id, []);
  }

  const batchAbort = new AbortController();
  const combinedSignal = signal ? AbortSignal.any([signal, batchAbort.signal]) : batchAbort.signal;

  let firstFailure: { readonly error: string; readonly aborted: boolean } | null = null;

  await Promise.all(
    uniqueEnvironments.map(async (environmentId) => {
      const uploadedForEnv: ChatAttachment[] = [];
      for (const attachment of attachments) {
        if (combinedSignal.aborted) break;
        const outcome = await uploadSingleAttachmentToEnvironment(
          environmentId,
          attachment,
          combinedSignal,
        );
        if (!outcome.ok) {
          if (outcome.mintedAttachmentId) {
            allocatedUploads.push({
              environmentId,
              attachmentId: outcome.mintedAttachmentId,
            });
          }
          if (firstFailure === null) {
            firstFailure = {
              error: outcome.aborted
                ? outcome.error
                : m(
                    msg("Failed to upload {name}: {reason}", {
                      name: attachment.name,
                      reason: outcome.error,
                    }),
                  ),
              aborted: outcome.aborted === true || signal?.aborted === true,
            };
          }
          batchAbort.abort();
          return;
        }
        const ref: RoomUploadedAttachmentRef = {
          environmentId,
          attachmentId: outcome.chatAttachment.id,
        };
        allocatedUploads.push(ref);
        uploadedForEnv.push(outcome.chatAttachment);
        uploadsByDraftId.get(attachment.id)?.push(ref);
      }
      if (!combinedSignal.aborted) {
        byEnvironment.set(environmentId, uploadedForEnv);
      }
    }),
  );

  if (firstFailure !== null || signal?.aborted) {
    cleanupPendingRoomAttachments(allocatedUploads);
    const failure = firstFailure as { readonly error: string; readonly aborted: boolean } | null;
    return {
      ok: false,
      error: failure?.error ?? m(msg("Upload cancelled")),
      ...(failure?.aborted || signal?.aborted ? { aborted: true } : {}),
    };
  }

  const messageAttachments: RoomMessageAttachment[] = attachments.map((attachment) => ({
    id: attachment.id,
    type: attachment.type,
    name: attachment.name,
    mimeType: attachment.mimeType,
    sizeBytes: attachment.sizeBytes,
    uploads: uploadsByDraftId.get(attachment.id) ?? [],
  }));

  return { ok: true, byEnvironment, messageAttachments, allocatedUploads };
}

/**
 * Re-uploads permanent thread-claimed attachments into a target environment as fresh pending
 * uploads so a delayed relay step (>24h after original pending sweep) can still retry cleanly.
 */
export async function reuploadClaimedRoomAttachments(
  targetEnvironmentId: EnvironmentId,
  attachments: readonly RoomMessageAttachment[],
  signal?: AbortSignal,
): Promise<
  | {
      readonly ok: true;
      readonly chatAttachments: readonly ChatAttachment[];
      readonly allocatedUploads: readonly RoomUploadedAttachmentRef[];
      readonly updatedAttachments: readonly RoomMessageAttachment[];
    }
  | { readonly ok: false; readonly error: string }
> {
  if (attachments.length === 0) {
    return {
      ok: true,
      chatAttachments: [],
      allocatedUploads: [],
      updatedAttachments: attachments,
    };
  }
  const drafts: RoomDraftAttachment[] = [];
  for (const attachment of attachments) {
    const claimed =
      attachment.uploads.find(
        (upload) =>
          upload.environmentId === targetEnvironmentId &&
          !upload.attachmentId.startsWith("pending-"),
      ) ?? attachment.uploads.find((upload) => !upload.attachmentId.startsWith("pending-"));
    if (!claimed) {
      return {
        ok: false,
        error: m(msg("Attachments expired. Please re-attach the files and send again.")),
      };
    }
    const connection = readPreparedConnection(claimed.environmentId);
    if (!connection) {
      return {
        ok: false,
        error: m(msg("Attachments expired. Please re-attach the files and send again.")),
      };
    }
    const resource: AssetResource = {
      _tag: "attachment",
      attachmentId: claimed.attachmentId,
      fileName: attachment.name,
      mimeType: attachment.mimeType,
    };
    const urlResult = await executeAtomQuery(
      appAtomRegistry,
      assetEnvironment.createUrl({ environmentId: claimed.environmentId, input: { resource } }),
      {
        label: "rooms.reuploadClaimedAttachment",
        reportFailure: false,
        reportDefect: false,
        refresh: true,
        ...(signal ? { signal } : {}),
      },
    );
    const url =
      urlResult._tag === "Success"
        ? resolveAssetUrl(connection.httpBaseUrl, urlResult.value.relativeUrl)
        : null;
    if (!url) {
      return {
        ok: false,
        error: m(msg("Attachments expired. Please re-attach the files and send again.")),
      };
    }
    const response = await fetch(url, signal ? { signal } : undefined).catch(() => null);
    if (!response?.ok) {
      return {
        ok: false,
        error: m(msg("Attachments expired. Please re-attach the files and send again.")),
      };
    }
    const blob = await response.blob().catch(() => null);
    if (!blob) {
      return {
        ok: false,
        error: m(msg("Attachments expired. Please re-attach the files and send again.")),
      };
    }
    const file = new File([blob], attachment.name, {
      type: attachment.mimeType || blob.type || "application/octet-stream",
    });
    drafts.push({
      id: attachment.id,
      type: attachment.type,
      name: attachment.name,
      mimeType: attachment.mimeType,
      sizeBytes: file.size || attachment.sizeBytes,
      file,
    });
  }

  const uploaded = await uploadRoomAttachmentsForEnvironments(
    drafts,
    [targetEnvironmentId],
    signal,
  );
  if (!uploaded.ok) {
    return { ok: false, error: uploaded.error };
  }
  const chatAttachments = uploaded.byEnvironment.get(targetEnvironmentId) ?? [];
  const uploadsById = new Map(
    uploaded.messageAttachments.map((item) => [item.id, item.uploads] as const),
  );
  const updatedAttachments = attachments.map((attachment) => {
    const fresh = uploadsById.get(attachment.id);
    if (!fresh || fresh.length === 0) return attachment;
    const retained = attachment.uploads.filter(
      (upload) =>
        upload.environmentId !== targetEnvironmentId || !upload.attachmentId.startsWith("pending-"),
    );
    return { ...attachment, uploads: [...retained, ...fresh] };
  });
  return {
    ok: true,
    chatAttachments,
    allocatedUploads: uploaded.allocatedUploads,
    updatedAttachments,
  };
}
