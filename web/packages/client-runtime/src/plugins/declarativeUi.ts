/**
 * Cross-Platform Build-Less Declarative `ui: "components"` Schema, Validator (`panel.check`),
 * Semantic `$token` Resolver, and Client-Side WCAG 4.5:1 2-Token Theme Preview Helper.
 *
 * Shared 100% identically between Web (`apps/web`) and Android (`apps/mobile-nitro`).
 */

export type DeclarativePlacement = "panel" | "slot" | "mode" | "drawer";

export type DeclarativeComponentKind =
  | "stack"
  | "grid"
  | "split"
  | "card"
  | "tabs"
  | "divider"
  | "spacer"
  | "text"
  | "stat"
  | "badge"
  | "progress"
  | "list"
  | "table"
  | "kv"
  | "code"
  | "markdown"
  | "diff"
  | "chart"
  | "empty"
  | "button"
  | "actions"
  | "input"
  | "select"
  | "toggle"
  | "form";

export interface DeclarativeStyle {
  bg?: string;
  fg?: string;
  border?: string;
  radius?: number | string;
  padding?: number;
  gap?: number;
  flex?: number;
  width?: number;
  minWidth?: number;
  maxWidth?: number;
  minHeight?: number;
  alignSelf?: "auto" | "flex-start" | "center" | "flex-end" | "stretch";
}

export interface DeclarativeTabItem {
  id: string;
  label: string;
  badge?: string;
  content: DeclarativeNode;
}

export interface DeclarativeTableColumn {
  key: string;
  label: string;
  align?: "left" | "center" | "right";
  width?: number;
}

export interface DeclarativeSelectOption {
  label: string;
  value: string;
}

export interface DeclarativeChartSeries {
  label: string;
  value: number;
  color?: string;
}

export interface DeclarativeNode {
  type?: DeclarativeComponentKind;
  kind?: DeclarativeComponentKind;
  id?: string;
  style?: DeclarativeStyle;
  // Layout
  direction?: "row" | "column";
  gap?: number;
  align?: "start" | "center" | "end" | "stretch";
  justify?: "start" | "center" | "end" | "between";
  wrap?: boolean;
  padding?: number;
  columns?: number | DeclarativeTableColumn[];
  ratio?: number;
  children?: DeclarativeNode[];
  footer?: DeclarativeNode;
  // Card / Text / Stat / Badge / Progress / Empty
  title?: string;
  subtitle?: string;
  collapsible?: boolean;
  defaultCollapsed?: boolean;
  content?: string;
  text?: string;
  variant?: string;
  weight?: "regular" | "medium" | "semibold" | "bold";
  color?: string;
  label?: string;
  value?: string | number | boolean;
  delta?: string;
  trend?: "up" | "down" | "flat";
  tone?: "neutral" | "accent" | "success" | "warning" | "danger";
  max?: number;
  description?: string;
  // List / Table / KV / Code / Diff / Chart / Tabs
  items?: Array<DeclarativeTabItem | Record<string, unknown> | string>;
  rows?: Array<Record<string, unknown>>;
  entries?: Array<{ key: string; value: string; tone?: string }>;
  searchable?: boolean;
  sortable?: boolean;
  emptyText?: string;
  language?: string;
  copyable?: boolean;
  patch?: string;
  chartKind?: "bar" | "line" | "sparkline";
  series?: DeclarativeChartSeries[];
  height?: number;
  activeTab?: string;
  // Interactive / Forms
  action?: string;
  payload?: Record<string, unknown>;
  icon?: string;
  disabled?: boolean;
  name?: string;
  placeholder?: string;
  multiline?: boolean;
  options?: DeclarativeSelectOption[];
  checked?: boolean;
  submitAction?: string;
  submitLabel?: string;
  fields?: DeclarativeNode[];
}

export interface DeclarativePanelThemeOverrides {
  surface?: string;
  elevated?: string;
  accent?: string;
  text?: string;
  muted?: string;
  border?: string;
  radius?: number | string;
  density?: "compact" | "comfortable" | "spacious";
}

export interface DeclarativePanelDocument {
  version?: number;
  id?: string;
  title?: string;
  subtitle?: string;
  placement?: DeclarativePlacement;
  slot?: string;
  refreshMs?: number;
  theme?: DeclarativePanelThemeOverrides;
  body?: DeclarativeNode;
  children?: DeclarativeNode[];
}

export interface DeclarativeThemePalette {
  screen: string;
  surface: string;
  elevated: string;
  text: string;
  muted: string;
  border: string;
  accent: string;
  accentFg: string;
  success: string;
  warning: string;
  danger: string;
  diffAdd: string;
  diffDel: string;
}

const VALID_KINDS = new Set<string>([
  "stack",
  "grid",
  "split",
  "card",
  "tabs",
  "divider",
  "spacer",
  "text",
  "stat",
  "badge",
  "progress",
  "list",
  "table",
  "kv",
  "code",
  "markdown",
  "diff",
  "chart",
  "empty",
  "button",
  "actions",
  "input",
  "select",
  "toggle",
  "form",
]);

const INTERACTIVE_KINDS = new Set<string>(["button", "input", "select", "toggle", "form", "tabs"]);

export function resolveSemanticToken(
  raw: string | undefined,
  palette: DeclarativeThemePalette,
): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed.startsWith("$")) return trimmed;
  switch (trimmed) {
    case "$screen":
      return palette.screen;
    case "$surface":
    case "$card":
      return palette.surface;
    case "$elevated":
      return palette.elevated;
    case "$text":
    case "$fg":
      return palette.text;
    case "$muted":
      return palette.muted;
    case "$border":
      return palette.border;
    case "$accent":
    case "$primary":
      return palette.accent;
    case "$accentFg":
    case "$primaryFg":
      return palette.accentFg;
    case "$success":
      return palette.success;
    case "$warning":
      return palette.warning;
    case "$danger":
      return palette.danger;
    case "$diffAdd":
      return palette.diffAdd;
    case "$diffDel":
      return palette.diffDel;
    default:
      return undefined;
  }
}

export interface PanelDiagnostic {
  severity: "error" | "warning";
  path: string;
  code: string;
  message: string;
}

export interface PanelValidationReport {
  ok: boolean;
  nodeCount: number;
  maxDepth: number;
  interactiveCount: number;
  mobileReady: boolean;
  webReady: boolean;
  diagnostics: PanelDiagnostic[];
}

export function validateDeclarativePanel(doc: unknown): PanelValidationReport {
  const diagnostics: PanelDiagnostic[] = [];
  let nodeCount = 0;
  let maxDepth = 0;
  let interactiveCount = 0;
  const seenFields = new Set<string>();

  const checkNode = (node: unknown, path: string, depth: number) => {
    nodeCount += 1;
    if (depth > maxDepth) maxDepth = depth;
    if (nodeCount > 512) {
      if (nodeCount === 513) {
        diagnostics.push({
          severity: "error",
          path,
          code: "node_budget_exceeded",
          message: "Declarative tree exceeds 512 node budget",
        });
      }
      return;
    }
    if (depth > 16) {
      diagnostics.push({
        severity: "error",
        path,
        code: "max_depth_exceeded",
        message: "Declarative tree nesting exceeds depth 16",
      });
      return;
    }
    if (!node || typeof node !== "object" || Array.isArray(node)) {
      diagnostics.push({
        severity: "error",
        path,
        code: "invalid_node",
        message: "Node must be an object",
      });
      return;
    }
    const n = node as DeclarativeNode;
    const kind = String(n.type ?? n.kind ?? "").trim().toLowerCase();
    if (!VALID_KINDS.has(kind)) {
      diagnostics.push({
        severity: "error",
        path,
        code: "unknown_component",
        message: `Unsupported component type '${kind}'`,
      });
      return;
    }
    if (INTERACTIVE_KINDS.has(kind)) interactiveCount += 1;
    if (n.style && typeof n.style === "object") {
      for (const [k, v] of Object.entries(n.style)) {
        if (typeof v === "string" && v.startsWith("$")) {
          const dummyPalette: DeclarativeThemePalette = {
            screen: "#000",
            surface: "#111",
            elevated: "#222",
            text: "#fff",
            muted: "#aaa",
            border: "#333",
            accent: "#3b82f6",
            accentFg: "#fff",
            success: "#22c55e",
            warning: "#eab308",
            danger: "#ef4444",
            diffAdd: "#14532d",
            diffDel: "#7f1d1d",
          };
          if (!resolveSemanticToken(v, dummyPalette)) {
            diagnostics.push({
              severity: "error",
              path: `${path}.style.${k}`,
              code: "unknown_theme_token",
              message: `Unknown semantic theme token '${v}'`,
            });
          }
        }
        if ((k === "width" || k === "minWidth") && typeof v === "number" && v > 390) {
          diagnostics.push({
            severity: "warning",
            path: `${path}.style.${k}`,
            code: "mobile_overflow_risk",
            message: `Fixed width ${v}dp exceeds 390dp mobile viewport`,
          });
        }
        if (k === "minHeight" && INTERACTIVE_KINDS.has(kind) && typeof v === "number" && v > 0 && v < 44) {
          diagnostics.push({
            severity: "warning",
            path: `${path}.style.${k}`,
            code: "small_touch_target",
            message: `Interactive touch target ${v}dp is smaller than 44dp`,
          });
        }
      }
    }
    if (kind === "button") {
      if (!n.label?.trim()) {
        diagnostics.push({ severity: "error", path: `${path}.label`, code: "missing_label", message: "Button requires label" });
      }
      if (!n.action?.trim()) {
        diagnostics.push({ severity: "error", path: `${path}.action`, code: "missing_action", message: "Button requires action" });
      }
    }
    if (kind === "input" || kind === "select" || kind === "toggle") {
      const fname = n.name?.trim() ?? "";
      if (!fname) {
        diagnostics.push({ severity: "error", path: `${path}.name`, code: "missing_field_name", message: `${kind} requires name` });
      } else if (seenFields.has(fname)) {
        diagnostics.push({ severity: "warning", path: `${path}.name`, code: "duplicate_field_name", message: `Duplicate field '${fname}'` });
      } else {
        seenFields.add(fname);
      }
    }
    if (kind === "form" && !n.submitAction?.trim()) {
      diagnostics.push({ severity: "error", path: `${path}.submitAction`, code: "missing_submit_action", message: "Form requires submitAction" });
    }
    if (Array.isArray(n.children)) {
      n.children.forEach((child, idx) => checkNode(child, `${path}.children[${idx}]`, depth + 1));
    }
    if (Array.isArray(n.fields)) {
      n.fields.forEach((field, idx) => checkNode(field, `${path}.fields[${idx}]`, depth + 1));
    }
    if (kind === "tabs" && Array.isArray(n.items)) {
      n.items.forEach((item, idx) => {
        if (item && typeof item === "object" && "content" in item) {
          checkNode((item as DeclarativeTabItem).content, `${path}.items[${idx}].content`, depth + 1);
        }
      });
    }
    if (n.footer) checkNode(n.footer, `${path}.footer`, depth + 1);
  };

  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    diagnostics.push({ severity: "error", path: "$", code: "root_not_object", message: "Panel root must be an object" });
  } else {
    const d = doc as DeclarativePanelDocument & DeclarativeNode;
    if (d.body) {
      checkNode(d.body, "$.body", 1);
    } else if (Array.isArray(d.children)) {
      d.children.forEach((c, i) => checkNode(c, `$.children[${i}]`, 1));
    } else if (d.type || d.kind) {
      checkNode(d, "$", 1);
    } else {
      diagnostics.push({ severity: "error", path: "$", code: "missing_body", message: "Panel requires 'body' or 'children'" });
    }
  }

  const hasErrors = diagnostics.some((d) => d.severity === "error");
  const hasMobileWarn = diagnostics.some(
    (d) => d.code === "mobile_overflow_risk" || d.code === "small_touch_target",
  );
  return {
    ok: !hasErrors,
    nodeCount,
    maxDepth,
    interactiveCount,
    mobileReady: !hasErrors && !hasMobileWarn,
    webReady: !hasErrors,
    diagnostics,
  };
}

// ---- Client-Side WCAG 4.5:1 2-Token Preview Helper ----

function parseHexRgb(hex: string): [number, number, number] | null {
  const s = hex.trim().replace(/^#/, "");
  if (s.length === 3) {
    const r = parseInt(s[0]! + s[0]!, 16);
    const g = parseInt(s[1]! + s[1]!, 16);
    const b = parseInt(s[2]! + s[2]!, 16);
    return Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b) ? null : [r, g, b];
  }
  if (s.length === 6 || s.length === 8) {
    const r = parseInt(s.slice(0, 2), 16);
    const g = parseInt(s.slice(2, 4), 16);
    const b = parseInt(s.slice(4, 6), 16);
    return Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b) ? null : [r, g, b];
  }
  return null;
}

function rgbToHex([r, g, b]: [number, number, number]): string {
  const clamp = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0");
  return `#${clamp(r)}${clamp(g)}${clamp(b)}`;
}

function mixRgb(a: [number, number, number], b: [number, number, number], t: number): [number, number, number] {
  const c = Math.max(0, Math.min(1, t));
  return [a[0] * (1 - c) + b[0] * c, a[1] * (1 - c) + b[1] * c, a[2] * (1 - c) + b[2] * c];
}

function relLum([r, g, b]: [number, number, number]): number {
  const lin = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

export function wcagContrastRatio(hexA: string, hexB: string): number {
  const a = parseHexRgb(hexA) ?? [0, 0, 0];
  const b = parseHexRgb(hexB) ?? [255, 255, 255];
  const la = relLum(a);
  const lb = relLum(b);
  return Math.round(((Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)) * 100) / 100;
}

function ensureContrast(
  fg: [number, number, number],
  bg: [number, number, number],
  minRatio: number,
): [number, number, number] {
  const ratio = (x: [number, number, number], y: [number, number, number]) => {
    const lx = relLum(x);
    const ly = relLum(y);
    return (Math.max(lx, ly) + 0.05) / (Math.min(lx, ly) + 0.05);
  };
  if (ratio(fg, bg) >= minRatio) return fg;
  const white: [number, number, number] = [255, 255, 255];
  const black: [number, number, number] = [12, 12, 14];
  const target = ratio(white, bg) >= ratio(black, bg) ? white : black;
  let lo = 0;
  let hi = 1;
  let best = target;
  for (let i = 0; i < 14; i += 1) {
    const mid = (lo + hi) * 0.5;
    const cand = mixRgb(fg, target, mid);
    if (ratio(cand, bg) >= minRatio) {
      best = cand;
      hi = mid;
    } else {
      lo = mid;
    }
  }
  return best;
}

export interface DerivedThemePreview {
  palette: DeclarativeThemePalette;
  contrast: {
    textOnSurface: number;
    mutedOnSurface: number;
    accentOnSurface: number;
    accentFgOnAccent: number;
    aaPassed: boolean;
  };
}

export function deriveWcagThemePreview(
  surfaceHex: string,
  accentHex: string,
  mode?: "dark" | "light",
  surfaceAltHex?: string,
): DerivedThemePreview {
  const surface = parseHexRgb(surfaceHex) ?? [24, 24, 27];
  const accent = parseHexRgb(accentHex) ?? [59, 130, 246];
  const isDark = mode ? mode === "dark" : relLum(surface) < 0.35;
  const inkDir: [number, number, number] = isDark ? [255, 255, 255] : [10, 10, 12];
  const alt = (surfaceAltHex ? parseHexRgb(surfaceAltHex) : null) ?? mixRgb(surface, inkDir, isDark ? 0.05 : 0.04);
  const elevated = mixRgb(alt, inkDir, isDark ? 0.06 : 0.03);
  const fg = ensureContrast(mixRgb(surface, inkDir, isDark ? 0.9 : 0.88), surface, 7.0);
  const muted = ensureContrast(mixRgb(surface, fg, 0.62), surface, 4.5);
  const border = mixRgb(surface, inkDir, isDark ? 0.16 : 0.14);
  const accentChecked = ensureContrast(accent, surface, 4.5);
  const white: [number, number, number] = [252, 252, 254];
  const dark: [number, number, number] = [14, 14, 18];
  const bestInk = wcagContrastRatio(rgbToHex(white), rgbToHex(accentChecked)) >= wcagContrastRatio(rgbToHex(dark), rgbToHex(accentChecked)) ? white : dark;
  const accentFg = ensureContrast(bestInk, accentChecked, 4.5);
  const success = ensureContrast(isDark ? [74, 222, 128] : [21, 128, 61], surface, 4.5);
  const warning = ensureContrast(isDark ? [250, 204, 21] : [161, 98, 7], surface, 4.5);
  const danger = ensureContrast(isDark ? [248, 113, 113] : [185, 28, 28], surface, 4.5);

  const palette: DeclarativeThemePalette = {
    screen: rgbToHex(surface),
    surface: rgbToHex(alt),
    elevated: rgbToHex(elevated),
    text: rgbToHex(fg),
    muted: rgbToHex(muted),
    border: rgbToHex(border),
    accent: rgbToHex(accentChecked),
    accentFg: rgbToHex(accentFg),
    success: rgbToHex(success),
    warning: rgbToHex(warning),
    danger: rgbToHex(danger),
    diffAdd: rgbToHex(mixRgb(surface, success, isDark ? 0.2 : 0.15)),
    diffDel: rgbToHex(mixRgb(surface, danger, isDark ? 0.2 : 0.15)),
  };

  const textOnSurface = wcagContrastRatio(palette.text, palette.screen);
  const mutedOnSurface = wcagContrastRatio(palette.muted, palette.screen);
  const accentOnSurface = wcagContrastRatio(palette.accent, palette.screen);
  const accentFgOnAccent = wcagContrastRatio(palette.accentFg, palette.accent);

  return {
    palette,
    contrast: {
      textOnSurface,
      mutedOnSurface,
      accentOnSurface,
      accentFgOnAccent,
      aaPassed: Math.min(textOnSurface, mutedOnSurface, accentOnSurface, accentFgOnAccent) >= 4.5,
    },
  };
}
