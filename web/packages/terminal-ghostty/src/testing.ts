import type { GhosttyCellMetrics } from "./renderer";

/** Records every call and property set in order, for comparing what two renders draw. */
export function recordingContext(): { context: CanvasRenderingContext2D; log: string[] } {
  const log: string[] = [];
  const canvas = { width: 800, height: 600 };
  const context = new Proxy(
    {},
    {
      get: (_, name) => {
        if (name === "canvas") return canvas;
        if (name === "getTransform") return () => ({ a: 1.25, d: 1.25 });
        return (...args: unknown[]) => log.push(`${String(name)}(${args.join(", ")})`);
      },
      set: (_, name, value) => {
        log.push(`${String(name)} = ${value}`);
        return true;
      },
    },
  );
  return { context: context as CanvasRenderingContext2D, log };
}

export const testMetrics: GhosttyCellMetrics = { width: 7.3, height: 17, baseline: 13 };

/** Deterministic, so a failure can be run again. */
export function randomSource(seed: number): (limit: number) => number {
  let state = seed;
  return (limit) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return Math.floor((state / 2 ** 32) * limit);
  };
}

/** Styles, wide glyphs, clusters, and glyphs the renderer draws itself. */
export const OUTPUT_PIECES = [
  ..."abc|two words|  |\r\n|\n|\x1b[H|\x1b[K|\x1b[2J|\x1b[3;9H|\x1b[1;5H|\x1b[X|\x1b[P|\x1b[@|\x1b[D".split(
    "|",
  ),
  ..."\x1b[0m|\x1b[31m|\x1b[1m|\x1b[2m|\x1b[3m|\x1b[4m|\x1b[7m|\x1b[8m|\x1b[9m|\x1b[53m|\x1b[44m|\x1b[48;2;9;8;7m".split(
    "|",
  ),
  ..."界|한글|🙂|👩‍💻|e\u0301|é|──|━━━|╭─╮|│|█▀|▌|\ue0b0|\ue0b6|\ue0b1".split("|"),
  "\x1b[?1049h",
  "\x1b[?1049l",
];
