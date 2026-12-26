import type {
  FalqWorkspacePreviewBinaryInfo,
  FalqWorkspacePreviewDocument,
  FalqWorkspacePreviewParquet,
} from "@t3tools/client-runtime/falq";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import { useMessages } from "gt-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { useFormattingLocale } from "~/i18n/I18nProvider";
import {
  fetchFalqWorkspacePreviewBinaryInfo,
  fetchFalqWorkspacePreviewDocument,
  fetchFalqWorkspacePreviewParquet,
  resolveFalqEnvironmentTarget,
} from "~/state/falqClient";

import { BinaryInfoView, isInspectableBinaryPath } from "./BinaryViewer";
import { FileSurfaceLoading, FileSurfaceNotice } from "./fileSurfaceChrome";

export { isInspectableBinaryPath };

const BLOOD_DOCUMENT_PREVIEW_RE = /\.(?:docx|xlsx|odt|ods|epub)$/i;
const PARQUET_PREVIEW_RE = /\.parquet$/i;

export function isBloodDocumentPreviewPath(path: string): boolean {
  return BLOOD_DOCUMENT_PREVIEW_RE.test(path);
}

export function isParquetPreviewPath(path: string): boolean {
  return PARQUET_PREVIEW_RE.test(path);
}

export function BloodDocumentPreview(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: string;
  readonly path: string;
  readonly cwd?: string | undefined;
  readonly fallback: () => ReactNode;
}) {
  const [state, setState] = useState<
    | { readonly status: "loading" }
    | { readonly status: "ready"; readonly doc: FalqWorkspacePreviewDocument }
    | { readonly status: "fallback" }
  >({ status: "loading" });
  const [activeSheet, setActiveSheet] = useState(0);
  const [activePage, setActivePage] = useState(0);
  const [tocOpen, setTocOpen] = useState(false);
  const docBodyRef = useRef<HTMLDivElement | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Fetch Blood server-side document preview, falling back to client OfficeViewer on 404/405.
  useEffect(() => {
    let cancelled = false;
    setState({ status: "loading" });
    setActiveSheet(0);
    setActivePage(0);
    void (async () => {
      try {
        const target = await resolveFalqEnvironmentTarget(props.environmentId);
        if (cancelled) return;
        if (target === null) {
          setState({ status: "fallback" });
          return;
        }
        const reply = await fetchFalqWorkspacePreviewDocument({
          httpBaseUrl: target.httpBaseUrl,
          token: target.token,
          projectId: props.projectId,
          path: props.path,
          cwd: props.cwd,
        });
        if (cancelled) return;
        if (
          reply !== null &&
          reply.ok &&
          (reply.sheets.length > 0 || reply.pages.length > 0 || reply.html.trim() !== "")
        ) {
          setState({ status: "ready", doc: reply });
          return;
        }
      } catch {
        // Fall back to client-side OfficeViewer.
      }
      if (!cancelled) setState({ status: "fallback" });
    })();
    return () => {
      cancelled = true;
    };
  }, [props.environmentId, props.projectId, props.path, props.cwd]);

  if (state.status === "loading") return <FileSurfaceLoading />;
  if (state.status === "fallback") return props.fallback();

  const { doc } = state;
  if (doc.sheets.length > 0) {
    const sheet = doc.sheets[activeSheet] ?? doc.sheets[0]!;
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-testid="blood-document-preview">
        <div className="flex shrink-0 items-center gap-2 border-b border-border/60 px-3 py-1.5 text-xs">
          <span className="font-medium text-foreground">{doc.title || props.path.split(/[\\/]/).at(-1)}</span>
          <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] uppercase text-muted-foreground">
            {doc.format || "sheet"}
          </span>
          {doc.sheets.length > 1 ? (
            <div className="ml-2 flex min-w-0 items-center gap-1 overflow-x-auto">
              {doc.sheets.map((candidate, index) => (
                <button
                  key={`${candidate.name}:${index}`}
                  type="button"
                  onClick={() => setActiveSheet(index)}
                  className={
                    index === activeSheet
                      ? "rounded bg-accent px-2 py-0.5 font-medium text-accent-foreground"
                      : "rounded px-2 py-0.5 text-muted-foreground hover:bg-muted"
                  }
                >
                  {candidate.name || `Sheet ${index + 1}`}
                </button>
              ))}
            </div>
          ) : null}
          <span className="ml-auto shrink-0 text-muted-foreground">
            {sheet.total_rows.toLocaleString()} rows
          </span>
        </div>
        {sheet.truncated || doc.truncated ? (
          <FileSurfaceNotice>Preview truncated to the first rows for fast display.</FileSurfaceNotice>
        ) : null}
        <div className="min-h-0 flex-1 overflow-auto">
          <table className="w-full border-collapse text-left text-xs">
            {sheet.headers.length > 0 ? (
              <thead className="sticky top-0 bg-muted/90 backdrop-blur">
                <tr>
                  {sheet.headers.map((header, colIdx) => (
                    <th
                      key={`${header}:${colIdx}`}
                      className="border-b border-r border-border/60 px-2.5 py-1.5 font-medium text-foreground last:border-r-0"
                    >
                      {header}
                    </th>
                  ))}
                </tr>
              </thead>
            ) : null}
            <tbody>
              {sheet.rows.map((row, rowIdx) => (
                <tr key={rowIdx} className="border-b border-border/40 odd:bg-muted/15">
                  {row.map((cell, cellIdx) => (
                    <td
                      key={cellIdx}
                      className="border-r border-border/40 px-2.5 py-1 font-mono text-[11px] text-foreground/90 last:border-r-0"
                    >
                      {cell}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    );
  }

  const pageHtml =
    doc.pages.length > 0 ? (doc.pages[activePage]?.html ?? doc.pages[0]?.html ?? "") : doc.html;

  const jumpToHeading = (headingId: string) => {
    const container = docBodyRef.current;
    if (!container || headingId === "") return;
    const escaped =
      typeof CSS !== "undefined" && typeof CSS.escape === "function"
        ? CSS.escape(headingId)
        : headingId.replace(/["\\]/g, "\\$&");
    const target = container.querySelector<HTMLElement>(`#${escaped}`);
    target?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-testid="blood-document-preview">
      <div className="flex shrink-0 items-center gap-2 border-b border-border/60 px-3 py-1.5 text-xs">
        <span className="truncate font-medium text-foreground">
          {doc.title || props.path.split(/[\\/]/).at(-1)}
        </span>
        {doc.format ? (
          <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] uppercase text-muted-foreground">
            {doc.format}
          </span>
        ) : null}
        {doc.toc.length > 0 ? (
          <button
            type="button"
            onClick={() => setTocOpen((open) => !open)}
            data-testid="blood-document-toc-toggle"
            className="rounded border border-border/60 px-2 py-0.5 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            {tocOpen ? "▾" : "▸"} Outline ({doc.toc.length})
          </button>
        ) : null}
        {doc.pages.length > 1 ? (
          <div className="ml-auto flex items-center gap-1">
            <button
              type="button"
              disabled={activePage <= 0}
              onClick={() => setActivePage((p) => Math.max(0, p - 1))}
              className="rounded border border-border/60 px-2 py-0.5 text-xs disabled:opacity-40"
            >
              Prev
            </button>
            <span className="px-1 text-muted-foreground">
              {activePage + 1} / {doc.pages.length}
            </span>
            <button
              type="button"
              disabled={activePage >= doc.pages.length - 1}
              onClick={() => setActivePage((p) => Math.min(doc.pages.length - 1, p + 1))}
              className="rounded border border-border/60 px-2 py-0.5 text-xs disabled:opacity-40"
            >
              Next
            </button>
          </div>
        ) : null}
      </div>
      {doc.toc.length > 0 && tocOpen ? (
        <nav
          aria-label="Document outline"
          data-testid="blood-document-toc"
          className="max-h-48 shrink-0 space-y-0.5 overflow-auto border-b border-border/60 bg-muted/20 px-3 py-1.5 text-xs"
        >
          {doc.toc.map((heading, idx) => (
            <button
              key={`${heading.id}:${idx}`}
              type="button"
              onClick={() => jumpToHeading(heading.id)}
              style={{ paddingLeft: `${Math.max(0, heading.level - 1) * 12 + 6}px` }}
              className="block w-full truncate rounded py-0.5 pr-2 text-left text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              {heading.text}
            </button>
          ))}
        </nav>
      ) : null}
      {doc.truncated ? (
        <FileSurfaceNotice>Preview truncated for fast display.</FileSurfaceNotice>
      ) : null}
      <div ref={docBodyRef} className="min-h-0 flex-1 overflow-auto px-6 py-5">
        <div
          className="prose prose-sm dark:prose-invert mx-auto max-w-4xl break-words"
          // Server-sanitized HTML returned by Blood `/workspace/preview/document`.
          dangerouslySetInnerHTML={{ __html: pageHtml }}
        />
      </div>
    </div>
  );
}

export function BloodParquetPreview(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: string;
  readonly path: string;
  readonly cwd?: string | undefined;
  readonly fallback: () => ReactNode;
}) {
  const messages = useMessages();
  const locale = useFormattingLocale();
  const [state, setState] = useState<
    | { readonly status: "loading" }
    | { readonly status: "ready"; readonly parquet: FalqWorkspacePreviewParquet }
    | { readonly status: "fallback" }
  >({ status: "loading" });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Fetch Blood server-side Parquet schema and row-group metadata, falling back on 404/405.
  useEffect(() => {
    let cancelled = false;
    setState({ status: "loading" });
    void (async () => {
      try {
        const target = await resolveFalqEnvironmentTarget(props.environmentId);
        if (cancelled) return;
        if (target === null) {
          setState({ status: "fallback" });
          return;
        }
        const reply = await fetchFalqWorkspacePreviewParquet({
          httpBaseUrl: target.httpBaseUrl,
          token: target.token,
          projectId: props.projectId,
          path: props.path,
          cwd: props.cwd,
        });
        if (cancelled) return;
        if (reply !== null && reply.ok) {
          setState({ status: "ready", parquet: reply });
          return;
        }
      } catch {
        // Fall back to default preview.
      }
      if (!cancelled) setState({ status: "fallback" });
    })();
    return () => {
      cancelled = true;
    };
  }, [props.environmentId, props.projectId, props.path, props.cwd]);

  if (state.status === "loading") return <FileSurfaceLoading />;
  if (state.status === "fallback") return props.fallback();

  const { parquet } = state;
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-testid="blood-parquet-preview">
      <div className="flex shrink-0 flex-wrap items-center gap-3 border-b border-border/60 px-4 py-2 text-xs">
        <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] font-medium uppercase text-foreground">
          Parquet
        </span>
        <span className="text-foreground font-medium">
          {parquet.row_count.toLocaleString()} rows
        </span>
        <span className="text-muted-foreground">
          {parquet.columns.length} columns · {parquet.row_group_count.toLocaleString()}{" "}
          {parquet.row_group_count === 1 ? "row group" : "row groups"}
        </span>
        {parquet.size_bytes > 0 ? (
          <span className="text-muted-foreground">
            {formatAttachmentSize(parquet.size_bytes, messages, locale)}
          </span>
        ) : null}
        {parquet.created_by ? (
          <span className="ml-auto truncate font-mono text-[11px] text-muted-foreground">
            {parquet.created_by}
          </span>
        ) : null}
      </div>
      <div className="min-h-0 flex-1 space-y-5 overflow-auto p-4">
        <section>
          <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            Schema &amp; Column Statistics
          </h3>
          <div className="overflow-x-auto rounded-md border border-border/60">
            <table className="w-full border-collapse text-left text-xs">
              <thead className="bg-muted/70">
                <tr>
                  <th className="border-b border-border/60 px-2.5 py-1.5 font-medium">Column</th>
                  <th className="border-b border-border/60 px-2.5 py-1.5 font-medium">Physical</th>
                  <th className="border-b border-border/60 px-2.5 py-1.5 font-medium">Logical</th>
                  <th className="border-b border-border/60 px-2.5 py-1.5 font-medium">Nulls</th>
                  <th className="border-b border-border/60 px-2.5 py-1.5 font-medium">Min</th>
                  <th className="border-b border-border/60 px-2.5 py-1.5 font-medium">Max</th>
                </tr>
              </thead>
              <tbody>
                {parquet.columns.map((col, idx) => (
                  <tr key={`${col.name}:${idx}`} className="border-b border-border/40 last:border-b-0">
                    <td className="px-2.5 py-1.5 font-mono font-medium text-foreground">
                      {col.name}
                    </td>
                    <td className="px-2.5 py-1.5 font-mono text-muted-foreground">
                      {col.physical_type}
                    </td>
                    <td className="px-2.5 py-1.5 font-mono text-muted-foreground">
                      {col.logical_type || "—"}
                    </td>
                    <td className="px-2.5 py-1.5 font-mono text-muted-foreground">
                      {col.null_count !== null ? col.null_count.toLocaleString() : "—"}
                    </td>
                    <td className="max-w-48 truncate px-2.5 py-1.5 font-mono text-muted-foreground">
                      {col.min_value ?? "—"}
                    </td>
                    <td className="max-w-48 truncate px-2.5 py-1.5 font-mono text-muted-foreground">
                      {col.max_value ?? "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
        {parquet.row_groups.length > 0 ? (
          <section>
            <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              Row Groups
            </h3>
            <div className="overflow-x-auto rounded-md border border-border/60">
              <table className="w-full border-collapse text-left text-xs">
                <thead className="bg-muted/70">
                  <tr>
                    <th className="border-b border-border/60 px-2.5 py-1.5 font-medium">#</th>
                    <th className="border-b border-border/60 px-2.5 py-1.5 font-medium">Rows</th>
                    <th className="border-b border-border/60 px-2.5 py-1.5 font-medium">Uncompressed</th>
                    <th className="border-b border-border/60 px-2.5 py-1.5 font-medium">Compressed</th>
                  </tr>
                </thead>
                <tbody>
                  {parquet.row_groups.map((rg, idx) => (
                    <tr key={`${rg.index}:${idx}`} className="border-b border-border/40 last:border-b-0">
                      <td className="px-2.5 py-1.5 font-mono text-muted-foreground">{rg.index}</td>
                      <td className="px-2.5 py-1.5 font-mono text-foreground">
                        {rg.row_count.toLocaleString()}
                      </td>
                      <td className="px-2.5 py-1.5 font-mono text-muted-foreground">
                        {formatAttachmentSize(rg.total_byte_size, messages, locale)}
                      </td>
                      <td className="px-2.5 py-1.5 font-mono text-muted-foreground">
                        {rg.compressed_bytes > 0
                          ? formatAttachmentSize(rg.compressed_bytes, messages, locale)
                          : "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        ) : null}
      </div>
    </div>
  );
}

export function BloodBinaryInfoPreview(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: string;
  readonly path: string;
  readonly cwd?: string | undefined;
  readonly fallback: () => ReactNode;
}) {
  const [state, setState] = useState<
    | { readonly status: "loading" }
    | { readonly status: "ready"; readonly info: FalqWorkspacePreviewBinaryInfo }
    | { readonly status: "fallback" }
  >({ status: "loading" });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Fetch Blood server-side binary metadata for ELF/Mach-O/PE/ar files, falling back on 404/405.
  useEffect(() => {
    let cancelled = false;
    setState({ status: "loading" });
    void (async () => {
      try {
        const target = await resolveFalqEnvironmentTarget(props.environmentId);
        if (cancelled) return;
        if (target === null) {
          setState({ status: "fallback" });
          return;
        }
        const info = await fetchFalqWorkspacePreviewBinaryInfo({
          httpBaseUrl: target.httpBaseUrl,
          token: target.token,
          projectId: props.projectId,
          path: props.path,
          cwd: props.cwd,
        });
        if (cancelled) return;
        if (info !== null && info.ok && (info.format !== "" || info.sections.length > 0)) {
          setState({ status: "ready", info });
          return;
        }
      } catch {
        // Fall back to default binary preview.
      }
      if (!cancelled) setState({ status: "fallback" });
    })();
    return () => {
      cancelled = true;
    };
  }, [props.environmentId, props.projectId, props.path, props.cwd]);

  if (state.status === "loading") return <FileSurfaceLoading />;
  if (state.status === "fallback") return props.fallback();
  return <BinaryInfoView info={state.info} name={props.path} />;
}
