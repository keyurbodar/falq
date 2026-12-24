import { registerFuzzyScorer } from "@t3tools/shared/searchRanking";
import { registerBloodVtBackend, type BloodVtSnapshotJson } from "@t3tools/terminal-ghostty/runtime";
import wasmUrl from "../wasm/falq-compute.wasm?url";

interface FalqComputeExports {
  memory: WebAssembly.Memory;
  __wasm_call_ctors?: () => void;
  blood_alloc: (size: number, align: number) => number;
  blood_free: (ptr: number, size: number, align: number) => void;
  falq_wasm_abi_version: () => number;
  falq_diff_unified: (
    faPtr: number,
    faLen: number,
    fbPtr: number,
    fbLen: number,
    oldPtr: number,
    oldLen: number,
    newPtr: number,
    newLen: number,
    haPtr: number,
    haLen: number,
    hbPtr: number,
    hbLen: number,
    context: number,
    flags: number,
    outPtr: number,
    outCap: number,
  ) => bigint;
  falq_mermaid_render_svg: (
    srcPtr: number,
    srcLen: number,
    dark: number,
    outPtr: number,
    outCap: number,
  ) => bigint;
  falq_fuzzy_score: (
    needlePtr: number,
    needleLen: number,
    hayPtr: number,
    hayLen: number,
  ) => bigint;
  falq_vt_new: (rows: number, cols: number) => bigint;
  falq_vt_feed: (handle: bigint, dataPtr: number, dataLen: number) => bigint;
  falq_vt_resize: (handle: bigint, rows: number, cols: number) => bigint;
  falq_vt_reset: (handle: bigint) => bigint;
  falq_vt_snapshot_json: (handle: bigint, outPtr: number, outCap: number) => bigint;
  falq_vt_free: (handle: bigint) => void;
  falq_vt_render_plain: (
    rows: number,
    cols: number,
    dataPtr: number,
    dataLen: number,
    outPtr: number,
    outCap: number,
  ) => bigint;
  falq_ansi_strip: (
    dataPtr: number,
    dataLen: number,
    outPtr: number,
    outCap: number,
  ) => bigint;
  falq_pdf_page_count: (dataPtr: number, dataLen: number) => bigint;
  falq_pdf_extract_text: (
    dataPtr: number,
    dataLen: number,
    outPtr: number,
    outCap: number,
  ) => bigint;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

let exportsInstance: FalqComputeExports | null = null;
let loadPromise: Promise<FalqComputeExports | null> | null = null;

function allocBytes(ex: FalqComputeExports, bytes: Uint8Array): [number, number] {
  if (bytes.length === 0) return [0, 0];
  const ptr = ex.blood_alloc(bytes.length, 1);
  new Uint8Array(ex.memory.buffer, ptr, bytes.length).set(bytes);
  return [ptr, bytes.length];
}

function allocStr(ex: FalqComputeExports, text: string): [number, number] {
  if (!text) return [0, 0];
  return allocBytes(ex, enc.encode(text));
}

function freeBuf(ex: FalqComputeExports, ptr: number, len: number): void {
  if (ptr !== 0 && len > 0) ex.blood_free(ptr, len, 1);
}

function readSizedOutput(
  ex: FalqComputeExports,
  call: (outPtr: number, outCap: number) => bigint,
  initialCap = 4096,
): string | null {
  let cap = initialCap;
  let outPtr = ex.blood_alloc(cap, 1);
  try {
    let needed = Number(call(outPtr, cap));
    if (needed < 0) return null;
    if (needed === 0) return "";
    if (needed > cap) {
      freeBuf(ex, outPtr, cap);
      cap = needed;
      outPtr = ex.blood_alloc(cap, 1);
      needed = Number(call(outPtr, cap));
      if (needed < 0 || needed > cap) return null;
    }
    return dec.decode(new Uint8Array(ex.memory.buffer, outPtr, needed));
  } finally {
    freeBuf(ex, outPtr, cap);
  }
}

export function initFalqCompute(): Promise<FalqComputeExports | null> {
  if (exportsInstance) return Promise.resolve(exportsInstance);
  loadPromise ??= (async () => {
    try {
      const response = await fetch(wasmUrl);
      const result =
        typeof WebAssembly.instantiateStreaming === "function"
          ? await WebAssembly.instantiateStreaming(response).catch(async () => {
              const fallback = await fetch(wasmUrl);
              return WebAssembly.instantiate(await fallback.arrayBuffer());
            })
          : await WebAssembly.instantiate(await response.arrayBuffer());
      const ex = result.instance.exports as unknown as FalqComputeExports;
      ex.__wasm_call_ctors?.();
      if (ex.falq_wasm_abi_version() !== 1) return null;
      exportsInstance = ex;
      registerFuzzyScorer(bloodFuzzyScore);
      registerBloodVtBackend({
        ensureReady: async () => (await initFalqCompute()) !== null,
        vtNew: bloodVtNew,
        vtFeed: bloodVtFeed,
        vtResize: bloodVtResize,
        vtReset: bloodVtReset,
        vtSnapshot: bloodVtSnapshot,
        vtFree: bloodVtFree,
      });
      if (typeof window !== "undefined") {
        (window as unknown as Record<string, unknown>).__falqCompute = {
          ready: true,
          diff: bloodUnifiedDiff,
          mermaid: bloodRenderMermaidSvg,
          fuzzy: bloodFuzzyScore,
          vtPlain: bloodVtRenderPlain,
          vtNew: bloodVtNew,
          vtFeed: bloodVtFeed,
          vtSnapshot: bloodVtSnapshot,
          vtFree: bloodVtFree,
          ansiStrip: bloodAnsiStrip,
          pdfPageCount: bloodPdfPageCount,
          pdfExtractText: bloodPdfExtractText,
        };
      }
      return ex;
    } catch {
      return null;
    }
  })();
  return loadPromise;
}

export function isFalqComputeReady(): boolean {
  return exportsInstance !== null;
}

const BDIFF_FILE_HEADERS = 4;

export function bloodUnifiedDiff(
  oldFileName: string,
  newFileName: string,
  oldStr: string,
  newStr: string,
  context = 3,
): string | null {
  const ex = exportsInstance;
  if (!ex) return null;
  const [faP, faL] = allocStr(ex, oldFileName);
  const [fbP, fbL] = allocStr(ex, newFileName);
  const [oldP, oldL] = allocStr(ex, oldStr);
  const [newP, newL] = allocStr(ex, newStr);
  try {
    return readSizedOutput(
      ex,
      (outPtr, outCap) =>
        ex.falq_diff_unified(
          faP,
          faL,
          fbP,
          fbL,
          oldP,
          oldL,
          newP,
          newL,
          0,
          0,
          0,
          0,
          context,
          BDIFF_FILE_HEADERS,
          outPtr,
          outCap,
        ),
      Math.max(4096, oldL + newL + 512),
    );
  } finally {
    freeBuf(ex, faP, faL);
    freeBuf(ex, fbP, fbL);
    freeBuf(ex, oldP, oldL);
    freeBuf(ex, newP, newL);
  }
}

export function bloodRenderMermaidSvg(source: string, dark: boolean): string | null {
  const ex = exportsInstance;
  if (!ex) return null;
  const [srcP, srcL] = allocStr(ex, source);
  try {
    return readSizedOutput(
      ex,
      (outPtr, outCap) => ex.falq_mermaid_render_svg(srcP, srcL, dark ? 1 : 0, outPtr, outCap),
      32768,
    );
  } finally {
    freeBuf(ex, srcP, srcL);
  }
}

export function bloodFuzzyScore(needle: string, haystack: string): number | null {
  const ex = exportsInstance;
  if (!ex) return null;
  const [nP, nL] = allocStr(ex, needle);
  const [hP, hL] = allocStr(ex, haystack);
  try {
    const score = Number(ex.falq_fuzzy_score(nP, nL, hP, hL));
    return score < 0 ? null : score;
  } finally {
    freeBuf(ex, nP, nL);
    freeBuf(ex, hP, hL);
  }
}

export function bloodVtNew(rows: number, cols: number): bigint {
  const ex = exportsInstance;
  if (!ex) return 0n;
  return ex.falq_vt_new(rows, cols);
}

export function bloodVtFeed(handle: bigint, data: string | Uint8Array): void {
  const ex = exportsInstance;
  if (!ex || handle === 0n) return;
  const bytes = typeof data === "string" ? enc.encode(data) : data;
  const [p, l] = allocBytes(ex, bytes);
  try {
    ex.falq_vt_feed(handle, p, l);
  } finally {
    freeBuf(ex, p, l);
  }
}

export function bloodVtResize(handle: bigint, rows: number, cols: number): void {
  const ex = exportsInstance;
  if (!ex || handle === 0n) return;
  ex.falq_vt_resize(handle, rows, cols);
}

export function bloodVtReset(handle: bigint): void {
  const ex = exportsInstance;
  if (!ex || handle === 0n) return;
  ex.falq_vt_reset(handle);
}

export function bloodVtSnapshot(handle: bigint): BloodVtSnapshotJson | null {
  const ex = exportsInstance;
  if (!ex || handle === 0n) return null;
  const raw = readSizedOutput(
    ex,
    (outPtr, outCap) => ex.falq_vt_snapshot_json(handle, outPtr, outCap),
    16384,
  );
  if (!raw) return null;
  try {
    return JSON.parse(raw) as BloodVtSnapshotJson;
  } catch {
    return null;
  }
}

export function bloodVtFree(handle: bigint): void {
  const ex = exportsInstance;
  if (!ex || handle === 0n) return;
  ex.falq_vt_free(handle);
}

export function bloodVtRenderPlain(rows: number, cols: number, data: string): string | null {
  const ex = exportsInstance;
  if (!ex) return null;
  const [dP, dL] = allocStr(ex, data);
  try {
    return readSizedOutput(
      ex,
      (outPtr, outCap) => ex.falq_vt_render_plain(rows, cols, dP, dL, outPtr, outCap),
      Math.max(4096, rows * cols * 2),
    );
  } finally {
    freeBuf(ex, dP, dL);
  }
}

export function bloodAnsiStrip(data: string): string | null {
  const ex = exportsInstance;
  if (!ex) return null;
  const [dP, dL] = allocStr(ex, data);
  try {
    return readSizedOutput(
      ex,
      (outPtr, outCap) => ex.falq_ansi_strip(dP, dL, outPtr, outCap),
      Math.max(1024, dL + 64),
    );
  } finally {
    freeBuf(ex, dP, dL);
  }
}

export function bloodPdfPageCount(data: Uint8Array): number | null {
  const ex = exportsInstance;
  if (!ex) return null;
  const [p, l] = allocBytes(ex, data);
  try {
    const n = Number(ex.falq_pdf_page_count(p, l));
    return n < 0 ? null : n;
  } finally {
    freeBuf(ex, p, l);
  }
}

export function bloodPdfExtractText(data: Uint8Array): string | null {
  const ex = exportsInstance;
  if (!ex) return null;
  const [p, l] = allocBytes(ex, data);
  try {
    return readSizedOutput(
      ex,
      (outPtr, outCap) => ex.falq_pdf_extract_text(p, l, outPtr, outCap),
      Math.max(8192, l),
    );
  } finally {
    freeBuf(ex, p, l);
  }
}
