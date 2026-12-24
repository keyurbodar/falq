import { renderTokenLines, type DiffsHighlighter } from "@pierre/diffs";
import { useGT } from "gt-react";
import { PlayIcon, WrapTextIcon, CheckIcon, CopyIcon } from "lucide-react";
import { toHtml } from "hast-util-to-html";
import React, { use, useEffect, useRef, useState, type ReactNode } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useClientSettings } from "../../hooks/useSettings";
import { useStableCallback } from "../../hooks/useStableCallback";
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
  createHighlightCacheKey,
  estimateHighlightedSize,
  extractFenceLanguage,
  highlighterLanguageOf,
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

export function MarkdownCodeBlockFrame({
  as: Wrapper = "div",
  language,
  fenceTitle,
  theme,
  wrapped = true,
  title,
  actions,
  headerProps,
  children,
}: {
  as?: React.ElementType;
  language: string;
  fenceTitle: string | null;
  theme: "light" | "dark";
  wrapped?: boolean;
  title?: React.ReactNode;
  actions?: React.ReactNode;
  headerProps?: React.HTMLAttributes<HTMLDivElement>;
  children: React.ReactNode;
}) {
  return (
    <Wrapper
      dir="ltr"
      className="chat-markdown-codeblock my-[0.65rem] text-start overflow-hidden rounded-lg border border-border/70 bg-secondary leading-snug dark:border-transparent dark:bg-input/32"
      data-language={language}
      data-wrap={wrapped ? "true" : "false"}
    >
      <div
        {...headerProps}
        className={cn(
          "chat-markdown-codeblock-header flex items-center justify-between gap-2 pt-1.5 pr-1.5 pb-0 pl-3 select-none",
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
      {children}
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
        <span dir="ltr" className="truncate">
          {fenceTitle}
        </span>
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
          aria-label={gt`Language: ${{ language }}`}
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
  const wrapLabel = wrapped ? gt`Disable line wrap` : gt`Wrap lines`;
  const copyLabel = copied ? gt`Copied` : gt`Copy code`;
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
      language={language}
      fenceTitle={fenceTitle}
      theme={theme}
      wrapped={canWrap && wrapped}
      headerProps={THREAD_FIND_IGNORE_PROPS}
      actions={
        <span
          className="flex items-center gap-0.5"
          role="toolbar"
          aria-label={gt`Code block actions`}
        >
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
              label={gt`Run in terminal`}
              render={
                <Button
                  type="button"
                  variant="ghost-muted"
                  size="icon-xs"
                  onClick={() => onRunShellCommand(command)}
                  aria-label={gt`Run in terminal`}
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
      {children}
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
  const language = highlighterLanguageOf(extractFenceLanguage(className));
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

  // Escape codes only turn into colors once highlighted, so ANSI text never shows plain.
  return (isStreaming || hasStreamed) && language !== "ansi" ? (
    <StreamedShikiCodeBlock
      code={code}
      language={language}
      themeName={themeName}
      cacheKey={cacheKey}
      isStreaming={isStreaming}
    />
  ) : (
    <UncachedShikiCodeBlock
      code={code}
      language={language}
      themeName={themeName}
      cacheKey={cacheKey}
      isStreaming={isStreaming}
    />
  );
}

interface UncachedShikiCodeBlockProps {
  code: string;
  language: string;
  themeName: DiffThemeName;
  cacheKey: string;
  isStreaming: boolean;
}

type HighlightedRoot = ReturnType<typeof highlightCodeToHast>;

function warnHighlightFailure(language: string, error: unknown): void {
  console.warn(
    `Code highlighting failed for language "${language}", falling back to plain text.`,
    error instanceof Error ? error.message : error,
  );
}

function cacheHighlightedHtml(cacheKey: string, html: string): void {
  highlightedCodeCache.set(cacheKey, html, estimateHighlightedSize(html, cacheKey));
}

function UncachedShikiCodeBlock({
  code,
  language,
  themeName,
  cacheKey,
  isStreaming,
}: UncachedShikiCodeBlockProps) {
  const highlighter = use(getSyntaxHighlighterPromise(language));
  const html = (() => {
    const highlightAs = (lang: string) => highlighter.codeToHtml(code, { lang, theme: themeName });
    const result = (() => {
      try {
        return highlightAs(language);
      } catch (error) {
        warnHighlightFailure(language, error);
        return highlightAs("text");
      }
    })();
    // A finished block is cached for the next mount; a streaming one is still changing.
    if (!isStreaming) cacheHighlightedHtml(cacheKey, result);
    return result;
  })();
  return <div className="chat-markdown-shiki" dangerouslySetInnerHTML={{ __html: html }} />;
}

const HIGHLIGHT_MAX_WAIT_MS = 200;
const HIGHLIGHT_FALLBACK_DELAY_MS = 50;

/** Runs `task` once the page is idle; Safari has no idle callback, so there it waits a moment. */
function whenIdle(task: () => void): () => void {
  if (typeof requestIdleCallback === "function") {
    const handle = requestIdleCallback(task, { timeout: HIGHLIGHT_MAX_WAIT_MS });
    return () => cancelIdleCallback(handle);
  }
  const timer = setTimeout(task, HIGHLIGHT_FALLBACK_DELAY_MS);
  return () => clearTimeout(timer);
}

const emptyDocuments = new WeakMap<DiffsHighlighter, Map<DiffThemeName, HighlightedRoot>>();

/** The theme's `<pre>` with one empty line, for text that has no highlighting yet. */
function emptyDocument(highlighter: DiffsHighlighter, themeName: DiffThemeName): HighlightedRoot {
  let byTheme = emptyDocuments.get(highlighter);
  if (!byTheme) {
    byTheme = new Map();
    emptyDocuments.set(highlighter, byTheme);
  }
  let root = byTheme.get(themeName);
  if (!root) {
    root = highlightCodeToHast(highlighter, "", "text", themeName);
    byTheme.set(themeName, root);
  }
  return root;
}

/** Adds text after highlighted lines, which stay the same nodes so their DOM does too. */
function appendPlainText(root: HighlightedRoot, text: string): HighlightedRoot {
  const pre = root.children[0];
  const code = pre?.type === "element" ? pre.children[0] : undefined;
  if (text === "" || pre?.type !== "element" || code?.type !== "element") return root;
  const [rest = "", ...added] = text.split("\n");
  const lines = [...code.children];
  const open = lines.at(-1);
  if (rest !== "" && open?.type === "element") {
    const tail = { type: "text" as const, value: rest };
    lines[lines.length - 1] = { ...open, children: [...open.children, tail] };
  }
  for (const line of added) {
    lines.push(
      { type: "text", value: "\n" },
      ...renderTokenLines([[{ content: line, offset: 0 }]], {}),
    );
  }
  return { ...root, children: [{ ...pre, children: [{ ...code, children: lines }] }] };
}

/** One spelling of line breaks, so a chunk that ends between CR and LF still extends the last. */
function withPlainLineBreaks(text: string): string {
  return text.includes("\r") ? text.replace(/\r\n?/g, "\n") : text;
}

/**
 * A block that streams, or did since it mounted. New text shows plain at once, after the lines
 * already highlighted, and gets its colors when the page is idle.
 */
function StreamedShikiCodeBlock({
  code,
  language,
  themeName,
  cacheKey,
  isStreaming,
}: UncachedShikiCodeBlockProps) {
  const highlighter = use(getSyntaxHighlighterPromise(language));
  const highlightIncrementally = createIncrementalHighlightedDocument(
    highlighter,
    language,
    themeName,
  );
  const [highlighted, setHighlighted] = useState<{
    readonly root: HighlightedRoot;
    readonly text: string;
  } | null>(null);
  // One request at a time, which reads the newest text when it runs: restarting it for every
  // chunk would put highlighting off until the stream pauses.
  const pendingHighlight = useRef<(() => void) | null>(null);
  const highlight = useStableCallback(() => {
    pendingHighlight.current = null;
    let root: HighlightedRoot;
    try {
      root = highlightIncrementally(code);
    } catch (error) {
      warnHighlightFailure(language, error);
      root = highlightCodeToHast(highlighter, code, "text", themeName);
    }
    setHighlighted({ root, text: withPlainLineBreaks(code) });
    if (!isStreaming) cacheHighlightedHtml(cacheKey, toHtml(root));
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- schedules highlighting for idle time after the text, theme or streaming state changes
  useEffect(() => {
    if (pendingHighlight.current === null) pendingHighlight.current = whenIdle(highlight);
  }, [code, isStreaming, highlightIncrementally, highlight]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels scheduled highlighting when the block unmounts
  useEffect(
    () => () => {
      pendingHighlight.current?.();
      pendingHighlight.current = null;
    },
    [],
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- disposes the incremental highlighter when it is replaced or the block unmounts
  useEffect(() => () => highlightIncrementally.dispose(), [highlightIncrementally]);

  const text = withPlainLineBreaks(code);
  const root =
    highlighted && text.startsWith(highlighted.text)
      ? appendPlainText(highlighted.root, text.slice(highlighted.text.length))
      : appendPlainText(emptyDocument(highlighter, themeName), text);
  return (
    <div className="chat-markdown-shiki">
      <HighlightedCodeLines root={root} />
    </div>
  );
}
