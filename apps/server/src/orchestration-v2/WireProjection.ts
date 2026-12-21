import type {
  CheckpointId,
  MessageId,
  NodeId,
  OrchestrationV2Checkpoint,
  OrchestrationV2DomainEvent,
  OrchestrationV2ContextHandoff,
  OrchestrationV2StoredEvent,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadStreamItem,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { OrchestrationV2CheckpointJson, OrchestrationV2TurnItemJson } from "@t3tools/contracts";
import {
  dedupeSubagentBodies,
  dedupeTurnItemBodies,
} from "@t3tools/shared/orchestrationV2DedupedBodies";
import { MCP_APP_OUTPUT_KEY, readMcpAppReference } from "@t3tools/shared/mcpApp";
import { commandItemOutput, commandOutputTail } from "@t3tools/shared/commandOutput";
import {
  commandIndicatesFailure,
  compactDynamicToolOutput,
  MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH,
  omitToolOutputImageData,
  previewRecordingIdFromToolItem,
  toolOutputImages,
} from "@t3tools/shared/toolOutput";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as NodeZlib from "node:zlib";

// A checkpoint over vendored or generated trees can list 15k+ files; the card needs a prefix.
const MAX_WIRE_CHECKPOINT_FILES = 200;
const MAX_DETAIL_STRING_BYTES = 32_768;
const MAX_DYNAMIC_VALUE_BYTES = 16_384;
const MAX_ON_DEMAND_BYTES = 256 * 1024;
const TRUNCATION_MARKER = "\n… output truncated for transport";
const TRUNCATION_MARKER_BYTES = Buffer.byteLength(TRUNCATION_MARKER, "utf8");

function truncateDetail(
  value: string | undefined,
  maxBytes = MAX_DETAIL_STRING_BYTES,
): string | undefined {
  if (
    value === undefined ||
    (value.length <= maxBytes && Buffer.byteLength(value, "utf8") <= maxBytes)
  ) {
    return value;
  }
  // The marker counts toward the cap, so projecting truncated text again leaves it unchanged.
  const budget = maxBytes - TRUNCATION_MARKER_BYTES;
  // UTF-8 needs at least one byte per UTF-16 unit; encode only a potentially fitting prefix.
  const prefix = Buffer.from(value.slice(0, budget), "utf8")
    .subarray(0, budget)
    .toString("utf8")
    .replace(/\uFFFD$/u, "");
  return `${prefix}${TRUNCATION_MARKER}`;
}

/** Bound stored diffs to the client wire limit to avoid retaining invisible data in SQLite and heap. */
function boundFileChangeForStorage(item: OrchestrationV2TurnItem): OrchestrationV2TurnItem {
  if (item.type !== "file_change") return item;
  const { diffStr, oldStr, newStr } = item;
  const bounded = {
    ...item,
    ...(diffStr === undefined ? {} : { diffStr: truncateDetail(diffStr) }),
    ...(oldStr === undefined ? {} : { oldStr: truncateDetail(oldStr) }),
    ...(newStr === undefined ? {} : { newStr: truncateDetail(newStr) }),
  };
  return bounded.diffStr === diffStr && bounded.oldStr === oldStr && bounded.newStr === newStr
    ? item
    : bounded;
}

function summarizeDynamicValue(value: unknown): unknown {
  let serialized: string;
  try {
    if (typeof value === "string" && value.length > MAX_DYNAMIC_VALUE_BYTES) {
      serialized = value;
    } else {
      const json = JSON.stringify(value) ?? String(value);
      if (Buffer.byteLength(json, "utf8") <= MAX_DYNAMIC_VALUE_BYTES) {
        return value;
      }
      serialized = typeof value === "string" ? value : json;
    }
  } catch {
    serialized = "Unserializable tool output";
  }

  // Splitting and normalizing every line can allocate far more than the input.
  const start = /\S/u.exec(serialized)?.index;
  let firstLine = start === undefined ? "Large tool output" : "";
  let pendingSpace = false;
  for (let index = start ?? serialized.length; index < serialized.length; index += 1) {
    const character = serialized[index]!;
    if (character === "\n") break;
    if (/\s/u.test(character)) {
      pendingSpace = true;
      continue;
    }
    if (pendingSpace) firstLine += " ";
    firstLine += character;
    pendingSpace = false;
    if (firstLine.length > 160) break;
  }
  const last = firstLine.charCodeAt(158);
  const end = last >= 0xd800 && last <= 0xdbff ? 158 : 159;
  return {
    summary: firstLine.length <= 160 ? firstLine : `${firstLine.slice(0, end).trimEnd()}…`,
    truncated: true,
  };
}

type CheckpointFiles = Pick<OrchestrationV2Checkpoint, "files" | "filesTotal">;

// Same input, same output object: snapshot compaction relies on shared item identity.
const cappedCheckpointFiles = new WeakMap<object, object>();

function capCheckpointFiles<T extends CheckpointFiles>(value: T): T {
  if (value.files.length <= MAX_WIRE_CHECKPOINT_FILES || value.filesTotal !== undefined) {
    return value;
  }
  const cached = cappedCheckpointFiles.get(value);
  if (cached !== undefined) return cached as T;
  let additions = 0;
  let deletions = 0;
  for (const file of value.files) {
    additions += file.additions;
    deletions += file.deletions;
  }
  const capped = {
    ...value,
    files: value.files.slice(0, MAX_WIRE_CHECKPOINT_FILES),
    filesTotal: { count: value.files.length, additions, deletions },
  };
  cappedCheckpointFiles.set(value, capped);
  return capped;
}

function prepareCheckpointForWire(value: unknown): unknown {
  if (
    !Predicate.isObject(value) ||
    value.filesTotal !== undefined ||
    !Array.isArray(value.files) ||
    value.files.length <= MAX_WIRE_CHECKPOINT_FILES
  )
    return value;

  let additions = 0;
  let deletions = 0;
  for (const file of value.files as ReadonlyArray<unknown>) {
    if (
      !Predicate.isObject(file) ||
      typeof file.path !== "string" ||
      file.path.length === 0 ||
      typeof file.kind !== "string" ||
      !file.kind.trim() ||
      typeof file.additions !== "number" ||
      !Number.isSafeInteger(file.additions) ||
      file.additions < 0 ||
      typeof file.deletions !== "number" ||
      !Number.isSafeInteger(file.deletions) ||
      file.deletions < 0
    )
      return value;
    additions += file.additions;
    deletions += file.deletions;
  }
  return {
    ...value,
    files: value.files.slice(0, MAX_WIRE_CHECKPOINT_FILES),
    filesTotal: { count: value.files.length, additions, deletions },
  };
}

function prepareTurnItemForWire(value: unknown): unknown {
  if (!Predicate.isObject(value)) return value;
  if (value.type === "checkpoint") return prepareCheckpointForWire(value);
  if (
    value.storedOutput !== undefined &&
    (!Predicate.isObject(value.storedOutput) || typeof value.storedOutput.omitted !== "boolean")
  )
    return value;
  // These cases inspect only the fields below. The decoder validates the retained item.
  if (
    value.type === "handoff" ||
    value.type === "dynamic_tool" ||
    (value.type === "command_execution" &&
      (value.output === undefined || typeof value.output === "string") &&
      (value.exitCode === undefined || Number.isInteger(value.exitCode))) ||
    (value.type === "file_change" &&
      (value.diffStr === undefined || typeof value.diffStr === "string")) ||
    (value.type === "subagent" &&
      typeof value.prompt === "string" &&
      (value.progress === undefined || typeof value.progress === "string") &&
      (value.result === undefined || value.result === null || typeof value.result === "string"))
  )
    return projectTurnItemForWire(value as OrchestrationV2TurnItem);
  return value;
}

const parsePayload = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const decodeTurnItem = Schema.decodeUnknownEffect(OrchestrationV2TurnItemJson);
const decodeCheckpoint = Schema.decodeUnknownEffect(OrchestrationV2CheckpointJson);

// The enclosing snapshot read already owns the span for these per-row decoders.
export const decodeWireTurnItemPayload = Effect.fnUntraced(function* (payload: string) {
  return yield* decodeTurnItem(prepareTurnItemForWire(yield* parsePayload(payload)));
});

export const decodeWireCheckpointPayload = Effect.fnUntraced(function* (payload: string) {
  return yield* decodeCheckpoint(prepareCheckpointForWire(yield* parsePayload(payload)));
});

export function projectTurnItemForWire(item: OrchestrationV2TurnItem): OrchestrationV2TurnItem {
  switch (item.type) {
    case "checkpoint":
      return capCheckpointFiles(item);
    case "handoff": {
      const { summary: _summary, ...projected } = item;
      return projected;
    }
    case "command_execution": {
      const { output, storedOutput, ...projected } = item;
      // A successful search can print "ENOENT" or "exit code 2", so output text
      // decides only when the provider reported no exit code.
      const failed = commandIndicatesFailure(item);
      return {
        ...projected,
        ...(failed ? { outputIndicatesFailure: true } : {}),
        ...((storedOutput?.omitted ?? Boolean(output?.trim())) ? { outputOmitted: true } : {}),
      };
    }
    case "file_change": {
      const { diffStr, oldStr: _old, newStr: _new, ...projected } = item;
      return item.status === "failed" && diffStr?.trim()
        ? { ...projected, diffStr: truncateDetail(diffStr) }
        : projected;
    }
    case "subagent":
      return {
        ...item,
        prompt: truncateDetail(item.prompt) ?? "",
        progress: truncateDetail(item.progress),
        result: item.result === null ? null : (truncateDetail(item.result) ?? null),
      };
    case "dynamic_tool": {
      const { output: rawOutput, storedOutput, ...projected } = item;
      const output =
        storedOutput === undefined ? compactDynamicToolOutput(rawOutput) : storedOutput.summary;
      return {
        ...projected,
        input: summarizeDynamicValue(item.input),
        ...(output === undefined ? {} : { output }),
        ...((storedOutput?.omitted ?? hasDynamicValue(rawOutput)) ? { outputOmitted: true } : {}),
      };
    }
    default:
      return item;
  }
}

function hasDynamicValue(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  return typeof value !== "object" || Object.keys(value).length > 0;
}

function boundDynamicValue(value: unknown): unknown {
  if (value === undefined) return value;
  if (typeof value === "string") return truncateDetail(value, MAX_ON_DEMAND_BYTES);
  let json: string;
  try {
    json = JSON.stringify(value) ?? String(value);
  } catch {
    return "Unserializable tool value";
  }
  return Buffer.byteLength(json, "utf8") <= MAX_ON_DEMAND_BYTES
    ? value
    : truncateDetail(json, MAX_ON_DEMAND_BYTES);
}

/** Preserve ordered image markers in truncated output so clients can load images by index. */
function boundToolResult(output: unknown): unknown {
  const omitted = omitToolOutputImageData(output);
  const bounded = boundDynamicValue(omitted);
  if (typeof bounded !== "string" || typeof omitted === "string") return bounded;
  const images = toolOutputImages(omitted);
  return images.length === 0
    ? bounded
    : [
        { type: "text", text: bounded },
        ...images.map((image) => ({ type: "image", mimeType: image.mimeType })),
      ];
}

function boundToolOutput(output: unknown): unknown {
  if (typeof output !== "object" || output === null || !("result" in output)) {
    return boundToolResult(output);
  }
  const app =
    MCP_APP_OUTPUT_KEY in output ? readMcpAppReference(output[MCP_APP_OUTPUT_KEY]) : undefined;
  if (app === undefined) return boundToolResult(output);
  // The app receives this result, so its image data stays unless it is too large to send.
  const fits = boundDynamicValue(output.result) === output.result;
  return {
    [MCP_APP_OUTPUT_KEY]: app,
    result: fits ? output.result : boundToolResult(output.result),
  };
}

function exceedsToolOutputStorageLimit(output: unknown): boolean {
  if (typeof output === "string") {
    if (output.length * 6 + 2 <= MAX_ON_DEMAND_BYTES) return false;
    if (output.length > MAX_ON_DEMAND_BYTES) return true;
  }
  try {
    return Buffer.byteLength(JSON.stringify(output) ?? "", "utf8") > MAX_ON_DEMAND_BYTES;
  } catch {
    return true;
  }
}

const jsonSize = (value: unknown) => Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");

function jsonStringPrefix(value: string, budget: number): string {
  let bytes = 2;
  let length = 0;
  for (const character of value) {
    const point = character.codePointAt(0)!;
    if (point === 34 || point === 92 || [8, 9, 10, 12, 13].includes(point)) bytes += 2;
    else if (point < 32 || (point >= 0xd800 && point <= 0xdfff)) bytes += 6;
    else if (point < 0x80) bytes += 1;
    else if (point < 0x800) bytes += 2;
    else bytes += point < 0x10000 ? 3 : 4;
    if (bytes > budget) break;
    length += character.length;
  }
  return value.slice(0, length);
}

function fitToolResultJson(value: unknown, budget: number): unknown {
  if (jsonSize(value) <= budget) return value;
  const images = toolOutputImages(value).map(({ mimeType }) => ({ type: "image", mimeType }));
  const text = typeof value === "string" ? value : JSON.stringify(value);
  const skeleton = [{ type: "text", text: "" }, ...images];
  const textBudget = images.length === 0 ? budget : budget - jsonSize(skeleton) + 2;
  const prefix = jsonStringPrefix(text, textBudget - jsonSize(TRUNCATION_MARKER) + 2);
  return images.length === 0
    ? prefix + TRUNCATION_MARKER
    : [{ type: "text", text: prefix + TRUNCATION_MARKER }, ...images];
}

function fitToolOutputJson(value: unknown): unknown {
  if (Predicate.isObject(value) && value[MCP_APP_OUTPUT_KEY] !== undefined && "result" in value) {
    const { result, ...app } = value;
    const budget = MAX_ON_DEMAND_BYTES - jsonSize({ ...app, result: null }) + 4;
    return { ...app, result: fitToolResultJson(result, budget) };
  }
  return fitToolResultJson(value, MAX_ON_DEMAND_BYTES);
}

const compressDetail = (value: string, encoding: BufferEncoding) =>
  NodeZlib.deflateRawSync(Buffer.from(value, encoding), { level: 1 }).toString("base64");

function expandDetail(value: string, encoding: BufferEncoding): string | undefined {
  try {
    return NodeZlib.inflateRawSync(Buffer.from(value, "base64"), {
      maxOutputLength: 8 * MAX_ON_DEMAND_BYTES,
    }).toString(encoding);
  } catch {
    return undefined;
  }
}

type StoredToolDetailBody = NonNullable<
  NonNullable<
    Extract<OrchestrationV2TurnItem, { type: "command_execution" | "dynamic_tool" }>["storedOutput"]
  >["detailBody"]
>;

function encodeToolDetailBody(
  bytes: Buffer,
  encoding: StoredToolDetailBody["encoding"],
): StoredToolDetailBody {
  // At most 512 KiB before base64, split into up to three JSON strings below 256 KiB each.
  const base64 = bytes.toString("base64");
  const partSize = MAX_ON_DEMAND_BYTES - 4;
  const parts: string[] = [];
  for (let offset = 0; offset < base64.length; offset += partSize) {
    parts.push(base64.slice(offset, offset + partSize));
  }
  return { encoding, parts };
}

function decodeToolDetailBody(detail: StoredToolDetailBody): Buffer | undefined {
  const bytes = Buffer.from(detail.parts.join(""), "base64");
  if (detail.encoding === "utf16le") {
    return bytes.length <= 2 * MAX_ON_DEMAND_BYTES && bytes.length % 2 === 0 ? bytes : undefined;
  }
  return bytes.length <= MAX_ON_DEMAND_BYTES ? bytes : undefined;
}

function mapToolResult(output: unknown, map: (result: unknown) => unknown): unknown {
  return Predicate.isObject(output) &&
    "result" in output &&
    readMcpAppReference(output[MCP_APP_OUTPUT_KEY]) !== undefined
    ? { ...output, result: map(output.result) }
    : map(output);
}

function mapToolResultText(result: unknown, map: (text: string) => string): unknown {
  if (typeof result === "string") return map(result);
  if (!Array.isArray(result)) return result;
  const [first, ...images] = result;
  if (!Predicate.isObject(first) || first.type !== "text" || typeof first.text !== "string") {
    return result;
  }
  return [{ ...first, text: map(first.text) }, ...images];
}

function splitToolDetail(output: unknown) {
  let detailBody: StoredToolDetailBody | undefined;
  const preview = mapToolResult(output, (result) => {
    const json = JSON.stringify(result) ?? "null";
    if (Buffer.byteLength(json) <= MAX_ON_DEMAND_BYTES) {
      detailBody = encodeToolDetailBody(Buffer.from(json, "utf8"), "json");
      return null;
    }
    // The detail projection has already bounded the text and retained any image slots.
    return mapToolResultText(result, (text) => {
      detailBody = encodeToolDetailBody(Buffer.from(text, "utf16le"), "utf16le");
      return "";
    });
  });
  return { output: preview, ...(detailBody === undefined ? {} : { detailBody }) };
}

function restoreToolDetail(output: unknown, detail: StoredToolDetailBody): unknown {
  const bytes = decodeToolDetailBody(detail);
  if (bytes === undefined) return output;
  if (detail.encoding === "utf16le") {
    return mapToolResult(output, (result) =>
      mapToolResultText(result, () => bytes.toString("utf16le")),
    );
  }
  try {
    const result: unknown = JSON.parse(bytes.toString("utf8"));
    return mapToolResult(output, () => result);
  } catch {
    return output;
  }
}

/** Keep the old detail result and wire summary of large outputs, with image bytes in asset slots. */
export function boundTurnItemForStorage(item: OrchestrationV2TurnItem): OrchestrationV2TurnItem {
  if (
    (item.type === "command_execution" || item.type === "dynamic_tool") &&
    item.storedOutput !== undefined
  ) {
    // Providers can supply output, but only ingestion assigns storage metadata.
    const { storedOutput: _storedOutput, ...providerItem } = item;
    return boundTurnItemForStorage(providerItem);
  }
  if (item.type === "command_execution") {
    const detail = truncateDetail(item.output, MAX_ON_DEMAND_BYTES);
    if (detail === undefined) return item;
    const output = exceedsToolOutputStorageLimit(detail)
      ? jsonStringPrefix(detail, MAX_ON_DEMAND_BYTES)
      : detail;
    if (output === item.output) return item;
    const remainder = detail.slice(output.length);
    const compressed = remainder.length === 0 ? undefined : compressDetail(remainder, "utf16le");
    const storedRemainder =
      compressed === undefined
        ? {}
        : compressed.length + 2 <= MAX_ON_DEMAND_BYTES
          ? { detailRemainder: compressed }
          : { detailBody: encodeToolDetailBody(Buffer.from(remainder, "utf16le"), "utf16le") };
    return {
      ...item,
      output,
      ...(commandIndicatesFailure(item) ? { outputIndicatesFailure: true } : {}),
      storedOutput: {
        omitted: Boolean(item.output?.trim()),
        tail: commandOutputTail(commandItemOutput(item)),
        ...storedRemainder,
      },
    };
  }
  if (item.type !== "dynamic_tool") return boundFileChangeForStorage(item);
  if (!exceedsToolOutputStorageLimit(item.output)) return item;
  const summary = compactDynamicToolOutput(item.output);
  const previewRecordingId = previewRecordingIdFromToolItem(item);
  const detail = boundToolOutput(item.output);
  const detailJson = JSON.stringify(detail);
  const compressedDetail =
    detailJson !== undefined && Buffer.byteLength(detailJson) > MAX_ON_DEMAND_BYTES
      ? compressDetail(detailJson, "utf8")
      : undefined;
  const storedDetail =
    compressedDetail === undefined
      ? { output: detail }
      : compressedDetail.length + 2 <= MAX_ON_DEMAND_BYTES
        ? { output: fitToolOutputJson(detail), detailJson: compressedDetail }
        : splitToolDetail(detail);
  const { output, ...detailStorage } = storedDetail;
  return {
    ...item,
    output,
    storedOutput: {
      omitted: hasDynamicValue(item.output),
      ...(summary === undefined ? {} : { summary }),
      ...(previewRecordingId === undefined ? {} : { previewRecordingId }),
      ...detailStorage,
      images: toolOutputImages(item.output).map((image) =>
        image.data !== undefined && image.data.length > MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH
          ? { mimeType: image.mimeType }
          : image,
      ),
    },
  };
}

export function projectTurnItemForDetail(item: OrchestrationV2TurnItem): OrchestrationV2TurnItem {
  switch (item.type) {
    case "command_execution": {
      const { storedOutput, ...detail } = item;
      const storedBody = storedOutput?.detailBody;
      const compressed = storedOutput?.detailRemainder;
      const remainder =
        storedBody?.encoding === "utf16le"
          ? decodeToolDetailBody(storedBody)?.toString("utf16le")
          : compressed === undefined
            ? undefined
            : expandDetail(compressed, "utf16le");
      return {
        ...detail,
        input: truncateDetail(item.input, MAX_ON_DEMAND_BYTES) ?? "",
        output:
          remainder === undefined
            ? truncateDetail(item.output, MAX_ON_DEMAND_BYTES)
            : (item.output ?? "") + remainder,
      };
    }
    case "dynamic_tool": {
      const { storedOutput, ...detail } = item;
      let output = storedOutput === undefined ? boundToolOutput(item.output) : item.output;
      if (storedOutput?.detailBody !== undefined) {
        output = restoreToolDetail(output, storedOutput.detailBody);
      } else if (storedOutput?.detailJson !== undefined) {
        const restored = expandDetail(storedOutput.detailJson, "utf8");
        if (restored !== undefined) {
          try {
            output = JSON.parse(restored);
          } catch {
            // The bounded preview is still readable if the stored detail is damaged.
          }
        }
      }
      return {
        ...detail,
        input: boundDynamicValue(item.input),
        output,
      };
    }
    case "subagent":
      return {
        ...item,
        prompt: truncateDetail(item.prompt, MAX_ON_DEMAND_BYTES) ?? "",
        progress: truncateDetail(item.progress, MAX_ON_DEMAND_BYTES),
        result:
          item.result === null ? null : (truncateDetail(item.result, MAX_ON_DEMAND_BYTES) ?? null),
      };
    case "file_change":
      return {
        ...projectTurnItemForWire(item),
        ...(item.diffStr === undefined
          ? {}
          : { diffStr: truncateDetail(item.diffStr, MAX_ON_DEMAND_BYTES) }),
        ...(!item.diffStr?.trim() && item.oldStr !== undefined
          ? { oldStr: truncateDetail(item.oldStr, MAX_ON_DEMAND_BYTES) }
          : {}),
        ...(!item.diffStr?.trim() && item.newStr !== undefined
          ? { newStr: truncateDetail(item.newStr, MAX_ON_DEMAND_BYTES) }
          : {}),
      };
    case "handoff":
      return projectTurnItemForWire(item);
    default:
      return item;
  }
}

export function projectContextHandoffForWire(
  handoff: OrchestrationV2ContextHandoff,
): OrchestrationV2ContextHandoff {
  const { history: _history, delivery: _delivery, ...projected } = handoff;
  return { ...projected, summaryText: "" };
}

export function projectThreadProjectionForWire(
  projection: OrchestrationV2ThreadProjection,
): OrchestrationV2ThreadProjection {
  const projectedById = new Map<string, OrchestrationV2TurnItem>();
  const project = (item: OrchestrationV2TurnItem) => {
    const key = `${item.threadId}:${item.id}`;
    const existing = projectedById.get(key);
    if (existing !== undefined) return existing;
    const projected = projectTurnItemForWire(item);
    projectedById.set(key, projected);
    return projected;
  };
  return {
    ...projection,
    checkpoints: projection.checkpoints.map(capCheckpointFiles),
    contextHandoffs: projection.contextHandoffs.map(projectContextHandoffForWire),
    turnItems: projection.turnItems.map(project),
    visibleTurnItems: projection.visibleTurnItems.map((row) => ({
      ...row,
      item: project(row.item),
    })),
  };
}

export function projectDomainEventForWire(
  event: OrchestrationV2DomainEvent,
): OrchestrationV2DomainEvent {
  return event.type === "turn-item.updated"
    ? { ...event, payload: projectTurnItemForWire(event.payload) }
    : event.type === "context-handoff.updated"
      ? { ...event, payload: projectContextHandoffForWire(event.payload) }
      : event.type === "checkpoint.captured"
        ? { ...event, payload: capCheckpointFiles(event.payload) }
        : event;
}

// Keyed on the stored event PubSub hands every subscriber, so all of them share one projection
// and LiveStreamBudget sizes it once. Consumers must not mutate the shared result.
const projectedStoredEvents = new WeakMap<OrchestrationV2StoredEvent, OrchestrationV2StoredEvent>();

export function projectStoredEventForWire(
  stored: OrchestrationV2StoredEvent,
): OrchestrationV2StoredEvent {
  const cached = projectedStoredEvents.get(stored);
  if (cached !== undefined) return cached;
  const event = projectDomainEventForWire(stored.event);
  if (event === stored.event) return stored;
  const projected = { ...stored, event };
  projectedStoredEvents.set(stored, projected);
  return projected;
}

type ThreadStreamEvent = Extract<OrchestrationV2ThreadStreamItem, { readonly kind: "event" }>;

const threadStreamEvents = new WeakMap<OrchestrationV2StoredEvent, ThreadStreamEvent>();

/** For an event already projected for the wire; subscribers share the item and its cached size. */
export function threadStreamEventItem(stored: OrchestrationV2StoredEvent): ThreadStreamEvent {
  const cached = threadStreamEvents.get(stored);
  if (cached !== undefined) return cached;
  const item = { kind: "event" as const, sequence: stored.sequence, event: stored.event };
  threadStreamEvents.set(stored, item);
  return item;
}

const LIVE_DEDUPE_MEMORY = 32;

function remember<K, V>(memory: Map<K, V>, key: K, value: V): void {
  memory.delete(key);
  memory.set(key, value);
  if (memory.size > LIVE_DEDUPE_MEMORY) memory.delete(memory.keys().next().value as K);
}

/**
 * One per subscription, after coalescing, so it remembers only records the client received. A
 * record event comes before the turn item that repeats its body, so the item (or a repeated
 * subagent record) ships blank and marked. The other order, or a forgotten record, only costs
 * bytes: the repeat ships whole.
 */
export function makeLiveBodyDeduper(): (
  item: OrchestrationV2ThreadStreamItem,
) => OrchestrationV2ThreadStreamItem {
  const messageText = new Map<MessageId, string>();
  const checkpointFiles = new Map<CheckpointId, OrchestrationV2Checkpoint["files"]>();
  const subagents = new Map<NodeId, Pick<OrchestrationV2Subagent, "prompt" | "result">>();
  const source = {
    messageText: (id: MessageId) => messageText.get(id),
    checkpointFiles: (id: CheckpointId) => checkpointFiles.get(id),
    subagent: (id: NodeId) => subagents.get(id),
  };
  const rememberSubagent = ({ id, prompt, result }: OrchestrationV2Subagent) =>
    remember(subagents, id, { prompt, result });
  return (item) => {
    if (item.kind === "snapshot") {
      // The client now holds exactly these records; their bodies are never blanked.
      const { messages, checkpoints, subagents: records } = item.projection;
      for (const message of messages) remember(messageText, message.id, message.text);
      for (const checkpoint of checkpoints)
        remember(checkpointFiles, checkpoint.id, checkpoint.files);
      for (const subagent of records) rememberSubagent(subagent);
      return item;
    }
    if (item.kind !== "event") return item;
    const { event } = item;
    switch (event.type) {
      case "message.updated":
        remember(messageText, event.payload.id, event.payload.text);
        return item;
      case "checkpoint.captured":
        remember(checkpointFiles, event.payload.id, event.payload.files);
        return item;
      case "subagent.updated": {
        const payload = dedupeSubagentBodies(event.payload, subagents.get(event.payload.id));
        rememberSubagent(event.payload);
        return payload === event.payload ? item : { ...item, event: { ...event, payload } };
      }
      case "turn-item.updated": {
        const payload = dedupeTurnItemBodies(event.payload, source);
        return payload === event.payload ? item : { ...item, event: { ...event, payload } };
      }
      default:
        return item;
    }
  };
}
