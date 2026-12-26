import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { GhosttyTerminalCore, type GhosttyTerminalEvent } from "./core";
import { GhosttyTerminalSurface } from "./surface";
import { renderGhosttySnapshot } from "./renderer";
import { OUTPUT_PIECES, randomSource, recordingContext, testMetrics } from "./testing";
import "../../../apps/web/src/lib/falqCompute";

vi.mock("../../../apps/web/src/wasm/falq-compute.wasm?url", async () => ({
  default: (await import("../../../apps/web/src/wasm/falq-compute.wasm?inline")).default,
}));

const theme = {
  foreground: { r: 250, g: 251, b: 252 },
  background: { r: 1, g: 2, b: 3 },
  cursor: { r: 9, g: 9, b: 9 },
};
const encoder = new TextEncoder();

let core: GhosttyTerminalCore;
let events: GhosttyTerminalEvent[];
beforeEach(async () => {
  events = [];
  core = await GhosttyTerminalCore.create(24, 6, 1, 1, theme, undefined, (event) =>
    events.push(event),
  );
});
afterEach(() => core.dispose());

describe("packed runs", () => {
  it("draw exactly what the cells they stand for draw", () => {
    const random = randomSource(11);
    for (let step = 0; step < 600; step += 1) {
      for (let count = random(10); count >= 0; count -= 1) {
        core.write(OUTPUT_PIECES[random(OUTPUT_PIECES.length)]!);
      }
      const point = () => ({ x: random(24), y: random(6) });
      if (random(8) === 0) core.setSelection(point(), point());
      if (random(8) === 0) core.clearSelection();
      const { runRows, ...cellsOnly } = { ...core.snapshot(), cursorStyle: random(4) };
      const options = {
        metrics: testMetrics,
        fontSize: 13,
        fontFamily: "monospace",
        padding: 4,
        forceFull: random(4) === 0,
        cursorOn: true,
        hoveredLinkRange: random(3) === 0 ? { start: { x: 3, y: 1 }, end: { x: 9, y: 2 } } : null,
      };
      const fromRuns = recordingContext();
      const fromCells = recordingContext();
      renderGhosttySnapshot({
        ...options,
        context: fromRuns.context,
        snapshot: { ...cellsOnly, runRows: runRows! },
      });
      renderGhosttySnapshot({ ...options, context: fromCells.context, snapshot: cellsOnly });
      expect(fromRuns.log).toEqual(fromCells.log);
      for (const row of cellsOnly.rowData) expect(row.cells.length).toBe(row.width);
    }
  });

  it("read a row whose clusters outgrow the text buffer", () => {
    // 24 columns start with 96 bytes.
    const cluster = `e${"\u0301".repeat(10)}`;
    core.write(cluster.repeat(8));
    const [row] = core.snapshot().rowData;
    expect(row!.text).toBe(cluster.repeat(8));
    expect(row!.cells[1]!.text).toBe(cluster);
  });
});

describe("raw bytes", () => {
  it("join characters and sequences split between writes", async () => {
    const reference = await GhosttyTerminalCore.create(24, 6, 1, 1, theme);
    const text = "\x1b[31m界🙂\x1b[0m e\u0301 \x1b[48;2;1;2;3mx";
    reference.write(text);
    for (const byte of encoder.encode(text)) core.write(Uint8Array.of(byte));
    expect(core.snapshot()).toEqual(reference.snapshot());
    reference.dispose();
  });

  it("end a synchronized frame that reopens, with its marker split between writes", () => {
    const ended = vi.fn();
    core.write(encoder.encode("\x1b[?2026h"));
    core.write(encoder.encode("draw\x1b[?20"), ended);
    expect(ended).not.toHaveBeenCalled();
    core.write(encoder.encode("26lnext\x1b[?2026h"), ended);
    expect(ended).toHaveBeenCalledTimes(1);
    expect(core.isSynchronizedOutput()).toBe(true);
  });

  it("feeds raw bytes through core.feedBytes and GhosttyTerminalSurface.writeBytes", () => {
    const bytes = encoder.encode("hello-vt");
    const feedSpy = vi.spyOn(core, "feedBytes");
    const fakeSurface = {
      disposed: false,
      findCache: {},
      core,
      synchronizedRenderTimer: null,
      synchronizeMouseTrackingState: vi.fn(),
      cursorOn: false,
      scrollbarDirty: false,
      requestRender: vi.fn(),
    };
    GhosttyTerminalSurface.prototype.writeBytes.call(fakeSurface, bytes);
    expect(feedSpy).toHaveBeenCalledTimes(1);
    expect(feedSpy).toHaveBeenCalledWith(bytes, undefined);
    expect(fakeSurface.requestRender).toHaveBeenCalledTimes(1);
    expect(core.snapshot().rowData[0]!.text).toContain("hello-vt");
  });
});

describe("program events", () => {
  const output =
    "\x1b]52;c;aMOp\x07\x1b]52;p;aGk=\x07\x1b]52;c;?\x07\x1b]52;c;/w==\x07" +
    "\x1b]133;A\x07$ \x1b]133;B\x07ls\r\n\x1b]133;C\x07\x1b]133;D;-1\x07\x1b]133;D\x07\x1b]9;4;1;40\x07";

  it("report copies, prompt marks and progress", () => {
    core.write(output);
    // Neither a PRIMARY write, a query nor text that is not UTF-8 is a copy.
    expect(events).toEqual([
      { type: "prompt", mark: "prompt" },
      { type: "prompt", mark: "command" },
      { type: "prompt", mark: "output" },
      { type: "prompt", mark: "end", exitCode: -1 },
      { type: "prompt", mark: "end", exitCode: null },
      { type: "progress", progress: { state: "normal", percent: 40 } },
      { type: "clipboard", text: "h\u00e9" },
    ]);
    core.write("x");
    expect(events).toHaveLength(7);
  });

  it("restore only progress from a replay", () => {
    core.resetAndWrite(output);
    expect(events).toEqual([{ type: "progress", progress: { state: "normal", percent: 40 } }]);
    core.resetAndWrite("");
    expect(events.at(-1)).toEqual({ type: "progress", progress: null });
  });

  it("find prompts by screen row", () => {
    core.write(`\x1b]133;A\x07$ one${"\r\nout".repeat(8)}\r\n\x1b]133;A\x07$ two`);
    expect(core.promptRow(9, "previous")).toBe(0);
    expect(core.promptRow(0, "next")).toBe(9);
    expect(core.promptRow(9, "next")).toBeNull();
  });
});
