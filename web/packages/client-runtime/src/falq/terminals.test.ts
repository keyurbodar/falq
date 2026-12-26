import { retainedTerminalHistory } from "@t3tools/contracts/terminal";
import { describe, expect, it, vi } from "vite-plus/test";

import type { FalqWebSocket, FalqWebSocketConstructor } from "./socket.ts";
import { FalqTerminalHistory, FalqTerminals } from "./terminals.ts";

describe("FalqTerminalHistory", () => {
  it("keeps short output whole, and nothing after a clear", () => {
    const history = new FalqTerminalHistory(64);
    history.write("one ");
    history.write("two");
    expect(history.read()).toBe("one two");
    history.clear();
    expect(history.read()).toBe("");
    history.write("three");
    expect(history.read()).toBe("three");
  });

  it("reads what cutting the whole output once would keep", () => {
    // Chunks of every size, so drops and cuts land inside characters and control sequences.
    const pieces = [
      "plain text\r\n",
      "\u001b[38;5;196mred\u001b[0m",
      "\u001b]0;a title that is long\u0007",
      "é漢😀",
      "\u001bPq#0;2;0;0;0\u001b\\",
      "x".repeat(700),
    ];
    let seed = 7;
    const next = (below: number) => (seed = (seed * 48_271) % 2_147_483_647) % below;
    for (const maxBytes of [0, 1, 50, 1_000, 40_000]) {
      const history = new FalqTerminalHistory(maxBytes);
      let all = "";
      for (let write = 0; write < 1_500; write += 1) {
        let data = "";
        for (let count = next(maxBytes > 1_000 ? 40 : 4) + 1; count > 0; count -= 1) {
          data += pieces[next(pieces.length)]!;
        }
        // Splits a sequence across writes, as a PTY read does.
        const split = next(data.length);
        const parts = [data.slice(0, split), data.slice(split)];
        for (const part of parts) {
          history.write(part);
          all += part;
        }
        if (write % 50 === 0) expect(history.read()).toBe(retainedTerminalHistory(all, maxBytes));
      }
      expect(history.read()).toBe(retainedTerminalHistory(all, maxBytes));
    }
  });

  it("resumes outside a control sequence that dropped output left open", () => {
    const history = new FalqTerminalHistory(100);
    history.write("\u001b]0;" + "t".repeat(16 * 1024));
    history.write("t".repeat(16 * 1024));
    history.write("title end\u0007$ ");
    expect(history.read()).toBe("$ ");
  });

  it("writes in constant time once full", () => {
    const history = new FalqTerminalHistory();
    const chunk = "\u001b[32m" + "0123456789abcdef".repeat(64) + "\u001b[0m\r\n";
    for (let written = 0; written < 1024 * 1024; written += chunk.length) history.write(chunk);
    // The best of a few runs, so a busy machine does not fail the budget.
    let best = Infinity;
    for (let run = 0; run < 5; run += 1) {
      const start = performance.now();
      for (let write = 0; write < 5_000; write += 1) history.write(chunk);
      best = Math.min(best, performance.now() - start);
    }
    expect(best).toBeLessThan(15);
    expect(history.read().length).toBeLessThanOrEqual(512 * 1024);
  });

  it("bypasses TextDecoder on the binary PTY hot path and decodes lazily on .data or read()", () => {
    const sockets: Array<FalqWebSocket> = [];
    const FakeWebSocket: FalqWebSocketConstructor = () => {
      const ws: FalqWebSocket = {
        readyState: 1,
        binaryType: "arraybuffer",
        onopen: null,
        onmessage: null,
        onclose: null,
        send: () => {},
        close: () => {},
      };
      sockets.push(ws);
      return ws;
    };
    const terminals = new FalqTerminals({
      wsBaseUrl: "wss://falq.test/ws",
      webSocket: FakeWebSocket,
      now: () => 1_000,
    });
    const received: Array<{ readonly type: string; readonly dataBytes?: Uint8Array; readonly data?: string }> = [];
    const stop = terminals.attach(
      { threadId: "t1", terminalId: "term-1" },
      { cwd: "/repo", rows: 24, cols: 80 },
      (event) => {
        if (event.type === "output") {
          // Hot-path consumer reads ONLY dataBytes and never accesses event.data.
          const withBytes = event as typeof event & { readonly dataBytes?: Uint8Array };
          received.push({ type: event.type, ...(withBytes.dataBytes ? { dataBytes: withBytes.dataBytes } : {}) });
        }
      },
    );
    const decodeSpy = vi.spyOn(TextDecoder.prototype, "decode");
    const payload = new TextEncoder().encode("hello zero-copy\r\n");
    const buffer = payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength);
    sockets[0]!.onmessage?.({ data: buffer });

    expect(received).toHaveLength(1);
    expect(received[0]!.dataBytes).toBeInstanceOf(Uint8Array);
    expect(Array.from(received[0]!.dataBytes!)).toEqual(Array.from(payload));
    // Zero UTF-16 decode happened on the live binary hot path!
    expect(decodeSpy).not.toHaveBeenCalled();

    // Now verify lazy decoding works when a snapshot/history consumer reads text.
    const snap = terminals.open({ threadId: "t1", terminalId: "term-1" }, { cwd: "/repo" });
    expect(snap.history).toBe("hello zero-copy\r\n");
    expect(decodeSpy).toHaveBeenCalled();

    decodeSpy.mockRestore();
    stop();
    terminals.dispose();
  });

  it("uses T3 Code's 'Terminal N' label when idle and preserves running subprocess labels", () => {
    const terminals = new FalqTerminals({
      wsBaseUrl: "ws://falq.test",
      token: null,
      now: () => 1_700_000_000_000,
    });
    const key = { threadId: "t1", terminalId: "term-1" };
    expect(terminals.summary(key, "/repo").label).toBe("Terminal 1");
    terminals.updated({
      terminal_id: "t1--term-1",
      kind: "activity",
      cwd: "/repo",
      has_running_subprocess: true,
      label: "bun dev",
    });
    expect(terminals.summary(key, "/repo").label).toBe("bun dev");
    terminals.updated({
      terminal_id: "t1--term-1",
      kind: "activity",
      cwd: "/repo",
      has_running_subprocess: false,
      label: "",
    });
    expect(terminals.summary(key, "/repo").label).toBe("Terminal 1");
    terminals.dispose();
  });
});
