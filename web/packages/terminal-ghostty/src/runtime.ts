/** Word offsets in a frame's metadata; `falq-web-wasm/compute.blood` writes them. */
export const VT_META = {
  cols: 0,
  rows: 1,
  cursorX: 2,
  /** `0xffffffff` while the cursor is scrolled out of view. */
  cursorY: 3,
  cursorVisible: 4,
  cursorStyle: 5,
  scrollbackLength: 6,
  /** Rows the viewport is scrolled up from the bottom. */
  scrollOffset: 7,
  flags: 8,
} as const;
export const VT_META_WORDS = 9;

export const VT_FLAG = {
  applicationCursorKeys: 1 << 0,
  mouseTracking: 1 << 1,
  bracketedPaste: 1 << 2,
  synchronizedOutput: 1 << 3,
  alternateScreen: 1 << 4,
  dirtyAll: 1 << 5,
  mouseAnyEvent: 1 << 6,
  cursorBlink: 1 << 7,
  /** Mouse reports take pixels instead of cells. */
  mousePixels: 1 << 8,
  focusEvents: 1 << 9,
} as const;

/** `u32` words per cell: codepoint, foreground, background, attributes and width. */
export const VT_CELL_WORDS = 4;

/** Bits of a cell's last word. */
export const VT_CELL = {
  bold: 1 << 0,
  italic: 1 << 2,
  underline: 1 << 3,
  reverse: 1 << 5,
  hidden: 1 << 6,
  strike: 1 << 7,
  undercurl: 1 << 8,
  overline: 1 << 9,
  widthShift: 16,
  /** The first word is only the base of a cluster; read its text with `grapheme`. */
  grapheme: 1 << 18,
  /** On a row's first cell: the row soft-wraps onto the next one. */
  rowWraps: 1 << 19,
  /** On a row's first cell: the row continues the one above it. */
  rowContinues: 1 << 20,
} as const;

/**
 * Views over WebAssembly memory, valid only until the next backend call. `cells` holds just the
 * rows whose `dirtyRows` byte is 1, each at `row * cols * VT_CELL_WORDS`.
 */
export interface BloodVtFrame {
  readonly meta: Uint32Array;
  readonly cells: Uint32Array;
  readonly dirtyRows: Uint8Array;
}

/** Terminals live in WebAssembly under a handle; 0 is never one. */
export interface BloodVtBackend {
  ensureReady: () => Promise<boolean>;
  create: (cols: number, rows: number) => number;
  free: (handle: number) => void;
  feed: (handle: number, data: string | Uint8Array) => void;
  resize: (handle: number, cols: number, rows: number) => void;
  reset: (handle: number) => void;
  /** Colors are `0xRRGGBB`. */
  setTheme: (handle: number, foreground: number, background: number, cursor: number) => void;
  /** Negative goes back into the scrollback. */
  scroll: (handle: number, deltaRows: number) => void;
  scrollToBottom: (handle: number) => void;
  endSynchronizedOutput: (handle: number) => void;
  /** Leaves the dirty rows for the next frame. */
  readMeta: (handle: number) => Uint32Array | null;
  /** Reads the rows that changed since the last frame. */
  readFrame: (handle: number, cols: number, rows: number) => BloodVtFrame | null;
  grapheme: (handle: number, col: number, row: number) => string;
  /** What the terminal answers to the program's queries, removed as it is read. */
  takeReplies: (handle: number) => string;
  encodeMouse: (
    handle: number,
    button: number,
    col: number,
    row: number,
    kind: number,
    mods: number,
  ) => Uint8Array | null;
  /** Rows count from the oldest scrollback row. */
  select: (
    handle: number,
    startCol: number,
    startRow: number,
    endCol: number,
    endRow: number,
  ) => void;
  clearSelection: (handle: number) => void;
  /** Start column, start row, end column, end row. */
  selection: (handle: number) => Uint32Array | null;
  selectionText: (handle: number, unwrap: boolean) => string;
}

let registeredBackend: BloodVtBackend | null = null;
let registeredBackendLoader: (() => Promise<BloodVtBackend | void>) | null = null;
let loadingBackend: Promise<void> | null = null;

export function registerBloodVtBackend(backend: BloodVtBackend | null): void {
  registeredBackend = backend;
}

export function registerBloodVtBackendLoader(
  loader: (() => Promise<BloodVtBackend | void>) | null,
): void {
  registeredBackendLoader = loader;
  loadingBackend = null;
}

export class GhosttyRuntime {
  readonly backend: BloodVtBackend;

  private constructor(backend: BloodVtBackend) {
    this.backend = backend;
  }

  static async load(): Promise<GhosttyRuntime> {
    if (!registeredBackend && registeredBackendLoader) {
      loadingBackend ??= registeredBackendLoader()
        .then((backend) => {
          if (backend) registeredBackend = backend;
        })
        .catch(() => undefined)
        .finally(() => {
          loadingBackend = null;
        });
      await loadingBackend;
    }
    if (!registeredBackend || !(await registeredBackend.ensureReady())) {
      throw new Error("The terminal engine failed to load");
    }
    return new GhosttyRuntime(registeredBackend);
  }
}
