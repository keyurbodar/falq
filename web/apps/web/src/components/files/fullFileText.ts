import { useAtomValue } from "@t3tools/client-runtime/reactive/react";
import { createLegacyTextEncodingDetector } from "@t3tools/shared/filePreview";
import { splitMarkdown, type SplitMarkdown } from "@t3tools/shared/markdownChunks";
import { Atom } from "@t3tools/client-runtime/reactive";

import { useClientSettings } from "~/hooks/useSettings";

import { FULL_TEXT_MAX_BYTES, RENDERED_MAX_LINES } from "./largeTextProtocol";

// A slow download swaps in what has arrived this often, so the reader is not left at 1 MB.
const SWAP_INTERVAL_MS = 1_000;
// Switching back to a recently closed file reuses its text instead of downloading it again.
const RECENT_FILE_TTL_MS = 60_000;

export interface Downloaded {
  readonly text: string;
  readonly lines: number;
  readonly cr: boolean;
}

export function countLineBreaks(text: string, prevCr = false): number {
  let lines = 0;
  if (!text.includes("\r")) {
    for (let i = prevCr ? 1 : 0; (i = text.indexOf("\n", i)) !== -1; i++) lines++;
    return lines;
  }
  const breaks = /\r\n?|\n/g;
  if (prevCr && text.startsWith("\n")) breaks.lastIndex = 1;
  while (breaks.test(text)) lines++;
  return lines;
}

// Past either cap the main thread cannot hold or lay the text out.
const tooLarge = (file: Downloaded) =>
  file.lines > RENDERED_MAX_LINES || file.text.length > FULL_TEXT_MAX_BYTES;

const EMPTY: Downloaded = { text: "", lines: 1, cr: false };
const append = (chunk: string, file = EMPTY): Downloaded => ({
  text: file.text + chunk,
  lines: file.lines + countLineBreaks(chunk, file.cr),
  cr: chunk ? chunk.endsWith("\r") : file.cr,
});

function decodeLegacy(chunks: ReadonlyArray<Uint8Array>): string | null {
  const strict = (encoding: string) => {
    const decoder = new TextDecoder(encoding, { fatal: true });
    try {
      const text = chunks.map((chunk) => decoder.decode(chunk, { stream: true })).join("");
      return text + decoder.decode();
    } catch {
      return null;
    }
  };
  if (strict("utf-8") !== null) return null;
  const detector = createLegacyTextEncodingDetector();
  for (const chunk of chunks) detector.push(chunk);
  return strict(detector.encoding());
}

/**
 * A file's text so far, yielding at most once per interval and ending at its whole text or past a
 * cap. Uses native `fetch` directly (no Effect HTTP tracer spans) so signed asset URLs stay out of
 * traces.
 */
export async function* downloadText(
  src: string,
  options?: {
    readonly signal?: AbortSignal;
    readonly fetchImpl?: typeof fetch;
    readonly swapIntervalMs?: number;
  },
): AsyncGenerator<Downloaded, void, void> {
  const fetchFn = options?.fetchImpl ?? globalThis.fetch;
  const swapIntervalMs = options?.swapIntervalMs ?? SWAP_INTERVAL_MS;
  const response = await fetchFn(src, {
    cache: "no-store",
    ...(options?.signal ? { signal: options.signal } : {}),
  });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  const reader = response.body?.getReader();
  const chunks: Array<Uint8Array> = [];
  const decoder = new TextDecoder("utf-8", { ignoreBOM: false });
  let file = EMPTY;
  let replaced = false;
  let lastYieldAt = Date.now();
  let dirty = false;

  if (reader) {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        chunks.push(value);
        const text = decoder.decode(value, { stream: true });
        if (text.length > 0) {
          replaced ||= text.includes("\uFFFD");
          file = append(text, file);
          dirty = true;
          if (tooLarge(file)) {
            await reader.cancel().catch(() => undefined);
            yield file;
            return;
          }
          const now = Date.now();
          if (now - lastYieldAt >= swapIntervalMs) {
            yield file;
            lastYieldAt = now;
            dirty = false;
          }
        }
      }
    } finally {
      reader.releaseLock();
    }
  } else {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > 0) {
      chunks.push(bytes);
      const text = decoder.decode(bytes, { stream: true });
      if (text.length > 0) {
        replaced ||= text.includes("\uFFFD");
        file = append(text, file);
        dirty = true;
      }
    }
  }

  const tail = decoder.decode();
  if (tail.length > 0) {
    replaced ||= tail.includes("\uFFFD");
    file = append(tail, file);
    dirty = true;
  }
  if (!tooLarge(file) && replaced) {
    const whole = decodeLegacy(chunks);
    if (whole !== null) {
      file = append(whole);
      dirty = true;
    }
  }
  if (dirty || file === EMPTY) {
    yield file;
  }
}

type FullFileDownloadState =
  | { readonly status: "loading" }
  | { readonly status: "progress"; readonly file: Downloaded }
  | { readonly status: "done"; readonly file: Downloaded }
  | { readonly status: "failed" };

/** `src` is the asset URL with its revision, so a changed file downloads again. */
const fullFileTextAtom = Atom.family((src: string) =>
  Atom.make<FullFileDownloadState>((get) => {
    const controller = new AbortController();
    get.addFinalizer(() => controller.abort());
    void (async () => {
      let latest = EMPTY;
      try {
        for await (const file of downloadText(src, { signal: controller.signal })) {
          if (controller.signal.aborted) return;
          latest = file;
          if (tooLarge(file)) {
            get.setSelf({ status: "done", file });
            return;
          }
          get.setSelf({ status: "progress", file });
        }
        if (!controller.signal.aborted) {
          get.setSelf({ status: "done", file: latest });
        }
      } catch {
        if (!controller.signal.aborted) {
          get.setSelf({ status: "failed" });
        }
      }
    })();
    return { status: "loading" };
  }).pipe(Atom.setIdleTTL(RECENT_FILE_TTL_MS), Atom.withLabel(`full-file-text:${src}`)),
);

export type FullFileText =
  | { readonly text: string; readonly done: boolean }
  | "too-large"
  | "failed";

/** A file past the 1 MB read: the preview at once, then the full file as it downloads. */
export function useFullFileText(src: string, preview: string): FullFileText {
  const state = useAtomValue(fullFileTextAtom(src));
  if (state.status === "failed") return "failed";
  if (state.status === "loading") return { text: preview, done: false };
  if (tooLarge(state.file)) return "too-large";
  if (state.status === "done") return { text: state.file.text, done: true };
  // Whole lines only, so the last row does not flicker as it fills in; the first swap can still
  // hold less than the preview already shows.
  const raw = state.file.text;
  const text = raw.slice(0, Math.max(raw.lastIndexOf("\n"), raw.lastIndexOf("\r")) + 1);
  return { text: text.length >= preview.length ? text : preview, done: false };
}

/** The finished text's Markdown pieces, kept as long as its text; splitting 12 MB takes 0.5 s. */
const makeFullFileMarkdownAtom = (math: boolean) =>
  Atom.family((src: string) =>
    Atom.make((get) => {
      const state = get(fullFileTextAtom(src));
      return state.status === "done" && !tooLarge(state.file)
        ? splitMarkdown(state.file.text, undefined, { math, mathHtmlBlocks: true })
        : null;
    }).pipe(Atom.setIdleTTL(RECENT_FILE_TTL_MS), Atom.withLabel(`full-file-markdown:${src}`)),
  );
const fullFileMarkdownAtoms = {
  math: makeFullFileMarkdownAtom(true),
  text: makeFullFileMarkdownAtom(false),
};

/** Markdown pieces of the text so far; a finished file's are split once and kept. */
export function useFullFileMarkdown(src: string, text: string): SplitMarkdown {
  const math = useClientSettings((settings) => settings.mathRenderingEnabled);
  const atom = fullFileMarkdownAtoms[math ? "math" : "text"](src);
  return useAtomValue(atom) ?? splitMarkdown(text, undefined, { math, mathHtmlBlocks: true });
}
