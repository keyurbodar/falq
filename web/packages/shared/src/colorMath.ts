/**
 * Zero-dependency pure-TypeScript color math:
 * - OKLCH ↔ OKLab ↔ linear sRGB ↔ sRGB
 * - OKHSL ↔ sRGB (Björn Ottosson's exact formulation)
 * - CSS color parsing: hex, named colors, rgb/rgba, hsl/hsla, hwb, oklch, oklab, okhsl
 * - WCAG relative luminance & contrast ratio
 */

export interface SrgbColor {
  readonly r: number; // 0..1
  readonly g: number; // 0..1
  readonly b: number; // 0..1
}

export interface OklabColor {
  readonly L: number;
  readonly a: number;
  readonly b: number;
}

export interface OklchColor {
  readonly L: number;
  readonly C: number;
  readonly h: number;
}

export interface OkhslColor {
  readonly h: number; // degrees
  readonly s: number; // 0..1
  readonly l: number; // 0..1
}

export interface ParsedOklchColor {
  readonly L: number;
  readonly C: number;
  readonly h: number;
  readonly alpha: number;
}

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

// ---- sRGB <-> linear sRGB ----

export function srgbToLinear(c: number): number {
  const abs = Math.abs(c);
  if (abs <= 0.04045) return c / 12.92;
  return Math.sign(c) * ((abs + 0.055) / 1.055) ** 2.4;
}

export function linearToSrgb(c: number): number {
  const abs = Math.abs(c);
  if (abs <= 0.0031308) return c * 12.92;
  return Math.sign(c) * (1.055 * abs ** (1 / 2.4) - 0.055);
}

// ---- linear sRGB <-> OKLab <-> OKLCH ----

export function linearSrgbToOklab(r: number, g: number, b: number): OklabColor {
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return {
    L: 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    a: 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    b: 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  };
}

export function oklabToLinearSrgb(L: number, a: number, b: number): SrgbColor {
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.291485548 * b;
  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;
  return {
    r: 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    g: -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    b: -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  };
}

export function oklabToOklch({ L, a, b }: OklabColor): OklchColor {
  const C = Math.hypot(a, b);
  const h = C < 1e-7 ? 0 : (((Math.atan2(b, a) * 180) / Math.PI) % 360 + 360) % 360;
  return { L, C, h };
}

export function oklchToOklab({ L, C, h }: OklchColor): OklabColor {
  const rad = (h * Math.PI) / 180;
  return { L, a: C * Math.cos(rad), b: C * Math.sin(rad) };
}

export function srgbToOklch({ r, g, b }: SrgbColor): OklchColor {
  return oklabToOklch(linearSrgbToOklab(srgbToLinear(r), srgbToLinear(g), srgbToLinear(b)));
}

export function oklchToSrgb(color: OklchColor): SrgbColor {
  const { L, a, b } = oklchToOklab(color);
  const lin = oklabToLinearSrgb(L, a, b);
  return {
    r: clamp01(linearToSrgb(lin.r)),
    g: clamp01(linearToSrgb(lin.g)),
    b: clamp01(linearToSrgb(lin.b)),
  };
}

// ---- OKHSL <-> sRGB (Björn Ottosson) ----

const K1 = 0.206;
const K2 = 0.03;
const K3 = (1 + K1) / (1 + K2);

function toe(x: number): number {
  return 0.5 * (K3 * x - K1 + Math.sqrt((K3 * x - K1) * (K3 * x - K1) + 4 * K2 * K3 * x));
}

function toeInv(x: number): number {
  return (x * x + K1 * x) / (K3 * (x + K2));
}

function computeMaxSaturation(a: number, b: number): number {
  let k0: number, k1: number, k2: number, k3: number, k4: number;
  let wl: number, wm: number, ws: number;
  if (-1.88170328 * a - 0.80936493 * b > 1) {
    k0 = 1.19086277; k1 = 1.76576728; k2 = 0.59662641; k3 = 0.75515197; k4 = 0.56771245;
    wl = 4.0767416621; wm = -3.3077115913; ws = 0.2309699292;
  } else if (1.81444104 * a - 1.19445276 * b > 1) {
    k0 = 0.73956515; k1 = -0.45954404; k2 = 0.08285427; k3 = 0.1254107; k4 = 0.14503204;
    wl = -1.2684380046; wm = 2.6097574011; ws = -0.3413193965;
  } else {
    k0 = 1.35733652; k1 = -0.00915799; k2 = -1.1513021; k3 = -0.50559606; k4 = 0.00692167;
    wl = -0.0041960863; wm = -0.7034186147; ws = 1.707614701;
  }
  let S = k0 + k1 * a + k2 * b + k3 * a * a + k4 * a * b;
  const k_l = 0.3963377774 * a + 0.2158037573 * b;
  const k_m = -0.1055613458 * a - 0.0638541728 * b;
  const k_s = -0.0894841775 * a - 1.291485548 * b;
  const l_ = 1 + S * k_l;
  const m_ = 1 + S * k_m;
  const s_ = 1 + S * k_s;
  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;
  const l_dS = 3 * k_l * l_ * l_;
  const m_dS = 3 * k_m * m_ * m_;
  const s_dS = 3 * k_s * s_ * s_;
  const l_dS2 = 6 * k_l * k_l * l_;
  const m_dS2 = 6 * k_m * k_m * m_;
  const s_dS2 = 6 * k_s * k_s * s_;
  const f = wl * l + wm * m + ws * s;
  const f1 = wl * l_dS + wm * m_dS + ws * s_dS;
  const f2 = wl * l_dS2 + wm * m_dS2 + ws * s_dS2;
  S -= (f * f1) / (f1 * f1 - 0.5 * f * f2);
  return S;
}

function findCusp(a: number, b: number): [number, number] {
  const S_cusp = computeMaxSaturation(a, b);
  const rgb = oklabToLinearSrgb(1, S_cusp * a, S_cusp * b);
  const L_cusp = Math.cbrt(1 / Math.max(rgb.r, rgb.g, rgb.b));
  return [L_cusp, L_cusp * S_cusp];
}

function findGamutIntersection(
  a: number,
  b: number,
  L1: number,
  C1: number,
  L0: number,
  cusp: [number, number],
): number {
  let t: number;
  if ((L1 - L0) * cusp[1] - (cusp[0] - L0) * C1 <= 0) {
    t = (cusp[1] * L0) / (C1 * cusp[0] + cusp[1] * (L0 - L1));
  } else {
    t = (cusp[1] * (L0 - 1)) / (C1 * (cusp[0] - 1) + cusp[1] * (L0 - L1));
    const dL = L1 - L0;
    const dC = C1;
    const k_l = 0.3963377774 * a + 0.2158037573 * b;
    const k_m = -0.1055613458 * a - 0.0638541728 * b;
    const k_s = -0.0894841775 * a - 1.291485548 * b;
    const l_dt = dL + dC * k_l;
    const m_dt = dL + dC * k_m;
    const s_dt = dL + dC * k_s;
    const L = L0 * (1 - t) + t * L1;
    const C = t * C1;
    const l_ = L + C * k_l;
    const m_ = L + C * k_m;
    const s_ = L + C * k_s;
    const l = l_ * l_ * l_;
    const m = m_ * m_ * m_;
    const s = s_ * s_ * s_;
    const ldt = 3 * l_dt * l_ * l_;
    const mdt = 3 * m_dt * m_ * m_;
    const sdt = 3 * s_dt * s_ * s_;
    const ldt2 = 6 * l_dt * l_dt * l_;
    const mdt2 = 6 * m_dt * m_dt * m_;
    const sdt2 = 6 * s_dt * s_dt * s_;
    const r = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s - 1;
    const r1 = 4.0767416621 * ldt - 3.3077115913 * mdt + 0.2309699292 * sdt;
    const r2 = 4.0767416621 * ldt2 - 3.3077115913 * mdt2 + 0.2309699292 * sdt2;
    const u_r = r1 / (r1 * r1 - 0.5 * r * r2);
    let t_r = -r * u_r;
    const g = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s - 1;
    const g1 = -1.2684380046 * ldt + 2.6097574011 * mdt - 0.3413193965 * sdt;
    const g2 = -1.2684380046 * ldt2 + 2.6097574011 * mdt2 - 0.3413193965 * sdt2;
    const u_g = g1 / (g1 * g1 - 0.5 * g * g2);
    let t_g = -g * u_g;
    const bl = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s - 1;
    const b1 = -0.0041960863 * ldt - 0.7034186147 * mdt + 1.707614701 * sdt;
    const b2 = -0.0041960863 * ldt2 - 0.7034186147 * mdt2 + 1.707614701 * sdt2;
    const u_b = b1 / (b1 * b1 - 0.5 * bl * b2);
    let t_b = -bl * u_b;
    t_r = u_r >= 0 ? t_r : 1e6;
    t_g = u_g >= 0 ? t_g : 1e6;
    t_b = u_b >= 0 ? t_b : 1e6;
    t += Math.min(t_r, Math.min(t_g, t_b));
  }
  return t;
}

function getStMid(a: number, b: number): [number, number] {
  const S =
    0.11516993 +
    1 /
      (7.4477897 +
        4.1590124 * b +
        a *
          (-2.19557347 +
            1.75198401 * b +
            a * (-2.13704948 - 10.02301043 * b + a * (-4.24894561 + 5.38770819 * b + 4.69891013 * a))));
  const T =
    0.11239642 +
    1 /
      (1.6132032 -
        0.68124379 * b +
        a *
          (0.40370612 +
            0.90148123 * b +
            a * (-0.27087943 + 0.6122399 * b + a * (0.00299215 - 0.45399568 * b - 0.14661872 * a))));
  return [S, T];
}

function getCs(L: number, a_: number, b_: number): [number, number, number] {
  const cusp = findCusp(a_, b_);
  const C_max = findGamutIntersection(a_, b_, L, 1, L, cusp);
  const S_max = cusp[1] / cusp[0];
  const T_max = cusp[1] / (1 - cusp[0]);
  const k = C_max / Math.min(L * S_max, (1 - L) * T_max);
  const [S_mid, T_mid] = getStMid(a_, b_);
  const C_a = L * S_mid;
  const C_b = (1 - L) * T_mid;
  const C_mid = 0.9 * k * Math.sqrt(Math.sqrt(1 / (1 / (C_a * C_a * C_a * C_a) + 1 / (C_b * C_b * C_b * C_b))));
  const C_a0 = L * 0.4;
  const C_b0 = (1 - L) * 0.8;
  const C_0 = Math.sqrt(1 / (1 / (C_a0 * C_a0) + 1 / (C_b0 * C_b0)));
  return [C_0, C_mid, C_max];
}

export function okhslToOklab({ h, s, l }: OkhslColor): OklabColor {
  if (l >= 1) return { L: 1, a: 0, b: 0 };
  if (l <= 0) return { L: 0, a: 0, b: 0 };
  const rad = ((((h % 360) + 360) % 360) * Math.PI) / 180;
  const a_ = Math.cos(rad);
  const b_ = Math.sin(rad);
  const L = toeInv(l);
  const [C_0, C_mid, C_max] = getCs(L, a_, b_);
  const mid = 0.8;
  const mid_inv = 1.25;
  let C: number;
  if (s < mid) {
    const t = mid_inv * s;
    const k_1 = mid * C_0;
    const k_2 = 1 - k_1 / C_mid;
    C = (t * k_1) / (1 - k_2 * t);
  } else {
    const t = (s - mid) / (1 - mid);
    const k_0 = C_mid;
    const k_1 = ((1 - mid) * C_mid * C_mid * mid_inv * mid_inv) / C_0;
    const k_2 = 1 - k_1 / (C_max - C_mid);
    C = k_0 + (t * k_1) / (1 - k_2 * t);
  }
  return { L, a: C * a_, b: C * b_ };
}

export function okhslToSrgb(color: OkhslColor): SrgbColor {
  const { L, a, b } = okhslToOklab(color);
  const lin = oklabToLinearSrgb(L, a, b);
  return {
    r: clamp01(linearToSrgb(lin.r)),
    g: clamp01(linearToSrgb(lin.g)),
    b: clamp01(linearToSrgb(lin.b)),
  };
}

export function srgbToOkhsl(color: SrgbColor): OkhslColor {
  const { L, a, b } = linearSrgbToOklab(srgbToLinear(color.r), srgbToLinear(color.g), srgbToLinear(color.b));
  const C = Math.hypot(a, b);
  const l = toe(L);
  if (C < 1e-7 || l <= 0 || l >= 1) return { h: 0, s: 0, l: clamp01(l) };
  const a_ = a / C;
  const b_ = b / C;
  const h = (((Math.atan2(b, a) * 180) / Math.PI) % 360 + 360) % 360;
  const [C_0, C_mid, C_max] = getCs(L, a_, b_);
  const mid = 0.8;
  const mid_inv = 1.25;
  let s: number;
  if (C < C_mid) {
    const k_1 = mid * C_0;
    const k_2 = 1 - k_1 / C_mid;
    const t = C / (k_1 + k_2 * C);
    s = t * mid;
  } else {
    const k_0 = C_mid;
    const k_1 = ((1 - mid) * C_mid * C_mid * mid_inv * mid_inv) / C_0;
    const k_2 = 1 - k_1 / (C_max - C_mid);
    const t = (C - k_0) / (k_1 + k_2 * (C - k_0));
    s = mid + (1 - mid) * t;
  }
  return { h, s: clamp01(s), l: clamp01(l) };
}

// ---- WCAG Relative Luminance & Contrast ----

export function relativeLuminance({ r, g, b }: SrgbColor): number {
  const lin = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

export function contrastRatio(a: SrgbColor, b: SrgbColor): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const lighter = Math.max(la, lb);
  const darker = Math.min(la, lb);
  return (lighter + 0.05) / (darker + 0.05);
}

// ---- CSS Named Colors ----

const NAMED_COLORS: Readonly<Record<string, number>> = {
  aliceblue: 0xf0f8ff, antiquewhite: 0xfaebd7, aqua: 0x00ffff, aquamarine: 0x7fffd4,
  azure: 0xf0ffff, beige: 0xf5f5dc, bisque: 0xffe4c4, black: 0x000000,
  blanchedalmond: 0xffebcd, blue: 0x0000ff, blueviolet: 0x8a2be2, brown: 0xa52a2a,
  burlywood: 0xdeb887, cadetblue: 0x5f9ea0, chartreuse: 0x7fff00, chocolate: 0xd2691e,
  coral: 0xff7f50, cornflowerblue: 0x6495ed, cornsilk: 0xfff8dc, crimson: 0xdc143c,
  cyan: 0x00ffff, darkblue: 0x00008b, darkcyan: 0x008b8b, darkgoldenrod: 0xb8860b,
  darkgray: 0xa9a9a9, darkgreen: 0x006400, darkgrey: 0xa9a9a9, darkkhaki: 0xbdb76b,
  darkmagenta: 0x8b008b, darkolivegreen: 0x556b2f, darkorange: 0xff8c00, darkorchid: 0x9932cc,
  darkred: 0x8b0000, darksalmon: 0xe9967a, darkseagreen: 0x8fbc8f, darkslateblue: 0x483d8b,
  darkslategray: 0x2f4f4f, darkslategrey: 0x2f4f4f, darkturquoise: 0x00ced1, darkviolet: 0x9400d3,
  deeppink: 0xff1493, deepskyblue: 0x00bfff, dimgray: 0x696969, dimgrey: 0x696969,
  dodgerblue: 0x1e90ff, firebrick: 0xb22222, floralwhite: 0xfffaf0, forestgreen: 0x228b22,
  fuchsia: 0xff00ff, gainsboro: 0xdcdcdc, ghostwhite: 0xf8f8ff, gold: 0xffd700,
  goldenrod: 0xdaa520, gray: 0x808080, green: 0x008000, greenyellow: 0xadff2f,
  grey: 0x808080, honeydew: 0xf0fff0, hotpink: 0xff69b4, indianred: 0xcd5c5c,
  indigo: 0x4b0082, ivory: 0xfffff0, khaki: 0xf0e68c, lavender: 0xe6e6fa,
  lavenderblush: 0xfff0f5, lawngreen: 0x7cfc00, lemonchiffon: 0xfffacd, lightblue: 0xadd8e6,
  lightcoral: 0xf08080, lightcyan: 0xe0ffff, lightgoldenrodyellow: 0xfafad2, lightgray: 0xd3d3d3,
  lightgreen: 0x90ee90, lightgrey: 0xd3d3d3, lightpink: 0xffb6c1, lightsalmon: 0xffa07a,
  lightseagreen: 0x20b2aa, lightskyblue: 0x87cefa, lightslategray: 0x778899, lightslategrey: 0x778899,
  lightsteelblue: 0xb0c4de, lightyellow: 0xffffe0, lime: 0x00ff00, limegreen: 0x32cd32,
  linen: 0xfaf0e6, magenta: 0xff00ff, maroon: 0x800000, mediumaquamarine: 0x66cdaa,
  mediumblue: 0x0000cd, mediumorchid: 0xba55d3, mediumpurple: 0x9370db, mediumseagreen: 0x3cb371,
  mediumslateblue: 0x7b68ee, mediumspringgreen: 0x00fa9a, mediumturquoise: 0x48d1cc,
  mediumvioletred: 0xc71585, midnightblue: 0x191970, mintcream: 0xf5fffa, mistyrose: 0xffe4e1,
  moccasin: 0xffe4b5, navajowhite: 0xffdead, navy: 0x000080, oldlace: 0xfdf5e6,
  olive: 0x808000, olivedrab: 0x6b8e23, orange: 0xffa500, orangered: 0xff4500,
  orchid: 0xda70d6, palegoldenrod: 0xeee8aa, palegreen: 0x98fb98, paleturquoise: 0xafeeee,
  palevioletred: 0xdb7093, papayawhip: 0xffefd5, peachpuff: 0xffdab9, peru: 0xcd853f,
  pink: 0xffc0cb, plum: 0xdda0dd, powderblue: 0xb0e0e6, purple: 0x800080,
  rebeccapurple: 0x663399, red: 0xff0000, rosybrown: 0xbc8f8f, royalblue: 0x4169e1,
  saddlebrown: 0x8b4513, salmon: 0xfa8072, sandybrown: 0xf4a460, seagreen: 0x2e8b57,
  seashell: 0xfff5ee, sienna: 0xa0522d, silver: 0xc0c0c0, skyblue: 0x87ceeb,
  slateblue: 0x6a5acd, slategray: 0x708090, slategrey: 0x708090, snow: 0xfffafa,
  springgreen: 0x00ff7f, steelblue: 0x4682b4, tan: 0xd2b48c, teal: 0x008080,
  thistle: 0xd8bfd8, tomato: 0xff6347, turquoise: 0x40e0d0, violet: 0xee82ee,
  wheat: 0xf5deb3, white: 0xffffff, whitesmoke: 0xf5f5f5, yellow: 0xffff00,
  yellowgreen: 0x9acd32,
};

// ---- CSS Color Parsing ----

const NUM_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;
const ANGLE_UNIT_DEG: Readonly<Record<string, number>> = {
  "": 1,
  deg: 1,
  grad: 0.9,
  rad: 180 / Math.PI,
  turn: 360,
};

function parseAngle(token: string): number | null {
  if (token === "none") return 0;
  const m = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(deg|grad|rad|turn)?$/i.exec(token);
  if (!m) return null;
  const n = Number(m[1]);
  const mult = ANGLE_UNIT_DEG[(m[2] ?? "").toLowerCase()];
  if (!Number.isFinite(n) || mult === undefined) return null;
  return n * mult;
}

function parseNumberOrPercent(token: string, percentScale: number): number | null {
  if (token === "none") return 0;
  if (token.endsWith("%")) {
    const raw = token.slice(0, -1);
    if (!NUM_RE.test(raw)) return null;
    const n = Number(raw);
    return Number.isFinite(n) ? (n / 100) * percentScale : null;
  }
  if (!NUM_RE.test(token)) return null;
  const n = Number(token);
  return Number.isFinite(n) ? n : null;
}

function parseAlpha(token: string | undefined): number | null {
  if (token === undefined) return 1;
  const v = parseNumberOrPercent(token, 1);
  return v === null ? null : clamp01(v);
}

/** Splits functional color arguments in either legacy comma or CSS Color 4 space/slash syntax. */
function splitFuncArgs(body: string, allowCommaWithAlpha = true): { parts: string[]; alpha?: string } | null {
  const trimmed = body.trim();
  if (!trimmed) return null;
  if (trimmed.includes("/")) {
    const slashParts = trimmed.split("/");
    if (slashParts.length !== 2) return null;
    const left = slashParts[0]!.trim();
    const right = slashParts[1]!.trim();
    if (!left || !right) return null;
    const parts = left.includes(",") ? left.split(",").map((s) => s.trim()) : left.split(/\s+/);
    if (parts.some((p) => !p)) return null;
    return { parts, alpha: right };
  }
  if (trimmed.includes(",")) {
    const parts = trimmed.split(",").map((s) => s.trim());
    if (parts.some((p) => !p)) return null;
    if (allowCommaWithAlpha && parts.length === 4) {
      return { parts: parts.slice(0, 3), alpha: parts[3]! };
    }
    return { parts };
  }
  const parts = trimmed.split(/\s+/);
  return { parts };
}

function hslToSrgb(h: number, s: number, l: number): SrgbColor {
  const hue = ((h % 360) + 360) % 360;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = l - c / 2;
  let r = 0, g = 0, b = 0;
  if (hue < 60) { r = c; g = x; }
  else if (hue < 120) { r = x; g = c; }
  else if (hue < 180) { g = c; b = x; }
  else if (hue < 240) { g = x; b = c; }
  else if (hue < 300) { r = x; b = c; }
  else { r = c; b = x; }
  return { r: r + m, g: g + m, b: b + m };
}

function fromSrgb(rgb: SrgbColor, alpha: number): ParsedOklchColor {
  const oklch = srgbToOklch(rgb);
  return { L: clamp01(oklch.L), C: Math.max(0, oklch.C), h: oklch.h, alpha: clamp01(alpha) };
}

/**
 * Parses a literal CSS color (hex, named, rgb/rgba, hsl/hsla, hwb, oklch, oklab, okhsl) into
 * OKLCH + alpha. Returns `null` for non-literal or malformed inputs.
 */
export function parseCssColorToOklch(input: string): ParsedOklchColor | null {
  const text = input.trim().toLowerCase();
  if (!text) return null;

  if (text === "transparent") return { L: 0, C: 0, h: 0, alpha: 0 };

  if (text.startsWith("#")) {
    const hex = text.slice(1);
    if (!/^[0-9a-f]+$/.test(hex)) return null;
    if (hex.length === 3 || hex.length === 4) {
      const r = parseInt(hex[0]! + hex[0]!, 16) / 255;
      const g = parseInt(hex[1]! + hex[1]!, 16) / 255;
      const b = parseInt(hex[2]! + hex[2]!, 16) / 255;
      const a = hex.length === 4 ? parseInt(hex[3]! + hex[3]!, 16) / 255 : 1;
      return fromSrgb({ r, g, b }, a);
    }
    if (hex.length === 6 || hex.length === 8) {
      const r = parseInt(hex.slice(0, 2), 16) / 255;
      const g = parseInt(hex.slice(2, 4), 16) / 255;
      const b = parseInt(hex.slice(4, 6), 16) / 255;
      const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
      return fromSrgb({ r, g, b }, a);
    }
    return null;
  }

  if (Object.hasOwn(NAMED_COLORS, text)) {
    const n = NAMED_COLORS[text]!;
    return fromSrgb({ r: ((n >> 16) & 0xff) / 255, g: ((n >> 8) & 0xff) / 255, b: (n & 0xff) / 255 }, 1);
  }

  const fnMatch = /^([a-z]+)\(([^()]+)\)$/.exec(text);
  if (!fnMatch) return null;
  const fn = fnMatch[1]!;
  const args = splitFuncArgs(fnMatch[2]!);
  if (!args || args.parts.length !== 3) return null;
  const alpha = parseAlpha(args.alpha);
  if (alpha === null) return null;
  const [p0, p1, p2] = args.parts as [string, string, string];

  switch (fn) {
    case "rgb":
    case "rgba": {
      const r = parseNumberOrPercent(p0, 255);
      const g = parseNumberOrPercent(p1, 255);
      const b = parseNumberOrPercent(p2, 255);
      if (r === null || g === null || b === null) return null;
      return fromSrgb({ r: clamp01(r / 255), g: clamp01(g / 255), b: clamp01(b / 255) }, alpha);
    }
    case "hsl":
    case "hsla": {
      const h = parseAngle(p0);
      const s = parseNumberOrPercent(p1, 1);
      const l = parseNumberOrPercent(p2, 1);
      if (h === null || s === null || l === null) return null;
      const sFrac = p1.endsWith("%") ? s : s > 1 ? s / 100 : s;
      const lFrac = p2.endsWith("%") ? l : l > 1 ? l / 100 : l;
      return fromSrgb(hslToSrgb(h, clamp01(sFrac), clamp01(lFrac)), alpha);
    }
    case "hwb": {
      const h = parseAngle(p0);
      const w = parseNumberOrPercent(p1, 1);
      const bl = parseNumberOrPercent(p2, 1);
      if (h === null || w === null || bl === null) return null;
      const wf = p1.endsWith("%") ? w : w / 100;
      const bf = p2.endsWith("%") ? bl : bl / 100;
      const sum = wf + bf;
      if (sum >= 1) {
        const gray = wf / sum;
        return fromSrgb({ r: gray, g: gray, b: gray }, alpha);
      }
      const base = hslToSrgb(h, 1, 0.5);
      const scale = 1 - sum;
      return fromSrgb({ r: base.r * scale + wf, g: base.g * scale + wf, b: base.b * scale + wf }, alpha);
    }
    case "oklch": {
      const L = parseNumberOrPercent(p0, 1);
      const C = parseNumberOrPercent(p1, 0.4);
      const h = parseAngle(p2);
      if (L === null || C === null || h === null) return null;
      return { L: clamp01(L), C: Math.max(0, C), h: ((h % 360) + 360) % 360, alpha };
    }
    case "oklab": {
      const L = parseNumberOrPercent(p0, 1);
      const a = parseNumberOrPercent(p1, 0.4);
      const b = parseNumberOrPercent(p2, 0.4);
      if (L === null || a === null || b === null) return null;
      const oklch = oklabToOklch({ L, a, b });
      return { L: clamp01(oklch.L), C: Math.max(0, oklch.C), h: oklch.h, alpha };
    }
    case "okhsl": {
      const h = parseAngle(p0);
      const s = parseNumberOrPercent(p1, 1);
      const l = parseNumberOrPercent(p2, 1);
      if (h === null || s === null || l === null) return null;
      const lab = okhslToOklab({ h, s: clamp01(s), l: clamp01(l) });
      const oklch = oklabToOklch(lab);
      return { L: clamp01(oklch.L), C: Math.max(0, oklch.C), h: oklch.h, alpha };
    }
    default:
      return null;
  }
}
