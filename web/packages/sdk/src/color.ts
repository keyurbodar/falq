import { parseCssColorToOklch } from "@t3tools/shared/colorMath";

const format = (value: number, precision: number): string => String(Number(value.toFixed(precision)));

/**
 * `oklch(...)`, `okhsl(h s l)`, hex and every other CSS color, written as `oklch()`. `null` when
 * the input is not a literal color.
 */
export function toOklchCss(input: string): string | null {
  const parsed = parseCssColorToOklch(input);
  if (!parsed) return null;
  const { L, C, h, alpha } = parsed;
  if (![L, C, h, alpha].every(Number.isFinite)) return null;
  const lightness = Math.min(1, Math.max(0, L));
  // Below this chroma a hue is rounding noise.
  const chroma = C < 0.00005 ? 0 : C;
  const hue = chroma === 0 ? 0 : ((h % 360) + 360) % 360;
  const body = `${format(lightness, 5)} ${format(chroma, 5)} ${format(hue, 3)}`;
  return alpha < 1 ? `oklch(${body} / ${format(Math.max(0, alpha), 4)})` : `oklch(${body})`;
}
