import {
  GhosttyRuntime,
  VT_CELL,
  VT_CELL_WORDS,
  VT_FLAG,
  VT_META,
  VT_OSC,
  VT_OSC_HEADER_BYTES,
  VT_RUN,
  VT_RUN_KIND,
  VT_RUN_WORDS,
} from "./runtime";

export const GHOSTTY_CELL_WIDE = {
  narrow: 0,
  wide: 1,
  spacerTail: 2,
  spacerHead: 3,
} as const;

export interface GhosttyColor {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

export interface GhosttyTheme {
  readonly foreground: GhosttyColor;
  readonly background: GhosttyColor;
  readonly cursor: GhosttyColor;
  readonly palette?: readonly GhosttyColor[];
  readonly selectionBackground?: string;
}

export interface GhosttyCell {
  readonly text: string;
  readonly wide: number;
  readonly foreground: GhosttyColor;
  readonly background: GhosttyColor;
  readonly bold: boolean;
  readonly italic: boolean;
  readonly invisible: boolean;
  readonly strikethrough: boolean;
  readonly overline: boolean;
  readonly underline: boolean;
  readonly underlineColor?: GhosttyColor;
  readonly selected: boolean;
}

export interface GhosttyRow {
  /** Built from the row's runs when first read; drawing a frame does not need it. */
  readonly cells: readonly GhosttyCell[];
  readonly text: string;
  readonly isWrapContinuation: boolean;
  readonly wrapsToNext: boolean;
  /** `cells.length`, without building the cells. */
  readonly width?: number;
  /** The text a reader sees: every blank or concealed column is a space, trailing ones included. */
  readonly visibleText?: string;
}

/** Neighboring columns that share a style. */
export interface GhosttyRun {
  readonly start: number;
  readonly length: number;
  /** One of `VT_RUN_KIND`. */
  readonly kind: number;
  readonly text: string;
  /** One UTF-16 unit of `text` per column, none of them a glyph the renderer draws itself. */
  readonly ascii: boolean;
  readonly foreground: GhosttyColor;
  readonly background: GhosttyColor;
  readonly bold: boolean;
  readonly italic: boolean;
  readonly invisible: boolean;
  readonly strikethrough: boolean;
  readonly overline: boolean;
  readonly underline: boolean;
  readonly underlineColor?: GhosttyColor | undefined;
}

/** What the renderer draws of a row. */
export interface GhosttyRunRow {
  readonly runs: readonly GhosttyRun[];
  readonly selected: SelectedSpan | null;
}

/** What a program tells the terminal's host through OSC 52, 133 and 9;4. */
export type GhosttyTerminalEvent =
  | { readonly type: "clipboard"; readonly text: string }
  | { readonly type: "prompt"; readonly mark: "prompt" | "command" | "output" }
  | { readonly type: "prompt"; readonly mark: "end"; readonly exitCode: number | null }
  | { readonly type: "progress"; readonly progress: GhosttyProgress | null };

export interface GhosttyProgress {
  readonly state: "normal" | "error" | "indeterminate" | "paused";
  /** 0 to 100, or `null` when the program gave none. */
  readonly percent: number | null;
}

export interface GhosttySnapshot {
  readonly cols: number;
  readonly rows: number;
  readonly foreground: GhosttyColor;
  readonly background: GhosttyColor;
  readonly cursor: GhosttyColor;
  readonly cursorX: number;
  readonly cursorY: number;
  readonly cursorVisible: boolean;
  readonly cursorBlinking: boolean;
  readonly cursorStyle: number;
  readonly dirtyRows: ReadonlySet<number>;
  readonly rowData: readonly GhosttyRow[];
  /** `rowData` as runs. Without it the renderer derives them from the cells. */
  readonly runRows?: readonly GhosttyRunRow[];
}

export interface GhosttySelectionRange {
  readonly viewport: {
    readonly start: { readonly x: number; readonly y: number };
    readonly end: { readonly x: number; readonly y: number };
  };
  readonly screen: {
    readonly start: { readonly x: number; readonly y: number };
    readonly end: { readonly x: number; readonly y: number };
  };
}

export interface GhosttyScrollbar {
  readonly total: number;
  readonly offset: number;
  readonly len: number;
}

export interface GhosttyPointInput {
  readonly x: number;
  readonly y: number;
  readonly tag?: 0 | 1 | 2 | 3;
}

export interface GhosttyMouseInput {
  readonly action: "press" | "release" | "motion";
  /** 1 left, 2 right, 3 middle, 4 to 7 wheel up, down, left and right, 8 back, 9 forward. */
  readonly button: number | null;
  /** 1 shift, 2 ctrl, 4 alt, 8 super. */
  readonly mods: number;
  /** CSS pixels from the canvas's top left corner. */
  readonly x: number;
  readonly y: number;
  readonly screenWidth: number;
  readonly screenHeight: number;
  readonly cellWidth: number;
  readonly cellHeight: number;
  readonly cols: number;
  readonly rows: number;
  readonly paddingLeft: number;
  readonly paddingRight: number;
  readonly paddingTop: number;
  readonly paddingBottom: number;
  readonly anyButtonPressed: boolean;
}

export interface GhosttyMouseReport {
  readonly data: string;
  /** `data` holds raw bytes, one per character, that are not UTF-8 text. */
  readonly binary: boolean;
}

const SYNCHRONIZED_OUTPUT_END = "\x1b[?2026l";
const NO_MOUSE_REPORT: GhosttyMouseReport = { data: "", binary: false };
const MOUSE_KIND = { press: 0, release: 1, motion: 2 } as const;

const DEFAULT_ANSI_16: readonly GhosttyColor[] = [
  { r: 0, g: 0, b: 0 },
  { r: 205, g: 49, b: 49 },
  { r: 13, g: 188, b: 121 },
  { r: 229, g: 229, b: 16 },
  { r: 36, g: 114, b: 200 },
  { r: 188, g: 63, b: 188 },
  { r: 17, g: 168, b: 205 },
  { r: 229, g: 229, b: 229 },
  { r: 102, g: 102, b: 102 },
  { r: 241, g: 76, b: 76 },
  { r: 35, g: 209, b: 139 },
  { r: 245, g: 245, b: 67 },
  { r: 59, g: 142, b: 234 },
  { r: 214, g: 112, b: 214 },
  { r: 41, g: 184, b: 219 },
  { r: 255, g: 255, b: 255 },
];

function indexedColor(idx: number, palette?: readonly GhosttyColor[]): GhosttyColor {
  if (idx < 16) return palette?.[idx] ?? DEFAULT_ANSI_16[idx]!;
  if (idx < 232) {
    const n = idx - 16;
    const b = n % 6;
    const g = Math.floor(n / 6) % 6;
    const r = Math.floor(n / 36);
    const ch = (v: number) => (v === 0 ? 0 : 55 + v * 40);
    return { r: ch(r), g: ch(g), b: ch(b) };
  }
  const gray = 8 + (idx - 232) * 10;
  return { r: gray, g: gray, b: gray };
}

function packColor(color: GhosttyColor): number {
  return (color.r << 16) | (color.g << 8) | color.b;
}

const PROMPT_MARKS = ["prompt", "command", "output"] as const;
const PROGRESS_STATES = [null, "normal", "error", "indeterminate", "paused"] as const;
const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });
const strictUtf8 = new TextDecoder("utf-8", { fatal: true });

/** Decodes everything at once: the bytes are gone by the next backend call. */
function decodeOscEvents(bytes: Uint8Array): GhosttyTerminalEvent[] {
  const events: GhosttyTerminalEvent[] = [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 0;
  while (at + VT_OSC_HEADER_BYTES <= bytes.length) {
    const first = view.getUint8(at + 1);
    const second = view.getUint8(at + 2);
    const payload = at + VT_OSC_HEADER_BYTES;
    const length = view.getUint32(at + 4, true);
    switch (view.getUint8(at)) {
      case VT_OSC.clipboard:
        // PRIMARY and the cut buffers have no browser counterpart, and clearing is not a copy.
        if (first === 1 && length > 0) {
          try {
            const text = strictUtf8.decode(bytes.subarray(payload, payload + length));
            events.push({ type: "clipboard", text });
          } catch {}
        }
        break;
      case VT_OSC.prompt: {
        const mark = PROMPT_MARKS[first];
        events.push(
          mark
            ? { type: "prompt", mark }
            : {
                type: "prompt",
                mark: "end",
                exitCode: second === 1 ? view.getInt32(payload, true) : null,
              },
        );
        break;
      }
      case VT_OSC.progress: {
        const state = PROGRESS_STATES[first] ?? null;
        events.push({
          type: "progress",
          progress: state && { state, percent: second === 255 ? null : second },
        });
        break;
      }
    }
    at = payload + length;
  }
  return events;
}

/** The columns of a row that are selected, both included. */
type SelectedSpan = readonly [start: number, end: number];

function sameSpan(left: SelectedSpan | null, right: SelectedSpan | null): boolean {
  return left?.[0] === right?.[0] && left?.[1] === right?.[1];
}

export function ghosttyColorsEqual(left: GhosttyColor, right: GhosttyColor): boolean {
  return left.r === right.r && left.g === right.g && left.b === right.b;
}

/** A row as decoded, before the selection. */
interface PlainRow {
  readonly runs: readonly GhosttyRun[];
  readonly width: number;
  readonly text: string;
  readonly visibleText: string;
  readonly isWrapContinuation: boolean;
  readonly wrapsToNext: boolean;
}

const EMPTY_ROW: PlainRow = {
  runs: [],
  width: 0,
  text: "",
  visibleText: "",
  isWrapContinuation: false,
  wrapsToNext: false,
};

function cellsOfRuns({ runs, selected }: GhosttyRunRow): GhosttyCell[] {
  const cells: GhosttyCell[] = [];
  for (const run of runs) {
    const { foreground, background, bold, italic, invisible } = run;
    const { strikethrough, overline, underline } = run;
    let cell: GhosttyCell | null = null;
    const push = (text: string, wide: number) => {
      const x = cells.length;
      const isSelected = selected !== null && x >= selected[0] && x <= selected[1];
      // Neighbors that are alike share a cell object.
      if (cell?.text !== text || cell.wide !== wide || cell.selected !== isSelected) {
        cell = {
          text,
          wide,
          foreground,
          background,
          bold,
          italic,
          invisible,
          strikethrough,
          overline,
          underline,
          selected: isSelected,
        };
      }
      cells.push(cell);
    };
    if (run.kind === VT_RUN_KIND.text) {
      for (const character of run.text) push(character, GHOSTTY_CELL_WIDE.narrow);
      continue;
    }
    // Only a spacer reports its width; a wide glyph is known by the spacer after it.
    let rest: number = GHOSTTY_CELL_WIDE.narrow;
    if (run.kind === VT_RUN_KIND.wide || run.kind === VT_RUN_KIND.spacerTail) {
      rest = GHOSTTY_CELL_WIDE.spacerTail;
    } else if (run.kind === VT_RUN_KIND.spacerHead) rest = GHOSTTY_CELL_WIDE.spacerHead;
    const end = run.start + run.length;
    if (run.text !== "") push(run.text, GHOSTTY_CELL_WIDE.narrow);
    while (cells.length < end) push("", rest);
  }
  return cells;
}

function visibleRunText(runs: readonly GhosttyRun[]): string {
  let text = "";
  for (const { invisible, kind, length, text: runText } of runs) {
    text += invisible || kind === VT_RUN_KIND.blank ? " ".repeat(length) : runText;
  }
  return text;
}

/** One character per byte. */
function latin1(bytes: Uint8Array): string {
  let text = "";
  for (let at = 0; at < bytes.length; at += 8192) {
    text += String.fromCharCode(...bytes.subarray(at, at + 8192));
  }
  return text;
}

function rowWithSelection(plain: PlainRow, runRow: GhosttyRunRow): GhosttyRow {
  let cells: GhosttyCell[] | null = null;
  return {
    get cells() {
      return (cells ??= cellsOfRuns(runRow));
    },
    text: plain.text,
    isWrapContinuation: plain.isWrapContinuation,
    wrapsToNext: plain.wrapsToNext,
    width: plain.width,
    visibleText: plain.visibleText,
  };
}

export class GhosttyTerminalCore {
  private readonly runtime: GhosttyRuntime;
  private readonly onReply: ((data: string) => void) | undefined;
  private readonly onEvent: ((event: GhosttyTerminalEvent) => void) | undefined;
  private handle: number;
  private cols: number;
  private rows: number;
  private theme: GhosttyTheme;
  /** The decoded rows, without the selection. */
  private plainRows: PlainRow[] = [];
  /** `plainRows` with the selection applied; replaced, never edited, once a snapshot has it. */
  private rowData: GhosttyRow[] = [];
  /** `rowData` for the renderer; replaced along with it. */
  private runRows: GhosttyRunRow[] = [];
  private selectedSpans: Array<SelectedSpan | null> = [];
  /** The end of the last write, too short to hold a whole `SYNCHRONIZED_OUTPUT_END`. */
  private writtenTail = "";
  private readonly colors = new Map<number, GhosttyColor>();

  private constructor(
    runtime: GhosttyRuntime,
    cols: number,
    rows: number,
    theme: GhosttyTheme,
    onReply: ((data: string) => void) | undefined,
    onEvent: ((event: GhosttyTerminalEvent) => void) | undefined,
  ) {
    this.runtime = runtime;
    this.onReply = onReply;
    this.onEvent = onEvent;
    this.cols = Math.max(1, cols);
    this.rows = Math.max(1, rows);
    this.theme = theme;
    this.handle = runtime.backend.create(this.cols, this.rows);
    if (this.handle === 0) throw new Error("The terminal engine is out of memory");
    this.setTheme(theme);
  }

  static async create(
    cols: number,
    rows: number,
    _cellWidth: number,
    _cellHeight: number,
    theme: GhosttyTheme,
    onReply?: (data: string) => void,
    onEvent?: (event: GhosttyTerminalEvent) => void,
  ): Promise<GhosttyTerminalCore> {
    const runtime = await GhosttyRuntime.load();
    return new GhosttyTerminalCore(runtime, cols, rows, theme, onReply, onEvent);
  }

  /** Feeds raw UTF-8/VT bytes directly to the backend without UTF-16 decode/re-encode. */
  feedBytes(bytes: Uint8Array, onSynchronizedOutputEnd?: () => void): void {
    this.write(bytes, onSynchronizedOutputEnd);
  }

  /** `onSynchronizedOutputEnd` runs when `data` closes a synchronized frame that was open. */
  write(data: string | Uint8Array, onSynchronizedOutputEnd?: () => void): void {
    if (this.handle === 0) return;
    const wasSynchronized = onSynchronizedOutputEnd !== undefined && this.isSynchronizedOutput();
    this.feed(data);
    // The marker is ASCII, so one character per byte finds it in raw output too. Only a write that
    // could end a frame has to be searched whole.
    const text =
      this.writtenTail +
      (typeof data === "string"
        ? data
        : latin1(wasSynchronized ? data : data.subarray(1 - SYNCHRONIZED_OUTPUT_END.length)));
    this.writtenTail = text.slice(1 - SYNCHRONIZED_OUTPUT_END.length);
    if (
      wasSynchronized &&
      // A frame that closes and reopens within one write still ended.
      (!this.isSynchronizedOutput() || text.includes(SYNCHRONIZED_OUTPUT_END))
    ) {
      onSynchronizedOutputEnd();
    }
    const replies = this.runtime.backend.takeReplies(this.handle);
    if (replies.length > 0) this.onReply?.(replies);
    if (this.onEvent) {
      let lastClipboard: GhosttyTerminalEvent | null = null;
      for (const event of decodeOscEvents(this.runtime.backend.takeOscEvents(this.handle))) {
        if (event.type === "clipboard") {
          lastClipboard = event;
          continue;
        }
        this.onEvent(event);
        if (this.handle === 0) return;
      }
      if (lastClipboard !== null && this.handle !== 0) {
        this.onEvent(lastClipboard);
      }
    }
  }

  private feed(data: string | Uint8Array): void {
    if (typeof data === "string") this.runtime.backend.feed(this.handle, data);
    else this.runtime.backend.feedBytes(this.handle, data);
  }

  resetAndWrite(data: string | Uint8Array): void {
    if (this.handle === 0) return;
    this.runtime.backend.reset(this.handle);
    this.writtenTail = "";
    if (data.length > 0) this.feed(data);
    // Replayed output holds queries that were answered, and copies and prompts that were reported,
    // when the program sent them. Progress is state, so the replay's last word on it counts.
    this.runtime.backend.takeReplies(this.handle);
    for (const event of decodeOscEvents(this.runtime.backend.takeOscEvents(this.handle))) {
      if (event.type === "progress") this.onEvent?.(event);
    }
  }

  resize(cols: number, rows: number, _cellWidth = 0, _cellHeight = 0): void {
    this.cols = Math.max(1, cols);
    this.rows = Math.max(1, rows);
    if (this.handle !== 0) this.runtime.backend.resize(this.handle, this.cols, this.rows);
  }

  setTheme(theme: GhosttyTheme): void {
    this.theme = theme;
    this.colors.clear();
    if (this.handle === 0) return;
    this.runtime.backend.setTheme(
      this.handle,
      packColor(theme.foreground),
      packColor(theme.background),
      packColor(theme.cursor),
    );
  }

  /** Negative goes back into the scrollback. */
  scroll(deltaRows: number): void {
    if (this.handle !== 0) this.runtime.backend.scroll(this.handle, deltaRows);
  }

  scrollToBottom(): void {
    if (this.handle !== 0) this.runtime.backend.scrollToBottom(this.handle);
  }

  private meta(field: keyof typeof VT_META): number {
    if (this.handle === 0) return 0;
    return this.runtime.backend.readMeta(this.handle)?.[VT_META[field]] ?? 0;
  }

  private hasFlag(flag: number): boolean {
    return (this.meta("flags") & flag) !== 0;
  }

  isViewportActive(): boolean {
    return this.meta("scrollOffset") === 0;
  }

  scrollbarState(): GhosttyScrollbar | null {
    const meta = this.handle === 0 ? null : this.runtime.backend.readMeta(this.handle);
    if (!meta) return null;
    const scrollback = meta[VT_META.scrollbackLength]!;
    const rows = meta[VT_META.rows]!;
    return {
      total: rows + scrollback,
      offset: scrollback - meta[VT_META.scrollOffset]!,
      len: rows,
    };
  }

  isMouseTracking(): boolean {
    return this.hasFlag(VT_FLAG.mouseTracking);
  }

  isMouseAnyEventTracking(): boolean {
    return this.hasFlag(VT_FLAG.mouseAnyEvent);
  }

  isSynchronizedOutput(): boolean {
    return this.hasFlag(VT_FLAG.synchronizedOutput);
  }

  endSynchronizedOutput(): void {
    if (this.handle !== 0) this.runtime.backend.endSynchronizedOutput(this.handle);
  }

  isAlternateScreen(): boolean {
    return this.hasFlag(VT_FLAG.alternateScreen);
  }

  isApplicationCursorKeys(): boolean {
    return this.hasFlag(VT_FLAG.applicationCursorKeys);
  }

  encodeKey(event: KeyboardEvent, action: "press" | "release" = "press"): string {
    if (action === "release") return "";
    if (event.ctrlKey && !event.altKey && !event.metaKey && event.key.length === 1) {
      const code = event.key.toUpperCase().charCodeAt(0);
      if (code >= 64 && code <= 95) return String.fromCharCode(code - 64);
    }
    switch (event.key) {
      case "Enter":
        return "\r";
      case "Backspace":
        return "\x7f";
      case "Tab":
        return event.shiftKey ? "\x1b[Z" : "\t";
      case "Escape":
        return "\x1b";
      case "ArrowUp":
        return this.cursorKey("A");
      case "ArrowDown":
        return this.cursorKey("B");
      case "ArrowRight":
        return this.cursorKey("C");
      case "ArrowLeft":
        return this.cursorKey("D");
      case "Home":
        return this.cursorKey("H");
      case "End":
        return this.cursorKey("F");
      case "Delete":
        return "\x1b[3~";
      case "PageUp":
        return "\x1b[5~";
      case "PageDown":
        return "\x1b[6~";
      default:
        return event.key.length === 1 && !event.ctrlKey && !event.metaKey ? event.key : "";
    }
  }

  private cursorKey(final: string): string {
    return (this.isApplicationCursorKeys() ? "\x1bO" : "\x1b[") + final;
  }

  encodePaste(data: string): string {
    if (!this.hasFlag(VT_FLAG.bracketedPaste)) return data.replace(/\r?\n/g, "\r");
    // Without its escapes, pasted text cannot close the bracket early.
    return `\x1b[200~${data.replaceAll("\x1b", "").replaceAll("\r\n", "\n")}\x1b[201~`;
  }

  encodeFocus(focused: boolean): string {
    if (!this.hasFlag(VT_FLAG.focusEvents)) return "";
    return focused ? "\x1b[I" : "\x1b[O";
  }

  encodeMouse(input: GhosttyMouseInput): GhosttyMouseReport {
    if (!this.isMouseTracking()) return NO_MOUSE_REPORT;
    const pixels = this.hasFlag(VT_FLAG.mousePixels);
    const position = (offset: number, size: number, count: number, space: number) => {
      // A grid shared with a wider client can reach past this canvas. The slack absorbs the
      // rounding of fractional cell sizes.
      const visible = Math.min(count, Math.floor(space / size + 1e-6));
      return pixels
        ? Math.round(Math.max(0, Math.min(offset, size * visible - 1)))
        : Math.max(0, Math.min(Math.floor(offset / size), visible - 1));
    };
    const bytes = this.runtime.backend.encodeMouse(
      this.handle,
      input.button ?? 0,
      position(
        input.x - input.paddingLeft,
        input.cellWidth,
        input.cols,
        input.screenWidth - input.paddingLeft - input.paddingRight,
      ),
      position(
        input.y - input.paddingTop,
        input.cellHeight,
        input.rows,
        input.screenHeight - input.paddingTop - input.paddingBottom,
      ),
      MOUSE_KIND[input.action],
      input.mods,
    );
    if (!bytes || bytes.length === 0) return NO_MOUSE_REPORT;
    return {
      data: String.fromCharCode(...bytes),
      binary: bytes.some((byte) => byte > 0x7f),
    };
  }

  /** The screen row of the viewport's first row. */
  private viewportTop(): number {
    return this.scrollbarState()?.offset ?? 0;
  }

  /** Points are in the viewport, or on the screen, scrollback included, with tag 2. */
  setSelection(anchor: GhosttyPointInput, end: GhosttyPointInput): void {
    if (this.handle === 0) return;
    const top = this.viewportTop();
    const screenRow = (point: GhosttyPointInput) => (point.tag === 2 ? point.y : point.y + top);
    this.runtime.backend.select(this.handle, anchor.x, screenRow(anchor), end.x, screenRow(end));
  }

  selectAll(): GhosttySelectionRange["screen"] | null {
    const total = this.scrollbarState()?.total;
    if (total === undefined) return null;
    this.setSelection({ x: 0, y: 0, tag: 2 }, { x: this.cols - 1, y: total - 1, tag: 2 });
    return this.selectionRange();
  }

  selectionRange(): GhosttySelectionRange["screen"] | null {
    const range = this.handle === 0 ? null : this.runtime.backend.selection(this.handle);
    if (!range) return null;
    return { start: { x: range[0]!, y: range[1]! }, end: { x: range[2]!, y: range[3]! } };
  }

  selectWord(col: number, row: number): GhosttySelectionRange | null {
    return this.selectInRow(row, col, col);
  }

  selectLine(_col: number, row: number): GhosttySelectionRange | null {
    return this.selectInRow(row, 0, this.cols - 1);
  }

  private selectInRow(row: number, start: number, end: number): GhosttySelectionRange | null {
    this.setSelection({ x: start, y: row }, { x: end, y: row });
    const screen = this.selectionRange();
    if (!screen) return null;
    return { viewport: { start: { x: start, y: row }, end: { x: end, y: row } }, screen };
  }

  /** The screen row of the nearest OSC 133 prompt above or below a screen row. */
  promptRow(row: number, direction: "previous" | "next"): number | null {
    if (this.handle === 0) return null;
    const found = this.runtime.backend.promptRow(this.handle, row, direction === "next");
    return found < 0 ? null : found;
  }

  hyperlinkAt(_col: number, _row: number): string | null {
    return null;
  }

  clearSelection(): void {
    if (this.handle !== 0) this.runtime.backend.clearSelection(this.handle);
  }

  private color(word: number, fallback: GhosttyColor): GhosttyColor {
    const tag = word >>> 24;
    if (tag === 0) return fallback;
    let color = this.colors.get(word);
    if (!color) {
      color =
        tag === 3
          ? { r: (word >>> 16) & 0xff, g: (word >>> 8) & 0xff, b: word & 0xff }
          : indexedColor(word & 0xff, this.theme.palette);
      // Truecolor output can name millions of colors; start over instead of keeping them all.
      if (this.colors.size >= 4096) this.colors.clear();
      this.colors.set(word, color);
    }
    return color;
  }

  /** Decodes one row's runs; reading them invalidates the frame. */
  private decodeRow(y: number, cols: number, rowBits: number): PlainRow {
    const packed = this.runtime.backend.readRuns(this.handle, y, cols);
    const runs: GhosttyRun[] = [];
    let text = "";
    let concealed = false;
    if (packed && packed.count > 0) {
      const { count, runs: words } = packed;
      const last = (count - 1) * VT_RUN_WORDS;
      const bytes = packed.text.subarray(0, words[last + 5]! + words[last + 6]!);
      // One decode for the row; its ASCII runs are slices of it.
      const decoded = bytes.length === 0 ? "" : utf8.decode(bytes);
      let unit = 0;
      for (let at = 0; at <= last; at += VT_RUN_WORDS) {
        const start = words[at]!;
        const length = words[at + 1]!;
        const flags = words[at + 4]!;
        const offset = words[at + 5]!;
        const size = words[at + 6]!;
        const kind = (flags >>> VT_RUN.kindShift) & VT_RUN.kindMask;
        const ascii = (flags & VT_RUN.ascii) !== 0;
        let runText = "";
        if (ascii) runText = decoded.slice(unit, unit + size);
        else if (size > 0) runText = utf8.decode(bytes.subarray(offset, offset + size));
        unit += runText.length;
        const front = this.color(words[at + 2]!, this.theme.foreground);
        const back = this.color(words[at + 3]!, this.theme.background);
        const reverse = (flags & VT_CELL.reverse) !== 0;
        const invisible = (flags & VT_CELL.hidden) !== 0;
        concealed ||= invisible;
        runs.push({
          start,
          length,
          kind,
          text: runText,
          ascii,
          foreground: reverse ? back : front,
          background: reverse ? front : back,
          bold: (flags & VT_CELL.bold) !== 0,
          italic: (flags & VT_CELL.italic) !== 0,
          invisible,
          strikethrough: (flags & VT_CELL.strike) !== 0,
          overline: (flags & VT_CELL.overline) !== 0,
          underline: (flags & (VT_CELL.underline | VT_CELL.undercurl)) !== 0,
        });
        text += kind === VT_RUN_KIND.blank ? " ".repeat(length) : runText;
      }
    }
    return {
      runs,
      width: cols,
      text: text.trimEnd(),
      visibleText: concealed ? visibleRunText(runs) : text,
      isWrapContinuation: (rowBits & VT_CELL.rowContinues) !== 0,
      wrapsToNext: (rowBits & VT_CELL.rowWraps) !== 0,
    };
  }

  private selectedSpan(
    range: GhosttySelectionRange["screen"] | null,
    screenRow: number,
    cols: number,
  ): SelectedSpan | null {
    if (!range) return null;
    const { start, end } = range;
    const forward = start.y < end.y || (start.y === end.y && start.x <= end.x);
    const [first, last] = forward ? [start, end] : [end, start];
    if (screenRow < first.y || screenRow > last.y) return null;
    return [screenRow === first.y ? first.x : 0, screenRow === last.y ? last.x : cols - 1];
  }

  snapshot(): GhosttySnapshot {
    const { backend } = this.runtime;
    const frame = this.handle === 0 ? null : backend.readFrame(this.handle, this.cols, this.rows);
    const { foreground, background, cursor } = this.theme;
    const dirtyRows = new Set<number>();
    if (!frame) {
      return {
        cols: this.cols,
        rows: this.rows,
        foreground,
        background,
        cursor,
        cursorX: 0,
        cursorY: 0,
        cursorVisible: false,
        cursorBlinking: false,
        cursorStyle: 1,
        dirtyRows,
        rowData: this.rowData,
        runRows: this.runRows,
      };
    }

    // Take everything out of the views first: any other backend call may move them.
    const { meta } = frame;
    const cols = meta[VT_META.cols]!;
    const rows = meta[VT_META.rows]!;
    const cursorX = meta[VT_META.cursorX]!;
    const cursorY = meta[VT_META.cursorY]! | 0;
    const cursorVisible = meta[VT_META.cursorVisible]! !== 0;
    const cursorStyle = meta[VT_META.cursorStyle]!;
    const cursorBlinking = (meta[VT_META.flags]! & VT_FLAG.cursorBlink) !== 0;
    const top = meta[VT_META.scrollbackLength]! - meta[VT_META.scrollOffset]!;
    const rowBits = new Map<number, number>();
    for (let y = 0; y < rows; y += 1) {
      if (frame.dirtyRows[y] === 0) continue;
      dirtyRows.add(y);
      rowBits.set(y, frame.cells[y * cols * VT_CELL_WORDS + 3]!);
    }
    this.plainRows.length = rows;
    for (const [y, bits] of rowBits) this.plainRows[y] = this.decodeRow(y, cols, bits);

    const range = this.selectionRange();
    let { rowData, runRows } = this;
    if (rowData.length !== rows) {
      rowData = rowData.slice(0, rows);
      runRows = runRows.slice(0, rows);
    }
    for (let y = 0; y < rows; y += 1) {
      const span = this.selectedSpan(range, top + y, cols);
      if (!dirtyRows.has(y) && sameSpan(span, this.selectedSpans[y] ?? null)) continue;
      dirtyRows.add(y);
      this.selectedSpans[y] = span;
      if (rowData === this.rowData) {
        rowData = rowData.slice();
        runRows = runRows.slice();
      }
      const plain = this.plainRows[y] ?? EMPTY_ROW;
      const runRow = { runs: plain.runs, selected: span };
      runRows[y] = runRow;
      rowData[y] = rowWithSelection(plain, runRow);
    }
    this.selectedSpans.length = rows;
    this.rowData = rowData;
    this.runRows = runRows;

    return {
      cols,
      rows,
      foreground,
      background,
      cursor,
      cursorX,
      cursorY,
      cursorVisible,
      cursorBlinking,
      cursorStyle,
      dirtyRows,
      rowData,
      runRows,
    };
  }

  /**
   * The selected text without the blank rows that end it; `unwrap: false` keeps one line per
   * terminal row.
   */
  selectionText({ unwrap = true }: { unwrap?: boolean } = {}): string {
    if (this.handle === 0) return "";
    return this.runtime.backend.selectionText(this.handle, unwrap).replace(/\n+$/, "");
  }

  viewportPointToScreen(col: number, row: number): { x: number; y: number } | null {
    return { x: col, y: row + this.viewportTop() };
  }

  /** `null` when the row is scrolled out of view. */
  screenPointToViewport(col: number, row: number): { x: number; y: number } | null {
    const y = row - this.viewportTop();
    return y >= 0 && y < this.rows ? { x: col, y } : null;
  }

  dispose(): void {
    if (this.handle === 0) return;
    this.runtime.backend.free(this.handle);
    this.handle = 0;
  }
}
