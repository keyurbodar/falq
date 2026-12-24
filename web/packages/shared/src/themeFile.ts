import { THEME_CSS_MAX_LENGTH } from "@t3tools/contracts/server";

import {
  RESERVED_THEME_IDS,
  type ThemeAppearance,
  type ThemeColorRole,
  type ThemeColors,
  type ThemeDefinition,
  type ThemeSyntax,
} from "./themePalettes.ts";

export const THEME_FILE_VERSION = 1 as const;
export type ThemeColorOverrides = Readonly<Partial<Record<ThemeColorRole, string>>>;
export type ThemeVariantOverrides = Readonly<Partial<Record<ThemeAppearance, ThemeColorOverrides>>>;
export type ThemeCollection = Readonly<{ id: string; label: string }>;
export type ThemeFile = Readonly<{
  version: typeof THEME_FILE_VERSION;
  id: string;
  name: string;
  appearance: ThemeAppearance;
  colors: ThemeColorOverrides;
  variants?: ThemeVariantOverrides;
  collection?: ThemeCollection;
  managed?: boolean;
  css?: string;
  syntax?: ThemeDefinition["syntax"];
}>;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isThemeAppearance(value: unknown): value is ThemeAppearance {
  return value === "light" || value === "dark";
}

export function isThemeId(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9](?:[a-z0-9-]{0,47})$/.test(value);
}

export function isThemeLabel(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.trim().length <= 48;
}

export function isThemeCss(value: unknown): value is string {
  return typeof value === "string" && value.length <= THEME_CSS_MAX_LENGTH;
}

export function parseThemeCollection(value: unknown): ThemeCollection | undefined {
  return isRecord(value) &&
    typeof value.id === "string" &&
    /^[a-z0-9][a-z0-9.:-]{0,127}$/i.test(value.id) &&
    isThemeLabel(value.label)
    ? { id: value.id, label: value.label.trim() }
    : undefined;
}

export function parseThemeSyntax(value: unknown): ThemeDefinition["syntax"] {
  if (!isRecord(value)) return undefined;
  const syntax: Partial<Record<ThemeAppearance, ThemeSyntax>> = {};
  for (const appearance of ["light", "dark"] as const) {
    const styles = value[appearance];
    if (!isRecord(styles)) continue;
    const parsed: Record<string, ThemeSyntax[string]> = {};
    for (const [tokenType, style] of Object.entries(styles)) {
      if (!isRecord(style)) continue;
      const { font_style, font_weight } = style;
      const parsedStyle: ThemeSyntax[string] = {
        ...(typeof style.color === "string" && /^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/i.test(style.color)
          ? { color: style.color }
          : {}),
        ...(font_style === "italic" || font_style === "normal" ? { font_style } : {}),
        ...(font_weight === 700 || font_weight === 400 ? { font_weight } : {}),
      };
      if (Object.keys(parsedStyle).length > 0) parsed[tokenType] = parsedStyle;
    }
    if (Object.keys(parsed).length > 0) syntax[appearance] = parsed;
  }
  return Object.keys(syntax).length > 0 ? syntax : undefined;
}

export function isReservedThemeId(themeId: string): boolean {
  return RESERVED_THEME_IDS.has(themeId);
}

export function getThemeColorsForMode(
  theme: ThemeDefinition,
  mode: ThemeAppearance,
): ThemeColors | null {
  if (mode === theme.appearance) return theme.colors;
  return theme.variants?.[mode] ?? null;
}

export function getThemeModes(theme: ThemeDefinition): ReadonlyArray<ThemeAppearance> {
  return (["light", "dark"] as const).filter((mode) => getThemeColorsForMode(theme, mode) !== null);
}

function normalizeThemeName(name: string): string {
  return name.trim().normalize("NFC").toLowerCase();
}

function themeNameSlug(normalizedName: string): string {
  return normalizedName.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

const NON_LATIN_LETTER_OR_NUMBER = /(?![\p{Script=Latin}0-9])[\p{L}\p{N}]/u;

export function themeIdFromName(name: string): string {
  const label = normalizeThemeName(name);
  if (!label) return "custom-theme";
  const slug = themeNameSlug(label);
  if (slug && !NON_LATIN_LETTER_OR_NUMBER.test(label)) return slug.slice(0, 48);

  // The slug drops other scripts, so these names hash to stay apart. The slug's end survives the
  // length cut because numbered copies are told apart by it.
  let hash = 2_166_136_261;
  for (let index = 0; index < label.length; index += 1) {
    hash ^= label.charCodeAt(index);
    hash = Math.imul(hash, 16_777_619);
  }
  const hashed = `theme-${(hash >>> 0).toString(36)}`;
  const tail = slug.slice(hashed.length + 1 - 48).replace(/^-+/, "");
  return tail ? `${hashed}-${tail}` : hashed;
}

/**
 * Mixed-script names used to get their bare slug as id, or `<slug>-vscode` from a VS Code import
 * when the slug is reserved. An import that derives the newer id for a theme installed under
 * that id takes the installed id, so it still updates that theme.
 */
export function withInstalledThemeId(
  theme: ThemeDefinition,
  installed: ReadonlyArray<ThemeDefinition>,
): ThemeDefinition {
  const label = normalizeThemeName(theme.label);
  const slug = themeNameSlug(label).slice(0, 48);
  const earlierId = RESERVED_THEME_IDS.has(slug) ? `${slug}-vscode` : slug;
  if (!earlierId || earlierId === theme.id || theme.id !== themeIdFromName(label)) return theme;
  if (installed.some((existing) => existing.id === theme.id)) return theme;
  const earlier = installed.find(
    (existing) => existing.id === earlierId && normalizeThemeName(existing.label) === label,
  );
  return earlier ? { ...theme, id: earlier.id } : theme;
}
