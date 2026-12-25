import "culori/css";
import { converter, modeOkhsl, parse, useMode } from "culori/fn";

// Registers the one color space CSS has no syntax for. Not a React hook, despite culori's name.
const registerMode = useMode;
registerMode(modeOkhsl);

const toOklch = converter("oklch");

const NUMBER = String.raw`[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?`;
const SEPARATOR = String.raw`(?:\s*,\s*|\s+)`;
const OKHSL = new RegExp(
  String.raw`^okhsl\(\s*(${NUMBER})(deg|turn|rad)?${SEPARATOR}(${NUMBER})(%?)${SEPARATOR}(${NUMBER})(%?)(?:\s*[/,]\s*(${NUMBER})(%?))?\s*\)$`,
  "i",
);

const DEGREES_PER_UNIT: Record<string, number> = { deg: 1, turn: 360, rad: 180 / Math.PI };

function parseOkhsl(input: string) {
  const match = OKHSL.exec(input);
  if (!match) return undefined;
  const [, hue, unit, saturation, saturationUnit, lightness, lightnessUnit, alpha, alphaUnit] =
    match;
  const fraction = (value: string | undefined, percent: string | undefined) =>
    Math.min(1, Math.max(0, Number(value) / (percent === "%" ? 100 : 1)));
  return {
    mode: "okhsl" as const,
    h: Number(hue) * (DEGREES_PER_UNIT[unit?.toLowerCase() ?? "deg"] ?? 1),
    s: fraction(saturation, saturationUnit),
    l: fraction(lightness, lightnessUnit),
    ...(alpha === undefined ? {} : { alpha: fraction(alpha, alphaUnit) }),
  };
}

const format = (value: number, precision: number) => String(Number(value.toFixed(precision)));

/**
 * `oklch(...)`, `okhsl(h s l)`, hex and every other CSS color, written as `oklch()`. `null` when
 * the input is not a literal color.
 */
export function toOklchCss(input: string): string | null {
  const text = input.trim();
  const parsed = parseOkhsl(text) ?? parse(text);
  if (!parsed) return null;
  const { l = 0, c = 0, h = 0, alpha = 1 } = toOklch(parsed);
  if (![l, c, h, alpha].every(Number.isFinite)) return null;
  const lightness = Math.min(1, Math.max(0, l));
  // Below this chroma a hue is rounding noise.
  const chroma = c < 0.00005 ? 0 : c;
  const hue = chroma === 0 ? 0 : ((h % 360) + 360) % 360;
  const body = `${format(lightness, 5)} ${format(chroma, 5)} ${format(hue, 3)}`;
  return alpha < 1 ? `oklch(${body} / ${format(Math.max(0, alpha), 4)})` : `oklch(${body})`;
}
