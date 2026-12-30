import type { CodeViewItem, File as FileInstance, FileDiff, PostRenderPhase } from "@pierre/diffs";
import type { FileOptions } from "@pierre/diffs/react";
import type { EnvironmentId, ProjectId } from "@falq/contracts/baseSchemas";
import {
  getCachedFalqInlineSyntax,
  type FalqWorkspaceSymbol,
  type FalqWorkspaceSyntaxTokens,
} from "@falq/client-runtime/falq";
import { type ClipboardEvent, type KeyboardEvent, useEffect, useRef, useState } from "react";

import { StyledDiffCodeView } from "~/components/diffs/StyledDiffCodeView";
import { useClientSettings } from "~/hooks/useSettings";
import { useRenderedAppearance } from "~/hooks/useTheme";
import { useDiffThemeName } from "~/lib/diffRendering";
import { isElementOfAnyWindow } from "~/lib/ownerWindow";
import { PREFERRED_HIGHLIGHTER } from "~/lib/syntaxHighlighting";
import {
  fetchFalqWorkspaceSymbols,
  fetchFalqWorkspaceSyntaxTokens,
  resolveFalqEnvironmentTarget,
} from "~/state/falqClient";

import readOnlySourceCss from "./readOnlySourcePreview.css?inline";
import { isScopedSelectAllEvent } from "~/lib/selectAll";
import { FILE_LINK_REVEAL_UNSAFE_CSS } from "./fileSurfaceChrome";
import {
  type FileSelectionPlacement,
  FileSelectionToolbar,
  type ResolvedFileSelection,
  resolveMountedLineSelectionPlacement,
  resolveVisibleSelectionPlacement,
} from "./FileSelectionToolbar";
import { fileRows, SourceSelection } from "./sourceSelection";

export interface ReadOnlySourceQuoteSelection {
  readonly startLine: number;
  readonly endLine: number;
  readonly contents: string;
}

function isEditableElement(node: EventTarget) {
  return (
    isElementOfAnyWindow(node) &&
    (node.matches("input, textarea") || (node as HTMLElement).isContentEditable)
  );
}

function isEditableTarget(event: Event) {
  return event.composedPath().some(isEditableElement);
}

function isEditableOrSearchTarget(event: Event) {
  return event
    .composedPath()
    .some(
      (node) =>
        isEditableElement(node) ||
        (isElementOfAnyWindow(node) && node.matches("[data-search-panel]")),
    );
}

const READ_ONLY_SOURCE_UNSAFE_CSS = FILE_LINK_REVEAL_UNSAFE_CSS + "\n" + readOnlySourceCss;

const BLOOD_SYNTAX_MAX_BYTES = 524_288;
const BLOOD_SYNTAX_MAX_LINES = 1_500;

function hasAtMostLines(text: string, maxLines: number): boolean {
  let lines = 1;
  let index = -1;
  while ((index = text.indexOf("\n", index + 1)) !== -1) {
    lines += 1;
    if (lines > maxLines) return false;
  }
  return true;
}

const BLOOD_SYNTAX_EXTENSIONS = new Set([
  "blood",
  "rs",
  "swift",
  "kt",
  "kts",
  "ts",
  "mts",
  "cts",
  "tsx",
  "js",
  "mjs",
  "cjs",
  "jsx",
  "py",
  "pyi",
  "sh",
  "bash",
  "zsh",
  "json",
  "jsonl",
  "c",
  "h",
  "cc",
  "cpp",
  "cxx",
  "c++",
  "hpp",
  "hxx",
  "hh",
  "m",
  "mm",
  "sql",
  "toml",
  "yaml",
  "yml",
  "diff",
  "patch",
]);

/** Returns true when Blood's `POST /api/v1/projects/{id}/workspace/syntax` supports `name`. */
export function isBloodSyntaxSupportedPath(name: string): boolean {
  const file = name.split(/[\\/]/).at(-1)?.toLowerCase() ?? "";
  const dot = file.lastIndexOf(".");
  if (dot <= 0) return false;
  return BLOOD_SYNTAX_EXTENSIONS.has(file.slice(dot + 1));
}

const BLOOD_TOKEN_COLOR_DARK: Readonly<Record<string, string>> = {
  keyword: "text-[#c678dd]",
  string: "text-[#98c379]",
  comment: "text-[#7f848e] italic",
  number: "text-[#d19a66]",
  type: "text-[#e5c07b]",
  function: "text-[#61afef]",
  property: "text-[#e06c75]",
  parameter: "text-[#d19a66]",
  constant: "text-[#d19a66]",
  operator: "text-[#56b6c2]",
  punctuation: "text-muted-foreground",
  addition: "text-[#98c379]",
  deletion: "text-[#e06c75]",
  info: "text-[#61afef]",
};

const BLOOD_TOKEN_COLOR_LIGHT: Readonly<Record<string, string>> = {
  keyword: "text-[#a626a4]",
  string: "text-[#50a14f]",
  comment: "text-[#a0a1a7] italic",
  number: "text-[#986801]",
  type: "text-[#c18401]",
  function: "text-[#4078f2]",
  property: "text-[#e45649]",
  parameter: "text-[#986801]",
  constant: "text-[#986801]",
  operator: "text-[#0184bc]",
  punctuation: "text-muted-foreground",
  addition: "text-[#50a14f]",
  deletion: "text-[#e45649]",
  info: "text-[#4078f2]",
};

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

function sliceUtf8Line(
  line: string,
  lineBytes: Uint8Array | null,
  startByte: number,
  endByte: number,
): string {
  if (lineBytes === null) return line.slice(startByte, endByte);
  return utf8Decoder.decode(lineBytes.subarray(startByte, endByte));
}

function BloodSyntaxCodeView(props: {
  readonly name: string;
  readonly text: string;
  readonly tokens: FalqWorkspaceSyntaxTokens;
  readonly wordWrap: boolean;
  readonly resolvedTheme: "light" | "dark";
  readonly containerRef?: (node: HTMLDivElement | null) => void;
  readonly onKeyDown?: (event: KeyboardEvent<HTMLDivElement>) => void;
  readonly onPostRender?: FileOptions<unknown, undefined>["onPostRender"];
}) {
  const palette = props.resolvedTheme === "dark" ? BLOOD_TOKEN_COLOR_DARK : BLOOD_TOKEN_COLOR_LIGHT;
  const rawLines = props.text.split("\n");
  const containerElRef = useRef<HTMLDivElement | null>(null);
  const tableRef = useRef<HTMLTableElement | null>(null);
  const { name, text, tokens, wordWrap, onPostRender } = props;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- notifies onPostRender (e.g. NotebookPreview height measurement) after the Blood syntax table commits
  useEffect(() => {
    const node = tableRef.current ?? containerElRef.current;
    if (!onPostRender || !node) return;
    const pseudoInstance = {
      file: { name, contents: text },
    } as unknown as FileInstance<unknown, undefined>;
    onPostRender(node, pseudoInstance, "mount");
    return () => {
      onPostRender(node, pseudoInstance, "unmount");
    };
  }, [onPostRender, name, text, tokens, wordWrap]);

  return (
    <div
      ref={(node) => {
        containerElRef.current = node;
        props.containerRef?.(node);
      }}
      data-blood-syntax={props.tokens.lang}
      tabIndex={-1}
      onKeyDown={props.onKeyDown}
      className="file-preview-virtualizer scrollbar-gutter-both min-h-0 flex-1 overflow-auto font-mono text-[12px] leading-[1.6] outline-none"
    >
      <table ref={tableRef} className="w-full border-collapse">
        <tbody>
          {rawLines.map((rawLine, lineIdx) => {
            const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
            const lineTokens = props.tokens.lines[lineIdx];
            const lineBytes = /[^\x00-\x7f]/.test(line) ? utf8Encoder.encode(line) : null;
            return (
              <tr key={lineIdx} data-line={lineIdx + 1}>
                <td className="w-[1%] select-none px-3 text-right align-top text-muted-foreground/60 tabular-nums">
                  {lineIdx + 1}
                </td>
                <td
                  className={
                    props.wordWrap
                      ? "pr-4 align-top whitespace-pre-wrap break-words"
                      : "pr-4 align-top whitespace-pre"
                  }
                >
                  {lineTokens && lineTokens.length > 0
                    ? lineTokens.map((tok, tokIdx) => {
                        const chunk = sliceUtf8Line(line, lineBytes, tok.start, tok.end);
                        const cls = palette[tok.kind];
                        return cls ? (
                          <span key={tokIdx} className={cls}>
                            {chunk}
                          </span>
                        ) : (
                          <span key={tokIdx}>{chunk}</span>
                        );
                      })
                    : line || "\u200b"}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export default function ReadOnlySourcePreview(props: {
  readonly environmentId?: EnvironmentId | null;
  readonly projectId?: ProjectId | undefined;
  readonly name: string;
  readonly text: string;
  readonly cacheKey?: string;
  /** Optional inline Blood syntax tokens piggybacked on `workspace/file?syntax=1`. */
  readonly initialBloodSyntax?: FalqWorkspaceSyntaxTokens | null | undefined;
  readonly onPostRender?: FileOptions<unknown, undefined>["onPostRender"];
  /** A preview's own wrap toggle; omitted follows the word wrap setting. */
  readonly wordWrap?: boolean;
  readonly cwd?: string | undefined;
  /** Files with more lines than this render without highlighting; omitted keeps Pierre's limit. */
  readonly tokenizeMaxLength?: number;
  readonly onQuoteSelection?: (selection: ReadOnlySourceQuoteSelection) => void;
}) {
  const resolvedTheme = useRenderedAppearance();
  const diffThemeName = useDiffThemeName(resolvedTheme);
  const defaultWordWrap = useClientSettings((settings) => settings.wordWrap);
  const wordWrap = props.wordWrap ?? defaultWordWrap;
  const { text, onPostRender, onQuoteSelection } = props;
  const [symbolsOpen, setSymbolsOpen] = useState(false);
  const [symbolOutline, setSymbolOutline] = useState<{
    readonly key: string;
    readonly symbols: ReadonlyArray<FalqWorkspaceSymbol>;
  } | null>(null);
  const symbolsKey =
    props.projectId && isBloodSyntaxSupportedPath(props.name)
      ? `${props.projectId}:${props.cwd ?? ""}:${props.name}`
      : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Fetch Blood workspace symbols for supported code files, degrading silently on 404/405.
  useEffect(() => {
    if (symbolsKey === null || !props.projectId) return;
    let cancelled = false;
    void (async () => {
      try {
        const target = await resolveFalqEnvironmentTarget(props.environmentId);
        if (cancelled || target === null) return;
        const reply = await fetchFalqWorkspaceSymbols({
          httpBaseUrl: target.httpBaseUrl,
          token: target.token,
          projectId: props.projectId!,
          path: props.name,
          cwd: props.cwd,
        });
        if (!cancelled && reply !== null && reply.ok && reply.symbols.length > 0) {
          setSymbolOutline({ key: symbolsKey, symbols: reply.symbols });
        }
      } catch {
        // Gracefully omit symbols outline when unavailable.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [symbolsKey, props.environmentId, props.projectId, props.name, props.cwd]);

  const activeSymbols =
    symbolsKey !== null && symbolOutline?.key === symbolsKey ? symbolOutline.symbols : [];

  const [bloodTokens, setBloodTokens] = useState<{
    readonly key: string;
    readonly data: FalqWorkspaceSyntaxTokens;
  } | null>(null);
  const bloodSyntaxKey =
    props.projectId &&
    isBloodSyntaxSupportedPath(props.name) &&
    text.length <= BLOOD_SYNTAX_MAX_BYTES &&
    hasAtMostLines(text, BLOOD_SYNTAX_MAX_LINES)
      ? `${props.projectId}:${props.name}:${text.length}:${text.slice(0, 64)}`
      : null;

  const inlineBloodSyntax =
    props.initialBloodSyntax != null &&
    props.initialBloodSyntax.ok &&
    props.initialBloodSyntax.supported &&
    props.initialBloodSyntax.lines.length > 0 &&
    props.initialBloodSyntax.lines.length <= BLOOD_SYNTAX_MAX_LINES
      ? props.initialBloodSyntax
      : bloodSyntaxKey !== null && props.projectId
        ? getCachedFalqInlineSyntax(props.projectId, props.name, text)
        : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Fetch server-side Blood syntax tokens for supported languages when not already piggybacked on workspace/file?syntax=1.
  useEffect(() => {
    if (bloodSyntaxKey === null || !props.projectId || inlineBloodSyntax !== null) return;
    let cancelled = false;
    void (async () => {
      try {
        const target = await resolveFalqEnvironmentTarget(props.environmentId);
        if (cancelled || target === null) return;
        const reply = await fetchFalqWorkspaceSyntaxTokens({
          httpBaseUrl: target.httpBaseUrl,
          token: target.token,
          projectId: props.projectId!,
          path: props.name,
          code: text,
        });
        if (
          !cancelled &&
          reply !== null &&
          reply.ok &&
          reply.supported &&
          reply.lines.length > 0 &&
          reply.lines.length <= BLOOD_SYNTAX_MAX_LINES
        ) {
          setBloodTokens({ key: bloodSyntaxKey, data: reply });
        }
      } catch {
        // Gracefully fall back to existing Pierre renderer.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [bloodSyntaxKey, inlineBloodSyntax, props.environmentId, props.projectId, props.name, text]);

  const activeBloodTokens =
    inlineBloodSyntax ??
    (bloodSyntaxKey !== null && bloodTokens?.key === bloodSyntaxKey ? bloodTokens.data : null);
  const wrapper = useRef<HTMLDivElement>(null);
  const [scrollContainer, setScrollContainer] = useState<HTMLElement | null>(null);
  const [bloodScrollContainer, setBloodScrollContainer] = useState<HTMLDivElement | null>(null);
  const [selection] = useState(() => new SourceSelection());
  // CodeView only re-renders a reused item when its version changes; bump it as streaming or
  // refreshed files update text without remounting and losing scroll position.
  const [sourceRevision, setSourceRevision] = useState({
    text: props.text,
    cacheKey: props.cacheKey,
    version: 0,
  });
  if (sourceRevision.text !== props.text || sourceRevision.cacheKey !== props.cacheKey) {
    setSourceRevision({
      text: props.text,
      cacheKey: props.cacheKey,
      version: sourceRevision.version + 1,
    });
  }
  const rows = fileRows(text);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows the document's selection, which only it reports
  useEffect(() => {
    const root = () => wrapper.current?.querySelector("diffs-container")?.shadowRoot;
    const sync = () => {
      const shadowRoot = root();
      if (shadowRoot) selection.sync(shadowRoot, rows);
    };
    // A drag that autoscrolls is usually released outside the preview.
    const release = (event: PointerEvent) => {
      const shadowRoot = root();
      if (shadowRoot) selection.release(event, shadowRoot, rows);
    };
    // The preview's own document: a thread pop-out is another one.
    const doc = wrapper.current?.ownerDocument ?? document;
    const view = doc.defaultView ?? window;
    doc.addEventListener("selectionchange", sync);
    view.addEventListener("pointerup", release, true);
    view.addEventListener("pointercancel", release, true);
    return () => {
      doc.removeEventListener("selectionchange", sync);
      view.removeEventListener("pointerup", release, true);
      view.removeEventListener("pointercancel", release, true);
    };
  }, [selection, rows]);
  const copySelection = (event: ClipboardEvent<HTMLDivElement>) => {
    if (isEditableOrSearchTarget(event.nativeEvent)) return;
    const root =
      (isElementOfAnyWindow(event.target)
        ? event.target.closest("diffs-container")?.shadowRoot
        : undefined) ?? wrapper.current?.querySelector("diffs-container")?.shadowRoot;
    const copied = root ? selection.copy(root, rows) : undefined;
    if (copied === undefined) return;
    event.clipboardData.setData("text/plain", copied);
    event.preventDefault();
  };
  const selectAllSource = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!isScopedSelectAllEvent(event) || isEditableTarget(event.nativeEvent)) return;
    event.preventDefault();
    const root = wrapper.current?.querySelector("diffs-container")?.shadowRoot;
    const pre = root?.querySelector("pre");
    if (!root || !pre || pre.childNodes.length === 0) return;
    root.ownerDocument.getSelection()?.selectAllChildren(pre);
    selection.sync(root, rows);
  };
  const drawSelection = (
    node: HTMLElement,
    instance: FileInstance<unknown, undefined> | FileDiff<unknown, undefined>,
    phase: PostRenderPhase,
  ) => {
    if (phase !== "unmount" && node.shadowRoot) selection.render(node.shadowRoot, rows);
    if (onPostRender && "file" in instance) return onPostRender(node, instance, phase);
  };
  const items: CodeViewItem<unknown>[] = [
    {
      id: "source",
      type: "file",
      version: sourceRevision.version,
      file: {
        name: props.name,
        contents: props.text,
        ...(props.cacheKey ? { cacheKey: props.cacheKey } : {}),
      },
    },
  ];
  const resolveQuoteSelection = (): ResolvedFileSelection | null => {
    if (!scrollContainer) return null;
    const shadowRoot = scrollContainer.querySelector("diffs-container")?.shadowRoot;
    if (!shadowRoot) return null;
    const range = selection.selectedLineRange(shadowRoot, rows);
    if (!range) return null;
    const bounds = scrollContainer.getBoundingClientRect();
    let placement: FileSelectionPlacement | null = null;
    const browserSelection = scrollContainer.ownerDocument.defaultView?.getSelection();
    let composedRange: StaticRange | undefined;
    try {
      composedRange = browserSelection?.getComposedRanges({ shadowRoots: [shadowRoot] })[0];
    } catch {
      composedRange = undefined;
    }
    if (
      composedRange &&
      shadowRoot.contains(composedRange.startContainer) &&
      shadowRoot.contains(composedRange.endContainer)
    ) {
      const domRange = scrollContainer.ownerDocument.createRange();
      try {
        domRange.setStart(composedRange.startContainer, composedRange.startOffset);
        domRange.setEnd(composedRange.endContainer, composedRange.endOffset);
        placement = resolveVisibleSelectionPlacement(bounds, Array.from(domRange.getClientRects()));
      } catch {
        placement = null;
      }
    }
    const resolvedPlacement =
      placement ?? resolveMountedLineSelectionPlacement(shadowRoot, bounds, range);
    return resolvedPlacement ? { range, placement: resolvedPlacement } : null;
  };
  const selectAllBloodSource = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!isScopedSelectAllEvent(event) || isEditableTarget(event.nativeEvent)) return;
    event.preventDefault();
    const table = event.currentTarget.querySelector("table");
    if (!table || table.childNodes.length === 0) return;
    event.currentTarget.ownerDocument.getSelection()?.selectAllChildren(table);
  };
  const resolveBloodQuoteSelection = (): ResolvedFileSelection | null => {
    if (!bloodScrollContainer) return null;
    const browserSelection = bloodScrollContainer.ownerDocument.defaultView?.getSelection();
    if (!browserSelection || browserSelection.isCollapsed || browserSelection.rangeCount === 0) {
      return null;
    }
    const domRange = browserSelection.getRangeAt(0);
    if (
      !bloodScrollContainer.contains(domRange.startContainer) ||
      !bloodScrollContainer.contains(domRange.endContainer)
    ) {
      return null;
    }
    const lineOf = (node: Node): number | null => {
      const el = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
      const row = el?.closest<HTMLElement>("tr[data-line]");
      if (!row) return null;
      const n = Number(row.dataset.line);
      return Number.isFinite(n) && n >= 1 ? n : null;
    };
    const start = lineOf(domRange.startContainer);
    const end = lineOf(domRange.endContainer);
    if (start === null || end === null) return null;
    const bounds = bloodScrollContainer.getBoundingClientRect();
    const placement = resolveVisibleSelectionPlacement(
      bounds,
      Array.from(domRange.getClientRects()),
    );
    return placement
      ? { range: { startLine: Math.min(start, end), endLine: Math.max(start, end) }, placement }
      : null;
  };
  const jumpToSymbolLine = (line: number) => {
    if (bloodScrollContainer) {
      bloodScrollContainer
        .querySelector<HTMLElement>(`tr[data-line="${line}"]`)
        ?.scrollIntoView({ behavior: "smooth", block: "center" });
      return;
    }
    const root =
      wrapper.current?.querySelector("diffs-container")?.shadowRoot ?? scrollContainer;
    root
      ?.querySelector<HTMLElement>(`[data-line="${line}"], [data-column-number="${line}"]`)
      ?.scrollIntoView({ behavior: "smooth", block: "center" });
  };

  const symbolOutlineBar =
    activeSymbols.length > 0 ? (
      <div
        className="flex shrink-0 flex-col border-b border-border/60 bg-muted/20 px-3 py-1.5 text-xs"
        data-testid="workspace-symbols-outline"
      >
        <button
          type="button"
          onClick={() => setSymbolsOpen((open) => !open)}
          className="self-start font-medium text-muted-foreground hover:text-foreground"
        >
          {symbolsOpen ? "▾" : "▸"} Symbols ({activeSymbols.length})
        </button>
        {symbolsOpen ? (
          <nav
            aria-label="Symbol outline"
            className="mt-1.5 max-h-48 space-y-0.5 overflow-auto border-t border-border/40 pt-1.5"
          >
            {activeSymbols.map((sym, idx) => (
              <button
                key={`${sym.name}:${sym.line}:${idx}`}
                type="button"
                onClick={() => jumpToSymbolLine(sym.line)}
                style={
                  sym.depth > 0 ? { paddingLeft: `${sym.depth * 12 + 6}px` } : undefined
                }
                className="flex w-full items-center gap-2 rounded px-1.5 py-0.5 text-left hover:bg-muted"
              >
                <span className="shrink-0 rounded bg-muted px-1 py-0.5 font-mono text-[10px] text-muted-foreground">
                  {sym.kind}
                </span>
                <span className="min-w-0 flex-1 truncate font-mono text-foreground">
                  {sym.container ? `${sym.container}.${sym.name}` : sym.name}
                </span>
                <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                  :{sym.line}
                </span>
              </button>
            ))}
          </nav>
        ) : null}
      </div>
    ) : null;

  if (activeBloodTokens !== null) {
    return (
      <div className="contents">
        {symbolOutlineBar}
        <BloodSyntaxCodeView
          name={props.name}
          text={text}
          tokens={activeBloodTokens}
          wordWrap={wordWrap}
          resolvedTheme={resolvedTheme}
          containerRef={setBloodScrollContainer}
          onKeyDown={selectAllBloodSource}
          onPostRender={onPostRender}
        />
        {onQuoteSelection ? (
          <FileSelectionToolbar
            container={bloodScrollContainer}
            resetKey={`${props.name}:${resolvedTheme}:${sourceRevision.version}`}
            resolveSelection={resolveBloodQuoteSelection}
            onQuote={(range) => {
              onQuoteSelection({ ...range, contents: text });
              bloodScrollContainer?.ownerDocument.defaultView?.getSelection()?.removeAllRanges();
            }}
          />
        ) : null}
      </div>
    );
  }
  return (
    <div
      ref={wrapper}
      className="contents"
      aria-keyshortcuts="Space Shift+Space"
      onCopy={copySelection}
      onKeyDown={selectAllSource}
      onPointerDown={(event) => {
        if (isElementOfAnyWindow(event.target) && event.target.closest("[data-search-panel]")) {
          return;
        }
        const root = event.currentTarget.querySelector("diffs-container")?.shadowRoot;
        selection.press(event.nativeEvent, root ?? undefined, rows);
      }}
      // Scrolling unmounts rows, and a selection made in the same task has not been reported yet.
      onScrollCapture={(event) => {
        const root = event.currentTarget.querySelector("diffs-container")?.shadowRoot;
        if (root) selection.sync(root, rows);
      }}
    >
      {symbolOutlineBar}
      <div
        // Not keyed on the text: a file that grows or finishes downloading keeps its scroll position.
        key={`${props.name}:${resolvedTheme}`}
        className="contents"
      >
        <StyledDiffCodeView<unknown>
          // Mounts after the diff worker pool is ready, which can be after this component commits.
          containerRef={setScrollContainer}
          className="file-preview-virtualizer min-h-0 flex-1 overflow-auto"
          items={items}
          unsafeCSSExtra={READ_ONLY_SOURCE_UNSAFE_CSS}
          options={{
            disableFileHeader: true,
            overflow: wordWrap ? "wrap" : "scroll",
            theme: diffThemeName,
            preferredHighlighter: PREFERRED_HIGHLIGHTER,
            ...(props.tokenizeMaxLength === undefined
              ? {}
              : { tokenizeMaxLength: props.tokenizeMaxLength }),
            themeType: resolvedTheme,
            onPostRender: drawSelection,
          }}
        />
      </div>
      {onQuoteSelection ? (
        <FileSelectionToolbar
          container={scrollContainer}
          resetKey={`${props.name}:${resolvedTheme}:${sourceRevision.version}`}
          resolveSelection={resolveQuoteSelection}
          onQuote={(range) => {
            onQuoteSelection({ ...range, contents: text });
            selection.clear();
            scrollContainer?.ownerDocument.defaultView?.getSelection()?.removeAllRanges();
          }}
        />
      ) : null}
    </div>
  );
}
