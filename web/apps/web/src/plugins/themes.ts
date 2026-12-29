import { toOklchCss } from "@falq/sdk/color";

/** Weakest first. All of them come after the app's own Tailwind layers. */
export const CASCADE_LAYERS = ["falq-base", "falq-theme", "falq-plugin", "falq-user"] as const;
export const LAYER_ORDER_CSS = `@layer ${CASCADE_LAYERS.join(", ")};`;

const VARIANTS = { light: ":root:not(.dark)", dark: ":root.dark" } as const;
type ThemeVariantName = keyof typeof VARIANTS;

/** CSS variable name, without its dashes, to its value. */
export type ThemeTokens = Readonly<Record<string, string>>;

export interface FalqTheme {
  readonly id: string;
  readonly name: string;
  readonly light?: ThemeTokens;
  readonly dark?: ThemeTokens;
}

export interface ThemeProblem {
  readonly path: string;
  readonly message: string;
}

export interface ParsedTheme {
  readonly theme: FalqTheme;
  /** Tokens left out because their value could not be used. */
  readonly problems: readonly ThemeProblem[];
}

export class ThemeFileError extends Error {
  override readonly name = "ThemeFileError";
}

const LENGTH = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:px|rem|em|ch|%|ms|s)?$/;
const FONT_LIST = /^(?:[\w -]+|"[\w -]+"|'[\w -]+')(?:\s*,\s*(?:[\w -]+|"[\w -]+"|'[\w -]+'))*$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** `cardForeground` and `card-foreground` both name `--card-foreground`. */
function variableName(token: string): string | null {
  const name = token
    .replace(/^--/, "")
    .replace(/([a-z\d])([A-Z])/g, "$1-$2")
    .toLowerCase();
  return /^[a-z][a-z\d]*(?:-[a-z\d]+)*$/.test(name) ? name : null;
}

/** Only literals get through, so a theme can neither load a file nor end its declaration early. */
function compileValue(name: string, value: string): string | null {
  const text = value.trim();
  if (name.startsWith("font-") && FONT_LIST.test(text)) return text;
  return LENGTH.test(text) ? text : toOklchCss(text);
}

/**
 * Reads a `.theme.json`: `{ "name", "light": { token: value }, "dark": { ... } }`. Colors may be
 * `oklch()`, `okhsl()`, hex or any CSS color; lengths and font lists are taken as they are.
 */
export function parseThemeFile(source: unknown, fallbackId: string): ParsedTheme {
  let json = source;
  if (typeof source === "string") {
    try {
      json = JSON.parse(source);
    } catch (cause) {
      throw new ThemeFileError(`Theme "${fallbackId}" is not valid JSON.`, { cause });
    }
  }
  if (!isRecord(json)) throw new ThemeFileError(`Theme "${fallbackId}" is not a JSON object.`);
  const problems: ThemeProblem[] = [];
  const readVariant = (variant: ThemeVariantName, tokens: unknown): ThemeTokens | undefined => {
    if (tokens === undefined) return undefined;
    if (!isRecord(tokens)) {
      problems.push({ path: variant, message: "Expected an object of tokens." });
      return undefined;
    }
    const compiled: Record<string, string> = {};
    for (const [token, value] of Object.entries(tokens)) {
      const path = `${variant}.${token}`;
      const name = variableName(token);
      const css = name && typeof value === "string" ? compileValue(name, value) : null;
      if (name === null) problems.push({ path, message: "Not a usable token name." });
      else if (css === null) {
        problems.push({ path, message: `${JSON.stringify(value)} is not a color or a length.` });
      } else compiled[name] = css;
    }
    return compiled;
  };
  const light = readVariant("light", json.light);
  const dark = readVariant("dark", json.dark);
  if (!light && !dark) {
    throw new ThemeFileError(`Theme "${fallbackId}" has neither "light" nor "dark" tokens.`);
  }
  return {
    theme: {
      id: typeof json.id === "string" ? json.id : fallbackId,
      name: typeof json.name === "string" ? json.name : fallbackId,
      ...(light ? { light } : {}),
      ...(dark ? { dark } : {}),
    },
    problems,
  };
}

/** The theme's stylesheet. A variant it does not have keeps Falq's own colors. */
export function compileThemeCss(theme: FalqTheme): string {
  const rules = (["light", "dark"] as const).flatMap((variant) => {
    const declarations = Object.entries(theme[variant] ?? {});
    if (declarations.length === 0) return [];
    const body = declarations.map(([name, value]) => `    --${name}: ${value};`).join("\n");
    const root = VARIANTS[variant];
    // The sidebar declares its own copy of the palette, so a theme has to reach it as well.
    return [`  ${root} {\n${body}\n  }`, `  ${root} [data-app-sidebar] {\n${body}\n  }`];
  });
  return `${LAYER_ORDER_CSS}\n@layer falq-theme {\n${rules.join("\n")}\n}\n`;
}

/** Fixes the order of Falq's layers. Call it before any theme or extension stylesheet loads. */
export function installCascadeLayers(doc: Document = document): void {
  if (doc.querySelector("style[data-falq-layers]")) return;
  const style = doc.createElement("style");
  style.dataset.falqLayers = "";
  style.textContent = LAYER_ORDER_CSS;
  doc.head.append(style);
}

/** Shows a theme, or none. The browser swaps one stylesheet for the other in a single step. */
export function applyTheme(theme: FalqTheme | null, doc: Document = document): void {
  installCascadeLayers(doc);
  let style = doc.querySelector<HTMLStyleElement>("style[data-falq-theme]");
  if (theme === null) {
    style?.remove();
    return;
  }
  if (!style) {
    style = doc.createElement("style");
    doc.querySelector("style[data-falq-layers]")?.after(style);
  }
  style.dataset.falqTheme = theme.id;
  style.textContent = compileThemeCss(theme);
}

/** Applies a live light/dark appearance update to the document root when specified. */
export function applyThemeAppearance(
  appearance: string | undefined,
  doc: Document = document,
): void {
  const normalized = appearance?.trim().toLowerCase();
  if (normalized === "dark") {
    doc.documentElement.classList.add("dark");
  } else if (normalized === "light") {
    doc.documentElement.classList.remove("dark");
  }
}
