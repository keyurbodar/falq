/**
 * Falq's one `/ws` connection: JSON-RPC calls out, channel events in (JSON or binary `bind.Pack`).
 *
 * It opens once and never reconnects by itself; the connection supervisor owns retries and opens a
 * new transport. Cursors outlive a transport so the next one resumes where this one stopped.
 */
import { FalqRpcError, FalqSocketClosedError } from "./errors.ts";
import { falqSocketProtocols } from "./url.ts";
import { decodeFalqEvent, type FalqEvent, type FalqLiveSpliceEvent } from "./wire.ts";

/** The last event seen on a channel; `offset` only counts within its `epoch`. */
export interface FalqCursor {
  readonly epoch: string;
  readonly offset: number;
}
export type FalqCursors = Map<string, FalqCursor>;

/** The part of the browser's WebSocket this uses, so tests can stand in for it. */
export interface FalqWebSocket {
  binaryType: string;
  readonly readyState: number;
  send(data: string | Uint8Array<ArrayBuffer>): void;
  close(code?: number, reason?: string): void;
  onopen: ((event: never) => void) | null;
  onmessage: ((event: { readonly data: unknown }) => void) | null;
  onclose: ((event: { readonly code: number; readonly reason: string }) => void) | null;
}
export type FalqWebSocketConstructor = (
  url: string,
  protocols: ReadonlyArray<string>,
) => FalqWebSocket;

export const browserWebSocket: FalqWebSocketConstructor = (url, protocols) =>
  new globalThis.WebSocket(url, [...protocols]) as unknown as FalqWebSocket;

/** Why a channel's history does not reach back to the client's cursor. */
export type FalqResetReason = "epoch_reset" | "history_gap";

export type FalqWsEncoding = "json" | "pack";

export interface FalqChannelListener {
  /** An event not seen before, in order. */
  readonly onEvent: (event: FalqEvent, cursor: FalqCursor) => void;
  /** Events were lost: state built from the channel must be read again. */
  readonly onReset: (reason: FalqResetReason) => void;
  /** Everything missed since the cursor has been delivered; what follows is live. */
  readonly onSynchronized: () => void;
}

export interface FalqWsTransportOptions {
  readonly url: string;
  readonly token?: string | null;
  readonly cursors?: FalqCursors;
  readonly webSocket?: FalqWebSocketConstructor;
  /** Negotiate compact binary `bind.Pack` frames (`?encoding=pack`) with transparent JSON fallback. */
  readonly encoding?: FalqWsEncoding;
}

interface PendingCall {
  readonly method: string;
  readonly resolve: (result: unknown) => void;
  readonly reject: (error: FalqRpcError | FalqSocketClosedError) => void;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/** Close code Falq uses when the session's token expired. */
export const FALQ_TOKEN_EXPIRED_CLOSE = 4001;

// ---- Blood `bind.Pack` binary codec for LiveGrid `RowSplice` & framed WS events ----

const PACK_FRAME_MAGIC = [0x46, 0x50, 0x4b, 0x01] as const; // "FPK\x01"
const isSpliceOp = (op: string): op is FalqLiveSpliceEvent["op"] =>
  op === "insert" || op === "update" || op === "move" || op === "remove" || op === "reset";
const textDecoder = new TextDecoder("utf-8", { fatal: true });
const textEncoder = new TextEncoder();

interface PackReader {
  readonly bytes: Uint8Array;
  at: number;
}

function readUleb128(r: PackReader): number | null {
  let result = 0n;
  let shift = 0n;
  for (let i = 0; i < 10; i += 1) {
    if (r.at >= r.bytes.length) return null;
    const b = r.bytes[r.at++]!;
    result |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) return Number(result);
    shift += 7n;
  }
  return null;
}

function readSlebZigzag(r: PackReader): number | null {
  let raw = 0n;
  let shift = 0n;
  for (let i = 0; i < 10; i += 1) {
    if (r.at >= r.bytes.length) return null;
    const b = r.bytes[r.at++]!;
    raw |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) {
      const signed = (raw >> 1n) ^ -(raw & 1n);
      return Number(signed);
    }
    shift += 7n;
  }
  return null;
}

function readPackStr(r: PackReader): string | null {
  const len = readUleb128(r);
  if (len === null || len < 0 || r.at + len > r.bytes.length) return null;
  const slice = r.bytes.subarray(r.at, r.at + len);
  r.at += len;
  try {
    return textDecoder.decode(slice);
  } catch {
    return null;
  }
}

function writeUleb128(out: number[], value: number | bigint): void {
  let v = typeof value === "bigint" ? value : BigInt(Math.max(0, Math.trunc(value)));
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
}

function writeSlebZigzag(out: number[], value: number): void {
  const n = BigInt(Math.trunc(value));
  const zz = n >= 0n ? n << 1n : ((-n) << 1n) - 1n;
  writeUleb128(out, zz);
}

function writePackStr(out: number[], text: string): void {
  const encoded = textEncoder.encode(text);
  writeUleb128(out, encoded.length);
  for (let i = 0; i < encoded.length; i += 1) out.push(encoded[i]!);
}

/** Encodes a `FalqLiveSpliceEvent` in Blood `@derive(bind.Pack)` canonical binary layout (`pkg/live/types.blood`). */
export function encodePackedLiveSplice(splice: FalqLiveSpliceEvent): Uint8Array<ArrayBuffer> {
  const out: number[] = [];
  writeUleb128(out, splice.view_id);
  writeUleb128(out, splice.epoch);
  writeUleb128(out, splice.seq);
  writePackStr(out, splice.op);
  writePackStr(out, splice.row_id);
  writeUleb128(out, splice.index);
  writeSlebZigzag(out, splice.old_index);
  writePackStr(out, splice.payload_json);
  writeUleb128(out, splice.total_rows);
  return new Uint8Array(out);
}

/** Decodes a Blood `@derive(bind.Pack)` binary `RowSplice` from `bytes` starting at `offset`. */
export function decodePackedLiveSplice(
  bytes: Uint8Array,
  offset = 0,
): FalqLiveSpliceEvent | null {
  const r: PackReader = { bytes, at: offset };
  const view_id = readUleb128(r);
  const epoch = readUleb128(r);
  const seq = readUleb128(r);
  const op = readPackStr(r);
  const row_id = readPackStr(r);
  const index = readUleb128(r);
  const old_index = readSlebZigzag(r);
  const payload_json = readPackStr(r);
  const total_rows = readUleb128(r);
  if (
    view_id === null ||
    epoch === null ||
    seq === null ||
    op === null ||
    !isSpliceOp(op) ||
    row_id === null ||
    index === null ||
    old_index === null ||
    payload_json === null ||
    total_rows === null ||
    r.at !== bytes.length
  ) {
    return null;
  }
  return { view_id, epoch, seq, op, row_id, index, old_index, payload_json, total_rows };
}

/** Encodes a framed binary WS event envelope (`"FPK\x01" + channel + epoch + offset + event + payload`). */
export function encodePackedWsFrame(frame: {
  readonly channel: string;
  readonly epoch: string;
  readonly offset: number;
  readonly event: string;
  readonly splice?: FalqLiveSpliceEvent;
  readonly data?: unknown;
}): Uint8Array<ArrayBuffer> {
  const out: number[] = [...PACK_FRAME_MAGIC];
  writePackStr(out, frame.channel);
  writePackStr(out, frame.epoch);
  writeUleb128(out, frame.offset);
  writePackStr(out, frame.event);
  if (frame.event === "live_splice" && frame.splice !== undefined) {
    const packed = encodePackedLiveSplice(frame.splice);
    for (let i = 0; i < packed.length; i += 1) out.push(packed[i]!);
  } else {
    const jsonBytes = textEncoder.encode(JSON.stringify(frame.data ?? {}));
    for (let i = 0; i < jsonBytes.length; i += 1) out.push(jsonBytes[i]!);
  }
  return new Uint8Array(out);
}

/** Decodes a binary `/ws` payload (`FPK\x01` envelope, raw `bind.Pack` `RowSplice`, or UTF-8 JSON fallback). */
export function decodePackedWsFrame(input: ArrayBuffer | ArrayBufferView): Record<string, unknown> | null {
  const bytes =
    input instanceof ArrayBuffer
      ? new Uint8Array(input)
      : new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  if (bytes.length === 0) return null;

  // 1) Framed "FPK\x01" binary envelope
  if (
    bytes.length >= 4 &&
    bytes[0] === PACK_FRAME_MAGIC[0] &&
    bytes[1] === PACK_FRAME_MAGIC[1] &&
    bytes[2] === PACK_FRAME_MAGIC[2] &&
    bytes[3] === PACK_FRAME_MAGIC[3]
  ) {
    const r: PackReader = { bytes, at: 4 };
    const channel = readPackStr(r);
    const epoch = readPackStr(r);
    const offset = readUleb128(r);
    const event = readPackStr(r);
    if (channel === null || epoch === null || offset === null || event === null) return null;
    if (event === "live_splice") {
      const splice = decodePackedLiveSplice(bytes, r.at);
      if (splice === null) return null;
      return { channel, epoch, offset, event, data: splice };
    }
    try {
      const data = JSON.parse(textDecoder.decode(bytes.subarray(r.at)));
      return { channel, epoch, offset, event, data };
    } catch {
      return null;
    }
  }

  // 2) Transparent UTF-8 JSON fallback inside a binary frame
  if (bytes[0] === 0x7b /* '{' */) {
    try {
      const parsed: unknown = JSON.parse(textDecoder.decode(bytes));
      return isRecord(parsed) ? parsed : null;
    } catch {
      // Fall through to raw packed RowSplice attempt
    }
  }

  // 3) Raw Blood `live.pack_splice(RowSplice)` binary frame on `app:events`
  const splice = decodePackedLiveSplice(bytes, 0);
  if (splice !== null) {
    return {
      channel: "app:events",
      epoch: String(splice.epoch),
      offset: splice.seq,
      event: "live_splice",
      data: splice,
    };
  }
  return null;
}

/** Appends `?encoding=pack` to a `/ws` URL when `encoding === "pack"`, preserving existing query params. */
export function negotiateFalqWsUrl(url: string, encoding?: FalqWsEncoding): string {
  if (encoding !== "pack") return url;
  if (/[?&]encoding=/.test(url)) return url;
  return url.includes("?") ? `${url}&encoding=pack` : `${url}?encoding=pack`;
}

export class FalqWsTransport {
  readonly opened: Promise<void>;
  readonly closed: Promise<FalqSocketClosedError>;
  readonly cursors: FalqCursors;
  readonly encoding: FalqWsEncoding;
  /** Frames received so far. */
  inboundFrames = 0;
  /** Binary `bind.Pack` frames decoded so far. */
  inboundBinaryFrames = 0;
  /** Whether a call went out after the last frame came in. */
  awaitingReply = false;

  readonly #socket: FalqWebSocket;
  readonly #calls = new Map<number, PendingCall>();
  readonly #listeners = new Map<string, FalqChannelListener>();
  #nextId = 1;
  #closeError: FalqSocketClosedError | null = null;
  readonly #callWaiters = new Set<() => void>();
  #removePageHideListener: (() => void) | null = null;

  constructor(options: FalqWsTransportOptions) {
    this.cursors = options.cursors ?? new Map();
    this.encoding = options.encoding ?? "json";
    this.#socket = (options.webSocket ?? browserWebSocket)(
      negotiateFalqWsUrl(options.url, this.encoding),
      falqSocketProtocols(options.token),
    );
    this.#socket.binaryType = "arraybuffer";
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      const onPageHide = () => this.close();
      window.addEventListener("pagehide", onPageHide);
      this.#removePageHideListener = () => {
        window.removeEventListener("pagehide", onPageHide);
      };
    }
    let reportClosed: (error: FalqSocketClosedError) => void;
    this.closed = new Promise((resolve) => (reportClosed = resolve));
    this.opened = new Promise((resolve, reject) => {
      this.#socket.onopen = () => resolve();
      this.#socket.onclose = ({ code, reason }) => {
        this.#clearPageHideListener();
        const error = new FalqSocketClosedError({ code, reason });
        this.#closeError = error;
        for (const call of this.#calls.values()) call.reject(error);
        this.#calls.clear();
        this.#listeners.clear();
        for (const wake of this.#callWaiters) wake();
        this.#callWaiters.clear();
        reject(error);
        reportClosed(error);
      };
    });
    // A caller that only watches `closed` must not see an unhandled rejection.
    this.opened.catch(() => undefined);
    this.#socket.onmessage = ({ data }) => this.#receive(data);
  }

  call(method: string, params: Readonly<Record<string, unknown>> = {}): Promise<unknown> {
    if (this.#closeError !== null) return Promise.reject(this.#closeError);
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      this.#calls.set(id, { method, resolve, reject });
      this.awaitingReply = true;
      this.#socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      for (const wake of this.#callWaiters) wake();
      this.#callWaiters.clear();
    });
  }

  /** Resolves on the next call sent without an answer yet, or at once when one is out or closed. */
  awaitCall(): Promise<void> {
    if (this.awaitingReply || this.#closeError !== null) return Promise.resolve();
    return new Promise((resolve) => this.#callWaiters.add(resolve));
  }

  ping(): Promise<unknown> {
    return this.call("ping");
  }

  /**
   * Follows `channel` from its cursor, or from the server's oldest held event when it has none.
   * One listener per channel: a later one replaces it. Resolves once Falq accepts.
   */
  async subscribe(channel: string, listener: FalqChannelListener): Promise<void> {
    this.#listeners.set(channel, listener);
    const cursor = this.cursors.get(channel);
    await this.call(
      "subscribe",
      cursor === undefined ? { channel } : { channel, epoch: cursor.epoch, offset: cursor.offset },
    );
  }

  /** Stops `listener` unless another one has taken the channel over. */
  unsubscribe(channel: string, listener: FalqChannelListener): void {
    if (this.#listeners.get(channel) !== listener) return;
    this.#listeners.delete(channel);
    if (this.#closeError === null) {
      this.call("unsubscribe", { channel }).catch(() => undefined);
    }
  }

  close(): void {
    this.#clearPageHideListener();
    this.#socket.close(1000, "client closed");
  }

  #clearPageHideListener(): void {
    this.#removePageHideListener?.();
    this.#removePageHideListener = null;
  }

  #receive(data: unknown): void {
    this.inboundFrames += 1;
    this.awaitingReply = false;
    if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
      const decoded = decodePackedWsFrame(data);
      if (decoded === null) return;
      this.inboundBinaryFrames += 1;
      this.#handleMessage(decoded);
      return;
    }
    if (typeof data !== "string") return;
    let message: unknown;
    try {
      message = JSON.parse(data);
    } catch {
      return;
    }
    if (!isRecord(message)) return;
    this.#handleMessage(message);
  }

  #handleMessage(message: Record<string, unknown>): void {
    if (message.method === "event" && isRecord(message.params)) {
      this.#dispatch(message.params);
      return;
    }
    if (
      typeof message.channel === "string" &&
      typeof message.epoch === "string" &&
      typeof message.offset === "number" &&
      typeof message.event === "string"
    ) {
      this.#dispatch(message);
      return;
    }
    if (typeof message.id !== "number") return;
    const call = this.#calls.get(message.id);
    if (call === undefined) return;
    this.#calls.delete(message.id);
    if (isRecord(message.error)) {
      const { code, message: detail } = message.error;
      call.reject(
        new FalqRpcError({
          method: call.method,
          code: typeof code === "number" ? code : 0,
          message: typeof detail === "string" ? detail : `Falq refused ${call.method}.`,
        }),
      );
    } else {
      call.resolve(message.result);
    }
  }

  #dispatch(frame: Record<string, unknown>): void {
    const { channel, epoch, offset, event, data } = frame;
    if (
      typeof channel !== "string" ||
      typeof epoch !== "string" ||
      typeof offset !== "number" ||
      typeof event !== "string"
    ) {
      return;
    }
    const listener = this.#listeners.get(channel);
    if (listener === undefined) return;
    if (event === "epoch_reset" || event === "history_gap") {
      // The held history that follows starts below the old cursor.
      this.cursors.set(channel, { epoch, offset: 0 });
      listener.onReset(event);
      return;
    }
    const seen = this.cursors.get(channel);
    if (event === "synchronized") {
      // Its offset repeats the last event's, so it is not subject to the check below.
      if (seen?.epoch !== epoch || offset > seen.offset)
        this.cursors.set(channel, { epoch, offset });
      listener.onSynchronized();
      return;
    }
    if (seen !== undefined && seen.epoch === epoch && offset <= seen.offset) return;
    const cursor = { epoch, offset };
    this.cursors.set(channel, cursor);
    const decoded = decodeFalqEvent(event, data);
    if (decoded !== null) listener.onEvent(decoded, cursor);
  }
}
