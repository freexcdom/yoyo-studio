import { useGT } from "gt-react";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  CopyIcon,
  PlayIcon,
  WrapTextIcon,
} from "lucide-react";
import { toHtml } from "hast-util-to-html";
import React, { use, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useClientSettings } from "../../hooks/useSettings";
import type { DiffThemeName } from "../../lib/diffRendering";
import {
  createIncrementalHighlightedDocument,
  highlightCodeToHast,
} from "../../lib/incrementalHighlighting";
import { LRUCache } from "../../lib/lruCache";
import { getSyntaxHighlighterPromise } from "../../lib/syntaxHighlighting";
import { cn } from "../../lib/utils";
import {
  hasSpecificPierreIconForFileName,
  syntheticFileNameForLanguageId,
} from "../../pierre-icons";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { HighlightedCodeLines } from "./HighlightedCodeLines";
import {
  countCodeBlockLines,
  createHighlightCacheKey,
  estimateHighlightedSize,
  extractFenceLanguage,
  isCollapsibleCodeBlock,
} from "./MarkdownCodeBlock.logic";
import { reportMarkdownActionFailure } from "./markdownActionFailure";
import { PierreEntryIcon } from "./PierreEntryIcon";

const MAX_HIGHLIGHT_CACHE_ENTRIES = 500;
const MAX_HIGHLIGHT_CACHE_MEMORY_BYTES = 50 * 1024 * 1024;

const highlightedCodeCache = new LRUCache<string>(
  MAX_HIGHLIGHT_CACHE_ENTRIES,
  MAX_HIGHLIGHT_CACHE_MEMORY_BYTES,
);

const THREAD_FIND_IGNORE_PROPS = {
  "data-thread-find-ignore": "",
} as React.HTMLAttributes<HTMLDivElement>;

function findVerticalScrollContainer(element: HTMLElement | null): HTMLElement | null {
  if (!element) return null;
  const timelineScroller = element.closest<HTMLElement>(".messages-timeline-scroll");
  if (timelineScroller) return timelineScroller;
  let current = element.parentElement;
  while (current) {
    const overflowY = window.getComputedStyle(current).overflowY;
    if (
      (overflowY === "auto" || overflowY === "scroll") &&
      current.scrollHeight > current.clientHeight
    ) {
      return current;
    }
    current = current.parentElement;
  }
  return null;
}

export function MarkdownCodeBlockFrame({
  as: Wrapper = "div",
  frameRef,
  language,
  fenceTitle,
  theme,
  wrapped = true,
  collapsed = false,
  title,
  actions,
  headerProps,
  children,
}: {
  as?: React.ElementType;
  frameRef?: React.Ref<HTMLElement>;
  language: string;
  fenceTitle: string | null;
  theme: "light" | "dark";
  wrapped?: boolean;
  collapsed?: boolean;
  title?: React.ReactNode;
  actions?: React.ReactNode;
  headerProps?: React.HTMLAttributes<HTMLDivElement>;
  children: React.ReactNode;
}) {
  return (
    <Wrapper
      ref={frameRef}
      dir="ltr"
      className="chat-markdown-codeblock relative my-[0.65rem] text-start overflow-x-clip rounded-lg border border-border/70 bg-secondary leading-snug dark:border-transparent dark:bg-input/32"
      data-language={language}
      data-wrap={wrapped ? "true" : "false"}
      data-collapsed={collapsed ? "true" : "false"}
    >
      <div
        {...headerProps}
        className={cn(
          "chat-markdown-codeblock-header sticky top-0 z-10 flex items-center justify-between gap-2 rounded-t-lg border-b border-border/45 bg-code py-1.5 pr-1.5 pl-3 select-none",
          headerProps?.className,
        )}
      >
        {title ?? (
          <span className="inline-flex min-w-0 items-center gap-1.5 font-mono text-2xs">
            <MarkdownCodeBlockTitleContent
              fenceTitle={fenceTitle}
              language={language}
              theme={theme}
            />
          </span>
        )}
        {actions}
      </div>
      <div className="overflow-hidden rounded-b-lg">{children}</div>
    </Wrapper>
  );
}

function MarkdownCodeBlockTitleContent({
  fenceTitle,
  language,
  theme,
}: {
  fenceTitle: string | null;
  language: string;
  theme: "light" | "dark";
}) {
  const gt = useGT();
  if (fenceTitle) {
    return (
      <>
        <PierreEntryIcon pathValue={fenceTitle} kind="file" theme={theme} className="size-3.5" />
        <span className="truncate">{fenceTitle}</span>
      </>
    );
  }

  const fileName = syntheticFileNameForLanguageId(language);
  if (!hasSpecificPierreIconForFileName(fileName)) {
    return <span className="truncate">{language}</span>;
  }
  return (
    <SharedTooltipTrigger
      label={language}
      render={
        <span
          className="inline-flex shrink-0 rounded-sm"
          aria-label={gt("Language: {language}", { language })}
        />
      }
    >
      <PierreEntryIcon pathValue={fileName} kind="file" theme={theme} className="size-3.5" />
    </SharedTooltipTrigger>
  );
}

export function MarkdownCodeBlock({
  code,
  language,
  fenceTitle,
  theme,
  onRunShellCommand,
  isStreaming,
  viewToggle,
  canWrap = true,
  diagram = false,
  children,
}: {
  code: string;
  language: string;
  fenceTitle: string | null;
  theme: "light" | "dark";
  onRunShellCommand?: ((command: string) => void) | undefined;
  isStreaming: boolean;
  viewToggle?: ReactNode;
  canWrap?: boolean;
  diagram?: boolean;
  children: ReactNode;
}) {
  const gt = useGT();
  const { copyToClipboard, isCopied: copied } = useCopyToClipboard({
    timeout: 1200,
    onError: (cause) =>
      reportMarkdownActionFailure(
        {
          operation: "copy-code-block",
          language,
          ...(fenceTitle ? { fenceTitle } : {}),
        },
        cause,
      ),
  });
  const defaultWrapped = useClientSettings((settings) => settings.wordWrap);
  const [wrapOverride, setWrapOverride] = useState<boolean | null>(null);
  const wrapped = wrapOverride ?? defaultWrapped;
  const lineCount = countCodeBlockLines(code);
  const canCollapse = isCollapsibleCodeBlock(code, isStreaming);
  const [collapsed, setCollapsed] = useState(false);
  const isCollapsed = canCollapse && collapsed;
  const frameRef = useRef<HTMLElement | null>(null);
  const pendingScrollAnchorRef = useRef<{
    container: HTMLElement;
    beforeTop: number;
    containerTop: number;
  } | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- restores reading scroll position when collapsing a long code block from its sticky header
  useLayoutEffect(() => {
    if (!isCollapsed || pendingScrollAnchorRef.current === null) return;
    const anchor = pendingScrollAnchorRef.current;
    pendingScrollAnchorRef.current = null;
    const delta = anchor.beforeTop - anchor.containerTop - 12;
    anchor.container.scrollTop = Math.max(0, anchor.container.scrollTop + delta);
  }, [isCollapsed]);

  const handleToggleCollapse = () => {
    if (!isCollapsed && frameRef.current) {
      const container = findVerticalScrollContainer(frameRef.current);
      if (container) {
        const beforeTop = frameRef.current.getBoundingClientRect().top;
        const containerTop = container.getBoundingClientRect().top;
        if (beforeTop < containerTop) {
          pendingScrollAnchorRef.current = { container, beforeTop, containerTop };
        }
      }
    } else {
      pendingScrollAnchorRef.current = null;
    }
    setCollapsed((previous) => !previous);
  };

  const wrapLabel = wrapped ? gt("Disable line wrap") : gt("Wrap lines");
  const collapseLabel = isCollapsed
    ? gt("Expand code block ({count} lines)", { count: lineCount })
    : gt("Collapse code block ({count} lines)", { count: lineCount });
  const copyLabel = copied ? gt("Copied") : gt("Copy code");
  const command = code.trim();
  const canRun =
    onRunShellCommand !== undefined &&
    !isStreaming &&
    /^(?:sh|bash|zsh|fish|shell|powershell|pwsh)$/.test(language) &&
    code.endsWith("\n") &&
    command.length > 0 &&
    !command.endsWith("\\") &&
    // Control and invisible format characters (bidi overrides, zero-width) can
    // make the rendered command differ from what the terminal would receive.
    !/[\p{Cc}\p{Cf}]/u.test(code.slice(0, -1));

  const handleCopy = () => copyToClipboard(code.endsWith("\n") ? code.slice(0, -1) : code);

  const copyButton = (
    <SharedTooltipTrigger
      label={copyLabel}
      render={
        <Button
          type="button"
          variant="ghost-muted"
          size="icon-xs"
          onClick={handleCopy}
          aria-label={copyLabel}
        />
      }
    >
      {copied ? <CheckIcon className="size-3" /> : <CopyIcon className="size-3" />}
    </SharedTooltipTrigger>
  );

  if (diagram) {
    return (
      <div className="my-[0.65rem] border border-transparent" data-language={language}>
        <div className="flex items-center justify-end gap-0.5 pt-1.5 pr-1.5 select-none">
          {viewToggle}
          {copyButton}
        </div>
        {children}
      </div>
    );
  }

  return (
    <MarkdownCodeBlockFrame
      frameRef={frameRef}
      language={language}
      fenceTitle={fenceTitle}
      theme={theme}
      wrapped={canWrap && wrapped}
      collapsed={isCollapsed}
      headerProps={THREAD_FIND_IGNORE_PROPS}
      actions={
        <span
          className="flex items-center gap-0.5"
          role="toolbar"
          aria-label={gt("Code block actions")}
        >
          {canCollapse ? (
            <SharedTooltipTrigger
              label={collapseLabel}
              render={
                <Button
                  type="button"
                  variant={isCollapsed ? "secondary" : "ghost-muted"}
                  size="xs"
                  aria-expanded={!isCollapsed}
                  aria-label={collapseLabel}
                  onClick={handleToggleCollapse}
                />
              }
            >
              {isCollapsed ? (
                <ChevronDownIcon className="size-3" />
              ) : (
                <ChevronUpIcon className="size-3" />
              )}
              <span className="font-mono text-2xs tabular-nums">
                {gt("{count} lines", { count: lineCount })}
              </span>
            </SharedTooltipTrigger>
          ) : null}
          {canWrap ? (
            <SharedTooltipTrigger
              label={wrapLabel}
              render={
                <Button
                  type="button"
                  variant={wrapped ? "secondary" : "ghost-muted"}
                  size="icon-xs"
                  aria-pressed={wrapped}
                  onClick={() => setWrapOverride(!wrapped)}
                  aria-label={wrapLabel}
                />
              }
            >
              <WrapTextIcon className="size-3" />
            </SharedTooltipTrigger>
          ) : null}
          {canRun ? (
            <SharedTooltipTrigger
              label={gt("Run in terminal")}
              render={
                <Button
                  type="button"
                  variant="ghost-muted"
                  size="icon-xs"
                  onClick={() => onRunShellCommand(command)}
                  aria-label={gt("Run in terminal")}
                />
              }
            >
              <PlayIcon className="size-3" />
            </SharedTooltipTrigger>
          ) : null}
          {viewToggle}
          {copyButton}
        </span>
      }
    >
      {isCollapsed ? (
        <div className="relative">
          <div className="max-h-72 overflow-hidden" data-testid="code-block-collapsed-preview">
            {children}
          </div>
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 bottom-8 h-16 bg-gradient-to-t from-code via-code/90 to-transparent"
          />
          <div className="relative z-[1] flex justify-center border-t border-border/45 bg-code px-3 py-1">
            <Button
              type="button"
              variant="ghost-muted"
              size="xs"
              onClick={() => setCollapsed(false)}
            >
              <ChevronDownIcon className="size-3.5" />
              {gt("Expand {count} lines", { count: lineCount })}
            </Button>
          </div>
        </div>
      ) : (
        children
      )}
    </MarkdownCodeBlockFrame>
  );
}

interface SuspenseShikiCodeBlockProps {
  className: string | undefined;
  code: string;
  themeName: DiffThemeName;
  isStreaming: boolean;
}

export function SuspenseShikiCodeBlock({
  className,
  code,
  themeName,
  isStreaming,
}: SuspenseShikiCodeBlockProps) {
  const [hasStreamed, setHasStreamed] = useState(isStreaming);
  if (isStreaming && !hasStreamed) setHasStreamed(true);
  const language = extractFenceLanguage(className);
  const cacheKey = createHighlightCacheKey(code, language, themeName);
  // Once lines are mounted individually, keep that renderer when streaming
  // finishes so switching to cached HTML cannot clear an existing selection.
  const cachedHighlightedHtml =
    !isStreaming && !hasStreamed ? highlightedCodeCache.get(cacheKey) : null;

  if (cachedHighlightedHtml != null) {
    return (
      <div
        className="chat-markdown-shiki"
        dangerouslySetInnerHTML={{ __html: cachedHighlightedHtml }}
      />
    );
  }

  return (
    <UncachedShikiCodeBlock
      code={code}
      language={language}
      themeName={themeName}
      cacheKey={cacheKey}
      isStreaming={isStreaming}
      preserveLines={isStreaming || hasStreamed}
    />
  );
}

interface UncachedShikiCodeBlockProps {
  code: string;
  language: string;
  themeName: DiffThemeName;
  cacheKey: string;
  isStreaming: boolean;
  preserveLines: boolean;
}

function UncachedShikiCodeBlock({
  code,
  language,
  themeName,
  cacheKey,
  isStreaming,
  preserveLines,
}: UncachedShikiCodeBlockProps) {
  const highlighter = use(getSyntaxHighlighterPromise(language));
  const incrementalHighlight = preserveLines
    ? createIncrementalHighlightedDocument(highlighter, language, themeName)
    : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- disposes the incremental Shiki highlighter when it is replaced or the block unmounts
  useEffect(() => () => incrementalHighlight?.dispose(), [incrementalHighlight]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases the tokenizer the last render used once the fence is closed; no dependencies, since a later code change creates another
  useEffect(() => {
    if (!isStreaming) incrementalHighlight?.dispose();
  });
  const highlighted = (() => {
    const result = (() => {
      try {
        if (incrementalHighlight) return incrementalHighlight(code);
        return preserveLines
          ? highlightCodeToHast(highlighter, code, language, themeName)
          : highlighter.codeToHtml(code, { lang: language, theme: themeName });
      } catch (error) {
        console.warn(
          `Code highlighting failed for language "${language}", falling back to plain text.`,
          error instanceof Error ? error.message : error,
        );
        return preserveLines
          ? highlightCodeToHast(highlighter, code, "text", themeName)
          : highlighter.codeToHtml(code, { lang: "text", theme: themeName });
      }
    })();
    // A finished block is cached for the next mount; a streaming one is still changing.
    if (!isStreaming) {
      const highlightedHtml = typeof result === "string" ? result : toHtml(result);
      highlightedCodeCache.set(
        cacheKey,
        highlightedHtml,
        estimateHighlightedSize(highlightedHtml, cacheKey),
      );
    }
    return result;
  })();

  return typeof highlighted === "string" ? (
    <div className="chat-markdown-shiki" dangerouslySetInnerHTML={{ __html: highlighted }} />
  ) : (
    <div className="chat-markdown-shiki">
      <HighlightedCodeLines root={highlighted} />
    </div>
  );
}
