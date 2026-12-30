export interface FuzzyBatchMatch {
  readonly index: number;
  readonly score: number;
}

type FuzzyBatchRanker = (
  needle: string,
  items: readonly string[],
  topK: number,
) => readonly FuzzyBatchMatch[] | null;

let registeredFuzzyRanker: FuzzyBatchRanker | null = null;
export function registerFuzzyBatchRanker(ranker: FuzzyBatchRanker | null): void {
  registeredFuzzyRanker = ranker;
}
export function getRegisteredFuzzyBatchRanker(): FuzzyBatchRanker | null {
  return registeredFuzzyRanker;
}
import {
  registerBloodVtBackend,
  VT_CELL_WORDS,
  VT_META_WORDS,
  VT_RUN_WORDS,
  type BloodVtBackend,
  type BloodVtFrame,
} from "@falq/terminal-ghostty/runtime";
import wasmUrl from "../wasm/falq-compute.wasm?url";

/** The exports of `falq-web-wasm/compute.blood`. A slice is a pointer and a length. */
interface FalqComputeExports {
  readonly memory: WebAssembly.Memory;
  readonly __wasm_call_ctors?: () => void;
  readonly blood_alloc: (size: number, align: number) => number;
  readonly blood_free: (ptr: number, size: number) => void;
  readonly falq_wasm_abi_version: () => number;
  readonly falq_diff_unified: (
    fileAPtr: number,
    fileALen: number,
    fileBPtr: number,
    fileBLen: number,
    oldPtr: number,
    oldLen: number,
    newPtr: number,
    newLen: number,
    headerAPtr: number,
    headerALen: number,
    headerBPtr: number,
    headerBLen: number,
    context: number,
    flags: number,
    outPtr: number,
    outCap: number,
  ) => bigint;
  readonly falq_fuzzy_rank_batch: (
    needlePtr: number,
    needleLen: number,
    itemsPtr: number,
    itemsLen: number,
    topK: number,
    outIndexPtr: number,
    outScorePtr: number,
  ) => number;
  readonly falq_vt_new: (cols: number, rows: number) => number;
  readonly falq_vt_free: (handle: number) => number;
  readonly falq_vt_feed: (handle: number, ptr: number, len: number) => number;
  readonly falq_vt_resize: (handle: number, cols: number, rows: number) => number;
  readonly falq_vt_reset: (handle: number) => number;
  readonly falq_vt_set_theme: (handle: number, fg: number, bg: number, cursor: number) => number;
  readonly falq_vt_scroll: (handle: number, delta: number) => number;
  readonly falq_vt_scroll_to_bottom: (handle: number) => number;
  readonly falq_vt_end_sync: (handle: number) => number;
  readonly falq_vt_read_meta: (handle: number, metaPtr: number) => number;
  readonly falq_vt_read_frame: (
    handle: number,
    cellsPtr: number,
    cellsCap: number,
    dirtyRowsPtr: number,
    metaPtr: number,
  ) => number;
  readonly falq_vt_read_runs: (
    handle: number,
    row: number,
    runsPtr: number,
    runsCap: number,
    textPtr: number,
    textCap: number,
  ) => number;
  readonly falq_vt_grapheme: (
    handle: number,
    col: number,
    row: number,
    outPtr: number,
    outCap: number,
  ) => number;
  readonly falq_vt_take_replies: (handle: number, outPtr: number, outCap: number) => number;
  readonly falq_vt_take_osc_events: (handle: number, outPtr: number, outCap: number) => number;
  readonly falq_vt_prompt_row: (handle: number, row: number, forward: number) => number;
  readonly falq_vt_encode_mouse: (
    handle: number,
    button: number,
    col: number,
    row: number,
    kind: number,
    mods: number,
    outPtr: number,
    outCap: number,
  ) => number;
  readonly falq_vt_select: (
    handle: number,
    startCol: number,
    startRow: number,
    endCol: number,
    endRow: number,
  ) => number;
  readonly falq_vt_clear_selection: (handle: number) => number;
  readonly falq_vt_selection: (handle: number, outPtr: number, outCap: number) => number;
  readonly falq_vt_selection_text: (
    handle: number,
    unwrap: number,
    outPtr: number,
    outCap: number,
  ) => number;
}

const ABI_VERSION = 2;
/** jsdiff's `FILE_HEADERS_ONLY`: `---` and `+++` lines without an `Index:` line. */
const BDIFF_FILE_HEADERS = 4;
const MAX_RETAINED_SCRATCH_BYTES = 1 << 20;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

let compute: FalqComputeExports | null = null;
let loading: Promise<FalqComputeExports | null> | null = null;

/**
 * A WebAssembly buffer reused across calls. Reserving can grow the memory, which detaches every
 * view, so make views only after the last reservation and the call that fills them.
 */
class Scratch {
  private ptr = 0;
  private capacity = 0;

  reserve(ex: FalqComputeExports, bytes: number): number {
    if (bytes <= this.capacity) return this.ptr;
    this.release(ex);
    let capacity = 4096;
    while (capacity < bytes) capacity *= 2;
    const ptr = ex.blood_alloc(capacity, 16) >>> 0;
    if (ptr === 0) throw new RangeError("Out of WebAssembly memory");
    this.ptr = ptr;
    this.capacity = capacity;
    return ptr;
  }

  /** Gives an unusually large buffer back, so one huge input does not hold memory for good. */
  trim(ex: FalqComputeExports): void {
    if (this.capacity > MAX_RETAINED_SCRATCH_BYTES) this.release(ex);
  }

  private release(ex: FalqComputeExports): void {
    if (this.ptr !== 0) ex.blood_free(this.ptr, this.capacity);
    this.ptr = 0;
    this.capacity = 0;
  }
}

const input = new Scratch();
const output = new Scratch();
const frameBuffer = new Scratch();
const runBuffer = new Scratch();

/** Writes `parts` back to back into the input buffer and returns a pointer and length for each. */
function writeInput(ex: FalqComputeExports, parts: ReadonlyArray<string | Uint8Array>): number[] {
  // One UTF-16 unit takes at most three UTF-8 bytes.
  const capacity = parts.reduce(
    (total, part) => total + (typeof part === "string" ? part.length * 3 : part.length),
    0,
  );
  const base = input.reserve(ex, capacity);
  const view = new Uint8Array(ex.memory.buffer, base, capacity);
  const spans: number[] = [];
  let used = 0;
  for (const part of parts) {
    let length = part.length;
    if (typeof part === "string") length = encoder.encodeInto(part, view.subarray(used)).written;
    else view.set(part, used);
    spans.push(base + used, length);
    used += length;
  }
  return spans;
}

/** Runs `call`, which returns the size it needs, again with a larger buffer when it did not fit. */
function readOutput(
  ex: FalqComputeExports,
  call: (outPtr: number, outCap: number) => number | bigint,
  expected = 4096,
): Uint8Array | null {
  let ptr = output.reserve(ex, expected);
  let length = Number(call(ptr, expected));
  if (length > expected) {
    const needed = length;
    ptr = output.reserve(ex, needed);
    length = Number(call(ptr, needed));
    if (length > needed) return null;
  }
  return length < 0 ? null : new Uint8Array(ex.memory.buffer, ptr, length);
}

function readText(
  ex: FalqComputeExports,
  call: (outPtr: number, outCap: number) => number | bigint,
  expected?: number,
): string | null {
  const bytes = readOutput(ex, call, expected);
  const text = bytes && decoder.decode(bytes);
  output.trim(ex);
  return text;
}

async function loadFalqCompute(priority: "high" | "low" = "high"): Promise<FalqComputeExports | null> {
  try {
    const response = await fetch(wasmUrl, { priority });
    if (!response.ok) return null;
    const isWasm = response.headers.get("content-type")?.startsWith("application/wasm") ?? false;
    const { instance } = isWasm
      ? await WebAssembly.instantiateStreaming(response)
      : await WebAssembly.instantiate(await response.arrayBuffer());
    const ex = instance.exports as unknown as FalqComputeExports;
    ex.__wasm_call_ctors?.();
    if (ex.falq_wasm_abi_version() !== ABI_VERSION) return null;
    compute = ex;
    return ex;
  } catch {
    return null;
  }
}

/**
 * Loads the module once, in the background; resolves to `null` when it cannot. Until then every
 * `blood*` function returns `null` and its caller falls back. A failed load is retried by the next
 * call.
 */
export function initFalqCompute(
  priority: "high" | "low" = "high",
): Promise<FalqComputeExports | null> {
  loading ??= loadFalqCompute(priority).then((ex) => {
    if (!ex) loading = null;
    return ex;
  });
  return loading;
}

/** Eagerly preloads `falq-compute.wasm` at high priority (e.g. on terminal hover/focus). */
export function preloadFalqCompute(): void {
  if (compute !== null || loading !== null) return;
  void initFalqCompute("high");
}

let warmupScheduled = false;

/**
 * Warms up `falq-compute.wasm` in low-priority idle time well after boot, skipping metered/Save-Data
 * connections so boot bandwidth and main-thread time stay untouched.
 */
export function scheduleFalqComputeWarmup(delayMs = 600): void {
  if (warmupScheduled || compute !== null || loading !== null) return;
  if (typeof window === "undefined") return;
  const connection = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
  if (connection?.saveData) return;
  warmupScheduled = true;
  window.setTimeout(() => {
    if (compute !== null || loading !== null) return;
    if (typeof requestIdleCallback === "function") {
      requestIdleCallback(() => void initFalqCompute("low"), { timeout: 5_000 });
    } else {
      void initFalqCompute("low");
    }
  }, delayMs);
}

export function bloodUnifiedDiff(
  oldFileName: string,
  newFileName: string,
  oldStr: string,
  newStr: string,
  context = 3,
): string | null {
  const ex = compute;
  if (!ex) {
    void initFalqCompute();
    return null;
  }
  const [aPtr, aLen, bPtr, bLen, oldPtr, oldLen, newPtr, newLen] = writeInput(ex, [
    oldFileName,
    newFileName,
    oldStr,
    newStr,
  ]) as [number, number, number, number, number, number, number, number];
  const patch = readText(ex, (outPtr, outCap) =>
    ex.falq_diff_unified(
      aPtr,
      aLen,
      bPtr,
      bLen,
      oldPtr,
      oldLen,
      newPtr,
      newLen,
      0,
      0,
      0,
      0,
      context,
      BDIFF_FILE_HEADERS,
      outPtr,
      outCap,
    ),
  );
  input.trim(ex);
  return patch;
}

/**
 * Ranks all `candidates` in one WebAssembly call and returns up to `topK`, best first. `null` when
 * the module is not loaded or a candidate holds the NUL that separates them.
 */
export function bloodFuzzyRankBatch(
  needle: string,
  candidates: readonly string[],
  topK: number,
): FuzzyBatchMatch[] | null {
  const ex = compute;
  if (!ex) {
    void initFalqCompute();
    return null;
  }
  const limit = Math.min(topK, candidates.length);
  if (limit <= 0) return [];
  const items = candidates.join("\0");
  let separators = 0;
  for (let at = items.indexOf("\0"); at !== -1; at = items.indexOf("\0", at + 1)) separators += 1;
  if (separators !== candidates.length - 1) return null;

  const [needlePtr, needleLen, itemsPtr, itemsLen] = writeInput(ex, [needle, items]) as [
    number,
    number,
    number,
    number,
  ];
  const indexPtr = output.reserve(ex, limit * 8);
  const scorePtr = indexPtr + limit * 4;
  const count = ex.falq_fuzzy_rank_batch(
    needlePtr,
    needleLen,
    itemsPtr,
    itemsLen,
    limit,
    indexPtr,
    scorePtr,
  );
  const indices = new Uint32Array(ex.memory.buffer, indexPtr, count);
  const scores = new Int32Array(ex.memory.buffer, scorePtr, count);
  const matches: FuzzyBatchMatch[] = [];
  // The matcher scores higher for better; the search helpers rank lower first.
  for (let at = 0; at < count; at += 1) matches.push({ index: indices[at]!, score: -scores[at]! });
  input.trim(ex);
  output.trim(ex);
  return matches;
}

/** A terminal exists only once the module has loaded, so its handle proves `compute` is set. */
function vt(): FalqComputeExports {
  if (!compute) throw new Error("falq-compute.wasm is not loaded");
  return compute;
}

const META_BYTES = VT_META_WORDS * 4;
const NO_BYTES = new Uint8Array(0);
/** Far more than the clusters the engine keeps can fill; ends the retries if a read keeps failing. */
const MAX_ROW_TEXT_BYTES = 1 << 20;
let frame: BloodVtFrame | null = null;
let runViews: { readonly runs: Uint32Array; readonly text: Uint8Array } | null = null;

function feedBytes(handle: number, bytes: Uint8Array): void {
  const ex = vt();
  const ptr = input.reserve(ex, bytes.length);
  new Uint8Array(ex.memory.buffer, ptr, bytes.length).set(bytes);
  ex.falq_vt_feed(handle, ptr, bytes.length);
  input.trim(ex);
}

export const vtBackend: BloodVtBackend = {
  ensureReady: async () => (await initFalqCompute()) !== null,
  create: (cols, rows) => vt().falq_vt_new(cols, rows),
  free: (handle) => {
    vt().falq_vt_free(handle);
  },
  feedBytes,
  feed: (handle, data) => {
    if (typeof data !== "string") return feedBytes(handle, data);
    const ex = vt();
    const [ptr, length] = writeInput(ex, [data]) as [number, number];
    ex.falq_vt_feed(handle, ptr, length);
    input.trim(ex);
  },
  resize: (handle, cols, rows) => {
    vt().falq_vt_resize(handle, cols, rows);
  },
  reset: (handle) => {
    vt().falq_vt_reset(handle);
  },
  setTheme: (handle, foreground, background, cursor) => {
    vt().falq_vt_set_theme(handle, foreground, background, cursor);
  },
  scroll: (handle, deltaRows) => {
    vt().falq_vt_scroll(handle, deltaRows);
  },
  scrollToBottom: (handle) => {
    vt().falq_vt_scroll_to_bottom(handle);
  },
  endSynchronizedOutput: (handle) => {
    vt().falq_vt_end_sync(handle);
  },
  readMeta: (handle) => {
    const ex = vt();
    const ptr = output.reserve(ex, META_BYTES);
    if (ex.falq_vt_read_meta(handle, ptr) === 0) return null;
    return new Uint32Array(ex.memory.buffer, ptr, VT_META_WORDS);
  },
  readFrame: (handle, cols, rows) => {
    const ex = vt();
    const cellWords = cols * rows * VT_CELL_WORDS;
    const cellBytes = cellWords * 4;
    const cellsPtr = frameBuffer.reserve(ex, cellBytes + META_BYTES + rows);
    const metaPtr = cellsPtr + cellBytes;
    const dirtyPtr = metaPtr + META_BYTES;
    if (ex.falq_vt_read_frame(handle, cellsPtr, cellWords, dirtyPtr, metaPtr) < 0) return null;
    const { buffer } = ex.memory;
    // The same views serve every frame until the grid changes or the memory moves.
    if (
      frame?.cells.buffer !== buffer ||
      frame.cells.byteOffset !== cellsPtr ||
      frame.cells.length !== cellWords ||
      frame.dirtyRows.length !== rows
    ) {
      frame = {
        cells: new Uint32Array(buffer, cellsPtr, cellWords),
        meta: new Uint32Array(buffer, metaPtr, VT_META_WORDS),
        dirtyRows: new Uint8Array(buffer, dirtyPtr, rows),
      };
    }
    return frame;
  },
  readRuns: (handle, row, cols) => {
    const ex = vt();
    const runWords = cols * VT_RUN_WORDS;
    for (let textBytes = cols * 4; textBytes <= MAX_ROW_TEXT_BYTES; textBytes *= 4) {
      const runsPtr = runBuffer.reserve(ex, runWords * 4 + textBytes);
      const textPtr = runsPtr + runWords * 4;
      const count = ex.falq_vt_read_runs(handle, row, runsPtr, runWords, textPtr, textBytes);
      if (count < 0) continue;
      const { buffer } = ex.memory;
      if (
        runViews?.runs.buffer !== buffer ||
        runViews.runs.byteOffset !== runsPtr ||
        runViews.runs.length !== runWords ||
        runViews.text.length !== textBytes
      ) {
        runViews = {
          runs: new Uint32Array(buffer, runsPtr, runWords),
          text: new Uint8Array(buffer, textPtr, textBytes),
        };
      }
      return { count, runs: runViews.runs, text: runViews.text };
    }
    return null;
  },
  grapheme: (handle, col, row) =>
    readText(vt(), (ptr, cap) => vt().falq_vt_grapheme(handle, col, row, ptr, cap)) ?? "",
  takeReplies: (handle) =>
    readText(vt(), (ptr, cap) => vt().falq_vt_take_replies(handle, ptr, cap)) ?? "",
  takeOscEvents: (handle) =>
    readOutput(vt(), (ptr, cap) => vt().falq_vt_take_osc_events(handle, ptr, cap)) ?? NO_BYTES,
  promptRow: (handle, row, forward) => vt().falq_vt_prompt_row(handle, row, forward ? 1 : 0),
  encodeMouse: (handle, button, col, row, kind, mods) =>
    readOutput(vt(), (ptr, cap) =>
      vt().falq_vt_encode_mouse(handle, button, col, row, kind, mods, ptr, cap),
    ) ?? NO_BYTES,
  select: (handle, startCol, startRow, endCol, endRow) => {
    vt().falq_vt_select(handle, startCol, startRow, endCol, endRow);
  },
  clearSelection: (handle) => {
    vt().falq_vt_clear_selection(handle);
  },
  selection: (handle) => {
    const ex = vt();
    const ptr = output.reserve(ex, 16);
    if (ex.falq_vt_selection(handle, ptr, 4) === 0) return null;
    return new Uint32Array(ex.memory.buffer, ptr, 4);
  },
  selectionText: (handle, unwrap) =>
    readText(vt(), (ptr, cap) => vt().falq_vt_selection_text(handle, unwrap ? 1 : 0, ptr, cap)) ??
    "",
};

registerBloodVtBackend(vtBackend);
registerFuzzyBatchRanker(bloodFuzzyRankBatch);
