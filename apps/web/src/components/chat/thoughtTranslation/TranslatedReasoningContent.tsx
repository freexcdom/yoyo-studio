import { useAtomValue } from "@effect/atom-react";
import type { ThoughtTranslationMode } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { useGT } from "gt-react";
import { LanguagesIcon, RotateCwIcon } from "lucide-react";
import { use, useEffect, useEffectEvent, useRef, useState } from "react";

import { useClientSettings } from "../../../hooks/useSettings";
import { cn } from "../../../lib/utils";
import { usePrimaryEnvironmentId } from "../../../state/environments";
import { serverEnvironment } from "../../../state/server";
import { useAtomCommand } from "../../../state/use-atom-command";
import { Button } from "../../ui/button";
import ChatMarkdown from "../../ChatMarkdown";
import {
  TimelineRowActivityCtx,
  TimelineRowCtx,
  type TimelineWorkEntry,
} from "../timelineRowContext";
import { MESSAGE_HEADING_LEVEL } from "../TimelineRowParts";
import { WorkLogDetails } from "../WorkLog";
import {
  buildThoughtTranslationCacheKey,
  getCachedThoughtTranslation,
  hashThoughtSegment,
  isPredominantlyChinese,
  runWithThoughtTranslationSlot,
  setCachedThoughtTranslation,
  splitReasoningSegments,
} from "./thoughtTranslation.logic";

type BlockDisplayMode = ThoughtTranslationMode | "original";

const STREAMING_TRANSLATION_DEBOUNCE_MS = 450;

function extractTranslationErrorMessage(cause: Cause.Cause<unknown>, fallback: string): string {
  const squashed = Cause.squash(cause);
  if (squashed && typeof squashed === "object") {
    if (
      "detail" in squashed &&
      typeof squashed.detail === "string" &&
      squashed.detail.trim().length > 0
    ) {
      return squashed.detail;
    }
    if (
      "message" in squashed &&
      typeof squashed.message === "string" &&
      squashed.message.trim().length > 0
    ) {
      return squashed.message;
    }
  }
  return fallback;
}

export function TranslatedReasoningContent({
  entries,
}: {
  entries: ReadonlyArray<TimelineWorkEntry>;
}) {
  const gt = useGT();
  const ctx = use(TimelineRowCtx);
  const { isWorking, latestRunId } = use(TimelineRowActivityCtx);
  const defaultMode = useClientSettings((settings) => settings.thoughtTranslationMode);
  const endpoint = useClientSettings((settings) => settings.thoughtTranslationEndpoint.trim());
  const model = useClientSettings((settings) => settings.thoughtTranslationModel.trim());
  const apiKey = useClientSettings((settings) => settings.thoughtTranslationApiKey);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const targetEnvironmentId =
    ctx.threadRef?.environmentId ?? ctx.activeThreadEnvironmentId ?? primaryEnvironmentId;

  const canTranslate = useAtomValue(
    serverEnvironment.translateThought.permissionAtom(targetEnvironmentId ?? null),
  );
  const translateThought = useAtomCommand(serverEnvironment.translateThought);

  const [modeOverride, setModeOverride] = useState<BlockDisplayMode | null>(null);
  const activeMode: BlockDisplayMode = modeOverride ?? defaultMode;

  const [translations, setTranslations] = useState<Readonly<Record<string, string>>>({});
  const [inFlightCount, setInFlightCount] = useState(0);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);

  const isEntryStreaming = (entry: TimelineWorkEntry) =>
    isWorking && entry.runId === latestRunId && entry.toolLifecycleStatus === "inProgress";
  const anyStreaming = entries.some(isEntryStreaming);

  const parsedEntries = entries.map((entry) => {
    const rawText = entry.detail ?? "";
    const occurrenceByHash = new Map<string, number>();
    const segments = splitReasoningSegments(rawText).map((segment) => {
      const skip = isPredominantlyChinese(segment);
      const segmentHash = hashThoughtSegment(segment);
      const occurrence = occurrenceByHash.get(segmentHash) ?? 0;
      occurrenceByHash.set(segmentHash, occurrence + 1);
      const segmentKey = `${entry.id}:${segmentHash}:${occurrence}`;
      const cacheKey =
        endpoint.length > 0 && model.length > 0
          ? buildThoughtTranslationCacheKey(endpoint, model, segment)
          : "";
      const cached =
        cacheKey.length > 0
          ? (translations[cacheKey] ?? getCachedThoughtTranslation(cacheKey))
          : null;
      return { segment, segmentKey, skip, cacheKey, translated: cached };
    });
    return {
      entry,
      rawText,
      streaming: isEntryStreaming(entry),
      segments,
    };
  });

  const pendingSegments =
    activeMode === "original" ||
    !canTranslate ||
    endpoint.length === 0 ||
    model.length === 0 ||
    !targetEnvironmentId
      ? []
      : parsedEntries.flatMap(({ segments }) =>
          segments.filter(
            (item) => !item.skip && item.cacheKey.length > 0 && item.translated === null,
          ),
        );

  // Deduplicate pending cache keys within this render pass.
  const uniquePending: Array<{ readonly cacheKey: string; readonly segment: string }> = [];
  const seenKeys = new Set<string>();
  for (const item of pendingSegments) {
    if (!seenKeys.has(item.cacheKey)) {
      seenKeys.add(item.cacheKey);
      uniquePending.push({ cacheKey: item.cacheKey, segment: item.segment });
    }
  }
  const pendingTrigger =
    uniquePending.length === 0
      ? ""
      : `${retryNonce}|${apiKey.length}|${uniquePending.map((item) => item.cacheKey).join("\n")}`;

  const inFlightKeysRef = useRef(new Set<string>());

  const runPendingTranslations = useEffectEvent((isCancelled: () => boolean) => {
    if (!targetEnvironmentId || endpoint.length === 0 || model.length === 0) return;
    const toFetch = uniquePending.filter((item) => !inFlightKeysRef.current.has(item.cacheKey));
    if (toFetch.length === 0) return;

    for (const item of toFetch) {
      inFlightKeysRef.current.add(item.cacheKey);
      setInFlightCount((count) => count + 1);
      void runWithThoughtTranslationSlot(async () => {
        if (isCancelled()) return;
        const result = await translateThought({
          environmentId: targetEnvironmentId,
          input: {
            endpoint,
            model,
            ...(apiKey.trim().length > 0 ? { apiKey: apiKey.trim() } : {}),
            text: item.segment,
          },
        });
        if (isCancelled()) return;
        if (result._tag === "Success") {
          setCachedThoughtTranslation(item.cacheKey, result.value.translatedText);
          setTranslations((previous) =>
            previous[item.cacheKey] === result.value.translatedText
              ? previous
              : { ...previous, [item.cacheKey]: result.value.translatedText },
          );
          setErrorMessage(null);
        } else {
          setErrorMessage(
            extractTranslationErrorMessage(
              result.cause,
              gt("Thought translation failed. Original text is shown below."),
            ),
          );
        }
      }).finally(() => {
        inFlightKeysRef.current.delete(item.cacheKey);
        if (!isCancelled()) {
          setInFlightCount((count) => Math.max(0, count - 1));
        }
      });
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- dispatches debounced translation RPCs for uncached reasoning segments
  useEffect(() => {
    if (pendingTrigger.length === 0) return;
    let cancelled = false;
    const delayMs = anyStreaming ? STREAMING_TRANSLATION_DEBOUNCE_MS : 0;
    const timer = window.setTimeout(() => {
      if (!cancelled) {
        runPendingTranslations(() => cancelled);
      }
    }, delayMs);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [pendingTrigger, anyStreaming]);

  const missingConfig = endpoint.length === 0 || model.length === 0;
  const isTranslating = inFlightCount > 0;

  return (
    <WorkLogDetails followLive={anyStreaming}>
      <div
        className="mb-2 flex flex-wrap items-center justify-between gap-2 border-b border-border/40 pb-1.5 text-xs select-none"
        data-testid="thought-translation-bar"
      >
        <div className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
          <LanguagesIcon className="size-3.5 shrink-0" />
          {missingConfig ? (
            <span className="truncate">
              {gt("Configure translation endpoint and model in Appearance settings.")}
            </span>
          ) : !canTranslate ? (
            <span className="truncate">{gt("Translation unavailable in read-only mode.")}</span>
          ) : errorMessage !== null ? (
            <span className="flex min-w-0 items-center gap-1.5 text-destructive">
              <span className="truncate" data-testid="thought-translation-error">
                {errorMessage}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => {
                  setErrorMessage(null);
                  setRetryNonce((value) => value + 1);
                }}
              >
                <RotateCwIcon className="size-3" />
                {gt("Retry")}
              </Button>
            </span>
          ) : isTranslating && activeMode !== "original" ? (
            <span data-testid="thought-translation-status">{gt("Translating…")}</span>
          ) : (
            <span>{gt("Thought translation")}</span>
          )}
        </div>

        <div
          className="inline-flex items-center rounded-md border border-border/50 bg-muted/40 p-0.5"
          role="group"
          aria-label={gt("Thought translation display mode")}
        >
          {(
            [
              ["bilingual", gt("Bilingual")],
              ["immersion", gt("Chinese")],
              ["original", gt("Original")],
            ] as const
          ).map(([mode, label]) => {
            const selected = activeMode === mode;
            return (
              <button
                key={mode}
                type="button"
                aria-pressed={selected}
                onClick={() => setModeOverride(mode)}
                className={cn(
                  "cursor-pointer rounded px-2 py-0.5 text-2xs font-medium transition-colors",
                  selected
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {label}
              </button>
            );
          })}
        </div>
      </div>

      {parsedEntries.map(({ entry, rawText, streaming, segments }) => {
        if (activeMode === "original" || segments.length === 0) {
          return (
            <ChatMarkdown
              key={entry.id}
              className="text-foreground"
              text={rawText}
              cwd={ctx.markdownCwd}
              threadRef={ctx.threadRef ?? undefined}
              skills={ctx.skills}
              isStreaming={streaming}
              headingLevelOffset={MESSAGE_HEADING_LEVEL}
              onUseArtifactTemplate={ctx.onUseArtifactTemplate}
              onImageExpand={ctx.onImageExpand}
              lineBreaks
            />
          );
        }

        if (activeMode === "immersion") {
          const renderedText = segments.map((item) => item.translated ?? item.segment).join("\n\n");
          return (
            <ChatMarkdown
              key={entry.id}
              className="text-foreground"
              text={renderedText}
              cwd={ctx.markdownCwd}
              threadRef={ctx.threadRef ?? undefined}
              skills={ctx.skills}
              isStreaming={streaming}
              headingLevelOffset={MESSAGE_HEADING_LEVEL}
              onUseArtifactTemplate={ctx.onUseArtifactTemplate}
              onImageExpand={ctx.onImageExpand}
              lineBreaks
            />
          );
        }

        return (
          <div key={entry.id} className="space-y-2.5" data-testid="thought-translation-bilingual">
            {segments.map((item, segmentIndex) => (
              <div key={item.segmentKey} className="space-y-1.5">
                <ChatMarkdown
                  className="text-foreground"
                  text={item.segment}
                  cwd={ctx.markdownCwd}
                  threadRef={ctx.threadRef ?? undefined}
                  skills={ctx.skills}
                  isStreaming={streaming && segmentIndex === segments.length - 1}
                  headingLevelOffset={MESSAGE_HEADING_LEVEL}
                  onUseArtifactTemplate={ctx.onUseArtifactTemplate}
                  onImageExpand={ctx.onImageExpand}
                  lineBreaks
                />
                {item.translated !== null ? (
                  <div
                    className="border-l-2 border-primary/45 pl-3 text-foreground/90"
                    data-testid="thought-translation-zh"
                  >
                    <ChatMarkdown
                      className="text-foreground/90"
                      text={item.translated}
                      cwd={ctx.markdownCwd}
                      threadRef={ctx.threadRef ?? undefined}
                      skills={ctx.skills}
                      isStreaming={false}
                      headingLevelOffset={MESSAGE_HEADING_LEVEL}
                      onUseArtifactTemplate={ctx.onUseArtifactTemplate}
                      onImageExpand={ctx.onImageExpand}
                      lineBreaks
                    />
                  </div>
                ) : null}
              </div>
            ))}
          </div>
        );
      })}
    </WorkLogDetails>
  );
}
