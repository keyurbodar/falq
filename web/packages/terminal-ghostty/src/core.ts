import { GhosttyRuntime, type BloodVtSnapshotJson } from "./runtime";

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
  readonly button?: "left" | "middle" | "right" | "wheel-up" | "wheel-down";
  readonly mods?: number;
  readonly x: number;
  readonly y: number;
  readonly cellWidth: number;
  readonly cellHeight: number;
  readonly cols: number;
  readonly rows: number;
}

export type GhosttyMouseReport = string;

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

function resolveColor(
  c: readonly [1, number] | readonly [2, number, number, number] | null,
  fallback: GhosttyColor,
  palette?: readonly GhosttyColor[],
): GhosttyColor {
  if (!c) return fallback;
  if (c[0] === 1) return indexedColor(c[1], palette);
  return { r: c[1], g: c[2], b: c[3] };
}

const ATTR_BOLD = 1 << 0;
const ATTR_ITALIC = 1 << 2;
const ATTR_UNDERLINE = 1 << 3;
const ATTR_REVERSE = 1 << 5;
const ATTR_HIDDEN = 1 << 6;
const ATTR_STRIKE = 1 << 7;
const ATTR_OVERLINE = 1 << 9;

export function ghosttyColorsEqual(left: GhosttyColor, right: GhosttyColor): boolean {
  return left.r === right.r && left.g === right.g && left.b === right.b;
}

export class GhosttyTerminalCore {
  private readonly runtime: GhosttyRuntime;
  private handle: bigint;
  private cols: number;
  private rows: number;
  private theme: GhosttyTheme;
  private disposed = false;
  private lastAlt = false;
  private lastScrollback = 0;
  private selection: { start: { x: number; y: number }; end: { x: number; y: number } } | null =
    null;

  private constructor(
    runtime: GhosttyRuntime,
    cols: number,
    rows: number,
    theme: GhosttyTheme,
  ) {
    this.runtime = runtime;
    this.cols = Math.max(1, cols);
    this.rows = Math.max(1, rows);
    this.theme = theme;
    this.handle = runtime.backend ? runtime.backend.vtNew(this.rows, this.cols) : 0n;
  }

  static async create(options: {
    readonly cols: number;
    readonly rows: number;
    readonly maxScrollback?: number;
    readonly theme?: GhosttyTheme;
    readonly onWritePty?: (data: string) => void;
    readonly onTitle?: (title: string) => void;
    readonly onBell?: () => void;
  }): Promise<GhosttyTerminalCore> {
    const runtime = await GhosttyRuntime.load();
    const theme: GhosttyTheme = options.theme ?? {
      foreground: { r: 229, g: 229, b: 229 },
      background: { r: 12, g: 12, b: 12 },
      cursor: { r: 229, g: 229, b: 229 },
    };
    return new GhosttyTerminalCore(runtime, options.cols, options.rows, theme);
  }

  write(data: string | Uint8Array, onSynchronizedOutputEnd?: () => void): void {
    if (this.disposed || this.handle === 0n) return;
    this.runtime.backend?.vtFeed(this.handle, data);
    onSynchronizedOutputEnd?.();
  }

  resetAndWrite(data: string): void {
    if (this.disposed || this.handle === 0n) return;
    this.runtime.backend?.vtReset(this.handle);
    if (data) this.runtime.backend?.vtFeed(this.handle, data);
  }

  resize(cols: number, rows: number, _cellWidth = 0, _cellHeight = 0): void {
    if (this.disposed) return;
    this.cols = Math.max(1, cols);
    this.rows = Math.max(1, rows);
    if (this.handle !== 0n) {
      this.runtime.backend?.vtResize(this.handle, this.rows, this.cols);
    }
  }

  setTheme(theme: GhosttyTheme): void {
    this.theme = theme;
  }

  scroll(_deltaRows: number): void {}
  scrollToBottom(): void {}
  isViewportActive(): boolean {
    return true;
  }

  scrollbarState(): GhosttyScrollbar | null {
    return {
      total: this.rows + this.lastScrollback,
      offset: this.lastScrollback,
      len: this.rows,
    };
  }

  isMouseTracking(): boolean {
    return false;
  }
  isMouseAnyEventTracking(): boolean {
    return false;
  }
  isSynchronizedOutput(): boolean {
    return false;
  }
  endSynchronizedOutput(): void {}
  isAlternateScreen(): boolean {
    return this.lastAlt;
  }
  isApplicationCursorKeys(): boolean {
    return false;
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
        return "\x1b[A";
      case "ArrowDown":
        return "\x1b[B";
      case "ArrowRight":
        return "\x1b[C";
      case "ArrowLeft":
        return "\x1b[D";
      case "Home":
        return "\x1b[H";
      case "End":
        return "\x1b[F";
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

  encodePaste(data: string): string {
    return data.replace(/\r?\n/g, "\r");
  }

  encodeFocus(_focused: boolean): string {
    return "";
  }

  encodeMouse(_input: GhosttyMouseInput): GhosttyMouseReport {
    return "";
  }

  setSelection(anchor: GhosttyPointInput, end: GhosttyPointInput): void {
    this.selection = {
      start: { x: anchor.x, y: anchor.y },
      end: { x: end.x, y: end.y },
    };
  }

  selectAll(): GhosttySelectionRange["screen"] | null {
    this.selection = {
      start: { x: 0, y: 0 },
      end: { x: Math.max(0, this.cols - 1), y: Math.max(0, this.rows - 1) },
    };
    return this.selection;
  }

  selectionRange(): GhosttySelectionRange["screen"] | null {
    return this.selection;
  }

  selectWord(col: number, row: number): GhosttySelectionRange | null {
    const pt = { start: { x: col, y: row }, end: { x: col, y: row } };
    this.selection = pt;
    return { viewport: pt, screen: pt };
  }

  selectLine(_col: number, row: number): GhosttySelectionRange | null {
    const pt = { start: { x: 0, y: row }, end: { x: Math.max(0, this.cols - 1), y: row } };
    this.selection = pt;
    return { viewport: pt, screen: pt };
  }

  hyperlinkAt(_col: number, _row: number): string | null {
    return null;
  }

  clearSelection(): void {
    this.selection = null;
  }

  private emptyCell(): GhosttyCell {
    return {
      text: " ",
      wide: GHOSTTY_CELL_WIDE.narrow,
      foreground: this.theme.foreground,
      background: this.theme.background,
      bold: false,
      italic: false,
      invisible: false,
      strikethrough: false,
      overline: false,
      underline: false,
      selected: false,
    };
  }

  snapshot(): GhosttySnapshot {
    const raw: BloodVtSnapshotJson | null =
      !this.disposed && this.handle !== 0n && this.runtime.backend
        ? this.runtime.backend.vtSnapshot(this.handle)
        : null;
    const rows = raw?.rows ?? this.rows;
    const cols = raw?.cols ?? this.cols;
    this.lastAlt = raw?.alt ?? false;
    this.lastScrollback = raw?.sb ?? 0;

    const dirtyRows = new Set<number>();
    const rowData: GhosttyRow[] = [];

    for (let y = 0; y < rows; y += 1) {
      dirtyRows.add(y);
      const line = raw?.lines[y];
      const cells: GhosttyCell[] = Array.from({ length: cols }, () => this.emptyCell());
      if (line) {
        for (const run of line.runs) {
          let fg = resolveColor(run.fg, this.theme.foreground, this.theme.palette);
          let bg = resolveColor(run.bg, this.theme.background, this.theme.palette);
          if ((run.a & ATTR_REVERSE) !== 0) {
            const tmp = fg;
            fg = bg;
            bg = tmp;
          }
          const chars = Array.from(run.t);
          for (let i = 0; i < chars.length; i += 1) {
            const x = run.s + i;
            if (x >= cols) break;
            cells[x] = {
              text: chars[i] ?? " ",
              wide: GHOSTTY_CELL_WIDE.narrow,
              foreground: fg,
              background: bg,
              bold: (run.a & ATTR_BOLD) !== 0,
              italic: (run.a & ATTR_ITALIC) !== 0,
              invisible: (run.a & ATTR_HIDDEN) !== 0,
              strikethrough: (run.a & ATTR_STRIKE) !== 0,
              overline: (run.a & ATTR_OVERLINE) !== 0,
              underline: (run.a & ATTR_UNDERLINE) !== 0,
              selected: false,
            };
          }
        }
      }
      const text = cells.map((c) => c.text).join("").trimEnd();
      rowData.push({
        cells,
        text,
        isWrapContinuation: line?.w ?? false,
        wrapsToNext: raw?.lines[y + 1]?.w ?? false,
      });
    }

    return {
      cols,
      rows,
      foreground: this.theme.foreground,
      background: this.theme.background,
      cursor: this.theme.cursor,
      cursorX: raw?.cx ?? 0,
      cursorY: raw?.cy ?? 0,
      cursorVisible: raw?.cv ?? true,
      cursorBlinking: raw?.cb ?? true,
      cursorStyle: 0,
      dirtyRows,
      rowData,
    };
  }

  selectionText(_options: { unwrap?: boolean } = {}): string {
    if (!this.selection) return "";
    const snap = this.snapshot();
    const y0 = Math.min(this.selection.start.y, this.selection.end.y);
    const y1 = Math.max(this.selection.start.y, this.selection.end.y);
    return snap.rowData
      .slice(Math.max(0, y0), Math.min(snap.rows, y1 + 1))
      .map((r) => r.text)
      .join("\n");
  }

  viewportPointToScreen(col: number, row: number): { x: number; y: number } | null {
    return { x: col, y: row };
  }

  screenPointToViewport(col: number, row: number): { x: number; y: number } | null {
    return { x: col, y: row };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.handle !== 0n) {
      this.runtime.backend?.vtFree(this.handle);
      this.handle = 0n;
    }
  }
}
