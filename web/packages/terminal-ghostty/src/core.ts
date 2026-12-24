import { GhosttyRuntime, VT_CELL, VT_CELL_WORDS, VT_FLAG, VT_META } from "./runtime";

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
  readonly cells: readonly GhosttyCell[];
  readonly text: string;
  readonly isWrapContinuation: boolean;
  readonly wrapsToNext: boolean;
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

/** The columns of a row that are selected, both included. */
type SelectedSpan = readonly [start: number, end: number];

function sameSpan(left: SelectedSpan | null, right: SelectedSpan | null): boolean {
  return left?.[0] === right?.[0] && left?.[1] === right?.[1];
}

export function ghosttyColorsEqual(left: GhosttyColor, right: GhosttyColor): boolean {
  return left.r === right.r && left.g === right.g && left.b === right.b;
}

const EMPTY_ROW: GhosttyRow = {
  cells: [],
  text: "",
  isWrapContinuation: false,
  wrapsToNext: false,
};

export class GhosttyTerminalCore {
  private readonly runtime: GhosttyRuntime;
  private readonly onReply: ((data: string) => void) | undefined;
  private handle: number;
  private cols: number;
  private rows: number;
  private theme: GhosttyTheme;
  /** The decoded rows, without the selection. */
  private plainRows: GhosttyRow[] = [];
  /** `plainRows` with the selection applied; replaced, never edited, once a snapshot has it. */
  private rowData: GhosttyRow[] = [];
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
  ) {
    this.runtime = runtime;
    this.onReply = onReply;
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
  ): Promise<GhosttyTerminalCore> {
    return new GhosttyTerminalCore(await GhosttyRuntime.load(), cols, rows, theme, onReply);
  }

  /** `onSynchronizedOutputEnd` runs when `data` closes a synchronized frame that was open. */
  write(data: string | Uint8Array, onSynchronizedOutputEnd?: () => void): void {
    if (this.handle === 0) return;
    const wasSynchronized = onSynchronizedOutputEnd !== undefined && this.isSynchronizedOutput();
    this.runtime.backend.feed(this.handle, data);
    const text = typeof data === "string" ? this.writtenTail + data : "";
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
  }

  resetAndWrite(data: string): void {
    if (this.handle === 0) return;
    this.runtime.backend.reset(this.handle);
    this.writtenTail = "";
    if (data) this.runtime.backend.feed(this.handle, data);
    // Replayed output holds queries that were answered when the program sent them.
    this.runtime.backend.takeReplies(this.handle);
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

  /** Decodes one packed row. Neighbors with the same words share a cell object. */
  private decodeRow(words: Uint32Array, y: number, cols: number, clusters: number[]): GhosttyRow {
    const start = y * cols * VT_CELL_WORDS;
    const cells: GhosttyCell[] = [];
    let text = "";
    let cell: GhosttyCell | null = null;
    let previousScalar = 0;
    let previousForeground = 0;
    let previousBackground = 0;
    let previousAttributes = 0;
    for (let x = 0; x < cols; x += 1) {
      const at = start + x * VT_CELL_WORDS;
      const scalar = words[at]!;
      const foreground = words[at + 1]!;
      const background = words[at + 2]!;
      const attributes = words[at + 3]! & ~(VT_CELL.rowWraps | VT_CELL.rowContinues);
      const width = (attributes >>> VT_CELL.widthShift) & 3;
      const isSpacer = width >= GHOSTTY_CELL_WIDE.spacerTail;
      if ((attributes & VT_CELL.grapheme) !== 0) clusters.push(y, x);
      if (
        cell === null ||
        scalar !== previousScalar ||
        foreground !== previousForeground ||
        background !== previousBackground ||
        attributes !== previousAttributes
      ) {
        const front = this.color(foreground, this.theme.foreground);
        const back = this.color(background, this.theme.background);
        const reverse = (attributes & VT_CELL.reverse) !== 0;
        cell = {
          text: isSpacer || scalar === 0 ? "" : String.fromCodePoint(scalar),
          // Only a spacer reports its width; the renderer finds a wide glyph by its spacer.
          wide: isSpacer ? width : GHOSTTY_CELL_WIDE.narrow,
          foreground: reverse ? back : front,
          background: reverse ? front : back,
          bold: (attributes & VT_CELL.bold) !== 0,
          italic: (attributes & VT_CELL.italic) !== 0,
          invisible: (attributes & VT_CELL.hidden) !== 0,
          strikethrough: (attributes & VT_CELL.strike) !== 0,
          overline: (attributes & VT_CELL.overline) !== 0,
          underline: (attributes & (VT_CELL.underline | VT_CELL.undercurl)) !== 0,
          selected: false,
        };
        previousScalar = scalar;
        previousForeground = foreground;
        previousBackground = background;
        previousAttributes = attributes;
      }
      cells.push(cell);
      text += isSpacer ? "" : cell.text || " ";
    }
    const rowBits = words[start + 3]!;
    return {
      cells,
      text: text.trimEnd(),
      isWrapContinuation: (rowBits & VT_CELL.rowContinues) !== 0,
      wrapsToNext: (rowBits & VT_CELL.rowWraps) !== 0,
    };
  }

  /** Fills in the cells whose text is more than one scalar; reading them invalidates the frame. */
  private decodeClusters(clusters: readonly number[]): void {
    const rows = new Set<number>();
    for (let index = 0; index < clusters.length; index += 2) {
      const y = clusters[index]!;
      const x = clusters[index + 1]!;
      const cells = this.plainRows[y]!.cells as GhosttyCell[];
      cells[x] = { ...cells[x]!, text: this.runtime.backend.grapheme(this.handle, x, y) };
      rows.add(y);
    }
    for (const y of rows) {
      const row = this.plainRows[y]!;
      const text = row.cells
        .map((cell) => (cell.wide === GHOSTTY_CELL_WIDE.narrow ? cell.text || " " : ""))
        .join("")
        .trimEnd();
      this.plainRows[y] = { ...row, text };
    }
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
    const clusters: number[] = [];
    this.plainRows.length = rows;
    for (let y = 0; y < rows; y += 1) {
      if (frame.dirtyRows[y] === 0) continue;
      this.plainRows[y] = this.decodeRow(frame.cells, y, cols, clusters);
      dirtyRows.add(y);
    }
    if (clusters.length > 0) this.decodeClusters(clusters);

    const range = this.selectionRange();
    let rowData = this.rowData;
    if (rowData.length !== rows) {
      rowData = rowData.slice(0, rows);
      while (rowData.length < rows) rowData.push(EMPTY_ROW);
    }
    for (let y = 0; y < rows; y += 1) {
      const span = this.selectedSpan(range, top + y, cols);
      if (!dirtyRows.has(y) && sameSpan(span, this.selectedSpans[y] ?? null)) continue;
      dirtyRows.add(y);
      this.selectedSpans[y] = span;
      const row = this.plainRows[y]!;
      if (rowData === this.rowData) rowData = rowData.slice();
      rowData[y] =
        span === null
          ? row
          : {
              ...row,
              cells: row.cells.map((cell, x) =>
                x >= span[0] && x <= span[1] ? { ...cell, selected: true } : cell,
              ),
            };
    }
    this.selectedSpans.length = rows;
    this.rowData = rowData;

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
