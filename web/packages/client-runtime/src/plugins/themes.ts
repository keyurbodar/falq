import { toOklchCss } from "@falq/sdk/color";

import type { DerivedThemePreview } from "./declarativeUi.ts";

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

export interface MobileThemeSkin {
  readonly id: string;
  readonly name: string;
  readonly light?: Readonly<Record<string, string>> | undefined;
  readonly dark?: Readonly<Record<string, string>> | undefined;
  readonly tokens?: Readonly<Record<string, string>> | undefined;
  readonly mobile?:
    | {
        readonly light?: Readonly<Record<string, string>> | undefined;
        readonly dark?: Readonly<Record<string, string>> | undefined;
      }
    | undefined;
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

const nonEmptyText = (value: unknown): string | null =>
  typeof value === "string" && value.trim().length > 0 ? value.trim() : null;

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
    doc.documentElement.removeAttribute("data-falq-theme");
    return;
  }
  if (!style) {
    style = doc.createElement("style");
    doc.querySelector("style[data-falq-layers]")?.after(style);
  }
  style.dataset.falqTheme = theme.id;
  style.textContent = compileThemeCss(theme);
  doc.documentElement.setAttribute("data-falq-theme", theme.id);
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

// ---- Cross-Platform Mobile Theme Skin Validation & Overlay Resolution ----

export const DEFAULT_SYSTEM_THEME_IDS: ReadonlySet<string> = new Set([
  "default",
  "system",
  "material-you",
]);

export function isClearedThemeId(themeId: string | null | undefined): boolean {
  const normalized = themeId?.trim().toLowerCase() ?? "";
  return normalized.length === 0 || DEFAULT_SYSTEM_THEME_IDS.has(normalized);
}

export function findThemeSkinById(
  extensions: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly theme: MobileThemeSkin | null;
  }>,
  themeId: string,
): MobileThemeSkin | null {
  const needle = themeId.trim().toLowerCase();
  if (!needle) return null;
  for (const ext of extensions) {
    if (!ext.theme) continue;
    if (
      ext.id.toLowerCase() === needle ||
      ext.theme.id.toLowerCase() === needle ||
      ext.name.toLowerCase() === needle
    ) {
      return ext.theme;
    }
  }
  return null;
}

/**
 * Validates a `theme.json` skin using an optional native validator callback (e.g. `FalqCore.validateTheme`),
 * falling back to a strict pure-TS normalizer.
 */
export function validateMobileThemeJson(
  id: string,
  source: unknown,
  validateNative?: (themeId: string, json: string) => string | undefined,
): MobileThemeSkin | null {
  let rawJson: string;
  let parsed: unknown;
  if (typeof source === "string") {
    rawJson = source;
    try {
      parsed = JSON.parse(source);
    } catch {
      return null;
    }
  } else if (isRecord(source)) {
    parsed = source;
    try {
      rawJson = JSON.stringify(source);
    } catch {
      return null;
    }
  } else {
    return null;
  }

  if (validateNative) {
    try {
      const validated = validateNative(id, rawJson);
      if (typeof validated === "string" && validated.length > 0) {
        const decoded: unknown = JSON.parse(validated);
        if (isRecord(decoded)) {
          parsed = decoded;
        }
      }
    } catch {
      return null;
    }
  }

  if (!isRecord(parsed)) return null;
  const readPalette = (value: unknown): Readonly<Record<string, string>> | undefined => {
    if (!isRecord(value)) return undefined;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(value)) {
      if (typeof v === "string" && v.trim().length > 0) {
        out[k] = v.trim();
      }
    }
    return Object.keys(out).length > 0 ? out : undefined;
  };
  const mobileBlock = isRecord(parsed.mobile) ? parsed.mobile : null;
  const tokens = readPalette(parsed.tokens);
  const mobileLight = readPalette(mobileBlock?.light);
  const mobileDark = readPalette(mobileBlock?.dark);
  const rawLight = readPalette(parsed.light);
  const rawDark = readPalette(parsed.dark);
  const light =
    rawLight || mobileLight
      ? { ...(tokens ?? {}), ...(rawLight ?? {}), ...(mobileLight ?? {}) }
      : undefined;
  const dark =
    rawDark || mobileDark
      ? { ...(tokens ?? {}), ...(rawDark ?? {}), ...(mobileDark ?? {}) }
      : undefined;
  if (!light && !dark && !tokens) return null;
  const mobile =
    mobileLight || mobileDark
      ? {
          ...(mobileLight ? { light: mobileLight } : {}),
          ...(mobileDark ? { dark: mobileDark } : {}),
        }
      : undefined;
  return {
    id: nonEmptyText(parsed.id) ?? id,
    name: nonEmptyText(parsed.name) ?? id,
    ...(light ? { light } : {}),
    ...(dark ? { dark } : {}),
    ...(tokens ? { tokens } : {}),
    ...(mobile ? { mobile } : {}),
  };
}

// ---- Shared Theme Studio Presets & WCAG Builder ----

export type ThemeStudioDensity = "compact" | "comfortable" | "spacious";

export interface ThemeStudioPreset {
  readonly id: string;
  readonly name: string;
  readonly surface: string;
  readonly accent: string;
  readonly surfaceAlt?: string;
  readonly mode: "dark" | "light";
}

export const THEME_STUDIO_PRESETS: readonly ThemeStudioPreset[] = [
  { id: "gruvbox", name: "Gruvbox", surface: "#282828", accent: "#fe8019", surfaceAlt: "#32302f", mode: "dark" },
  { id: "tokyo-night", name: "Tokyo Night", surface: "#1a1b26", accent: "#7aa2f7", surfaceAlt: "#24283b", mode: "dark" },
  { id: "nord", name: "Nord", surface: "#2e3440", accent: "#88c0d0", surfaceAlt: "#3b4252", mode: "dark" },
  { id: "rose-pine", name: "Rose Pine", surface: "#191724", accent: "#ebbcba", surfaceAlt: "#1f1d2e", mode: "dark" },
  { id: "catppuccin", name: "Catppuccin", surface: "#1e1e2e", accent: "#cba6f7", surfaceAlt: "#313244", mode: "dark" },
  { id: "solarized", name: "Solarized", surface: "#002b36", accent: "#2aa198", surfaceAlt: "#073642", mode: "dark" },
  { id: "high-contrast", name: "High-Contrast", surface: "#000000", accent: "#38bdf8", surfaceAlt: "#111114", mode: "dark" },
];

export interface ThemeStudioSeedInput {
  readonly surface: string;
  readonly accent: string;
  readonly surfaceAlt?: string;
  readonly mode: "dark" | "light";
  readonly radius?: number;
  readonly density?: ThemeStudioDensity;
  readonly name?: string;
}

export function buildMobileThemeSkinFromDerived(
  derived: DerivedThemePreview,
  input: ThemeStudioSeedInput,
): MobileThemeSkin {
  const p = derived.palette;
  const tokens: Record<string, string> = {
    "--color-screen": p.screen,
    "--color-drawer": p.screen,
    "--color-header": p.surface,
    "--color-header-foreground": p.text,
    "--color-card": p.surface,
    "--color-grouped-card": p.surface,
    "--color-card-alt": p.elevated,
    "--color-sheet": p.surface,
    "--color-sheet-solid": p.surface,
    "--color-foreground": p.text,
    "--color-foreground-secondary": p.muted,
    "--color-foreground-muted": p.muted,
    "--color-border": p.border,
    "--color-border-subtle": p.border,
    "--color-separator": p.border,
    "--color-primary": p.accent,
    "--color-primary-foreground": p.accentFg,
    "--color-primary-text": p.accent,
    "--color-focus": p.accent,
    "--color-danger-foreground": p.danger,
    "--color-danger": p.diffDel,
    "--color-warning-foreground": p.warning,
  };
  return {
    id: `studio-${input.mode}-${input.surface.replace(/^#/, "")}-${input.accent.replace(/^#/, "")}`,
    name: input.name ?? "Custom Studio Theme",
    tokens,
    [input.mode]: tokens,
    mobile: {
      [input.mode]: tokens,
    },
  };
}
