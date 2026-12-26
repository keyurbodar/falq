import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg, T, useGT, useMessages, plural, part } from "gt-react";
import {
  useCallback,
  useEffectEvent,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type RefObject,
} from "react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { toastManager } from "~/components/ui/toast";
import { fetchFalqWorkspaceFileLines, resolveFalqEnvironmentTarget } from "~/state/falqClient";

import { useFormattingLocale } from "~/i18n/I18nProvider";
import { Spinner } from "~/components/ui/spinner";
import { parseDelimitedPreview } from "@t3tools/shared/delimitedPreview";
import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import { useClientSettings } from "~/hooks/useSettings";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { FileSurfaceFailure, FileSurfaceLoading, FileSurfaceNotice } from "./fileSurfaceChrome";
import {
  LARGE_TEXT_MAX_BYTES,
  LARGE_TEXT_MAX_COLUMNS,
  PREVIEW_PAGE_ROWS,
  type TextPreviewResult,
} from "./largeTextProtocol";
import { previewFailureText } from "./previewFailureMessages";
import VirtualTablePreview from "./VirtualTablePreview";

const FIRST_SCREEN_BYTES = 16 * 1024;
const PREFIX_WAIT_MS = 1_000;

function firstScreen(text: string, delimiter: "," | "\t" | null, complete: boolean) {
  if (!text || text.includes("\0")) return [];
  const rows = delimiter
    ? parseDelimitedPreview(text, delimiter, {
        maxRows: PREVIEW_PAGE_ROWS * 2 + 1,
        maxColumns: LARGE_TEXT_MAX_COLUMNS + 1,
        maxCellLength: FIRST_SCREEN_BYTES,
        inputComplete: complete,
      }).rows
    : text
        .replace(/\r?\n$|\r$/, "")
        .split(/\r\n|\n|\r/)
        .slice(0, PREVIEW_PAGE_ROWS * 2 + 1)
        .map((line) => [line]);
  // A byte range can end inside a quoted record or a UTF-8 character.
  if (!complete) rows.pop();
  return rows.slice(0, PREVIEW_PAGE_ROWS * 2);
}

type Meta = Extract<TextPreviewResult, { type: "meta" }>;

function firstScreenState(text: string, delimiter: "," | "\t" | null, complete: boolean) {
  const rows = firstScreen(text, delimiter, complete);
  if (!rows.length) return null;
  const widest = rows.reduce((max, row) => Math.max(max, row.length), 1);
  return {
    pages: new Map(
      [0, PREVIEW_PAGE_ROWS]
        .filter((start) => start < rows.length)
        .map((start) => [start / PREVIEW_PAGE_ROWS, rows.slice(start, start + PREVIEW_PAGE_ROWS)]),
    ),
    meta: {
      type: "meta",
      count: rows.length,
      columns: Math.min(LARGE_TEXT_MAX_COLUMNS, widest),
      columnsTruncated: widest > LARGE_TEXT_MAX_COLUMNS,
      complete: false,
    } satisfies Meta as Meta,
  };
}

// Reopening a recent file paints its first screen at once while the worker indexes it again.
const recentFirstScreens = new Map<string, { text: string; complete: boolean }>();

function rememberFirstScreen(src: string, text: string, complete: boolean) {
  recentFirstScreens.delete(src);
  recentFirstScreens.set(src, { text, complete });
  if (recentFirstScreens.size > 32)
    recentFirstScreens.delete(recentFirstScreens.keys().next().value!);
}

export default function LargeTextViewer(props: {
  readonly environmentId?: EnvironmentId | null;
  readonly projectId?: string | null | undefined;
  readonly relativePath?: string | undefined;
  readonly cwd?: string | null | undefined;
  readonly name: string;
  readonly src?: string;
  readonly text?: string;
  readonly truncated?: boolean;
  readonly sizeBytes?: number;
  readonly isLocalFile?: boolean;
  readonly onRetry?: () => void;
  readonly onLoad?: () => void;
  readonly onDownloadError?: () => void;
  readonly copyContents?: RefObject<(() => Promise<string>) | null>;
  readonly delimiter: "," | "\t" | null;
  readonly revealLine?: number | null;
  readonly revealRequestId?: number;
  /** A preview's own wrap toggle; omitted follows the word wrap setting. */
  readonly wordWrap?: boolean;
}) {
  const gt = useGT();
  const view = useOwnerWindow();
  const locale = useFormattingLocale();
  const countFormat = new Intl.NumberFormat(locale);
  const messages = useMessages();
  const readMessages = useEffectEvent(() => messages);
  const handleLoad = useEffectEvent(() => props.onLoad?.());
  const handleDownloadError = useEffectEvent(() => props.onDownloadError?.());
  const [serverLinesState, setServerLinesState] = useState<{
    readonly totalLines: number;
    readonly sizeBytes: number;
    readonly pages: ReadonlyMap<number, ReadonlyArray<ReadonlyArray<string>>>;
    readonly queryMatches: ReadonlyArray<number>;
  } | null>(null);
  const [serverQueryInput, setServerQueryInput] = useState("");
  const [serverQueryActive, setServerQueryActive] = useState("");
  const [serverMatchIndex, setServerMatchIndex] = useState(0);
  const [serverReveal, setServerReveal] = useState<{
    readonly line: number;
    readonly requestId: number;
  } | null>(null);
  const [serverLinesFailed, setServerLinesFailed] = useState(false);
  const serverLinesInflightRef = useRef(new Set<number>());
  const canUseServerLines =
    props.delimiter === null &&
    !serverLinesFailed &&
    typeof props.projectId === "string" &&
    props.projectId !== "" &&
    typeof props.relativePath === "string" &&
    props.relativePath !== "";

  const fetchServerLinePage = useCallback(
    async (
      page: number,
      projectId: string,
      relativePath: string,
      cwd: string | undefined,
      signal?: AbortSignal,
      query?: string,
    ) => {
      const hasQuery = query !== undefined && query !== "";
      if (!hasQuery && serverLinesInflightRef.current.has(page)) return;
      if (!hasQuery) serverLinesInflightRef.current.add(page);
      try {
        const target = await resolveFalqEnvironmentTarget(props.environmentId);
        if (signal?.aborted) return;
        if (target === null) {
          setServerLinesFailed(true);
          return;
        }
        const reply = await fetchFalqWorkspaceFileLines({
          httpBaseUrl: target.httpBaseUrl,
          token: target.token,
          projectId,
          path: relativePath,
          startLine: page * PREVIEW_PAGE_ROWS + 1,
          lineCount: PREVIEW_PAGE_ROWS,
          cwd,
          ...(hasQuery ? { query } : {}),
        });
        if (signal?.aborted) return;
        if (!reply.ok) {
          if (page === 0 && !hasQuery) setServerLinesFailed(true);
          return;
        }
        const nextQueryMatches =
          reply.query_matches !== undefined
            ? reply.query_matches
            : reply.matches !== undefined
              ? reply.matches.map((m) => m.line)
              : undefined;
        setServerLinesState((prev) => {
          const pages = new Map(prev?.pages ?? []);
          pages.set(
            page,
            reply.lines.map((line) => [line]),
          );
          if (pages.size > 16) {
            const oldest = [...pages.keys()].find((k) => k !== 0 && k !== page);
            if (oldest !== undefined) pages.delete(oldest);
          }
          const knownEnd = reply.start_line - 1 + reply.lines.length;
          const totalLines = Math.max(
            prev?.totalLines ?? 0,
            reply.total_lines,
            reply.has_more ? knownEnd + PREVIEW_PAGE_ROWS : knownEnd,
          );
          return {
            totalLines,
            sizeBytes: reply.size_bytes > 0 ? reply.size_bytes : (prev?.sizeBytes ?? props.sizeBytes ?? 0),
            pages,
            queryMatches: hasQuery
              ? (nextQueryMatches ?? [])
              : (prev?.queryMatches ?? []),
          };
        });
        if (hasQuery && nextQueryMatches && nextQueryMatches.length > 0) {
          const firstMatchLine = nextQueryMatches[0]!;
          setServerMatchIndex(0);
          setServerReveal((prev) => ({
            line: firstMatchLine,
            requestId: (prev?.requestId ?? 0) + 1,
          }));
        }
        if (page === 0) handleLoad();
      } catch {
        if (!signal?.aborted && page === 0 && !hasQuery) setServerLinesFailed(true);
      } finally {
        if (!hasQuery) serverLinesInflightRef.current.delete(page);
      }
    },
    [props.environmentId, props.sizeBytes],
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Stream initial line window from Blood `/workspace/file-lines` when available, falling back to local worker on 404.
  useEffect(() => {
    if (!canUseServerLines || !props.projectId || !props.relativePath) return;
    const controller = new AbortController();
    const cwd = typeof props.cwd === "string" && props.cwd !== "" ? props.cwd : undefined;
    void fetchServerLinePage(0, props.projectId, props.relativePath, cwd, controller.signal);
    return () => {
      controller.abort();
      serverLinesInflightRef.current.clear();
    };
  }, [canUseServerLines, props.projectId, props.relativePath, props.cwd, fetchServerLinePage]);

  const [initial] = useState(() => {
    const cached = props.src === undefined ? undefined : recentFirstScreens.get(props.src);
    return cached ? firstScreenState(cached.text, props.delimiter, cached.complete) : null;
  });
  const [meta, setMeta] = useState<Meta | null>(initial?.meta ?? null);
  const [pages, setPages] = useState(initial?.pages ?? new Map<number, string[][]>());
  const [error, setError] = useState<Extract<TextPreviewResult, { type: "error" }> | null>(null);
  const [loadAnyway, setLoadAnyway] = useState(false);
  const allowLargeFile = props.isLocalFile === true || loadAnyway;
  const worker = useRef<Worker | null>(null);
  const workerReady = useRef(false);
  const clipboardSession = useRef<{ writing: boolean; staged?: string }>({ writing: false });
  const copyPending = useRef<{
    waitingForIndex: boolean;
    resolve: (text: string) => void;
    reject: (cause: Error) => void;
  } | null>(null);
  const pending = useRef(new Set<number>());
  const defaultWordWrap = useClientSettings((settings) => settings.wordWrap);
  const wordWrap = props.wordWrap ?? defaultWordWrap;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Own the prefix fetch and indexing worker, cancelling requests and pending copies when the source changes or unmounts.
  useEffect(() => {
    if (canUseServerLines) return;
    // oxlint-disable-next-line react/set-state-in-effect -- A replacement source must discard the previous worker's error and pages.
    setError(null);
    setMeta(null);
    setPages(new Map());
    const controller = new AbortController();
    let indexed = false;
    let prefetched = false;
    const paintFirstScreen = (text: string, complete: boolean) => {
      if (indexed || controller.signal.aborted) return;
      const screen = firstScreenState(text, props.delimiter, complete);
      if (!screen) return;
      prefetched = true;
      setPages(screen.pages);
      setMeta(screen.meta);
    };
    let workerStarted = false;
    let prefixTimer: ReturnType<typeof setTimeout> | undefined;
    const startWorker = () => {
      clearTimeout(prefixTimer);
      if (workerStarted || controller.signal.aborted) return;
      workerStarted = true;
      const engine = new Worker(new URL("./largeText.worker.ts", import.meta.url), {
        type: "module",
      });
      worker.current = engine;
      engine.addEventListener("message", (event: MessageEvent<TextPreviewResult>) => {
        if (controller.signal.aborted) return;
        const result = event.data;
        if (result.type === "copy") {
          copyPending.current?.resolve(result.text);
          copyPending.current = null;
        } else if (result.type === "error") {
          copyPending.current?.reject(new Error(previewFailureText(result, readMessages())));
          copyPending.current = null;
          if (result.operation !== "copy") setError(result);
          if (
            result.operation === "open" &&
            (result.code === undefined ||
              result.code === "document-unavailable" ||
              result.code === "text-download-incomplete")
          )
            handleDownloadError();
        } else if (result.type === "meta") {
          indexed = true;
          if (result.complete && !workerReady.current) {
            workerReady.current = true;
            handleLoad();
            if (copyPending.current?.waitingForIndex) engine.postMessage({ type: "copy" }, []);
          }
          if (prefetched) {
            // Keeps the painted first screen until the worker's own pages replace it.
            prefetched = false;
            pending.current.clear();
            const stale: number[] = [];
            for (const index of [0, 1]) {
              if (index * PREVIEW_PAGE_ROWS >= result.count) stale.push(index);
              else {
                pending.current.add(index);
                engine.postMessage({ type: "page", index }, []);
              }
            }
            if (stale.length) {
              setPages((old) => {
                if (!stale.some((index) => old.has(index))) return old;
                const next = new Map(old);
                for (const index of stale) next.delete(index);
                return next;
              });
            }
          }
          setMeta(result);
        } else if (result.type === "page") {
          pending.current.delete(result.index);
          setPages((old) => {
            const previous = old.get(result.index);
            if (
              previous?.length === result.rows.length &&
              previous.every(
                (row, index) =>
                  row.length === result.rows[index]!.length &&
                  row.every((cell, column) => cell === result.rows[index]![column]),
              )
            )
              return old;
            const next = new Map(old);
            next.delete(result.index);
            next.set(result.index, result.rows);
            if (next.size > 12) next.delete([...next.keys()].find((key) => key !== 0)!);
            return next;
          });
        }
      });
      engine.addEventListener("error", () => {
        if (controller.signal.aborted) return;
        copyPending.current?.reject(new Error(readMessages()(msg("The text viewer stopped."))));
        copyPending.current = null;
        setError({
          type: "error",
          operation: "open",
          message: readMessages()(
            msg("Could not load the text viewer. Close the file and try again."),
          ),
        });
      });
      engine.postMessage(
        {
          type: "open",
          src: props.src,
          text: props.text,
          truncated: props.truncated,
          sizeBytes: props.sizeBytes,
          allowLargeFile,
          delimiter: props.delimiter,
        },
        [],
      );
    };
    const scheduleWorker = () => {
      if (prefetched) requestAnimationFrame(() => requestAnimationFrame(startWorker));
      else startWorker();
    };
    // Only this bounded prefix is parsed on the main thread. Indexing the full
    // file and fetching later pages remain in the worker.
    const cached = props.src === undefined ? undefined : recentFirstScreens.get(props.src);
    if (
      props.sizeBytes === 0 ||
      (!allowLargeFile && (props.sizeBytes ?? 0) > LARGE_TEXT_MAX_BYTES)
    ) {
      startWorker();
    } else if (cached) {
      paintFirstScreen(cached.text, cached.complete);
      scheduleWorker();
    } else if (props.text !== undefined) {
      paintFirstScreen(
        props.text.slice(0, FIRST_SCREEN_BYTES),
        !props.truncated && props.text.length <= FIRST_SCREEN_BYTES,
      );
      scheduleWorker();
    } else if (props.src) {
      const src = props.src;
      // A stalled prefix must neither hold back the worker nor keep its connection busy.
      const prefix = new AbortController();
      controller.signal.addEventListener("abort", () => prefix.abort(), { once: true });
      prefixTimer = setTimeout(() => {
        prefix.abort();
        startWorker();
      }, PREFIX_WAIT_MS);
      void fetch(src, {
        headers: { Range: `bytes=0-${FIRST_SCREEN_BYTES - 1}` },
        cache: "no-store",
        signal: prefix.signal,
      })
        .then(async (response) => {
          if (
            !response.ok ||
            Number(response.headers.get("content-length")) > FIRST_SCREEN_BYTES ||
            response.status !== 206
          ) {
            await response.body?.cancel();
            return;
          }
          const total = Number(response.headers.get("content-range")?.split("/")[1]);
          const text = await response.text();
          rememberFirstScreen(src, text, total <= FIRST_SCREEN_BYTES);
          paintFirstScreen(text, total <= FIRST_SCREEN_BYTES);
        })
        .catch(() => {
          // The worker reports authorization, network and format failures.
        })
        .finally(scheduleWorker);
    } else startWorker();
    return () => {
      controller.abort();
      clearTimeout(prefixTimer);
      copyPending.current?.reject(new Error(readMessages()(msg("Preview closed."))));
      copyPending.current = null;
      worker.current?.terminate();
      worker.current = null;
      workerReady.current = false;
      clipboardSession.current = { writing: false };
      pending.current.clear();
    };
  }, [canUseServerLines, props.src, props.text, props.truncated, props.delimiter, props.sizeBytes, allowLargeFile]);
  const readContents = (waitForIndex: boolean) =>
    new Promise<string>((resolve, reject) => {
      if (!worker.current && !waitForIndex) {
        reject(new Error(messages(msg("The file is unavailable."))));
        return;
      }
      if (copyPending.current) {
        reject(new Error(messages(msg("Another copy is in progress."))));
        return;
      }
      const waitingForIndex = waitForIndex && !workerReady.current;
      copyPending.current = { resolve, reject, waitingForIndex };
      if (!waitingForIndex) worker.current?.postMessage({ type: "copy" }, []);
    });
  useImperativeHandle(props.copyContents, () => () => readContents(false), [readContents]);
  const copyAll = async (clipboard: DataTransfer) => {
    const session = clipboardSession.current;
    const available = props.text ?? session.staged;
    if (available !== undefined) {
      clipboard.setData("text/plain", available);
      delete session.staged;
      return;
    }
    if (session.writing || copyPending.current) {
      toastManager.add({ type: "info", title: messages(msg("Another copy is in progress.")) });
      return;
    }

    session.writing = true;
    try {
      const text = readContents(true);
      if (view.navigator.clipboard?.write && typeof ClipboardItem !== "undefined") {
        // Start the write within the copy gesture while the worker reads the full file.
        const data = text.then((value) => new Blob([value], { type: "text/plain" }));
        void data.catch(() => undefined);
        try {
          await view.navigator.clipboard.write([new ClipboardItem({ "text/plain": data })]);
          session.writing = false;
          return;
        } catch {
          // A fresh native copy gesture can write the text if this async write is rejected.
        }
      }
      const staged = await text;
      if (clipboardSession.current === session) {
        session.staged = staged;
        toastManager.add({ type: "info", title: gt`File ready to copy. Press Copy again.` });
      }
    } catch (cause) {
      if (clipboardSession.current === session) {
        toastManager.add({
          type: "error",
          title: gt`Could not copy file`,
          description: thrownErrorMessage(cause, messages) ?? gt`Try again.`,
        });
      }
    }
    session.writing = false;
  };
  if (serverLinesState !== null && props.projectId && props.relativePath) {
    const projectId = props.projectId;
    const relativePath = props.relativePath;
    const cwd = typeof props.cwd === "string" && props.cwd !== "" ? props.cwd : undefined;
    const matches = serverLinesState.queryMatches;
    const jumpToMatch = (nextIndex: number) => {
      if (matches.length === 0) return;
      const wrapped = ((nextIndex % matches.length) + matches.length) % matches.length;
      const targetLine = matches[wrapped]!;
      setServerMatchIndex(wrapped);
      setServerReveal((prev) => ({ line: targetLine, requestId: (prev?.requestId ?? 0) + 1 }));
      const targetPage = Math.floor(Math.max(0, targetLine - 1) / PREVIEW_PAGE_ROWS);
      if (!serverLinesState.pages.has(targetPage)) {
        void fetchServerLinePage(targetPage, projectId, relativePath, cwd);
      }
    };
    const effectiveRevealLine = serverReveal?.line ?? props.revealLine ?? null;
    const effectiveRevealRequestId =
      (props.revealRequestId ?? 0) + (serverReveal?.requestId ?? 0);
    return (
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div
          className="flex min-h-10 shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-border/60 px-3 py-2 text-xs text-muted-foreground tabular-nums"
          role="status"
        >
          <span>
            {gt`${plural(
              { count: serverLinesState.totalLines },
              {
                one: part`${{ formatted: countFormat.format(serverLinesState.totalLines) }} line`,
                other: part`${{ formatted: countFormat.format(serverLinesState.totalLines) }} lines`,
              },
            )}`}
            {serverLinesState.sizeBytes > 0
              ? ` · ${formatAttachmentSize(serverLinesState.sizeBytes, messages, locale)}`
              : null}
          </span>
          <form
            className="ml-auto flex items-center gap-1"
            onSubmit={(event) => {
              event.preventDefault();
              const q = serverQueryInput.trim();
              setServerQueryActive(q);
              if (q === "") {
                setServerLinesState((prev) => (prev ? { ...prev, queryMatches: [] } : prev));
                return;
              }
              void fetchServerLinePage(0, projectId, relativePath, cwd, undefined, q);
            }}
          >
            <input
              type="search"
              value={serverQueryInput}
              onChange={(event) => setServerQueryInput(event.target.value)}
              placeholder="Find in file..."
              aria-label="Find in file"
              data-testid="large-text-server-search"
              className="h-6 w-40 rounded border border-border/60 bg-background px-2 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring"
            />
            {serverQueryActive !== "" ? (
              matches.length > 0 ? (
                <div className="flex items-center gap-1" data-testid="large-text-server-matches">
                  <span>
                    {serverMatchIndex + 1}/{matches.length} (L{matches[serverMatchIndex]})
                  </span>
                  <button
                    type="button"
                    onClick={() => jumpToMatch(serverMatchIndex - 1)}
                    className="rounded border border-border/60 px-1.5 py-0.5 hover:bg-muted"
                  >
                    Prev
                  </button>
                  <button
                    type="button"
                    onClick={() => jumpToMatch(serverMatchIndex + 1)}
                    className="rounded border border-border/60 px-1.5 py-0.5 hover:bg-muted"
                  >
                    Next
                  </button>
                </div>
              ) : (
                <span data-testid="large-text-server-matches">0 matches</span>
              )
            ) : null}
          </form>
        </div>
        {serverLinesState.totalLines > 0 ? (
          <VirtualTablePreview
            name={props.name}
            count={serverLinesState.totalLines}
            columns={1}
            source
            wrap={wordWrap}
            revealLine={effectiveRevealLine}
            revealRequestId={effectiveRevealRequestId}
            getRows={(page) => serverLinesState.pages.get(page)}
            loadPage={(page) => {
              if (!serverLinesState.pages.has(page)) {
                void fetchServerLinePage(page, projectId, relativePath, cwd);
              }
            }}
          />
        ) : (
          <div className="flex flex-1 items-center justify-center p-6 text-xs text-muted-foreground">
            <T>This file is empty.</T>
          </div>
        )}
      </div>
    );
  }
  if (error)
    return (
      <FileSurfaceFailure
        message={previewFailureText(error, messages)}
        onRetry={error.code === "document-too-large" ? undefined : props.onRetry}
        downloadSize={{ src: props.src, sizeBytes: error.sizeBytes }}
        onLoadAnyway={
          error.code === "document-too-large" && !allowLargeFile
            ? () => setLoadAnyway(true)
            : undefined
        }
      />
    );
  if (!meta || (meta.count > 0 && !pages.has(0))) return <FileSurfaceLoading />;
  const header = props.delimiter ? pages.get(0)?.[0] : undefined;
  const rowCount = Math.max(0, meta.count - 1);
  const columnCount = meta.count ? meta.columns : 0;
  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div
        className="flex min-h-10 shrink-0 flex-wrap items-center gap-x-1 border-b border-border/60 px-3 py-2 text-xs text-muted-foreground tabular-nums"
        role="status"
      >
        {/* Counts appear once indexing ends; the prefix count alone would understate the file. */}
        {!meta.complete
          ? null
          : props.delimiter
            ? `${gt`${plural(
                { count: rowCount },
                {
                  one: part`${{ formatted: countFormat.format(rowCount) }} row`,
                  other: part`${{ formatted: countFormat.format(rowCount) }} rows`,
                },
              )}`} · ${gt`${plural(
                { count: columnCount },
                {
                  one: part`${{ formatted: countFormat.format(columnCount) }} column`,
                  other: part`${{ formatted: countFormat.format(columnCount) }} columns`,
                },
              )}`}`
            : gt`${plural(
                { count: meta.count },
                {
                  one: part`${{ formatted: countFormat.format(meta.count) }} line`,
                  other: part`${{ formatted: countFormat.format(meta.count) }} lines`,
                },
              )}`}
        {meta.complete && meta.sizeBytes !== undefined
          ? ` · ${meta.sizeBytes === 0 ? gt`0 bytes` : formatAttachmentSize(meta.sizeBytes, messages, locale)}`
          : null}
      </div>
      {!meta.complete ? (
        <div className="pointer-events-none absolute right-4 bottom-3 z-20">
          <Spinner size="md" tone="muted" />
        </div>
      ) : null}
      {meta.columnsTruncated ? (
        <FileSurfaceNotice>
          <T>Showing the first 1,024 columns. Source and Save retain every column.</T>
        </FileSurfaceNotice>
      ) : null}
      {meta.count > 0 ? (
        <VirtualTablePreview
          name={props.name}
          count={meta.count}
          indexing={!meta.complete}
          onCopyAll={copyAll}
          columns={meta.columns}
          header={header}
          source={!props.delimiter}
          wrap={wordWrap}
          revealLine={meta.complete ? (props.revealLine ?? null) : null}
          revealRequestId={props.revealRequestId ?? 0}
          getRows={(page) => pages.get(page)}
          loadPage={(page) => {
            if (pending.current.has(page)) return;
            pending.current.add(page);
            worker.current?.postMessage({ type: "page", index: page });
          }}
        />
      ) : (
        <div className="flex flex-1 items-center justify-center p-6 text-xs text-muted-foreground">
          <T>This file is empty.</T>
        </div>
      )}
    </div>
  );
}
