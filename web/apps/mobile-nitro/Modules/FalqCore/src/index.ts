import type { FalqCoreNative } from "./FalqCore.nitro.ts";

export type { FalqCoreNative };

export interface FalqHighlightSpan {
  readonly s: number;
  readonly e: number;
  readonly t: string;
}

declare global {
  var __falqCoreNative: FalqCoreNative | undefined;
}

/**
 * Returns the bound Blood `libfalq_core` native module when running on Android/iOS,
 * or `null` in non-native JS test environments.
 */
export function getFalqCoreNative(): FalqCoreNative | null {
  return globalThis.__falqCoreNative ?? null;
}

/**
 * Highlights source code using Blood's zero-C `pkg/syntax` lexer inside `libfalq_core.so`.
 */
export function highlightWithBlood(
  code: string,
  lang: string,
): ReadonlyArray<ReadonlyArray<FalqHighlightSpan>> | null {
  const native = getFalqCoreNative();
  if (!native) return null;
  const raw = native.highlightJson(code, lang);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as ReadonlyArray<ReadonlyArray<FalqHighlightSpan>>;
  } catch {
    return null;
  }
}

/**
 * Computes a unified diff using Blood's `pkg/diff` inside `libfalq_core.so`.
 */
export function diffWithBlood(oldText: string, newText: string, contextLines = 3): string | null {
  const native = getFalqCoreNative();
  if (!native) return null;
  return native.diffUnified(oldText, newText, contextLines);
}

/**
 * Renders raw VT100/ANSI terminal output using Blood's `pkg/vt` inside `libfalq_core.so`.
 */
export function renderVtWithBlood(
  ansiText: string,
  cols: number,
  rows: number,
  mode: "plain" | "html" = "plain",
): string | null {
  const native = getFalqCoreNative();
  if (!native) return null;
  return mode === "html"
    ? native.vtRenderHtml(ansiText, cols, rows)
    : native.vtRenderPlain(ansiText, cols, rows);
}
