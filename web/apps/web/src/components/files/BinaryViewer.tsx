import type { FalqWorkspacePreviewBinaryInfo } from "@falq/client-runtime/falq";
import { FilePasswordPrompt } from "./FilePasswordPrompt";
import type { EnvironmentId } from "@falq/contracts/baseSchemas";
import { decodeFilePreviewText, filePreviewKind } from "@falq/shared/filePreview";
import { formatAttachmentSize } from "@falq/client-runtime/state/attachments";
import {
  fetchFalqWorkspaceArchiveEntryPreview,
  fetchFalqWorkspaceArchivePreview,
  fetchFalqWorkspacePreviewBinaryInfo,
  resolveFalqEnvironmentTarget,
} from "~/state/falqClient";
import { base64Bytes } from "../../lib/base64";
import { ChevronLeftIcon, FileIcon, FolderIcon } from "lucide-react";
import { useStableCallback } from "~/hooks/useStableCallback";
import { msg, T, useGT, useMessages, plural, part } from "gt-react";
import { lazy, Suspense, useEffect, useEffectEvent, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { textDirection } from "~/textDirection";

import {
  FileSurfaceAction,
  FileSurfaceFailure,
  FileSurfaceLoading,
  FileSurfaceNotice,
  selectRenderedContentOnSelectAll,
} from "./fileSurfaceChrome";
import {
  BINARY_PREVIEW_MAX_BYTES,
  createArchiveModifiedDateFormatter,
  listArchiveFolderRows,
  type BinaryWorkerRequest,
  type BinaryWorkerResult,
} from "./binaryPreviewProtocol";
import { archiveImageUrl } from "./archiveImageUrl";
import { PreviewImage } from "./PreviewImage";
import { readBoundedDocument } from "./readBoundedDocument";
import { previewDownloadFailure, type PreviewFailure } from "./previewFailure";
import { previewErrorText, previewFailureText } from "./previewFailureMessages";

const SourcePreview = lazy(() => import("./ReadOnlySourcePreview"));
type Archive = Extract<BinaryWorkerResult, { type: "archive" }>;

/** Extracts `{ projectId, path, cwd? }` from a Falq `/api/v1/workspace/raw` URL, if applicable. */
export function parseFalqWorkspaceRawSrc(
  src: string,
): { readonly projectId: string; readonly path: string; readonly cwd?: string } | null {
  try {
    const base = typeof window !== "undefined" ? window.location.origin : "http://localhost";
    const url = new URL(src, base);
    if (!url.pathname.endsWith("/api/v1/workspace/raw")) return null;
    const projectId = url.searchParams.get("project_id") ?? "";
    const path = url.searchParams.get("path") ?? "";
    const cwd = url.searchParams.get("cwd") ?? "";
    if (projectId === "" || path === "") return null;
    return cwd !== "" ? { projectId, path, cwd } : { projectId, path };
  } catch {
    return null;
  }
}

const entriesLabel = (count: number, gt: ReturnType<typeof useGT>, format: Intl.NumberFormat) =>
  gt`${plural(
    { count },
    {
      one: part`${{ formatted: format.format(count) }} entry`,
      other: part`${{ formatted: format.format(count) }} entries`,
    },
  )}`;

function ArchiveFile(props: { readonly path: string; readonly bytes: Uint8Array<ArrayBuffer> }) {
  const gt = useGT();
  const [url, setUrl] = useState<string | null>(null);
  const kind = filePreviewKind({ name: props.path });
  const text = (() => {
    if (!["text", "markdown", "html", "mermaid", "ipynb", "rtf", "unsupported"].includes(kind))
      return null;
    try {
      return decodeFilePreviewText(props.bytes);
    } catch {
      return null;
    }
  })();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Create an object URL for the extracted image and revoke it when the entry changes or unmounts.
  useEffect(() => {
    if (kind !== "image") return;
    const image = archiveImageUrl(props.path, props.bytes);
    // oxlint-disable-next-line react/set-state-in-effect -- Publish a Blob URL only after registering its cleanup.
    setUrl(image.url);
    return image.revoke;
  }, [props.bytes, props.path, kind]);
  if (kind === "image")
    return url ? <PreviewImage key={url} src={url} name={props.path} /> : <FileSurfaceLoading />;
  if (!text)
    return (
      <FileSurfaceFailure
        message={gt`Only UTF-8 text and images can be opened inside an archive.`}
      />
    );
  return (
    <>
      {text.truncated ? (
        <FileSurfaceNotice>
          <T>Preview limited to the first 1 MB.</T>
        </FileSurfaceNotice>
      ) : null}
      <Suspense fallback={<FileSurfaceLoading />}>
        <SourcePreview name={props.path} text={text.text} />
      </Suspense>
    </>
  );
}

const INSPECTABLE_BINARY_RE = /\.(?:so(?:\.\d+)*|dylib|dll|exe|o|a|obj|lib|elf|node|wasm)$/i;

/** Returns true for executable / object / library binaries inspected by Blood's `/preview/binary-info`. */
export function isInspectableBinaryPath(name: string): boolean {
  return INSPECTABLE_BINARY_RE.test(name);
}

export function BinaryInfoView(props: {
  readonly info: FalqWorkspacePreviewBinaryInfo;
  readonly name: string;
}) {
  const messages = useMessages();
  const locale = useFormattingLocale();
  const { info } = props;
  const libraries = info.libraries.length > 0 ? info.libraries : info.imports;
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-testid="blood-binary-info">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border/60 px-4 py-2 text-xs">
        <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase text-foreground">
          {info.format || "Binary"}
        </span>
        {info.arch ? (
          <span className="font-mono text-foreground">
            {info.arch}
            {info.bits > 0 ? ` (${info.bits}-bit)` : ""}
          </span>
        ) : null}
        {info.endian ? (
          <span className="text-muted-foreground">{info.endian}-endian</span>
        ) : null}
        {info.file_type ? (
          <span className="text-muted-foreground">· {info.file_type}</span>
        ) : null}
        {info.entry_point ? (
          <span className="font-mono text-muted-foreground">entry {info.entry_point}</span>
        ) : null}
        {info.size_bytes > 0 ? (
          <span className="ml-auto text-muted-foreground">
            {formatAttachmentSize(info.size_bytes, messages, locale)}
          </span>
        ) : null}
      </div>
      <div className="min-h-0 flex-1 space-y-5 overflow-auto p-4">
        {info.sections.length > 0 ? (
          <section>
            <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              Sections ({info.sections.length})
            </h3>
            <div className="overflow-x-auto rounded-md border border-border/60">
              <table className="w-full border-collapse text-left text-xs">
                <thead className="bg-muted/70">
                  <tr>
                    <th className="border-b border-border/60 px-2.5 py-1.5 font-medium">Section</th>
                    <th className="border-b border-border/60 px-2.5 py-1.5 font-medium">Size</th>
                    <th className="border-b border-border/60 px-2.5 py-1.5 font-medium">Offset</th>
                    <th className="border-b border-border/60 px-2.5 py-1.5 font-medium">Address</th>
                    <th className="border-b border-border/60 px-2.5 py-1.5 font-medium">Flags</th>
                  </tr>
                </thead>
                <tbody>
                  {info.sections.map((section, idx) => (
                    <tr
                      key={`${section.name}:${idx}`}
                      className="border-b border-border/40 last:border-b-0"
                    >
                      <td className="px-2.5 py-1.5 font-mono font-medium text-foreground">
                        {section.name}
                      </td>
                      <td className="px-2.5 py-1.5 font-mono text-muted-foreground">
                        {formatAttachmentSize(section.size, messages, locale)}
                      </td>
                      <td className="px-2.5 py-1.5 font-mono text-muted-foreground">
                        0x{section.offset.toString(16)}
                      </td>
                      <td className="px-2.5 py-1.5 font-mono text-muted-foreground">
                        {section.address || "—"}
                      </td>
                      <td className="px-2.5 py-1.5 font-mono text-muted-foreground">
                        {section.flags || "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        ) : null}
        {libraries.length > 0 ? (
          <section>
            <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              Dynamic Libraries &amp; Imports ({libraries.length})
            </h3>
            <ul className="space-y-1 rounded-md border border-border/60 p-2.5 font-mono text-xs text-foreground/90">
              {libraries.map((lib, idx) => (
                <li key={`${lib}:${idx}`} className="truncate">
                  {lib}
                </li>
              ))}
            </ul>
          </section>
        ) : null}
        {info.exports.length > 0 ? (
          <section>
            <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              Exports ({info.exports.length})
            </h3>
            <ul className="max-h-60 space-y-1 overflow-auto rounded-md border border-border/60 p-2.5 font-mono text-xs text-foreground/90">
              {info.exports.map((sym, idx) => (
                <li key={`${sym}:${idx}`} className="truncate">
                  {sym}
                </li>
              ))}
            </ul>
          </section>
        ) : null}
      </div>
    </div>
  );
}

export default function BinaryViewer(props: {
  readonly environmentId?: EnvironmentId | null;
  readonly src: string;
  readonly name: string;
  readonly kind: "archive" | "binary";
  readonly onRetry?: () => void;
  readonly onLoad?: () => void;
  readonly onUnsupported?: () => void;
  readonly allowLargeFile?: boolean;
  readonly onLoadAnyway?: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const resolve = useStableCallback(messages);
  const handleLoad = useEffectEvent(() => props.onLoad?.());
  const locale = useFormattingLocale();
  const [sizeBytes, setSizeBytes] = useState<number | null>(null);
  const [binaryInfo, setBinaryInfo] = useState<FalqWorkspacePreviewBinaryInfo | null>(null);
  const [archive, setArchive] = useState<Archive | null>(null);
  const [entry, setEntry] = useState<Extract<BinaryWorkerResult, { type: "entry" }> | null>(null);
  const [folder, setFolder] = useState("");
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);
  const [incorrectPassword, setIncorrectPassword] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [downloadTooLarge, setDownloadTooLarge] = useState<PreviewFailure | null>(null);
  const workerRef = useRef<Worker | null>(null);
  const falqArchiveRef = useRef<{
    readonly httpBaseUrl: string;
    readonly token: string | null;
    readonly projectId: string;
    readonly path: string;
    readonly cwd?: string | undefined;
  } | null>(null);
  const startWorkerFallbackRef = useRef<((pendingEntry?: BinaryWorkerRequest) => void) | null>(null);
  const pendingWorkerEntryRef = useRef<BinaryWorkerRequest | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const nextEntryIdRef = useRef(0);
  const activeEntryIdRef = useRef<number | null>(null);
  const archiveHeaderRef = useRef<HTMLDivElement | null>(null);
  const archiveListRef = useRef<HTMLDivElement | null>(null);
  const archiveMemberScrollTopRef = useRef(0);
  const send = (request: BinaryWorkerRequest) => {
    setBusy(true);
    setError(null);
    if (workerRef.current === null && request.type === "entry" && falqArchiveRef.current !== null) {
      const target = falqArchiveRef.current;
      void fetchFalqWorkspaceArchiveEntryPreview({
        httpBaseUrl: target.httpBaseUrl,
        token: target.token,
        projectId: target.projectId,
        path: target.path,
        entry: request.path,
        cwd: target.cwd,
      })
        .then((reply) => {
          if (activeEntryIdRef.current !== request.id) return;
          if (reply !== null && reply.ok && (reply.text !== null || reply.base64 !== null)) {
            const raw =
              reply.text !== null
                ? new TextEncoder().encode(reply.text)
                : base64Bytes(reply.base64!);
            const bytes = new Uint8Array(new ArrayBuffer(raw.byteLength));
            bytes.set(raw);
            activeEntryIdRef.current = null;
            setBusy(false);
            setEntry({ type: "entry", id: request.id, path: request.path, bytes });
            return;
          }
          startWorkerFallbackRef.current?.(request);
        })
        .catch(() => {
          if (activeEntryIdRef.current !== request.id) return;
          startWorkerFallbackRef.current?.(request);
        });
      return;
    }
    if (workerRef.current === null && startWorkerFallbackRef.current !== null) {
      startWorkerFallbackRef.current(request);
      return;
    }
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      activeEntryIdRef.current = null;
      setError(resolve(msg("This file took too long to preview. Close it and try again.")));
      setBusy(false);
      workerRef.current?.terminate();
      workerRef.current = null;
    }, 15_000);
    workerRef.current?.postMessage(request);
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Own the binary fetch, archive worker, message subscription, and request timeout for this file.
  useEffect(() => {
    const controller = new AbortController();
    const fail = (message: string) => {
      if (controller.signal.aborted) return;
      activeEntryIdRef.current = null;
      setError(message);
      setBusy(false);
      controller.abort();
      workerRef.current?.terminate();
      workerRef.current = null;
      if (timerRef.current) clearTimeout(timerRef.current);
    };
    const startTimeout = () =>
      setTimeout(
        () => fail(resolve(msg("This file took too long to preview. Close it and try again."))),
        30_000,
      );
    const diskImage = props.kind === "archive" && /\.dmg$/i.test(props.name);

    const startWorkerFallback = (pendingEntry?: BinaryWorkerRequest) => {
      if (controller.signal.aborted || workerRef.current !== null) return;
      if (pendingEntry !== undefined) pendingWorkerEntryRef.current = pendingEntry;
      const worker = new Worker(new URL("./previewArchive.worker.ts", import.meta.url), {
        type: "module",
        name: "binary",
      });
      workerRef.current = worker;
      if (!props.allowLargeFile || diskImage) timerRef.current = startTimeout();
      worker.addEventListener("error", () =>
        fail(resolve(msg("Could not load the file viewer. Close it and try again."))),
      );
      worker.addEventListener("message", (event: MessageEvent<BinaryWorkerResult>) => {
        if (controller.signal.aborted) return;
        const result = event.data;
        if (result.type === "entry" || (result.type === "error" && result.id !== undefined)) {
          if (result.id !== activeEntryIdRef.current) return;
          activeEntryIdRef.current = null;
        }
        if (timerRef.current) clearTimeout(timerRef.current);
        setBusy(false);
        if (result.type !== "error") handleLoad();
        if (result.type === "password") setIncorrectPassword(result.incorrect);
        else if (result.type === "error") {
          setDownloadTooLarge(result.code === "document-too-large" ? result : null);
          setError(previewFailureText(result, resolve));
        } else if (result.type === "archive") {
          setArchive(result);
          if (result.sizeBytes !== undefined) setSizeBytes(result.sizeBytes);
          const queued = pendingWorkerEntryRef.current;
          if (queued !== null) {
            pendingWorkerEntryRef.current = null;
            worker.postMessage(queued);
          }
        } else if (result.type === "entry") {
          setEntry(result);
        }
      });
      const limit = props.allowLargeFile ? Infinity : BINARY_PREVIEW_MAX_BYTES;
      if (diskImage) {
        worker.postMessage(
          {
            type: "open",
            name: props.name,
            kind: "archive",
            src: props.src,
            fullDownloadLimit: limit,
          },
          [],
        );
      } else {
        void readBoundedDocument(props.src, controller.signal, limit)
          .then((bytes) => {
            if (!controller.signal.aborted) {
              if (props.allowLargeFile) timerRef.current = startTimeout();
              setSizeBytes(bytes.byteLength);
              worker.postMessage({ type: "open", name: props.name, kind: "archive", bytes }, [
                bytes,
              ]);
            }
          })
          .catch((cause: unknown) => {
            if (controller.signal.aborted) return;
            setDownloadTooLarge(previewDownloadFailure(cause));
            fail(previewErrorText(cause, resolve(msg("Could not read this file.")), resolve));
          });
      }
    };
    startWorkerFallbackRef.current = startWorkerFallback;

    const workspaceRef = !diskImage ? parseFalqWorkspaceRawSrc(props.src) : null;
    const inspectBinary = props.kind === "binary" || isInspectableBinaryPath(props.name);
    if (workspaceRef !== null && inspectBinary) {
      void (async () => {
        try {
          const target = await resolveFalqEnvironmentTarget(props.environmentId);
          if (controller.signal.aborted) return;
          if (target !== null) {
            const info = await fetchFalqWorkspacePreviewBinaryInfo({
              httpBaseUrl: target.httpBaseUrl,
              token: target.token,
              projectId: workspaceRef.projectId,
              path: workspaceRef.path,
              cwd: workspaceRef.cwd,
            });
            if (controller.signal.aborted) return;
            if (info !== null && info.ok && (info.format !== "" || info.sections.length > 0)) {
              setBinaryInfo(info);
              setBusy(false);
              handleLoad();
              return;
            }
          }
        } catch {
          // Blood binary-info unavailable -> fall back below.
        }
        if (controller.signal.aborted) return;
        if (props.kind === "binary") {
          setBusy(false);
          props.onUnsupported?.();
          return;
        }
        startWorkerFallback();
      })();
    } else if (workspaceRef !== null) {
      void (async () => {
        try {
          const target = await resolveFalqEnvironmentTarget(props.environmentId);
          if (controller.signal.aborted) return;
          if (target !== null) {
            const reply = await fetchFalqWorkspaceArchivePreview({
              httpBaseUrl: target.httpBaseUrl,
              token: target.token,
              projectId: workspaceRef.projectId,
              path: workspaceRef.path,
              maxEntries: 1_000,
              cwd: workspaceRef.cwd,
            });
            if (controller.signal.aborted) return;
            if (reply !== null && reply.ok && (reply.entries.length > 0 || reply.total_entries === 0)) {
              falqArchiveRef.current = {
                httpBaseUrl: target.httpBaseUrl,
                token: target.token,
                projectId: workspaceRef.projectId,
                path: workspaceRef.path,
                cwd: workspaceRef.cwd,
              };
              setArchive({
                type: "archive",
                entries: reply.entries.map((e) => ({
                  path: e.name || e.path,
                  directory: e.is_dir,
                  size: e.size,
                  modified: e.mtime_ms > 0 ? new Date(e.mtime_ms).toISOString() : null,
                })),
              });
              setBusy(false);
              handleLoad();
              return;
            }
          }
        } catch {
          // Blood server archive preview unavailable -> gracefully fall back to client worker.
        }
        startWorkerFallback();
      })();
    } else if (props.kind === "binary") {
      setBusy(false);
      props.onUnsupported?.();
    } else {
      startWorkerFallback();
    }

    return () => {
      controller.abort();
      falqArchiveRef.current = null;
      startWorkerFallbackRef.current = null;
      pendingWorkerEntryRef.current = null;
      workerRef.current?.terminate();
      workerRef.current = null;
      activeEntryIdRef.current = null;
      if (timerRef.current) clearTimeout(timerRef.current);
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- One worker owns this keyed file and its message stream.
  }, [props.src, props.kind, props.name, props.allowLargeFile]);
  const numberFormat = new Intl.NumberFormat(locale);
  const formatArchiveModifiedDate = createArchiveModifiedDateFormatter(locale);
  const archiveRows = archive ? listArchiveFolderRows(archive.entries, folder) : [];
  const heading = selectedPath ?? (folder || archive?.volume || gt`Archive contents`);
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {archive ? (
        <div
          ref={archiveHeaderRef}
          className="flex h-10 shrink-0 items-center gap-2 border-b border-border/60 px-3 text-xs"
        >
          <FileSurfaceAction
            label={selectedPath ? gt`Back to archive` : gt`Parent folder`}
            disabled={!selectedPath && !folder}
            onPress={() => {
              const nextFolder = selectedPath ? folder : folder.replace(/(?:[^/]+)?\/$/, "");
              const reachesRoot = !nextFolder;
              const cancelledId = selectedPath ? activeEntryIdRef.current : null;
              if (cancelledId !== null) {
                activeEntryIdRef.current = null;
                if (timerRef.current) clearTimeout(timerRef.current);
                workerRef.current?.postMessage({ type: "cancel-entry", id: cancelledId });
              }
              flushSync(() => {
                setError(null);
                setEntry(null);
                if (cancelledId !== null) setBusy(false);
                if (selectedPath) setSelectedPath(null);
                else setFolder(nextFolder);
              });
              // The list unmounts while a member is open, so restore where the user left it;
              // a parent folder is a new listing and starts at the top.
              const list = archiveListRef.current;
              if (list) list.scrollTop = selectedPath ? archiveMemberScrollTopRef.current : 0;
              if (reachesRoot) list?.focus({ preventScroll: true });
            }}
          >
            <ChevronLeftIcon className="size-3.5" />
          </FileSurfaceAction>
          <span className="min-w-0 flex-1 truncate" dir={textDirection(heading)}>
            {heading}
          </span>
          <span className="shrink-0 text-muted-foreground">
            {entriesLabel(archive.entries.length, gt, numberFormat)}
            {sizeBytes !== null ? ` · ${formatAttachmentSize(sizeBytes, messages, locale)}` : ""}
          </span>
        </div>
      ) : null}
      {incorrectPassword !== null ? (
        <FilePasswordPrompt
          incorrect={incorrectPassword}
          onSubmit={(password) => {
            setIncorrectPassword(null);
            send({ type: "unlock", password });
          }}
        />
      ) : error ? (
        <FileSurfaceFailure
          message={error}
          onRetry={downloadTooLarge ? undefined : props.onRetry}
          downloadSize={{ src: props.src, sizeBytes: downloadTooLarge?.sizeBytes }}
          onLoadAnyway={downloadTooLarge && !props.allowLargeFile ? props.onLoadAnyway : undefined}
        />
      ) : busy ? (
        <FileSurfaceLoading />
      ) : binaryInfo ? (
        <BinaryInfoView info={binaryInfo} name={props.name} />
      ) : selectedPath ? (
        entry ? (
          <ArchiveFile key={entry.path} path={entry.path} bytes={entry.bytes} />
        ) : null
      ) : archive ? (
        <div
          ref={archiveListRef}
          tabIndex={-1}
          aria-keyshortcuts="Space Shift+Space"
          onKeyDown={selectRenderedContentOnSelectAll}
          className="scrollbar-gutter-both min-h-0 flex-1 overflow-auto outline-none"
        >
          <table
            aria-label={gt`Archive entries`}
            className="w-full border-separate border-spacing-0 text-xs"
          >
            <thead className="sticky top-0 bg-background text-muted-foreground">
              <tr>
                <th scope="col" className="px-3 py-2 text-left font-normal">
                  <T context="column header, file name">Name</T>
                </th>
                <th scope="col" className="px-3 py-2 text-right font-normal">
                  <T context="column header, file size">Size</T>
                </th>
                <th scope="col" className="px-3 py-2 text-right font-normal">
                  <T context="column header, last modified date">Modified</T>
                </th>
              </tr>
            </thead>
            <tbody>
              {archiveRows.map((item) => (
                <tr
                  key={item.directory ? `d:${item.path}` : `f:${item.entryPath}`}
                  className="hover:bg-muted/40"
                >
                  <td className="max-w-0 border-b border-border/60">
                    <button
                      type="button"
                      className="flex w-full items-center gap-2 px-3 py-2 text-left hover:text-primary focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                      onClick={() => {
                        flushSync(() => {
                          if (item.directory) setFolder(`${item.path}/`);
                          else {
                            archiveMemberScrollTopRef.current =
                              archiveListRef.current?.scrollTop ?? 0;
                            const id = ++nextEntryIdRef.current;
                            activeEntryIdRef.current = id;
                            setSelectedPath(item.path);
                            setEntry(null);
                            send({ type: "entry", id, path: item.entryPath });
                          }
                        });
                        if (item.directory && archiveListRef.current) {
                          archiveListRef.current.scrollTop = 0;
                        }
                        archiveHeaderRef.current
                          ?.querySelector<HTMLElement>("button:not(:disabled)")
                          ?.focus({ preventScroll: true });
                      }}
                    >
                      {item.directory ? (
                        <FolderIcon className="size-4 shrink-0 text-muted-foreground" />
                      ) : (
                        <FileIcon className="size-4 shrink-0 text-muted-foreground" />
                      )}
                      <span
                        className="truncate"
                        dir={textDirection(item.path.slice(folder.length))}
                      >
                        {item.path.slice(folder.length)}
                      </span>
                      {item.link ? (
                        <span
                          dir="ltr"
                          className="min-w-0 shrink-[4] truncate text-muted-foreground"
                        >
                          → {item.link}
                        </span>
                      ) : null}
                    </button>
                  </td>
                  <td className="w-20 border-b border-border/60 px-3 py-2 text-right whitespace-nowrap text-muted-foreground tabular-nums">
                    {formatAttachmentSize(item.size, messages, locale)}
                  </td>
                  <td className="w-28 border-b border-border/60 px-3 py-2 text-right whitespace-nowrap text-muted-foreground">
                    {formatArchiveModifiedDate(item.modified)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {archiveRows.length === 0 ? (
            <p className="p-6 text-xs text-muted-foreground">
              <T>This folder is empty.</T>
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
