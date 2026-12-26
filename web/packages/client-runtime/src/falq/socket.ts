/**
 * Falq's one `/ws` connection: JSON-RPC calls out, channel events in.
 *
 * It opens once and never reconnects by itself; the connection supervisor owns retries and opens a
 * new transport. Cursors outlive a transport so the next one resumes where this one stopped.
 */
import { FalqRpcError, FalqSocketClosedError } from "./errors.ts";
import { falqSocketProtocols } from "./url.ts";
import { decodeFalqEvent, type FalqEvent } from "./wire.ts";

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

export class FalqWsTransport {
  readonly opened: Promise<void>;
  readonly closed: Promise<FalqSocketClosedError>;
  readonly cursors: FalqCursors;
  /** Frames received so far. */
  inboundFrames = 0;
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
    this.#socket = (options.webSocket ?? browserWebSocket)(
      options.url,
      falqSocketProtocols(options.token),
    );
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
    if (typeof data !== "string") return;
    let message: unknown;
    try {
      message = JSON.parse(data);
    } catch {
      return;
    }
    if (!isRecord(message)) return;
    if (message.method === "event" && isRecord(message.params)) {
      this.#dispatch(message.params);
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
