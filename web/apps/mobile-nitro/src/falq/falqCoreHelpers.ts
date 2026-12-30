import {
  diffWithBlood,
  getFalqCoreNative,
  highlightWithBlood,
  renderVtWithBlood,
  type FalqHighlightSpan,
} from "app-falqcore";

export interface FalqCoreTrapInfo {
  readonly code: number;
  readonly message: string;
}

export type FalqCoreCallResult<T> =
  | { readonly ok: true; readonly value: T; readonly source: "native" | "fallback" }
  | { readonly ok: false; readonly error: FalqCoreTrapInfo };

interface OptionalTrapNative {
  readonly lastTrapCode?: () => number;
  readonly lastTrapMsg?: () => string;
  readonly blood_last_trap_code?: () => number;
  readonly blood_last_trap_msg?: () => string;
  readonly blood_cdylib_last_trap?: () => string;
  readonly vtRenderCells?: (ansiBytes: string, cols: number, rows: number) => string;
}

export interface TerminalCell {
  readonly ch: string;
  readonly fg?: string;
  readonly bg?: string;
  readonly bold?: boolean;
}

/**
 * Inspects Blood C-ABI last-trap state after a `-1` / `-2` status code without throwing.
 */
export function inspectFalqCoreTrap(
  statusCode: number,
  nativeOverride?: unknown,
): FalqCoreTrapInfo {
  const native = (nativeOverride ?? getFalqCoreNative()) as OptionalTrapNative | null;
  let message =
    statusCode === -2
      ? "Blood C-ABI panic/trap (-2)"
      : statusCode === -1
        ? "Blood C-ABI error (-1)"
        : `Blood C-ABI failure (${statusCode})`;
  if (native && typeof native === "object") {
    try {
      const trapMsg =
        (typeof native.lastTrapMsg === "function" && native.lastTrapMsg()) ||
        (typeof native.blood_last_trap_msg === "function" && native.blood_last_trap_msg()) ||
        (typeof native.blood_cdylib_last_trap === "function" && native.blood_cdylib_last_trap()) ||
        "";
      if (typeof trapMsg === "string" && trapMsg.trim().length > 0) {
        message = trapMsg.trim();
      }
    } catch {
      // Keep default status-code message if trap getter is unavailable.
    }
  }
  return { code: statusCode, message };
}

/**
 * Runs a FalqCore C-ABI call safely, inspecting trap state on `-1` / `-2` sentinel codes.
 */
export function callFalqCoreSafe<T>(
  fn: () => T,
  nativeOverride?: unknown,
): FalqCoreCallResult<T> {
  try {
    const value = fn();
    if (value === -1 || value === -2) {
      return { ok: false, error: inspectFalqCoreTrap(value, nativeOverride) };
    }
    return { ok: true, value, source: "native" };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: { code: -1, message } };
  }
}

/**
 * Builds a WS resume URL via `falq_ws_resume_url` (with graceful query-param fallback).
 */
export function buildWsResumeUrl(baseUrl: string, epoch: number, seq: number): string {
  const safeEpoch = Number.isFinite(epoch) && epoch >= 0 ? Math.trunc(epoch) : 0;
  const safeSeq = Number.isFinite(seq) && seq >= 0 ? Math.trunc(seq) : 0;
  const native = getFalqCoreNative();
  if (native && typeof native.wsResumeUrl === "function") {
    const res = callFalqCoreSafe(() => native.wsResumeUrl(baseUrl, safeEpoch, safeSeq), native);
    if (res.ok && typeof res.value === "string" && res.value.length > 0) {
      return res.value;
    }
  }
  try {
    const url = new URL(baseUrl);
    url.searchParams.set("resume_epoch", String(safeEpoch));
    url.searchParams.set("resume_seq", String(safeSeq));
    return url.toString();
  } catch {
    const sep = baseUrl.includes("?") ? "&" : "?";
    return `${baseUrl}${sep}resume_epoch=${safeEpoch}&resume_seq=${safeSeq}`;
  }
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * Renders markdown to HTML via `falq_md_render_html` (with safe escaped fallback).
 */
export function renderMarkdownHtml(markdown: string): string {
  const native = getFalqCoreNative();
  if (native && typeof native.mdRenderHtml === "function") {
    const res = callFalqCoreSafe(() => native.mdRenderHtml(markdown), native);
    if (res.ok && typeof res.value === "string" && res.value.length > 0) {
      return res.value;
    }
  }
  const paragraphs = markdown
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0)
    .map((p) => `<p>${escapeHtml(p).replaceAll("\n", "<br/>")}</p>`);
  return paragraphs.join("\n");
}

/**
 * Renders Mermaid diagram source to SVG via `falq_mermaid_render_svg` (with safe SVG fallback).
 */
export function renderMermaidSvg(source: string): string {
  const native = getFalqCoreNative();
  if (native && typeof native.renderMermaidSvg === "function") {
    const res = callFalqCoreSafe(() => native.renderMermaidSvg(source), native);
    if (res.ok && typeof res.value === "string" && res.value.trim().startsWith("<svg")) {
      return res.value;
    }
  }
  const firstLine = source.split("\n")[0]?.trim() || "mermaid diagram";
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 48"><rect width="320" height="48" rx="8" fill="#18181b"/><text x="12" y="29" fill="#e4e4e7" font-family="monospace" font-size="12">${escapeHtml(firstLine)}</text></svg>`;
}

/**
 * Highlights source code into token spans via `falq_highlight_json` (with plain-text fallback).
 */
export function highlightCodeJson(
  code: string,
  lang: string,
): ReadonlyArray<ReadonlyArray<FalqHighlightSpan>> {
  const res = callFalqCoreSafe(() => highlightWithBlood(code, lang));
  if (res.ok && Array.isArray(res.value)) {
    return res.value;
  }
  return code.split("\n").map((line) => (line.length > 0 ? [{ s: 0, e: line.length, t: "plain" }] : []));
}

/**
 * Computes a unified diff via `falq_diff_unified` (with lightweight JS fallback).
 */
export function computeUnifiedDiff(
  oldText: string,
  newText: string,
  contextLines = 3,
): string {
  const res = callFalqCoreSafe(() => diffWithBlood(oldText, newText, contextLines));
  if (res.ok && typeof res.value === "string") {
    return res.value;
  }
  if (oldText === newText) return "";
  const oldLines = oldText.split("\n");
  const newLines = newText.split("\n");
  const header = `--- a\n+++ b\n@@ -1,${oldLines.length} +1,${newLines.length} @@`;
  const body = [
    ...oldLines.map((l) => `-${l}`),
    ...newLines.map((l) => `+${l}`),
  ];
  return [header, ...body].join("\n");
}

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "");
}

/**
 * Renders a terminal ANSI snapshot via `falq_vt_render_plain` / `vtRenderHtml` (with fallback).
 */
export function renderTerminalSnapshot(
  ansiText: string,
  cols = 80,
  rows = 24,
  mode: "plain" | "html" = "plain",
): string {
  const res = callFalqCoreSafe(() => renderVtWithBlood(ansiText, cols, rows, mode));
  if (res.ok && typeof res.value === "string") {
    return res.value;
  }
  const plain = stripAnsi(ansiText);
  return mode === "html" ? `<pre>${escapeHtml(plain)}</pre>` : plain;
}

/**
 * Renders a terminal snapshot grid via `falq_vt_render_cells` when present (with JS fallback).
 */
export function renderTerminalCells(
  ansiText: string,
  cols = 80,
  rows = 24,
): ReadonlyArray<ReadonlyArray<TerminalCell>> {
  const native = getFalqCoreNative() as OptionalTrapNative | null;
  if (native && typeof native.vtRenderCells === "function") {
    const res = callFalqCoreSafe(() => native.vtRenderCells!(ansiText, cols, rows), native);
    if (res.ok && typeof res.value === "string") {
      try {
        const parsed: unknown = JSON.parse(res.value);
        if (Array.isArray(parsed)) {
          return parsed as ReadonlyArray<ReadonlyArray<TerminalCell>>;
        }
      } catch {
        // Fall through to plain cell fallback.
      }
    }
  }
  const plain = stripAnsi(ansiText);
  return plain
    .split("\n")
    .slice(0, Math.max(1, rows))
    .map((line) =>
      line
        .slice(0, Math.max(1, cols))
        .split("")
        .map((ch) => ({ ch })),
    );
}
