/** Falq's `/ws/terminals/{id}` socket: raw bytes both ways, with JSON text frames for control. */
import { falqSocketProtocols, falqSocketUrl } from "./url.ts";
import { browserWebSocket, type FalqWebSocketConstructor } from "./socket.ts";

export type FalqTerminalSignal = "SIGINT" | "SIGTERM" | "SIGKILL" | "SIGHUP" | "SIGQUIT";

export type FalqTerminalClientFrame =
  | { readonly type: "input"; readonly data: string }
  | { readonly type: "resize"; readonly rows: number; readonly cols: number }
  | { readonly type: "signal"; readonly signal: FalqTerminalSignal };

export type FalqTerminalServerFrame =
  | { readonly type: "ready"; readonly id: string; readonly rows: number; readonly cols: number }
  | { readonly type: "exit"; readonly message: string }
  | { readonly type: "error"; readonly message: string };

export const encodeTerminalFrame = (frame: FalqTerminalClientFrame): string =>
  JSON.stringify(frame);

export function decodeTerminalFrame(frame: string): FalqTerminalServerFrame | null {
  let value: unknown;
  try {
    value = JSON.parse(frame);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || !("type" in value)) return null;
  const fields = value as Record<string, unknown>;
  const message = typeof fields.message === "string" ? fields.message : "";
  switch (fields.type) {
    case "ready":
      return {
        type: "ready",
        id: String(fields.id ?? ""),
        rows: Number(fields.rows ?? 24),
        cols: Number(fields.cols ?? 80),
      };
    case "exit":
    case "error":
      return { type: fields.type, message };
    default:
      return null;
  }
}

export interface FalqTerminalListener {
  readonly onReady: (frame: Extract<FalqTerminalServerFrame, { type: "ready" }>) => void;
  /** The first chunk redraws the current screen; later ones are live output. */
  readonly onOutput: (text: string) => void;
  /**
   * Takes output as the bytes the PTY wrote, instead of `onOutput`. A character can span two calls;
   * the terminal engine joins it, so nothing has to decode the stream first.
   */
  readonly onOutputBytes?: (bytes: Uint8Array<ArrayBuffer>) => void;
  readonly onExit: (message: string) => void;
  readonly onError: (message: string) => void;
  /** The socket closed without an exit; the terminal itself keeps running. */
  readonly onDetached: (code: number) => void;
}

export interface FalqTerminalSocketOptions {
  readonly wsBaseUrl: string;
  readonly token?: string | null;
  readonly id: string;
  readonly cwd?: string;
  readonly rows?: number;
  readonly cols?: number;
  readonly machineId?: string;
  readonly webSocket?: FalqWebSocketConstructor;
}

const WEB_SOCKET_CONNECTING = 0;
const WEB_SOCKET_OPEN = 1;

export class FalqTerminalSocket {
  readonly #socket;
  readonly #queued: Array<string | Uint8Array<ArrayBuffer>> = [];

  constructor(options: FalqTerminalSocketOptions, listener: FalqTerminalListener) {
    this.#socket = (options.webSocket ?? browserWebSocket)(
      falqSocketUrl(options.wsBaseUrl, `/ws/terminals/${encodeURIComponent(options.id)}`, {
        cwd: options.cwd,
        rows: options.rows,
        cols: options.cols,
        machine_id: options.machineId,
      }),
      falqSocketProtocols(options.token),
    );
    this.#socket.binaryType = "arraybuffer";
    // One decoder for the whole stream, created lazily only when `onOutputBytes` is absent.
    let decoder: TextDecoder | null = null;
    let ended = false;
    this.#socket.onopen = () => {
      for (const frame of this.#queued.splice(0)) this.#socket.send(frame);
    };
    this.#socket.onmessage = ({ data }) => {
      if (data instanceof ArrayBuffer) {
        if (listener.onOutputBytes !== undefined) {
          if (data.byteLength > 0) listener.onOutputBytes(new Uint8Array(data));
          return;
        }
        decoder ??= new TextDecoder();
        const text = decoder.decode(data, { stream: true });
        if (text !== "") listener.onOutput(text);
        return;
      }
      const frame = typeof data === "string" ? decodeTerminalFrame(data) : null;
      if (frame === null) return;
      if (frame.type === "ready") return listener.onReady(frame);
      ended = true;
      if (frame.type === "exit") listener.onExit(frame.message);
      else listener.onError(frame.message);
    };
    this.#socket.onclose = ({ code }) => {
      this.#queued.length = 0;
      if (!ended) listener.onDetached(code);
    };
  }

  input(data: string): void {
    this.#send(encodeTerminalFrame({ type: "input", data }));
  }

  bytes(data: Uint8Array<ArrayBuffer>): void {
    this.#send(data);
  }

  resize(rows: number, cols: number): void {
    // Falq refuses a zero size, which a hidden panel reports.
    if (rows > 0 && cols > 0) this.#send(encodeTerminalFrame({ type: "resize", rows, cols }));
  }

  signal(signal: FalqTerminalSignal): void {
    this.#send(encodeTerminalFrame({ type: "signal", signal }));
  }

  close(): void {
    this.#socket.close(1000, "client closed");
  }

  #send(frame: string | Uint8Array<ArrayBuffer>): void {
    if (this.#socket.readyState === WEB_SOCKET_OPEN) this.#socket.send(frame);
    else if (this.#socket.readyState === WEB_SOCKET_CONNECTING) this.#queued.push(frame);
  }
}
