/** The app's terminal panels over Falq's PTY sockets: one shared socket per terminal. */
import {
  DEFAULT_MAX_TERMINAL_BUFFER_BYTES, retainedTerminalHistory, TERMINAL_SEQUENCE_GROUND, terminalSequenceStateAfter,
  type TerminalAttachStreamEvent, type TerminalMetadataStreamEvent, type TerminalSessionSnapshot, type TerminalSummary,
} from "@falq/contracts/terminal";
import { getTerminalLabel } from "@falq/shared/terminalLabels";
import { FalqTerminalSocket, type FalqTerminalSocketOptions } from "./terminal.ts";
import type { FalqTerminal } from "./wire.ts";

export interface FalqTerminalKey { readonly threadId: string; readonly terminalId: string; }
export interface FalqTerminalSize { readonly cwd: string; readonly rows?: number; readonly cols?: number; readonly machineId?: string; }

const SEPARATOR = "--";
export const falqTerminalId = ({ threadId, terminalId }: FalqTerminalKey) => `${threadId}${SEPARATOR}${terminalId}`;
export function falqTerminalKey(id: string): FalqTerminalKey | null {
  const split = id.lastIndexOf(SEPARATOR);
  return split > 0 && split + SEPARATOR.length < id.length ? { threadId: id.slice(0, split), terminalId: id.slice(split + SEPARATOR.length) } : null;
}

const SIGNAL_NUMBERS: Readonly<Record<string, number>> = { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGKILL: 9, SIGTERM: 15 };
function parseExitSignal(value: number | string | null | undefined): number | null {
  if (value == null) return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  const trimmed = value.trim().toUpperCase();
  if (trimmed === "") return null;
  if (trimmed in SIGNAL_NUMBERS) return SIGNAL_NUMBERS[trimmed]!;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

type Status = TerminalSessionSnapshot["status"];
interface TerminalProcess {
  readonly pid: number | null; readonly hasRunningSubprocess: boolean; readonly label: string | null;
  readonly status: Status; readonly exitCode: number | null; readonly exitSignal: number | null;
  readonly cwd: string; readonly rows: number; readonly cols: number; readonly fromListing?: boolean;
}
const DEFAULT_ROWS = 24;
const DEFAULT_COLS = 80;
const UNKNOWN_PROCESS: TerminalProcess = {
  pid: null, hasRunningSubprocess: false, label: null, status: "running", exitCode: null, exitSignal: null, cwd: "", rows: DEFAULT_ROWS, cols: DEFAULT_COLS,
};
const HISTORY_CHUNK_LENGTH = 16 * 1024;
const chunkLen = (c: string | Uint8Array) => (typeof c === "string" ? c.length : c.byteLength);

export class FalqTerminalHistory {
  readonly #maxBytes: number;
  #chunks: Array<string | Uint8Array> = [];
  #length = 0;
  #sequenceState = TERMINAL_SEQUENCE_GROUND;
  #dropDecoder: TextDecoder | null = null;

  constructor(maxBytes: number = DEFAULT_MAX_TERMINAL_BUFFER_BYTES) { this.#maxBytes = maxBytes; }

  #pushLarge<T extends string | Uint8Array>(src: T, len: number, slice: (a: number, b: number) => T): void {
    const step = Math.max(HISTORY_CHUNK_LENGTH, Math.floor(this.#maxBytes / 2));
    for (let off = 0; off < len; off += step) {
      const piece = slice(off, Math.min(off + step, len));
      this.#chunks.push(piece);
      this.#length += chunkLen(piece);
    }
    if (this.#length > this.#maxBytes * 1.5) this.#dropOldest();
  }

  writeBytes(bytes: Uint8Array): void {
    if (bytes.byteLength === 0) return;
    if (bytes.byteLength > this.#maxBytes) return this.#pushLarge(bytes, bytes.byteLength, (a, b) => bytes.subarray(a, b));
    this.#chunks.push(bytes);
    this.#length += bytes.byteLength;
    if (this.#length > this.#maxBytes * 1.5) this.#dropOldest();
  }

  write(text: string): void {
    if (text.length > this.#maxBytes) return this.#pushLarge(text, text.length, (a, b) => text.slice(a, b));
    const last = this.#chunks.length - 1;
    const prev = last >= 0 ? this.#chunks[last] : undefined;
    if (typeof prev === "string" && prev.length + text.length <= HISTORY_CHUNK_LENGTH) this.#chunks[last] = prev + text;
    else this.#chunks.push(text);
    this.#length += text.length;
    if (this.#length > this.#maxBytes * 1.5) this.#dropOldest();
  }

  read(): string {
    if (this.#chunks.length === 0) return "";
    let decoder: TextDecoder | null = null;
    const parts: Array<string> = [];
    const flush = () => { if (decoder !== null) { const tail = decoder.decode(); if (tail !== "") parts.push(tail); decoder = null; } };
    for (const chunk of this.#chunks) {
      if (typeof chunk === "string") { flush(); parts.push(chunk); }
      else { const decoded = (decoder ??= new TextDecoder()).decode(chunk, { stream: true }); if (decoded !== "") parts.push(decoded); }
    }
    flush();
    return retainedTerminalHistory(parts.join(""), this.#maxBytes, this.#sequenceState);
  }

  clear(): void { this.#chunks = []; this.#length = 0; this.#sequenceState = TERMINAL_SEQUENCE_GROUND; this.#dropDecoder = null; }

  #dropOldest(): void {
    let dropped = 0;
    while (dropped < this.#chunks.length && this.#length - chunkLen(this.#chunks[dropped]!) > this.#maxBytes) {
      const chunk = this.#chunks[dropped]!;
      const text = typeof chunk === "string" ? chunk : (this.#dropDecoder ??= new TextDecoder()).decode(chunk, { stream: true });
      this.#sequenceState = terminalSequenceStateAfter(this.#sequenceState, text);
      this.#length -= chunkLen(chunk);
      dropped += 1;
    }
    this.#chunks.splice(0, dropped);
  }
}

interface OpenTerminal {
  readonly key: FalqTerminalKey; readonly socket: FalqTerminalSocket;
  readonly listeners: Set<(event: TerminalAttachStreamEvent) => void>;
  readonly cwd: string; readonly history: FalqTerminalHistory;
  status: Status; rows: number; cols: number; error: string | null;
}

export type FalqTerminalsOptions = Pick<FalqTerminalSocketOptions, "wsBaseUrl" | "token" | "webSocket"> & { readonly now: () => number };

export class FalqTerminals {
  readonly #options: FalqTerminalsOptions;
  readonly #open = new Map<string, OpenTerminal>();
  readonly #processes = new Map<string, TerminalProcess>();
  readonly #observers = new Map<string, Set<(event: TerminalAttachStreamEvent) => void>>();
  readonly #metadataListeners = new Set<(event: TerminalMetadataStreamEvent) => void>();
  #removePageHideListener: (() => void) | null = null;

  constructor(options: FalqTerminalsOptions) {
    this.#options = options;
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      const onPageHide = () => this.dispose();
      window.addEventListener("pagehide", onPageHide);
      this.#removePageHideListener = () => window.removeEventListener("pagehide", onPageHide);
    }
  }

  has(key: FalqTerminalKey): boolean { return this.#open.has(falqTerminalId(key)); }
  open(key: FalqTerminalKey, size: FalqTerminalSize): TerminalSessionSnapshot { return this.#snapshot(this.#connect(key, size)); }

  attach(key: FalqTerminalKey, size: FalqTerminalSize, listener: (event: TerminalAttachStreamEvent) => void): () => void {
    const terminal = this.#connect(key, size);
    listener({ type: "snapshot", snapshot: this.#snapshot(terminal) });
    terminal.listeners.add(listener);
    return () => void terminal.listeners.delete(listener);
  }

  observe(key: FalqTerminalKey, listener: (event: TerminalAttachStreamEvent) => void): () => void {
    const id = falqTerminalId(key);
    const open = this.#open.get(id);
    if (open !== undefined) {
      listener({ type: "snapshot", snapshot: this.#snapshot(open) });
      open.listeners.add(listener);
      return () => void open.listeners.delete(listener);
    }
    const proc = this.#processOf(key);
    listener({ type: "snapshot", snapshot: this.#snapshotFrom(key, proc.cwd || ".", proc.status, "", proc.rows, proc.cols, null, proc) });
    let set = this.#observers.get(id);
    if (set === undefined) { set = new Set(); this.#observers.set(id, set); }
    set.add(listener);
    return () => { set.delete(listener); if (set.size === 0) this.#observers.delete(id); };
  }

  write(key: FalqTerminalKey, data: string, binary: boolean): boolean {
    const terminal = this.#running(key);
    if (terminal === undefined) return false;
    if (binary) terminal.socket.bytes(Uint8Array.from(data, (unit) => unit.charCodeAt(0)));
    else terminal.socket.input(data);
    return true;
  }

  resize(key: FalqTerminalKey, rows: number, cols: number): boolean {
    const terminal = this.#running(key);
    if (terminal === undefined) return false;
    if (terminal.rows === rows && terminal.cols === cols) return true;
    terminal.rows = rows;
    terminal.cols = cols;
    terminal.socket.resize(rows, cols);
    this.#emitActivity(terminal);
    return true;
  }

  get known(): boolean { return this.#open.size > 0 || this.#processes.size > 0; }

  listed(terminals: ReadonlyArray<FalqTerminal>): void {
    const presentIds = new Set<string>();
    for (const item of terminals) {
      const key = falqTerminalKey(item.id);
      if (key === null) continue;
      presentIds.add(item.id);
      const before = this.#processes.get(item.id);
      const process: TerminalProcess = {
        pid: item.pid > 0 ? item.pid : null,
        hasRunningSubprocess: item.has_running_subprocess,
        label: item.label.trim() !== "" ? item.label.trim() : before?.label ?? null,
        status: item.status === "exited" ? "exited" : item.status === "error" ? "error" : "running",
        exitCode: item.exit_code ?? before?.exitCode ?? null,
        exitSignal: parseExitSignal(item.exit_signal) ?? before?.exitSignal ?? null,
        cwd: item.cwd || before?.cwd || "",
        rows: item.rows > 0 ? item.rows : before?.rows ?? DEFAULT_ROWS,
        cols: item.cols > 0 ? item.cols : before?.cols ?? DEFAULT_COLS,
        fromListing: true,
      };
      if (
        before !== undefined && before.pid === process.pid && before.hasRunningSubprocess === process.hasRunningSubprocess &&
        before.label === process.label && before.status === process.status && before.exitCode === process.exitCode && before.exitSignal === process.exitSignal
      ) {
        if (!before.fromListing) this.#processes.set(item.id, process);
        continue;
      }
      this.#processes.set(item.id, process);
      const terminal = this.#open.get(item.id);
      if (terminal !== undefined) this.#emitActivity(terminal);
      this.#emitMetadata({ type: "upsert", terminal: this.summary(key, item.cwd) });
    }
    for (const [id, proc] of [...this.#processes]) {
      if (presentIds.has(id)) continue;
      if (!proc.fromListing) { this.#processes.set(id, { ...proc, fromListing: true }); continue; }
      this.#processes.delete(id);
      const key = falqTerminalKey(id);
      if (key !== null && !this.#open.has(id)) this.#emitMetadata({ type: "remove", ...key });
    }
  }

  #emitActivity(terminal: OpenTerminal): void {
    const proc = this.#processOf(terminal.key);
    this.#emit(terminal, {
      type: "activity", ...terminal.key, hasRunningSubprocess: proc.hasRunningSubprocess,
      label: proc.label || getTerminalLabel(terminal.key.terminalId), rows: terminal.rows, cols: terminal.cols,
    });
  }

  readonly #processOf = (key: FalqTerminalKey) => this.#processes.get(falqTerminalId(key)) ?? UNKNOWN_PROCESS;

  clear(key: FalqTerminalKey): void {
    const terminal = this.#open.get(falqTerminalId(key));
    if (terminal === undefined) return;
    terminal.history.clear();
    this.#emit(terminal, { type: "cleared", ...key });
  }

  updated(event: {
    readonly terminal_id: string; readonly kind: string; readonly cwd: string;
    readonly pid?: number; readonly rows?: number; readonly cols?: number;
    readonly has_running_subprocess?: boolean; readonly label?: string;
    readonly exit_code?: number | null; readonly exit_signal?: number | string | null;
  }) {
    const key = falqTerminalKey(event.terminal_id);
    if (key === null) return;
    if (event.kind === "cleared") return this.clear(key);
    if (event.kind === "closed") return this.closed(key);
    const id = event.terminal_id;
    const before = this.#processes.get(id);
    const base = {
      pid: event.pid && event.pid > 0 ? event.pid : (before?.pid ?? null),
      cwd: event.cwd || before?.cwd || "",
      rows: event.rows && event.rows > 0 ? event.rows : (before?.rows ?? DEFAULT_ROWS),
      cols: event.cols && event.cols > 0 ? event.cols : (before?.cols ?? DEFAULT_COLS),
    };
    const labelText = event.label !== undefined && event.label.trim() !== "" ? event.label.trim() : null;
    if (event.kind === "exited") {
      const exitCode = event.exit_code ?? null;
      const exitSignal = parseExitSignal(event.exit_signal);
      const proc: TerminalProcess = { ...base, hasRunningSubprocess: false, label: labelText ?? before?.label ?? null, status: "exited", exitCode, exitSignal };
      this.#processes.set(id, proc);
      const terminal = this.#open.get(id);
      if (terminal !== undefined) { terminal.status = "exited"; this.#emit(terminal, { type: "exited", ...key, exitCode, exitSignal }); }
      this.#emitToObservers(id, { type: "exited", ...key, exitCode, exitSignal });
      this.#emitMetadata({ type: "upsert", terminal: this.summary(key, proc.cwd) });
      return;
    }
    const proc: TerminalProcess = {
      ...base,
      hasRunningSubprocess: event.has_running_subprocess ?? before?.hasRunningSubprocess ?? false,
      label: labelText ?? (event.has_running_subprocess === false ? null : (before?.label ?? null)),
      status: "running", exitCode: null, exitSignal: null,
    };
    this.#processes.set(id, proc);
    const terminal = this.#open.get(id);
    if (terminal !== undefined) this.#emitActivity(terminal);
    this.#emitToObservers(id, {
      type: "activity", ...key, hasRunningSubprocess: proc.hasRunningSubprocess,
      label: proc.label || getTerminalLabel(key.terminalId), rows: proc.rows, cols: proc.cols,
    });
    this.#emitMetadata({ type: "upsert", terminal: this.summary(key, proc.cwd) });
  }

  closed(key: FalqTerminalKey): void {
    const id = falqTerminalId(key);
    const terminal = this.#open.get(id);
    this.#open.delete(id);
    this.#processes.delete(id);
    if (terminal !== undefined) { terminal.socket.close(); this.#emit(terminal, { type: "closed", ...key }); }
    this.#emitToObservers(id, { type: "closed", ...key });
    this.#emitMetadata({ type: "remove", ...key });
  }

  ofThread(threadId: string): ReadonlyArray<FalqTerminalKey> {
    const keys = new Map<string, FalqTerminalKey>();
    for (const [id, { key }] of this.#open) if (key.threadId === threadId) keys.set(id, key);
    for (const id of this.#processes.keys()) {
      if (keys.has(id)) continue;
      const key = falqTerminalKey(id);
      if (key !== null && key.threadId === threadId) keys.set(id, key);
    }
    return [...keys.values()];
  }

  summary(key: FalqTerminalKey, cwd: string): TerminalSummary {
    const terminal = this.#open.get(falqTerminalId(key));
    const proc = this.#processOf(key);
    return {
      ...key, cwd: cwd === "" ? (proc.cwd || ".") : cwd, worktreePath: null, status: terminal?.status ?? proc.status,
      pid: proc.pid, exitCode: proc.exitCode, exitSignal: proc.exitSignal, hasRunningSubprocess: proc.hasRunningSubprocess,
      label: proc.label || getTerminalLabel(key.terminalId), updatedAt: new Date(this.#options.now()).toISOString(),
    };
  }

  listenMetadata(listener: (event: TerminalMetadataStreamEvent) => void): () => void {
    this.#metadataListeners.add(listener);
    return () => void this.#metadataListeners.delete(listener);
  }

  dispose(): void {
    this.#removePageHideListener?.();
    this.#removePageHideListener = null;
    for (const terminal of this.#open.values()) terminal.socket.close();
    this.#open.clear();
  }

  #running(key: FalqTerminalKey): OpenTerminal | undefined {
    const terminal = this.#open.get(falqTerminalId(key));
    return terminal?.status === "running" ? terminal : undefined;
  }

  #connect(key: FalqTerminalKey, size: FalqTerminalSize): OpenTerminal {
    const id = falqTerminalId(key);
    const running = this.#running(key);
    if (running !== undefined) return running;
    const rows = size.rows ?? DEFAULT_ROWS;
    const cols = size.cols ?? DEFAULT_COLS;
    const listeners = this.#open.get(id)?.listeners ?? new Set();
    const end = (status: Status, error: string | null) => {
      if (status === "exited") this.#processes.delete(id);
      terminal.status = status;
      terminal.error = error;
      this.#emit(terminal, error === null ? { type: "exited", ...key, exitCode: null, exitSignal: null } : { type: "error", ...key, message: error });
      this.#emitMetadata({ type: "upsert", terminal: this.summary(key, terminal.cwd) });
    };
    let lazyOutputDecoder: TextDecoder | null = null;
    const socket = new FalqTerminalSocket(
      { ...this.#options, id, cwd: size.cwd, rows, cols, ...(size.machineId === undefined ? {} : { machineId: size.machineId }) },
      {
        onReady: (frame) => {
          if (frame.rows !== terminal.rows || frame.cols !== terminal.cols) terminal.socket.resize(terminal.rows, terminal.cols);
          this.#emitMetadata({ type: "upsert", terminal: this.summary(key, terminal.cwd) });
        },
        onOutput: (data) => { terminal.history.write(data); this.#emit(terminal, { type: "output", ...key, data }); },
        onOutputBytes: (bytes) => {
          terminal.history.writeBytes(bytes);
          let decoded: string | undefined;
          this.#emit(terminal, {
            type: "output", ...key, dataBytes: bytes,
            get data(): string { return (decoded ??= (lazyOutputDecoder ??= new TextDecoder()).decode(bytes, { stream: true })); },
          } as TerminalAttachStreamEvent & { readonly dataBytes: Uint8Array });
        },
        onExit: () => end("exited", null),
        onError: (message) => end("error", message === "" ? "The terminal failed." : message),
        onDetached: () => { if (this.#open.get(id) === terminal) end("error", "The connection to this terminal closed."); },
      },
    );
    const terminal: OpenTerminal = { key, socket, listeners, cwd: size.cwd, history: new FalqTerminalHistory(), status: "running", rows, cols, error: null };
    this.#open.set(id, terminal);
    if (listeners.size > 0) this.#emit(terminal, { type: "restarted", ...key, snapshot: this.#snapshot(terminal) });
    return terminal;
  }

  #snapshotFrom(
    key: FalqTerminalKey, cwd: string, status: Status, history: string, rows: number, cols: number, error: string | null, proc: TerminalProcess,
  ): TerminalSessionSnapshot {
    return {
      ...key, cwd, worktreePath: null, status, pid: proc.pid, history, exitCode: proc.exitCode, exitSignal: proc.exitSignal,
      label: proc.label || getTerminalLabel(key.terminalId), updatedAt: new Date(this.#options.now()).toISOString(),
      rows, cols, ...(error === null ? {} : { error }),
    };
  }

  #snapshot(t: OpenTerminal): TerminalSessionSnapshot {
    return this.#snapshotFrom(t.key, t.cwd, t.status, t.history.read(), t.rows, t.cols, t.error, this.#processOf(t.key));
  }

  #emit(terminal: OpenTerminal, event: TerminalAttachStreamEvent): void {
    for (const listener of terminal.listeners) listener(event);
    this.#emitToObservers(falqTerminalId(terminal.key), event);
  }
  #emitToObservers(id: string, event: TerminalAttachStreamEvent): void {
    const observers = this.#observers.get(id);
    if (observers !== undefined) for (const listener of observers) listener(event);
  }
  #emitMetadata(event: TerminalMetadataStreamEvent): void { for (const listener of this.#metadataListeners) listener(event); }
}
