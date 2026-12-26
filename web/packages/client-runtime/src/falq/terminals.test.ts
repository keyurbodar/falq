import { retainedTerminalHistory } from "@t3tools/contracts/terminal";
import { describe, expect, it } from "vite-plus/test";

import { FalqTerminalHistory } from "./terminals.ts";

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
});
