export interface FalqCoreTrapInfo {
  readonly code: number;
  readonly message: string;
}

export type FalqCoreCallResult<T> =
  | { readonly ok: true; readonly value: T; readonly source: "native" | "fallback" }
  | { readonly ok: false; readonly error: FalqCoreTrapInfo };

export interface FalqCoreOptionalNative {
  readonly lastTrapCode?: () => number;
  readonly lastTrapMsg?: () => string;
  readonly blood_last_trap_code?: () => number;
  readonly blood_last_trap_msg?: () => string;
  readonly blood_cdylib_last_trap?: () => string;
  readonly wsResumeUrl?: (baseUrl: string, epoch: number, seq: number) => string;
  readonly mdRenderHtml?: (markdown: string) => string;
  readonly renderMermaidSvg?: (source: string) => string;
  readonly vtRenderCells?: (ansiBytes: string, cols: number, rows: number) => string;
}

export interface FalqCoreHighlightSpan {
  readonly s: number;
  readonly e: number;
  readonly t: string;
}

export interface TerminalCell {
  readonly ch: string;
  readonly fg?: string;
  readonly bg?: string;
  readonly bold?: boolean;
}

export interface FalqCoreHelperBindings<Span = FalqCoreHighlightSpan> {
  readonly getNative: () => unknown;
  readonly highlightWithBlood: (code: string, lang: string) => ReadonlyArray<ReadonlyArray<Span>>;
  readonly diffWithBlood: (oldText: string, newText: string, contextLines: number) => string;
  readonly renderVtWithBlood: (
    ansiText: string,
    cols: number,
    rows: number,
    mode: "plain" | "html",
  ) => string;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "");
}

export function inspectFalqCoreTrapWithNative(
  statusCode: number,
  native: unknown,
): FalqCoreTrapInfo {
  const opt = native as FalqCoreOptionalNative | null;
  let message =
    statusCode === -2
      ? "Blood C-ABI panic/trap (-2)"
      : statusCode === -1
        ? "Blood C-ABI error (-1)"
        : `Blood C-ABI failure (${statusCode})`;
  if (opt && typeof opt === "object") {
    try {
      const trapMsg =
        (typeof opt.lastTrapMsg === "function" && opt.lastTrapMsg()) ||
        (typeof opt.blood_last_trap_msg === "function" && opt.blood_last_trap_msg()) ||
        (typeof opt.blood_cdylib_last_trap === "function" && opt.blood_cdylib_last_trap()) ||
        "";
      if (typeof trapMsg === "string" && trapMsg.trim().length > 0) message = trapMsg.trim();
    } catch {
      // Keep default status-code message if trap getter is unavailable.
    }
  }
  return { code: statusCode, message };
}

export function callFalqCoreSafeWithNative<T>(
  fn: () => T,
  native: unknown,
): FalqCoreCallResult<T> {
  try {
    const value = fn();
    if (typeof value === "number" && (value === -1 || value === -2)) {
      return { ok: false, error: inspectFalqCoreTrapWithNative(value, native) };
    }
    return { ok: true, value, source: "native" };
  } catch (err) {
    return { ok: false, error: { code: -1, message: err instanceof Error ? err.message : String(err) } };
  }
}

export function createFalqCoreHelpers<Span = FalqCoreHighlightSpan>(
  bindings: FalqCoreHelperBindings<Span>,
) {
  const inspectFalqCoreTrap = (statusCode: number, nativeOverride?: unknown): FalqCoreTrapInfo =>
    inspectFalqCoreTrapWithNative(statusCode, nativeOverride ?? bindings.getNative());

  const callFalqCoreSafe = <T,>(fn: () => T, nativeOverride?: unknown): FalqCoreCallResult<T> =>
    callFalqCoreSafeWithNative(fn, nativeOverride ?? bindings.getNative());

  return {
    inspectFalqCoreTrap,
    callFalqCoreSafe,
    buildWsResumeUrl(baseUrl: string, epoch: number, seq: number): string {
      const safeEpoch = Number.isFinite(epoch) && epoch >= 0 ? Math.trunc(epoch) : 0;
      const safeSeq = Number.isFinite(seq) && seq >= 0 ? Math.trunc(seq) : 0;
      const native = bindings.getNative() as FalqCoreOptionalNative | null;
      if (native && typeof native.wsResumeUrl === "function") {
        const res = callFalqCoreSafe(() => native.wsResumeUrl!(baseUrl, safeEpoch, safeSeq), native);
        if (res.ok && typeof res.value === "string" && res.value.length > 0) return res.value;
      }
      try {
        const url = new URL(baseUrl);
        url.searchParams.set("resume_epoch", String(safeEpoch));
        url.searchParams.set("resume_seq", String(safeSeq));
        return url.toString();
      } catch {
        return `${baseUrl}${baseUrl.includes("?") ? "&" : "?"}resume_epoch=${safeEpoch}&resume_seq=${safeSeq}`;
      }
    },
    renderMarkdownHtml(markdown: string): string {
      const native = bindings.getNative() as FalqCoreOptionalNative | null;
      if (native && typeof native.mdRenderHtml === "function") {
        const res = callFalqCoreSafe(() => native.mdRenderHtml!(markdown), native);
        if (res.ok && typeof res.value === "string" && res.value.length > 0) return res.value;
      }
      return markdown
        .split(/\n{2,}/)
        .map((p) => p.trim())
        .filter((p) => p.length > 0)
        .map((p) => `<p>${escapeHtml(p).replaceAll("\n", "<br/>")}</p>`)
        .join("\n");
    },
    renderMermaidSvg(source: string): string {
      const native = bindings.getNative() as FalqCoreOptionalNative | null;
      if (native && typeof native.renderMermaidSvg === "function") {
        const res = callFalqCoreSafe(() => native.renderMermaidSvg!(source), native);
        if (res.ok && typeof res.value === "string" && res.value.trim().startsWith("<svg")) {
          return res.value;
        }
      }
      const firstLine = source.split("\n")[0]?.trim() || "mermaid diagram";
      return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 48"><rect width="320" height="48" rx="8" fill="#18181b"/><text x="12" y="29" fill="#e4e4e7" font-family="monospace" font-size="12">${escapeHtml(firstLine)}</text></svg>`;
    },
    highlightCodeJson(code: string, lang: string): ReadonlyArray<ReadonlyArray<Span>> {
      const res = callFalqCoreSafe(() => bindings.highlightWithBlood(code, lang));
      if (res.ok && Array.isArray(res.value)) return res.value;
      return code
        .split("\n")
        .map((line) => (line.length > 0 ? ([{ s: 0, e: line.length, t: "plain" }] as Span[]) : []));
    },
    computeUnifiedDiff(oldText: string, newText: string, contextLines = 3): string {
      const res = callFalqCoreSafe(() => bindings.diffWithBlood(oldText, newText, contextLines));
      if (res.ok && typeof res.value === "string") return res.value;
      if (oldText === newText) return "";
      const oldLines = oldText.split("\n");
      const newLines = newText.split("\n");
      return [
        `--- a\n+++ b\n@@ -1,${oldLines.length} +1,${newLines.length} @@`,
        ...oldLines.map((l) => `-${l}`),
        ...newLines.map((l) => `+${l}`),
      ].join("\n");
    },
    renderTerminalSnapshot(
      ansiText: string,
      cols = 80,
      rows = 24,
      mode: "plain" | "html" = "plain",
    ): string {
      const res = callFalqCoreSafe(() => bindings.renderVtWithBlood(ansiText, cols, rows, mode));
      if (res.ok && typeof res.value === "string") return res.value;
      const plain = stripAnsi(ansiText);
      return mode === "html" ? `<pre>${escapeHtml(plain)}</pre>` : plain;
    },
    renderTerminalCells(
      ansiText: string,
      cols = 80,
      rows = 24,
    ): ReadonlyArray<ReadonlyArray<TerminalCell>> {
      const native = bindings.getNative() as FalqCoreOptionalNative | null;
      if (native && typeof native.vtRenderCells === "function") {
        const res = callFalqCoreSafe(() => native.vtRenderCells!(ansiText, cols, rows), native);
        if (res.ok && typeof res.value === "string") {
          try {
            const parsed: unknown = JSON.parse(res.value);
            if (Array.isArray(parsed)) return parsed as ReadonlyArray<ReadonlyArray<TerminalCell>>;
          } catch {
            // Fall through to plain cell fallback.
          }
        }
      }
      return stripAnsi(ansiText)
        .split("\n")
        .slice(0, Math.max(1, rows))
        .map((line) => line.slice(0, Math.max(1, cols)).split("").map((ch) => ({ ch })));
    },
  };
}
