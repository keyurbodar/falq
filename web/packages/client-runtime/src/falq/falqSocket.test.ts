import { describe, expect, it } from "@effect/vitest";

import { FalqRpcError, FalqSocketClosedError } from "./errors.ts";
import { FalqTestServer, socketRecorder } from "./falqTestServer.ts";
import {
  decodePackedLiveSplice,
  encodePackedLiveSplice,
  encodePackedWsFrame,
  type FalqChannelListener,
  type FalqCursors,
  FalqWsTransport,
} from "./socket.ts";
import { FalqTerminalSocket } from "./terminal.ts";

function recorder() {
  const log: Array<string> = [];
  const listener: FalqChannelListener = {
    onEvent: ({ event, data }, { offset }) =>
      log.push(event === "text_delta" ? `${offset}:${data.text}` : `${offset}:${event}`),
    onReset: (reason) => log.push(reason),
    onSynchronized: () => log.push("synchronized"),
  };
  return { log, listener };
}

async function connect(server: FalqTestServer, cursors: FalqCursors = new Map()) {
  const transport = new FalqWsTransport({
    url: "ws://falq.test/ws",
    cursors,
    webSocket: server.webSocket,
  });
  await transport.opened;
  return transport;
}

const say = (server: FalqTestServer, text: string) =>
  server.publish("thread:t1", "text_delta", { text });

describe("FalqWsTransport", () => {
  it("replays what a channel holds, says it is synchronized, then goes live", async () => {
    const server = new FalqTestServer();
    say(server, "a");
    say(server, "b");
    const transport = await connect(server);
    const { log, listener } = recorder();
    await transport.subscribe("thread:t1", listener);
    say(server, "c");

    expect(log).toEqual(["1:a", "2:b", "synchronized", "3:c"]);
    expect(server.sockets[0]?.calls()).toEqual([
      { jsonrpc: "2.0", id: 1, method: "subscribe", params: { channel: "thread:t1" } },
    ]);
    expect(transport.cursors.get("thread:t1")).toEqual({ epoch: "epoch-1", offset: 3 });
  });

  it("resumes the next connection from its cursor", async () => {
    const server = new FalqTestServer();
    const cursors: FalqCursors = new Map();
    const { log, listener } = recorder();
    say(server, "a");
    const first = await connect(server, cursors);
    await first.subscribe("thread:t1", listener);
    first.close();
    say(server, "b");
    const second = await connect(server, cursors);
    await second.subscribe("thread:t1", listener);

    expect(server.sockets[1]?.calls()[0]?.params).toEqual({
      channel: "thread:t1",
      epoch: "epoch-1",
      offset: 1,
    });
    expect(log).toEqual(["1:a", "synchronized", "2:b", "synchronized"]);
  });

  it("drops events it has already seen", async () => {
    const server = new FalqTestServer();
    const transport = await connect(server);
    const { log, listener } = recorder();
    await transport.subscribe("thread:t1", listener);
    const [socket] = server.sockets;
    const frame = (offset: number, text: string) =>
      socket?.json({
        jsonrpc: "2.0",
        method: "event",
        params: {
          channel: "thread:t1",
          epoch: "epoch-1",
          offset,
          event: "text_delta",
          data: { text },
        },
      });
    for (const [offset, text] of [
      [1, "a"],
      [1, "a"],
      [3, "c"],
      [2, "b"],
      [4, "d"],
    ] as const) {
      frame(offset, text);
    }
    expect(log).toEqual(["synchronized", "1:a", "3:c", "4:d"]);
  });

  it("reports a new epoch, then reads its offsets from the start", async () => {
    const server = new FalqTestServer();
    const cursors: FalqCursors = new Map([["thread:t1", { epoch: "epoch-0", offset: 40 }]]);
    say(server, "a");
    const transport = await connect(server, cursors);
    const { log, listener } = recorder();
    await transport.subscribe("thread:t1", listener);
    expect(log).toEqual(["epoch_reset", "1:a", "synchronized"]);
    expect(cursors.get("thread:t1")).toEqual({ epoch: "epoch-1", offset: 1 });
  });

  it("reports history that was trimmed", async () => {
    const server = new FalqTestServer();
    for (const text of ["a", "b", "c", "d"]) say(server, text);
    server.trim("thread:t1", 1);
    const transport = await connect(
      server,
      new Map([["thread:t1", { epoch: "epoch-1", offset: 1 }]]),
    );
    const { log, listener } = recorder();
    await transport.subscribe("thread:t1", listener);
    expect(log).toEqual(["history_gap", "4:d", "synchronized"]);
  });

  it("rejects one refused call and stays open", async () => {
    const { sockets, webSocket } = socketRecorder();
    const transport = new FalqWsTransport({ url: "ws://falq.test/ws", webSocket });
    const [socket] = sockets;
    socket?.accept();
    const refused = transport.call("subscribe", { channel: "nope" });
    socket?.json({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: "unknown channel" } });
    await expect(refused).rejects.toEqual(
      new FalqRpcError({ method: "subscribe", code: -32602, message: "unknown channel" }),
    );
    const answered = transport.ping();
    socket?.json({ jsonrpc: "2.0", id: 2, result: { ok: true } });
    await expect(answered).resolves.toEqual({ ok: true });
  });

  it("fails open calls when the socket closes and does not reconnect", async () => {
    const { sockets, webSocket } = socketRecorder();
    const transport = new FalqWsTransport({ url: "ws://falq.test/ws", webSocket });
    sockets[0]?.accept();
    const waiting = transport.ping();
    sockets[0]?.close(1006, "gone");
    const closed = new FalqSocketClosedError({ code: 1006, reason: "gone" });
    await expect(waiting).rejects.toEqual(closed);
    await expect(transport.closed).resolves.toEqual(closed);
    await expect(transport.ping()).rejects.toEqual(closed);
    expect(sockets).toHaveLength(1);
  });

  it("offers the key as a subprotocol", () => {
    const { sockets, webSocket } = socketRecorder();
    new FalqWsTransport({ url: "wss://falq.test/ws", token: "k3y", webSocket });
    expect(sockets[0]).toMatchObject({
      url: "wss://falq.test/ws",
      protocols: ["falq.v1", "falq.bearer.k3y"],
    });
  });

  it("wakes awaitCall waiters when the socket closes so disconnected callers never hang", async () => {
    const { sockets, webSocket } = socketRecorder();
    const transport = new FalqWsTransport({ url: "ws://falq.test/ws", webSocket });
    sockets[0]?.accept();
    const waiting = transport.awaitCall();
    sockets[0]?.close(1006, "gone");
    await expect(waiting).resolves.toBeUndefined();
    // Subsequent awaitCall after close also resolves immediately.
    await expect(transport.awaitCall()).resolves.toBeUndefined();
  });

  it("negotiates ?encoding=pack, decodes binary bind.Pack live_splice frames, and falls back to JSON transparently", async () => {
    const { sockets, webSocket } = socketRecorder();
    const transport = new FalqWsTransport({
      url: "wss://falq.test/ws?v=1",
      token: "k3y",
      encoding: "pack",
      webSocket,
    });
    const socket = sockets[0]!;
    expect(socket.url).toBe("wss://falq.test/ws?v=1&encoding=pack");
    expect(socket.binaryType).toBe("arraybuffer");

    socket.accept();
    const events: Array<{ readonly event: string; readonly data: unknown; readonly offset: number }> = [];
    const sub = transport.subscribe("app:events", {
      onEvent: (evt, cursor) => events.push({ event: evt.event, data: evt.data, offset: cursor.offset }),
      onReset: () => undefined,
      onSynchronized: () => undefined,
    });
    socket.json({ jsonrpc: "2.0", id: 1, result: { ok: true } });
    await sub;

    // 1) Raw Blood `live.pack_splice(RowSplice)` binary frame (ZigZag old_index = -1)
    const rawSplice = {
      view_id: 42,
      epoch: 1,
      seq: 1,
      op: "insert" as const,
      row_id: "row-α",
      index: 0,
      old_index: -1,
      payload_json: JSON.stringify({ title: "Hello €", active: true }),
      total_rows: 1,
    };
    const rawBytes = encodePackedLiveSplice(rawSplice);
    expect(decodePackedLiveSplice(rawBytes)).toEqual(rawSplice);
    socket.receive(rawBytes.buffer);

    // 2) Framed "FPK\x01" binary envelope with move splice
    const moveSplice = {
      view_id: 42,
      epoch: 1,
      seq: 2,
      op: "move" as const,
      row_id: "row-α",
      index: 3,
      old_index: 0,
      payload_json: "",
      total_rows: 4,
    };
    const framed = encodePackedWsFrame({
      channel: "app:events",
      epoch: "1",
      offset: 2,
      event: "live_splice",
      splice: moveSplice,
    });
    socket.receive(framed.buffer);

    // 3) Transparent UTF-8 JSON inside binary frame fallback
    const jsonBinary = new TextEncoder().encode(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "event",
        params: {
          channel: "app:events",
          epoch: "1",
          offset: 3,
          event: "live_splice",
          data: { ...moveSplice, seq: 3, op: "remove", index: 0, old_index: 3, total_rows: 3 },
        },
      }),
    );
    socket.receive(jsonBinary.buffer);

    // 4) Transparent plain JSON text frame fallback on the same pack-negotiated socket
    socket.json({
      jsonrpc: "2.0",
      method: "event",
      params: {
        channel: "app:events",
        epoch: "1",
        offset: 4,
        event: "extensions_reloaded",
        data: { epoch: 2, ext_id: "acme", reason: "apply" },
      },
    });

    // 5) Malformed binary frame is safely ignored
    socket.receive(new Uint8Array([0xff, 0xff, 0xff]).buffer);

    expect(transport.inboundBinaryFrames).toBe(3);
    expect(events).toEqual([
      { event: "live_splice", data: rawSplice, offset: 1 },
      { event: "live_splice", data: moveSplice, offset: 2 },
      {
        event: "live_splice",
        data: { ...moveSplice, seq: 3, op: "remove", index: 0, old_index: 3, total_rows: 3 },
        offset: 3,
      },
      { event: "extensions_reloaded", data: { epoch: 2, ext_id: "acme", reason: "apply" }, offset: 4 },
    ]);
  });
});

describe("FalqTerminalSocket", () => {
  function open() {
    const { sockets, webSocket } = socketRecorder();
    const log: Array<string> = [];
    const terminal = new FalqTerminalSocket(
      {
        wsBaseUrl: "https://falq.test/",
        token: "k3y",
        id: "t1:term 1",
        cwd: "/my repo",
        rows: 24,
        cols: 80,
        webSocket,
      },
      {
        onReady: ({ rows, cols }) => log.push(`ready ${rows}x${cols}`),
        onOutput: (text) => log.push(`out ${text}`),
        onExit: (message) => log.push(`exit ${message}`),
        onError: (message) => log.push(`error ${message}`),
        onDetached: (code) => log.push(`detached ${code}`),
      },
    );
    return { terminal, socket: sockets[0]!, log };
  }

  it("opens the terminal's own socket on the same host", () => {
    const { socket } = open();
    expect(socket.url).toBe(
      "wss://falq.test/ws/terminals/t1%3Aterm%201?cwd=%2Fmy+repo&rows=24&cols=80",
    );
    expect(socket.protocols).toEqual(["falq.v1", "falq.bearer.k3y"]);
    expect(socket.binaryType).toBe("arraybuffer");
  });

  it("encodes control frames, holding them until the socket opens", () => {
    const { terminal, socket } = open();
    terminal.input("ls\r");
    expect(socket.sent).toEqual([]);
    socket.accept();
    terminal.resize(40, 120);
    terminal.resize(0, 120);
    terminal.signal("SIGINT");
    const bytes = new Uint8Array([3]);
    terminal.bytes(bytes);
    expect(socket.sent).toEqual([
      '{"type":"input","data":"ls\\r"}',
      '{"type":"resize","rows":40,"cols":120}',
      '{"type":"signal","signal":"SIGINT"}',
      bytes,
    ]);
  });

  it("reads output whose characters span frames", () => {
    const { socket, log } = open();
    socket.accept();
    socket.json({ type: "ready", id: "x", rows: 24, cols: 80 });
    const euro = new TextEncoder().encode("€!");
    socket.receive(euro.slice(0, 2).buffer);
    socket.receive(euro.slice(2).buffer);
    socket.json({ type: "exit", message: "code 0" });
    socket.close(1000);
    expect(log).toEqual(["ready 24x80", "out €!", "exit code 0"]);
  });

  it("tells a lost socket from a finished terminal", () => {
    const { socket, log } = open();
    socket.accept();
    socket.close(1006);
    expect(log).toEqual(["detached 1006"]);
  });

  it("clears queued input on close and ignores writes after close", () => {
    const { terminal, socket } = open();
    terminal.input("before-open\r");
    socket.close(1006);
    terminal.input("after-close\r");
    // Even if onopen were erroneously triggered later, nothing queued before/after close is sent.
    socket.accept();
    expect(socket.sent).toEqual([]);
  });
});
